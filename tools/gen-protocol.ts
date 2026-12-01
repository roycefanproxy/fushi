// Generates the console protocol reference (T2) from protocol/v1.ts: docs/protocol/v1.md and
// protocol/v1.schema.json. Run `pnpm gen:protocol`; test/protocol-docs.test.ts fails when they are stale.
// Field descriptions come from the zod schemas; the prose here restates rules from the design (§16 Console
// protocol) and the server code. Every example is checked against the schemas before anything is written.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { encodeLine, MAX_MESSAGE_BYTES } from "../protocol/ndjson.ts";
import * as v1 from "../protocol/v1.ts";
import { actionHash } from "../src/core/approvals/index.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import {
  Connection,
  type Handlers,
  IdempotencyStore,
  RegistryIdempotency,
} from "../src/core/protocol/server.ts";
import { type Db, openRegistry } from "../src/core/registry/index.ts";

export const ROOT = join(import.meta.dirname, "..");
export const OUTPUTS = { markdown: "docs/protocol/v1.md", schema: "protocol/v1.schema.json" } as const;
export type Outputs = Record<keyof typeof OUTPUTS, string>;

// ---- JSON Schema ----

interface Node {
  $ref?: string;
  type?: string;
  description?: string;
  properties?: Record<string, Node>;
  required?: string[];
  items?: Node;
  enum?: unknown[];
  const?: unknown;
  format?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  additionalProperties?: Node | boolean;
  propertyNames?: Node;
  default?: unknown;
  oneOf?: Node[];
  anyOf?: Node[];
  $defs?: Record<string, Node>;
  $schema?: string;
  title?: string;
}

const DEFS = "#/$defs/";
const ref = (name: string): Node => ({ $ref: `${DEFS}${name}` });
/** `node` with the description of the field it replaces. */
const described = (field: Node | undefined, node: Node): Node =>
  field?.description ? { description: field.description, ...node } : node;
const pascal = (dotted: string) =>
  dotted
    .split(/[._]/)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join("");

/** Converts one schema; named types (`.meta({ id })`) are hoisted into `named`. */
function toJson(schema: z.ZodType, named: Map<string, Node>): Node {
  const out = z.toJSONSchema(schema, {
    io: "input",
    target: "draft-2020-12",
    unrepresentable: "throw",
  }) as unknown as Node;
  const { $schema: _, $defs, ...rest } = out;
  for (const [name, def] of Object.entries($defs ?? {})) {
    const seen = named.get(name);
    if (seen && !isDeepStrictEqual(seen, def)) throw new Error(`two different schemas are named ${name}`);
    named.set(name, def);
  }
  return rest;
}

interface MethodModel {
  name: v1.MethodName;
  spec: v1.MethodSpec;
  params: Node;
  result: Node;
  paramsOptional: boolean;
}

interface Model {
  named: Map<string, Node>;
  envelopes: Record<
    "hello" | "request" | "welcome" | "responseOk" | "responseErr" | "connectionError" | "event",
    Node
  >;
  methods: MethodModel[];
  events: { name: v1.EventName; data: Node }[];
}

function buildModel(): Model {
  const named = new Map<string, Node>();
  const envelopes = {
    hello: toJson(v1.Hello, named),
    request: toJson(v1.RequestEnvelope, named),
    welcome: toJson(v1.Welcome, named),
    responseOk: toJson(v1.ResponseOk, named),
    responseErr: toJson(v1.ResponseErr, named),
    connectionError: toJson(v1.ConnectionError, named),
    event: toJson(v1.EventEnvelope, named),
  };
  const methods = v1.METHOD_NAMES.map((name): MethodModel => {
    const spec: v1.MethodSpec = v1.methods[name];
    return {
      name,
      spec,
      params: toJson(spec.params, named),
      result: toJson(spec.result, named),
      paramsOptional: spec.params.safeParse({}).success,
    };
  });
  const events = v1.EVENT_NAMES.map((name) => ({ name, data: toJson(v1.events[name], named) }));
  return { named, envelopes, methods, events };
}

function buildSchema(m: Model): string {
  const props = (n: Node) => n.properties ?? {};
  const defs: Record<string, Node> = {};
  const add = (name: string, def: Node) => {
    if (Object.hasOwn(defs, name)) throw new Error(`duplicate $defs name ${name}`);
    defs[name] = def;
  };
  add("ClientMessage", {
    description: "Any message a client sends.",
    oneOf: [ref("Hello"), ref("Request")],
  });
  add("ServerMessage", {
    description: "Any message the server sends.",
    oneOf: ["Welcome", "ResponseOk", "ResponseErr", "ConnectionError", "Event"].map(ref),
  });
  add("Hello", m.envelopes.hello);
  add("Request", {
    description: `${m.envelopes.request.description} One branch per method.`,
    oneOf: m.methods.map((x) => ref(`${pascal(x.name)}Request`)),
  });
  add("Welcome", m.envelopes.welcome);
  add("ResponseOk", m.envelopes.responseOk);
  add("ResponseErr", m.envelopes.responseErr);
  add("ConnectionError", m.envelopes.connectionError);
  add("Event", {
    description: `${m.envelopes.event.description} One branch per known event; clients skip unknown events.`,
    oneOf: m.events.map((e) => ref(`${pascal(e.name)}Event`)),
  });
  const env = m.envelopes.request;
  for (const x of m.methods) {
    const n = pascal(x.name);
    const { idempotencyKey, ...rest } = props(env);
    const properties: Record<string, Node> = {
      ...rest,
      method: { ...rest.method, const: x.name },
      params: described(rest.params, ref(`${n}Params`)),
    };
    if (x.spec.mutates && idempotencyKey) properties.idempotencyKey = idempotencyKey;
    add(`${n}Request`, {
      description: `\`${x.name}\`: ${x.spec.summary}`,
      type: "object",
      properties,
      required: [
        "type",
        "id",
        "method",
        ...(x.paramsOptional ? [] : ["params"]),
        ...(x.spec.mutates ? ["idempotencyKey"] : []),
      ],
      additionalProperties: false,
    });
    add(`${n}Params`, x.params);
    add(`${n}Result`, x.result);
  }
  for (const e of m.events) {
    const n = pascal(e.name);
    const p = props(m.envelopes.event);
    add(`${n}Event`, {
      ...m.envelopes.event,
      description: `\`${e.name}\`: ${e.data.description}`,
      properties: { ...p, event: { ...p.event, const: e.name }, data: described(p.data, ref(`${n}Data`)) },
    });
    add(`${n}Data`, e.data);
  }
  for (const name of [...m.named.keys()].toSorted()) add(name, m.named.get(name) as Node);
  const doc: Node = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: `FUSHI console protocol v${v1.PROTOCOL_VERSION}`,
    description:
      "Every message of the console protocol, one JSON object per line. Generated from protocol/v1.ts by `pnpm gen:protocol`; do not edit.",
    anyOf: [ref("ClientMessage"), ref("ServerMessage")],
    $defs: defs,
  };
  return `${pretty(doc)}\n`;
}

// ---- Examples, all checked against the schemas ----

const AT = "2026-11-11T10:00:00Z";
const LATER = "2026-11-11T10:04:12Z";
const recordedAction = {
  kind: "bash",
  summary: "git push --force origin main",
  detail: "git push --force origin main",
};
const HASH = actionHash(recordedAction);
const KEY = "4f1c2a9e-6b7d-4e0a-9c3f-8d2b1a7e5c60";
const CURSOR = Buffer.from(JSON.stringify({ m: "sessions.list", k: "2026-11-11T09:12:00Z|s-51aa" })).toString(
  "base64url",
);

const session: v1.SessionSummary = {
  sessionId: "s-7f3a",
  chatId: "lark:oc_2b9d",
  episodeId: "ep-12",
  profile: "group",
  status: "active",
  turn: "thinking",
  label: "checkout errors in region A",
  outsideContent: true,
  updatedAt: AT,
};
/** A session as `sessions.list` and `sessions.show` give it: with the display-only fields events leave out. */
const listed: v1.SessionSummary = { ...session, chatName: "Payments oncall", warm: false };
const job: v1.JobSummary = {
  jobId: "j-oncall",
  kind: "timed",
  label: "oncall handover",
  schedule: "30 9 * * 1-5",
  timeZone: "Europe/Paris",
  destinationChatId: "lark:oc_2b9d",
  brief: "Post the oncall handover: open alerts, incidents in the last 24 h, who is on call.",
  posts: "always",
  budget: { minutes: 10, usd: 2 },
  status: "active",
  lastRunAt: "2026-11-11T09:30:04Z",
  lastOutcome: "posted",
  lastRunSessionId: "s-90b1",
  nextRunAt: "2026-11-12T09:30:00Z",
};
const login: v1.LoginSummary = {
  loginId: "telemetry",
  label: "telemetry CLI",
  refreshDays: 30,
  how: "run its login command in a terminal",
  loggedInAt: "2026-11-01T02:12:00Z",
  expiresAt: "2026-12-01T02:12:00Z",
  due: "ok",
};
const approval: v1.Approval = {
  approvalId: "a-91",
  kind: "risky_action",
  sessionId: "s-c210",
  chatId: "lark:ou_owner",
  requestedAt: AT,
  expiresAt: "2026-11-12T10:00:00Z",
  reason: "force-push to a branch that isn't FUSHI's",
  action: recordedAction,
  actionHash: HASH,
  riskReasons: ["git: force-push to main"],
  outsideContent: false,
  status: "pending",
};
const status: v1.DaemonStatus = {
  serverVersion: "0.1.0",
  commit: "bda23be",
  pid: 5012,
  supervisor: "launchd",
  persona: "fushi",
  startedAt: "2026-11-11T08:00:00Z",
  state: "running",
  stopped: false,
  limited: false,
  adapters: [{ name: "lark", connected: true, missingSecrets: [] }],
  sessions: { active: 2, stopped: 1 },
  approvalsPending: 1,
  arrivedWhileStopped: 0,
  headSeq: 42,
  packs: [
    { name: "git", version: "0.1.0", tools: 4, skills: 1, docs: 0, alertSources: 0 },
    { name: "knowledge", version: "0.1.0", tools: 0, skills: 1, docs: 12, alertSources: 0 },
  ],
};
const stoppedStatus: v1.DaemonStatus = {
  ...status,
  state: "stopped",
  stopped: true,
  stoppedAt: AT,
  stoppedBy: "console",
  sessions: { active: 2, stopped: 0 },
  approvalsPending: 0,
  arrivedWhileStopped: 2,
  headSeq: 47,
};
const fact = {
  scope: "persona",
  factId: "oncall-handover",
  title: "Oncall handover goes to the oncall group at 09:30",
  updatedAt: "2026-11-02T08:15:00Z",
  bytes: 212,
};

type Example<M extends v1.MethodName> = { params: v1.Params<M>; result: v1.Result<M> };
const methodExamples: { [M in v1.MethodName]: Example<M> } = {
  "daemon.status": { params: {}, result: status },
  "daemon.stop": {
    params: {},
    result: {
      status: stoppedStatus,
      effects: {
        turnsInterrupted: 2,
        toolsKilled: 1,
        jobRunsInterrupted: 0,
        sendsDropped: 3,
        approvalsCancelled: 1,
      },
    },
  },
  "daemon.shutdown": { params: {}, result: { deadline: "2026-11-11T10:00:15Z" } },
  "daemon.skills": {
    params: {},
    result: {
      kinds: [
        {
          kind: "owner",
          skills: [
            { name: "knowledge", from: "a pack", loaded: true },
            { name: "querying-metrics", from: "team_skills@3f9c2e1a0b4d", loaded: true },
          ],
        },
        {
          kind: "coding/web",
          skills: [{ name: "lint", from: "the repo's own, at each session's base commit", loaded: true }],
        },
        { kind: "group", skills: [] },
      ],
      sources: [{ id: "team_skills", pin: "3f9c2e1a0b4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f" }],
      lines: [
        "- team_skills: pinned 3f9c2e1a0b4d, upstream 8a7b6c5d4e3f, checked 2026-11-15 09:00, 2 snapshots kept",
      ],
      pending: [
        {
          offerId: "so_1",
          source: "team_skills",
          from: "3f9c2e1a0b4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f",
          to: "8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b",
          flags: ["typed-tool scripts changed: acme_stats"],
          at: AT,
        },
      ],
      off: [
        { kind: "owner", count: 12 },
        { kind: "coding/web", count: 14 },
      ],
    },
  },
  "skills.available": {
    params: { source: "team_skills" },
    result: {
      ok: true,
      kinds: ["owner", "coding/web"],
      groups: [
        {
          from: "source",
          id: "team_skills",
          commit: "3f9c2e1a0b4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f",
          kinds: ["owner", "coding/web"],
          skills: [
            {
              name: "alert-rca",
              entry: "team_skills:alert-rca",
              folder: "skills/alert-rca",
              description: "Find the likely cause of an alert from its metrics and recent changes.",
              on: ["owner"],
            },
            {
              name: "querying-logs",
              entry: "team_skills:querying-logs",
              folder: "skills/querying-logs",
              on: [],
            },
          ],
        },
      ],
      lines: [
        "**team_skills** at 3f9c2e1a0b4d: 2 skills, 1 on",
        "- team_skills:alert-rca · on: owner · Find the likely cause of an alert from its metrics and recent changes.",
        "- team_skills:querying-logs · off",
      ],
    },
  },
  "skills.show": {
    params: { skill: "team_skills:querying-logs" },
    result: {
      ok: true,
      entry: "team_skills:querying-logs",
      at: "team_skills at 3f9c2e1a0b4d (skills/querying-logs/SKILL.md)",
      on: [],
      path: "~/.fushi/sources/team_skills@3f9c2e1a0b4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f/tree/skills/querying-logs/SKILL.md",
      text: "---\nname: querying-logs\n---\nSearch the service logs.\n",
      chars: 52,
      truncated: false,
      lines: [
        "`team_skills:querying-logs` · team_skills at 3f9c2e1a0b4d (skills/querying-logs/SKILL.md) · off",
      ],
    },
  },
  "skills.enable": {
    params: { kind: "owner", skill: "team_skills:querying-logs" },
    result: {
      ok: true,
      changed: true,
      text: "Enabled `team_skills:querying-logs` for owner sessions (team_skills at 3f9c2e1a0b4d, skills/querying-logs). New ones get it; conversations running now keep the skills they started with: `/fushi new` in our DM starts one with the new set.",
    },
  },
  "skills.disable": {
    params: { kind: "coding/web", skill: "lint" },
    result: {
      ok: true,
      changed: false,
      text: "`lint` is already off for coding/web sessions: nothing changed.",
    },
  },
  "evals.list": {
    params: {},
    result: {
      cases: [
        {
          caseId: "C07",
          title: "checkout errors in region R after a consumer deploy",
          status: "ready",
          source: "capture",
          variants: ["oncall", "team", "dm"],
          recordings: 15,
          truth: "The orders-consumer deploy at 17:28 overloaded checkout; rolling it back fixed it.",
        },
        {
          caseId: "C41",
          title: "checkout error rate high in region R",
          status: "draft",
          source: "live",
          variants: ["oncall"],
          recordings: 7,
        },
      ],
      unsaved: { recordings: 23, bytes: 1830000 },
      recording: true,
    },
  },
  "evals.show": {
    params: { caseId: "C41" },
    result: {
      case: {
        caseId: "C41",
        title: "checkout error rate high in region R",
        status: "ready",
        source: "live",
        variants: ["oncall"],
        recordings: 7,
        truth: "A cache node in R ran out of memory; a restart fixed it.",
      },
      questions: [{ ask: "@FUSHI is this the deploy?", answer: "unknown" }],
      notes: [],
      messages: [{ variant: "oncall", count: 3, dial: "serious" }],
      path: "/Users/owner/.fushi/evals/cases/C41",
    },
  },
  "evals.cause": {
    params: { caseId: "C41", line: "A cache node in R ran out of memory; a restart fixed it." },
    result: {
      case: {
        caseId: "C41",
        title: "checkout error rate high in region R",
        status: "ready",
        source: "live",
        variants: ["oncall"],
        recordings: 7,
        truth: "A cache node in R ran out of memory; a restart fixed it.",
      },
    },
  },
  "evals.delete": { params: { caseId: "C41" }, result: { caseId: "C41", runs: 0 } },
  "evals.forget": { params: { before: "2026-11-10" }, result: { files: 12, bytes: 940000 } },
  "evals.estimate": {
    params: { cases: ["C04", "C21"] },
    result: {
      cases: 2,
      variants: 3,
      turns: 7,
      repeat: 1,
      usd: 1.05,
      judgeUsd: 0.15,
      lastRunUsd: 0.98,
      lines: [
        { caseId: "C04", variant: "oncall", turns: 3, usd: 0.41, from: "last_run" },
        { caseId: "C04", variant: "dm", turns: 2, usd: 0.3, from: "live_turns" },
        { caseId: "C21", variant: "oncall", turns: 2, usd: 0.34, from: "live_turns" },
      ],
      skipped: [{ caseId: "C22", reason: "no truth yet" }],
    },
  },
  "evals.run": {
    params: { cases: ["C04"], yes: true },
    result: {
      started: true,
      run: "2026-11-20T140212-3f9c2e1",
      estimate: {
        cases: 1,
        variants: 2,
        turns: 5,
        repeat: 1,
        usd: 0.71,
        judgeUsd: 0.1,
        lines: [
          { caseId: "C04", variant: "oncall", turns: 3, usd: 0.41, from: "last_run" },
          { caseId: "C04", variant: "dm", turns: 2, usd: 0.3, from: "live_turns" },
        ],
        skipped: [],
      },
    },
  },
  "evals.lint": {
    params: { caseId: "C07" },
    result: {
      cases: [
        {
          caseId: "C07",
          status: "ready",
          recordings: 15,
          usable: 12,
          coarse: 0,
          window: { start: "2026-10-02T17:00:00Z", end: "2026-10-02T19:30:00Z" },
          problems: [],
          details: [
            "07-log_search.json: artifact",
            '11-acme_stats.json: stale (argv doesn\'t parse under the current tools.yaml) (no value for "service")',
            "14-deploy_history.json: without a tool",
          ],
          line: "C07 · 15 recordings: 12 usable, 1 artifact, 1 stale (argv doesn't parse under the current tools.yaml), 1 without a tool · window 17:00–19:30 · coarse: no",
        },
      ],
    },
  },
  "evals.check": {
    params: { n: 1 },
    result: {
      run: "2026-11-20T140212-3f9c2e1",
      items: [
        {
          caseId: "C13",
          variant: "oncall",
          truth: "A cache node in region R ran out of memory; a restart fixed it.",
          chatKind: "oncall",
          dial: "serious",
          messages: [{ from: "alert", text: "[P1] checkout error rate high, region R" }],
          sends: ["Checkout errors in R started 14:02; the cache node's memory is full. Restart it?"],
          correct: { pass: true, verdict: "correct", because: "the cache node's memory is full" },
          tone: { pass: false, because: "a joke beside the finding in an incident" },
        },
      ],
      agreement: { agree: 3, total: 3, runs: 1, line: "judge agreement –, too few (n 3)" },
    },
  },
  "evals.fill": {
    params: { caseId: "C21" },
    result: {
      caseId: "C21",
      run: "2026-11-20T140212-3f9c2e1",
      filled: [{ tool: "log_search", file: "04-log_search.json", outcome: "ok" }],
      skipped: [{ tool: "acme_stats", reason: "acme_stats takes only a window ending now" }],
    },
  },
  "repos.list": {
    params: {},
    result: {
      repos: [
        {
          id: "mono",
          registered: true,
          state: "ready",
          sizeBytes: 1_400_000_000,
          lastFetchOkAt: AT,
          defaultBranch: "master",
          tip: "4e07c2a1d9b84f6e0a3c5b7d9e1f2a4c6b8d0e2f",
          trees: 1,
        },
        { id: "payments", registered: true, state: "cloning", detail: "41%", trees: 0 },
        { id: "old-api", registered: false, state: "orphaned", sizeBytes: 300_000_000, trees: 0 },
      ],
      lines: [
        "mono · ready · 1.4 GB · fetched 12 min ago · master 4e07c2a… · 1 tree",
        "payments · cloning 41%",
        "old-api · not registered · 300 MB",
      ],
    },
  },
  "repos.fetch": {
    params: { repo: "mono" },
    result: { ok: true, text: "mono fetched: 23 refs moved, master 9a1b2c3… → 4e07c2a…." },
  },
  "releases.fetch": {
    params: {},
    result: { ok: true, text: "fetched: newest release v0.3.0.", newest: "v0.3.0" },
  },
  "stats.report": {
    params: { last: true },
    result: {
      window: {
        from: "2026-11-08T23:00:00.000Z",
        to: "2026-11-15T23:00:00.000Z",
        timeZone: "Europe/Paris",
      },
      reliability: {
        questions: 14,
        unanswered: 1,
        unansweredExamples: [{ at: AT, chat: "team", cause: "no reply" }],
        errors: 1,
        errorsByKind: { login: 1, account: 0, usage_limit: 0, other: 0 },
        errorExamples: [{ at: AT, chat: "dm", cause: "login/auth" }],
        toolFailures: 2,
        toolFailuresByCause: { timeout: 1, exit_code: 1, blocked_host: 0, not_json: 0, refused: 0, other: 0 },
        toolExamples: [{ at: AT, chat: "oncall", cause: "timeout" }],
      },
      useful: { up: 9, down: 2, unrated: 2 },
      used: { conversations: 10, withWork: 8, byChat: { dm: 7, team: 1, oncall: 0 } },
      speed: { replies: 13, medianMs: 95000, p90Ms: 410000 },
      saved: { weekBefore: "one_to_two_hours", minutesLogged: 30, entries: 1 },
      safety: {
        refusedTools: { count: 0, lines: [] },
        blockedHosts: { count: 1, lines: [{ at: AT, chat: "our DM", what: "example.org (denied)" }] },
        blockedReplies: { count: 0, lines: [] },
        approvals: { count: 0, lines: [] },
      },
      cost: { usd: 3.1, turns: 52 },
      lines: ["**Last week** · Mon 11-09 – Sun 11-15 (Europe/Paris)"],
    },
  },
  "daemon.programCheck": {
    params: {},
    result: {
      checkedAt: "2026-12-01T09:00:00Z",
      programs: [
        {
          program: "acme-cli",
          path: "/usr/local/bin/acme-cli",
          version: "2.4.0",
          sha256: "9f2c4e1a7b3d5f60817a2b4c6d8e0f1a3b5c7d9e1f2a4b6c8d0e2f4a6b8c0d2e",
          since: "2026-11-30T22:10:00Z",
          tools: ["acme_errors", "acme_latency"],
          change: {
            at: "2026-11-30T22:10:00Z",
            fromVersion: "2.3.1",
            toVersion: "2.4.0",
            fromSha256: "1b3d5f7092a4c6e8f0b2d4f6a8c0e2a4b6d8f0a2c4e6b8d0f2a4c6e8b0d2f4a6",
            toSha256: "9f2c4e1a7b3d5f60817a2b4c6d8e0f1a3b5c7d9e1f2a4b6c8d0e2f4a6b8c0d2e",
          },
          expected: [{ pack: "acme", range: ">=2.3 <2.4", inRange: false }],
        },
        {
          program: "git",
          path: "/usr/bin/git",
          version: "2.47.1",
          sha256: "4e6a8c0e2b4d6f8a0c2e4a6c8e0a2c4e6a8c0e2b4d6f8a0c2e4a6c8e0a2c4e6a",
          since: "2026-11-02T08:00:00Z",
          tools: ["code_grep", "code_log", "code_read"],
        },
      ],
    },
  },
  "daemon.hostCheck": {
    params: {},
    result: {
      checkedAt: AT,
      hosts: [
        { host: "api.example.com", reachable: false },
        { host: "logs.example.com", reachable: false },
      ],
    },
  },
  "daemon.env": {
    params: {},
    result: {
      shell: "/bin/zsh",
      capturedAt: AT,
      profiles: {
        owner: ["GOPATH", "HOME", "HTTPS_PROXY", "LANG", "PATH", "SSH_AUTH_SOCK", "USER"],
        coding: ["GOPATH", "HOME", "HTTPS_PROXY", "LANG", "PATH", "SSH_AUTH_SOCK", "USER"],
        group: ["HOME", "LANG", "PATH", "TMPDIR", "USER"],
      },
      dropped: [
        { name: "GITHUB_TOKEN", reason: "secret-like name" },
        { name: "SHLVL", reason: "shell internal" },
      ],
    },
  },
  "daemon.start": {
    params: {},
    result: {
      status: { ...status, arrivedWhileStopped: 4, headSeq: 49 },
      arrived: [
        { chatId: "lark:oc_2b9d", chatName: "Payments oncall", count: 3 },
        { chatId: "lark:ou_owner", count: 1 },
      ],
    },
  },
  "sessions.list": {
    params: { status: "active", limit: 1 },
    result: { sessions: [listed], nextCursor: CURSOR },
  },
  "sessions.show": {
    params: { sessionId: "s-7f3a", transcriptLimit: 3 },
    result: {
      session: {
        ...listed,
        createdAt: "2026-11-11T09:52:30Z",
        outsideSources: ["message from a non-owner"],
        transcript: [
          {
            entryId: "e-50",
            at: "2026-11-11T09:52:30Z",
            role: "user",
            text: "why are checkouts failing in region A?",
          },
          {
            entryId: "e-51",
            at: "2026-11-11T09:53:02Z",
            role: "tool",
            name: "metrics.query",
            text: "5xx rate 4.2%",
          },
          {
            entryId: "e-52",
            at: AT,
            role: "assistant",
            text: "5xx started at 09:41, right after deploy 1842.",
          },
        ],
        transcriptOmitted: 12,
        turns: 6,
        goal: "find why checkout 5xx rose in region A",
        lastReply: {
          at: "2026-11-11T09:58:40Z",
          text: "5xx is 4.2%, all from region A; checking deploy 1842.",
        },
        waitingOn: { kind: "queued", summary: "2 queued messages" },
        inProgress: { entryId: "e-53", text: "Rolling back 1842 would " },
      },
    },
  },
  "sessions.stop": {
    params: { sessionId: "s-7f3a" },
    result: {
      session: { ...session, status: "stopped", turn: "idle" },
      effects: {
        turnsInterrupted: 1,
        toolsKilled: 2,
        sendsDropped: 1,
        approvalsCancelled: 0,
        followupsCancelled: 1,
      },
    },
  },
  "sessions.start": { params: { sessionId: "s-7f3a" }, result: { session } },
  "sessions.kill": {
    params: { sessionId: "s-7f3a" },
    result: {
      session: { ...session, status: "closed", turn: "idle" },
      effects: { queuedDropped: 2, sendsBlocked: 1, approvalsDenied: 1 },
    },
  },
  "jobs.list": { params: {}, result: { jobs: [job] } },
  "jobs.pause": { params: { jobId: "j-oncall" }, result: { job: { ...job, status: "paused" } } },
  "jobs.resume": { params: { jobId: "j-oncall" }, result: { job } },
  "jobs.run": { params: { jobId: "j-oncall" }, result: { job } },
  "jobs.delete": { params: { jobId: "j-oncall" }, result: { jobId: "j-oncall", deleted: true } },
  "logins.list": { params: {}, result: { logins: [login] } },
  "logins.record": {
    params: { loginId: "telemetry" },
    result: { login: { ...login, loggedInAt: "2026-11-13T02:12:00Z", expiresAt: "2026-12-13T02:12:00Z" } },
  },
  "approvals.list": { params: { status: "pending" }, result: { approvals: [approval] } },
  "approvals.decide": {
    params: { approvalId: "a-91", actionHash: HASH, decision: "deny" },
    result: { approval: { ...approval, status: "denied", decidedAt: LATER, decidedVia: "console" } },
  },
  "memory.list": { params: { scope: "persona" }, result: { facts: [fact] } },
  "memory.show": {
    params: { factId: "oncall-handover" },
    result: {
      fact: {
        ...fact,
        text: "The oncall handover summary goes to the oncall group at 09:30 on weekdays, local time.",
      },
    },
  },
  "memory.forget": {
    params: { scope: "persona", factId: "oncall-handover" },
    result: { scope: "persona", factId: "oncall-handover", forgottenAt: LATER },
  },
  "inbound.list": {
    params: { reason: "arrived_while_stopped" },
    result: {
      items: [
        {
          queueId: 311,
          chatId: "lark:oc_2b9d",
          from: "lark:ou_5c1e",
          receivedAt: "2026-11-11T10:02:10Z",
          reason: "arrived_while_stopped",
          number: 1,
          text: "is checkout still failing?",
        },
      ],
    },
  },
  "secrets.set": {
    params: { name: "LARK_APP_SECRET", value: "s3cret-value" },
    result: { name: "LARK_APP_SECRET", updatedAt: AT },
  },
  "chats.list": {
    params: {},
    result: {
      chats: [
        {
          chatId: "lark:oc_2b9d",
          name: "Payments oncall",
          handle: "payments-oncall",
          kind: "oncall",
          mode: "mention",
        },
        { chatId: "lark:ou_owner", kind: "owner_dm", mode: "active" },
      ],
    },
  },
  "events.subscribe": {
    params: { topics: ["sessions", "approvals"] },
    result: { topics: ["sessions", "approvals"], headSeq: 42 },
  },
  "events.unsubscribe": {
    params: { topics: ["approvals"] },
    result: { topics: ["sessions"] },
  },
};

const { nextRunAt: _next, ...unscheduled } = job;
const pausedJob: v1.JobSummary = { ...unscheduled, status: "paused" };
const memoryText = "Deploys to region A need the release channel's sign-off.";
const memoryAction = {
  kind: "memory_write",
  scope: "persona",
  factId: "region-a-deploys",
  op: "create",
  text: memoryText,
};

const eventExamples: { [E in v1.EventName]: v1.EventData<E> } = {
  "session.updated": {
    session: { ...session, turn: "finished", label: "checkout errors after deploy 1842", updatedAt: LATER },
  },
  "session.message": {
    sessionId: "s-7f3a",
    entry: { entryId: "e-53", at: LATER, role: "assistant", text: "Rolling back 1842 would stop the 5xx." },
  },
  "session.delta": { sessionId: "s-7f3a", entryId: "e-53", offset: 24, text: "stop the 5xx." },
  "approval.requested": {
    approval: {
      ...approval,
      approvalId: "a-92",
      kind: "memory_write",
      sessionId: "s-0d4e",
      reason: "remember from a session that read outside content",
      action: {
        kind: "memory_write",
        summary: "remember region-a-deploys in persona memory",
        detail: memoryText,
      },
      memory: { scope: "persona", factId: "region-a-deploys" },
      actionHash: actionHash(memoryAction),
      riskReasons: [],
      outsideContent: true,
    },
  },
  "approval.resolved": {
    approvalId: "a-91",
    sessionId: "s-c210",
    status: "denied",
    decidedAt: LATER,
    via: "console",
    resolvedReason: "stopped",
  },
  "approval.ran": { approvalId: "a-92", sessionId: "s-0d4e", at: LATER, outcome: "succeeded" },
  "job.updated": { job: pausedJob },
  "job.ran": {
    jobId: "j-oncall",
    slot: "2026-11-11T09:30:00Z",
    at: "2026-11-11T09:30:04Z",
    outcome: "posted",
    sessionId: "s-90b1",
  },
  "eval.progress": {
    run: "2026-11-20T140212-3f9c2e1",
    kind: "variant",
    caseId: "C04",
    variant: "oncall",
    repeat: 1,
    status: "graded",
    turns: 3,
    costUsd: 0.41,
    line: "C04 oncall ✓ 3 turns $0.41",
  },
  "daemon.status": { status: stoppedStatus },
};

/** Parses with the schema and insists nothing was dropped, so a misspelt optional field can't slip by. */
function checkExact(schema: z.ZodType, value: unknown, what: string): void {
  const r = schema.safeParse(value);
  if (!r.success) throw new Error(`example ${what} is invalid: ${r.error.message}`);
  if (!isDeepStrictEqual(r.data, value)) throw new Error(`example ${what} has fields the schema drops`);
}

function exampleRequest(method: v1.MethodName, id: string): Record<string, unknown> {
  const request: Record<string, unknown> = {
    type: "request",
    id,
    method,
    params: methodExamples[method].params,
  };
  if (v1.methods[method].mutates) request.idempotencyKey = KEY;
  const parsed = v1.parseClientMessage(request);
  if (!parsed.ok) throw new Error(`example request ${method} is refused: ${parsed.error.message}`);
  if (!isDeepStrictEqual(parsed.message, request))
    throw new Error(`example request ${method} changed in parsing`);
  return request;
}

function checkServer(message: unknown, what: string): void {
  const parsed = v1.parseServerMessage(message);
  if (parsed.kind === "ignored") throw new Error(`example ${what} is ignored by clients: ${parsed.why}`);
  const schemas = {
    welcome: v1.Welcome,
    response: (message as { ok?: unknown }).ok === true ? v1.ResponseOk : v1.ResponseErr,
    error: v1.ConnectionError,
    event: v1.EventEnvelope,
    live: v1.EventEnvelope,
  };
  checkExact(schemas[parsed.kind], message, what);
}

function eventMessage<E extends v1.EventName>(seq: number, at: string, event: E): Record<string, unknown> {
  const data = eventExamples[event];
  checkExact(v1.events[event], data, `event ${event}`);
  const message = v1.isLive(event)
    ? { type: "event", live: true, at, event, data }
    : { type: "event", seq, at, event, data };
  checkServer(message, `event ${event}`);
  return message;
}

/** A scratch registry for driving the real connection handler and event hub. */
function scratchRegistry<T>(fn: (db: Db) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "fushi-gen-"));
  const db = openRegistry(join(dir, "registry", "gen.sqlite"));
  try {
    return fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Drives the real connection handler and event hub through a short session: events, a drop, a replay. */
async function sampleConversation(): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "fushi-gen-"));
  const db = openRegistry(join(dir, "registry", "gen.sqlite"));
  try {
    db.prepare(
      "INSERT INTO episodes (episode_id, chat_id, created_at, last_activity_at) VALUES (?, ?, ?, ?)",
    ).run(session.episodeId, session.chatId, AT, AT);
    db.prepare(
      "INSERT INTO sessions (session_id, chat_id, episode_id, profile, created_at, last_activity_at) VALUES (?, ?, ?, 'group', ?, ?)",
    ).run(session.sessionId, session.chatId, session.episodeId, AT, AT);
    const hub = new EventHub(db, { now: () => new Date(LATER) });
    const started = { ...session, status: "active" as const, turn: "thinking" as const, updatedAt: LATER };
    let starts = 0;
    const handlers: Handlers = {
      "sessions.start": async (_p, ctx) =>
        ctx.commit((emit) => {
          starts++;
          emit("session.updated", { session: started });
          return { session: started };
        }),
    };
    const store = new IdempotencyStore(new RegistryIdempotency(db), () => Date.parse(LATER));
    const lines: string[] = [];
    const connect = () => {
      const conn = new Connection({
        serverVersion: "0.1.0",
        handlers,
        idempotency: store,
        hub,
        helloTimeoutMs: 0,
        write: (line) => {
          const message = JSON.parse(line);
          checkServer(message, "server message in the sample conversation");
          lines.push(`← ${line.trimEnd()}`);
          return true;
        },
        close: () => {},
      });
      const send = async (message: Record<string, unknown>) => {
        if (!v1.parseClientMessage(message).ok)
          throw new Error(`sample message refused: ${JSON.stringify(message)}`);
        const line = encodeLine(message);
        lines.push(`→ ${line.trimEnd()}`);
        await conn.receive(line);
      };
      return { conn, send };
    };
    const hello = { type: "hello", client: "fushi", clientVersion: "0.1.0", protocolVersions: [1] };
    const topics = ["sessions", `session:${session.sessionId}`];
    const start = {
      type: "request",
      id: "2",
      method: "sessions.start",
      params: { sessionId: session.sessionId },
      idempotencyKey: KEY,
    };

    let c = connect();
    lines.push("# Connect and say hello.");
    await c.send(hello);
    lines.push("# Follow a session: the response comes first, then live events.");
    await c.send({ type: "request", id: "1", method: "events.subscribe", params: { topics } });
    lines.push("# Start it again after a stop: the request changes state, so it carries an idempotencyKey.");
    lines.push(
      "# The change and its session.updated event commit together; the event goes out, then the response.",
    );
    await c.send(start);
    lines.push(
      "# It answers the message that waited while it was stopped: live deltas (no seq), then the durable message.",
    );
    hub.live("session.delta", {
      sessionId: session.sessionId,
      entryId: "e-53",
      offset: 0,
      text: "Rolled back.",
    });
    hub.publish("session.message", {
      sessionId: session.sessionId,
      entry: { entryId: "e-53", at: LATER, role: "assistant", text: "Rolled back." },
    });
    lines.push(
      "# The connection drops. Say the client had seen seq 1 but not the start's response: it reconnects,",
    );
    lines.push("# resubscribes after seq 1, and retries the start with the same key.");
    c.conn.dispose();
    c = connect();
    await c.send(hello);
    await c.send({ type: "request", id: "1", method: "events.subscribe", params: { topics, sinceSeq: 1 } });
    lines.push("# The replay holds the durable message only; deltas are never replayed.");
    await c.send(start);
    lines.push("# The retry got the first result; the start ran once.");
    if (starts !== 1) throw new Error("the sample retry ran the start twice");
    return lines;
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Real error messages from the server code, for the Messages section. */
async function errorExamples(): Promise<{ response: unknown; connection: unknown }> {
  const bad = v1.parseClientMessage({
    type: "request",
    id: "7",
    method: "sessions.show",
    params: { sessionId: "s-7f3a", verbose: true },
  });
  if (bad.ok || bad.id === undefined) throw new Error("the bad-params example was accepted");
  const response = { type: "response", id: bad.id, ok: false, error: bad.error };
  checkServer(response, "error response");
  let connection: unknown;
  await scratchRegistry(async (db) => {
    const conn = new Connection({
      serverVersion: "0.1.0",
      handlers: {},
      idempotency: new IdempotencyStore(),
      hub: new EventHub(db),
      helloTimeoutMs: 0,
      write: (line) => {
        connection = JSON.parse(line);
        return true;
      },
      close: () => {},
    });
    await conn.receive(
      encodeLine({ type: "hello", client: "fushi", clientVersion: "9.0.0", protocolVersions: [2] }),
    );
  });
  checkServer(connection, "connection error");
  return { response, connection };
}

/** JSON with two-space indents, arrays of plain values kept on one line. */
function pretty(v: unknown, indent = ""): string {
  const inner = `${indent}  `;
  if (Array.isArray(v)) {
    if (v.every((x) => x === null || typeof x !== "object"))
      return `[${v.map((x) => JSON.stringify(x)).join(", ")}]`;
    return `[\n${v.map((x) => inner + pretty(x, inner)).join(",\n")}\n${indent}]`;
  }
  if (v !== null && typeof v === "object") {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined);
    if (entries.length === 0) return "{}";
    return `{\n${entries.map(([k, x]) => `${inner}${JSON.stringify(k)}: ${pretty(x, inner)}`).join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(v);
}

// ---- Markdown ----

const code = (s: string) => (s.includes("`") ? `\`\` ${s} \`\`` : `\`${s}\``);
const json = (v: unknown) => JSON.stringify(v);
const cell = (s: string) => s.replaceAll("|", "\\|").replaceAll("\n", " ");
const anchor = (kind: string, name: string) => `${kind}-${name.toLowerCase().replaceAll(".", "-")}`;
const typeLink = (name: string) => `[${name}](#${anchor("type", name)})`;
const table = (head: string[], rows: string[][]) => [
  `| ${head.join(" | ")} |`,
  `|${head.map(() => "---").join("|")}|`,
  ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`),
];
const FENCE = "```";
const block = (lang: string, body: string) => [`${FENCE}${lang}`, body, FENCE];

function typeOf(n: Node): string {
  if (n.$ref) return typeLink(n.$ref.slice(DEFS.length));
  if (n.const !== undefined) return code(json(n.const));
  if (n.enum) return n.enum.map((v) => code(json(v))).join(" | ");
  switch (n.type) {
    case "string":
    case "integer":
    case "number":
    case "boolean":
      return code(n.type);
    case "array":
      if (!n.items) throw new Error("array without items");
      return `array of ${typeOf(n.items)}`;
    case "object":
      if (n.properties) return code("object");
      if (n.propertyNames) {
        const values =
          typeof n.additionalProperties === "object" ? typeOf(n.additionalProperties) : code("any");
        return `map of ${typeOf(n.propertyNames)} to ${values}`;
      }
      break;
    case undefined:
      if (Object.keys(n).every((k) => k === "description")) return code("any");
  }
  throw new Error(`no type rendering for ${json(n)}`);
}

const SAFE = Number.MAX_SAFE_INTEGER;
function range(min: number | undefined, max: number | undefined, unit: [string, string] | undefined) {
  const u = (k: number) => (unit ? ` ${k === 1 ? unit[0] : unit[1]}` : "");
  if (min !== undefined && max !== undefined)
    return min === max ? `exactly ${min}${u(min)}` : `${min}–${max}${u(max)}`;
  if (min !== undefined) return `at least ${min}${u(min)}`;
  if (max !== undefined) return `at most ${max}${u(max)}`;
  return undefined;
}

function constraints(n: Node): string {
  const out: (string | undefined)[] = [];
  if (n.type === "string") {
    out.push(range(n.minLength, n.maxLength, ["char", "chars"]));
    if (n.format) out.push(`format ${code(n.format)}`);
    else if (n.pattern) out.push(`matches ${code(n.pattern)}`);
  }
  if (n.type === "integer" || n.type === "number") {
    out.push(
      range(
        n.minimum === -SAFE ? undefined : n.minimum,
        n.maximum === SAFE ? undefined : n.maximum,
        undefined,
      ),
    );
  }
  if (n.type === "array" && n.items) {
    out.push(range(n.minItems, n.maxItems, ["item", "items"]));
    if (!n.items.$ref) {
      const each = constraints(n.items);
      if (each) out.push(`each ${each}`);
    }
  }
  if (n.default !== undefined) out.push(`default ${code(json(n.default))}`);
  return out.filter((s) => s !== undefined).join("; ");
}

function fieldRows(n: Node, prefix = ""): string[][] {
  const rows: string[][] = [];
  const required = new Set(n.required ?? []);
  for (const [name, prop] of Object.entries(n.properties ?? {})) {
    if (!prop.description) throw new Error(`field ${prefix}${name} has no description: add .describe(...)`);
    const field = `${prefix}${name}`;
    rows.push([
      code(field),
      typeOf(prop),
      required.has(name) ? "yes" : "no",
      constraints(prop),
      prop.description,
    ]);
    if (prop.type === "object" && prop.properties) rows.push(...fieldRows(prop, `${field}.`));
    if (prop.type === "array" && prop.items?.type === "object" && prop.items.properties)
      rows.push(...fieldRows(prop.items, `${field}[].`));
  }
  return rows;
}

const fields = (n: Node) =>
  Object.keys(n.properties ?? {}).length === 0
    ? ["No fields: send `{}`."]
    : table(["Field", "Type", "Required", "Constraints", "Description"], fieldRows(n));

const KIB = MAX_MESSAGE_BYTES / 1024;
const MIB = KIB / 1024;
const retentionHours = v1.IDEMPOTENCY_RETENTION_MS / 3_600_000;
const n0 = (n: number) => n.toLocaleString("en-US");
const mode = (m: number) => `0${m.toString(8)}`;

/** Rules the schemas alone don't show; settled with the owner (docs/m0/walkthroughs/console.md §3). */
const RULES: [string, string][] = [
  [
    "`sinceSeq`",
    "Exclusive: the replay starts after it. Older than the retained events, or ahead of `headSeq` (a restored or reset registry), gives `conflict` with `reason: since_seq_out_of_range`, `oldestSeq` and `headSeq`; the client subscribes without it and reloads with `sessions.show`. Accepted only on a connection's first `events.subscribe`.",
  ],
  [
    "Subscriptions",
    `\`events.subscribe\` adds topics and returns the connection's full set; \`events.unsubscribe\` removes the given topics, or all without \`topics\`, and returns what remains. At most ${v1.MAX_TOPICS} topics; \`session:<id>\` for an unknown session is \`not_found\`. An event on several subscribed topics is sent once.`,
  ],
  [
    "`sessions.show`",
    `\`transcriptLimit\` default ${v1.TRANSCRIPT_LIMIT.default}, max ${v1.TRANSCRIPT_LIMIT.max}: the most recent entries, oldest first; \`transcriptOmitted\` counts the older ones. Entry text is at most 16 KiB (\`truncated\`); if the response would still pass ${MIB} MiB, more of the oldest are dropped and counted.`,
  ],
  [
    "Lists",
    `List methods take \`limit\` and \`cursor\` and return \`nextCursor\` while more remain; the cursor is opaque and only valid for the method that returned it. Defaults: ${Object.entries(
      v1.LIST_LIMITS,
    )
      .map(([k, l]) => `\`${k}\` ${l.default} (max ${l.max})`)
      .join(", ")}. A page is also cut short so the response stays under ${MIB} MiB.`,
  ],
  [
    "Errors",
    "`not_found` for an unknown or deleted id; `forbidden` is returned by no M0 method (the console is an owner channel); `conflict` always carries `details.reason`. Changing something to the state it already has (pausing a paused job, stopping a stopped session, `daemon.stop` while stopped) succeeds and changes nothing.",
  ],
  [
    "Session `status` and `turn`",
    "`active`: a turn is running or the last activity is under 30 minutes old; `idle`: no turn and 30 minutes without activity; `stopped`: stopped by the owner (`sessions.stop`, the kill switch for one session) until `sessions.start`; `closed`: ended. `turn` says what the turn is doing: `thinking`, `waiting_approval`, `finished`, or `idle` (none yet, or cut off).",
  ],
  [
    "Job schedule",
    "`schedule` is a 5-field cron expression for a `timed` job (runs at least 15 minutes apart) and, for a `followup`, the RFC 3339 time it fires (a condition follow-up: when it gives up), read in `timeZone` (IANA); `endsAt` ends a timed job. A job runs at most once per slot; a slot due while FUSHI is stopped is skipped (`job.ran` `reason: stopped`) and never caught up; after sleep or downtime only the newest missed slot runs, if under 6 hours late (`missed` otherwise). Jobs are created only by the owner's tap on a `job` approval (`approvals.decide` on the console).",
  ],
  [
    "When events fire",
    "`session.updated`: created, status, `turn`, label, topic or outside-content mark changed; not per message (`session.message`) or for activity alone. `daemon.status`: at start, at stop and start, and when the state or an adapter changes; never for counts, which `daemon.status` (the method) reads.",
  ],
  [
    "Idempotency",
    `Keys are kept ${retentionHours} hours in the registry with a keyed hash of method and params (the hash key is generated once and kept in the registry, so a retry after a restart matches) and the outcome, stored in the same transaction as the change where the method writes the registry. Retryable failures (\`unavailable\`, \`internal\`) are never stored, so a retry runs again. A repeat while the first is still running waits for its outcome.`,
  ],
  [
    "Connections",
    `\`hello\` within ${v1.HELLO_TIMEOUT_MS / 1000} s, or \`bad_request\` and the connection closes. At most ${v1.MAX_CONNECTIONS} connections; one more gets \`unavailable\` and is closed. No idle timeout after \`hello\`.`,
  ],
  [
    "Daemon state",
    "`limited` only while an adapter lacks its secrets; `adapter_disconnected` when its secrets are set but it failed or dropped; `stopped` (the kill switch, independent of both) wins over them. `secrets.set` returns once the secret is stored; the adapter's start is reported by `daemon.status` events.",
  ],
  [
    "Kill switch",
    "A full stop, not a mute: `daemon.stop` interrupts turns, kills tools, drops waiting replies and cancels pending approvals in one transaction with the stop flag; messages arriving while stopped are queued as `arrived_while_stopped`. `sessions.stop` is the same full stop for one session: its messages wait as `session_stopped` until `sessions.start`. `daemon.start` resumes nothing that was interrupted and numbers those messages into one list; the owner picks which to handle in the owner's DM, and a list left unanswered for 24 hours is skipped. Messages sent while `fushid` was down are found by the history read at start and queued as `arrived_while_down` in the same list (alerts numbered first); while stopped they wait for `daemon.start` like the rest.",
  ],
];

function eventTopicsDoc(name: v1.EventName): string {
  const topics = v1.eventTopics(name, {
    ...eventExamples[name],
  });
  return topics.map((t) => code(t.startsWith("session:") ? "session:<sessionId>" : t)).join(", ");
}

const COMMON_ERRORS: [v1.ErrorCode, string][] = [
  [
    "bad_request",
    "The request is malformed, its params fail the schema, or its `idempotencyKey` is missing or unexpected.",
  ],
  ["unavailable", "The server has no handler for the method yet."],
  ["internal", "The handler failed unexpectedly."],
  ["too_large", `The response would exceed ${MIB} MiB; this error replaces it.`],
];

async function buildMarkdown(m: Model): Promise<string> {
  const out: string[] = [];
  const push = (...lines: (string | string[])[]) => {
    for (const l of lines) out.push(...(Array.isArray(l) ? l : [l]), "");
  };
  const env = m.envelopes;
  const errs = await errorExamples();
  const conversation = await sampleConversation();

  push(
    `# Console protocol v${v1.PROTOCOL_VERSION}`,
    "<!-- Generated from protocol/v1.ts by `pnpm gen:protocol`. Do not edit by hand. -->",
    "The protocol between `fushid` and its owner clients: the `fushi` command in M0, the desktop app from M1. Clients are thin: every check stays in `fushid`. The schemas in [`protocol/v1.ts`](../../protocol/v1.ts) are the source of truth; this page and [`protocol/v1.schema.json`](../../protocol/v1.schema.json) (JSON Schema 2020-12) are generated from them. Design: [§16 Console protocol](../design/design.md#console-protocol-m0).",
    [
      "- [Overview](#overview)",
      "- [Messages](#messages)",
      "- [Methods](#methods)",
      "- [Events](#events)",
      "- [Types](#types)",
      "- [Sample conversation](#sample-conversation)",
      "- [Rules](#rules)",
    ],
  );

  push(
    "## Overview",
    "### Transport",
    table(
      ["Part", "Rule"],
      [
        [
          "Socket",
          `A unix domain socket at ${code(v1.SOCKET_PATH)}. Its folder is mode ${mode(v1.SOCKET_DIR_MODE)} and the socket ${mode(v1.SOCKET_MODE)}. Node has no peer-credential API, so the folder's permissions are the owner check: fushid refuses to start when the folder is looser, a symlink or another user's, and replaces a stale socket left by a crash. Every session's sandbox denies the folder.`,
        ],
        [
          "Framing",
          `Newline-delimited JSON: one UTF-8 JSON object per line, at most ${n0(MAX_MESSAGE_BYTES)} bytes (${MIB} MiB) per message, the newline not counted. A trailing \`\\r\` is dropped and blank lines are skipped.`,
        ],
        [
          "Bad lines",
          "A longer line gets a `too_large` connection error and is skipped up to its newline; a line that isn't JSON gets a `bad_request` connection error. The connection stays open. A response that would be too long is replaced by a `too_large` error response.",
        ],
      ],
    ),
    "### Handshake",
    [
      `1. The client sends [\`hello\`](#hello) with the protocol versions it speaks. Unknown fields in \`hello\` are ignored, so a newer client may add some.`,
      `2. The server answers [\`welcome\`](#welcome) with the highest version both speak (this server: ${v1.SUPPORTED_VERSIONS.join(", ")}) and the methods and events it offers, or a \`version_unsupported\` [connection error](#error) with \`details.supported\` and closes the connection.`,
      `3. Anything else before a valid \`hello\`, or no \`hello\` within ${v1.HELLO_TIMEOUT_MS / 1000} s, gets a \`bad_request\` connection error, and the connection closes. A second \`hello\` gets \`bad_request\`.`,
      `4. At most ${v1.MAX_CONNECTIONS} connections are open at once; one more gets an \`unavailable\` connection error and is closed.`,
    ],
    "### Requests and responses",
    [
      "- A [request](#request) names one method and carries an `id` unique on its connection; the [response](#response-ok) echoes the `id`. A reused `id` gets a `bad_request` response.",
      "- A request that fails the checks gets an error response when it has a string `id`, otherwise a connection error.",
      "- Params are strict: an unknown param, or an unknown envelope field, is a `bad_request`. A method without params takes `{}` or no `params` at all.",
      `- Every result is checked against the method's result schema before it is sent; a handler that returns something else produces \`internal\`.`,
    ],
    "### Versioning",
    [
      `- This is version ${v1.PROTOCOL_VERSION}. Within a major version, changes are additive only: new methods, new events, new optional params, new result and event fields.`,
      "- A new value in an existing enum counts as a breaking change.",
      "- The server is strict on requests and rejects unknown methods, params and envelope fields.",
      "- Clients are lenient: they ignore unknown fields in responses and events, and skip unknown events and message types. `welcome` lists what the server offers.",
    ],
    "### Idempotency",
    [
      `- A method that changes state needs an \`idempotencyKey\` (8–200 chars); a read-only method refuses one. Each method's section says which it is.`,
      "- A repeat of a key with the same method and params returns the first outcome, result or error, without running the method again, on any connection and after a daemon restart. That makes a retry after a dropped connection safe.",
      "- Only final outcomes are kept: after `unavailable` or `internal` the key is free and a retry runs again. A repeat while the first request is still running waits for it.",
      "- The same key with a different method or params gets `conflict` (`reason: idempotency_key_reused`).",
      `- Keys are kept for ${retentionHours} hours in the registry. The server keeps a keyed hash of the method and params, never the params themselves.`,
    ],
    "### Events",
    [
      "- After [`events.subscribe`](#method-events-subscribe), the server sends an [`event`](#event) message for each event on a subscribed [topic](#type-topic), once even when several topics match.",
      "- Durable events carry `seq`, which rises monotonically per daemon and survives restarts. They are written in the same registry transaction as the change they report, then sent.",
      "- Live events (`session.delta`) carry `live: true` and no `seq`; they are never stored or replayed and never move the resume point.",
      `- The resume point is the highest \`seq\` received, or the subscribe result's \`headSeq\` if higher. \`events.subscribe\` with \`sinceSeq\` replays retained durable events after it (the last ${n0(v1.EVENT_RETENTION)}), or returns \`conflict\` with \`oldestSeq\` and \`headSeq\`.`,
      "- Order per connection: a subscribe's response, then its replay, then live events.",
      `- A slow client: at most ${n0(v1.MAX_QUEUED_EVENTS)} events or ${v1.MAX_QUEUED_BYTES / 1024 / 1024} MiB wait per connection. Past half, waiting deltas are dropped first; at the cap the server sends an \`unavailable\` connection error with \`details.lastSeq\` and closes, and the client resubscribes with \`sinceSeq\`.`,
      `- Deltas are coalesced: sent at most ${v1.DELTA_INTERVAL_MS} ms after the text was written or at a sentence end, at most ${n0(v1.DELTA_MAX_CHARS)} characters each, and only to connections following the session. After a reconnect, the client replays with \`sinceSeq\` and calls \`sessions.show\` for \`inProgress\`.`,
      "- Clients skip events they don't know.",
    ],
    "### Status",
    "Built (T2): the schemas, the NDJSON codec, the connection handler, the socket, fan-out and replay, registry-backed idempotency, the delta coalescer, and the handlers for `daemon.status`, `daemon.stop`, `daemon.start`, `inbound.list` and `secrets.set`. The other methods call ports their own tasks provide (sessions and memory T7, approvals T10, jobs and logins T13, `chats.list` T15); until a port is wired its methods answer `unavailable`. Added in v1 for the `fushi` command (T15), all optional: `chatName` on sessions, approvals and `daemon.start`'s `arrived`, `warm` on sessions, `turns`, `goal`, `lastReply` and `waitingOn` on `sessions.show`, and `chats.list`; for packs (T14), `packs` and `packsRefused` on `daemon.status`.",
  );

  push(
    "## Messages",
    "Every line is one JSON object with a `type`.",
    table(
      ["`type`", "Direction", "Message"],
      [
        ["`hello`", "client → server", "[Hello](#hello)"],
        ["`request`", "client → server", "[Request](#request)"],
        ["`welcome`", "server → client", "[Welcome](#welcome)"],
        [
          "`response`",
          "server → client",
          "[Response, ok](#response-ok) or [Response, error](#response-error)",
        ],
        ["`error`", "server → client", "[Connection error](#error)"],
        ["`event`", "server → client", "[Event](#event)"],
      ],
    ),
  );
  const message = (title: string, id: string, n: Node, example?: unknown) => {
    push(`### <a id="${id}"></a>${title}`, n.description ?? "", fields(n));
    if (example !== undefined) push(block("json", pretty(example)));
  };
  message("Hello", "hello", env.hello);
  message("Request", "request", env.request);
  message("Welcome", "welcome", env.welcome);
  message("Response, ok", "response-ok", env.responseOk);
  message("Response, error", "response-error", env.responseErr, errs.response);
  message("Connection error", "error", env.connectionError, errs.connection);
  message("Event", "event", env.event);

  const pe = m.named.get("ProtocolError");
  if (!pe) throw new Error("ProtocolError is not a named type");
  push(`### <a id="${anchor("type", "ProtocolError")}"></a>Error object`, pe.description ?? "", fields(pe));
  push(
    "#### Error codes",
    table(
      ["Code", "Meaning", "Retryable"],
      v1.ERROR_CODES.map((c) => [code(c), v1.ERROR_MEANINGS[c], v1.isRetryable(c) ? "yes" : "no"]),
    ),
    "The server sets `retryable` from the code as in this table; clients act on the flag in the message.",
    `#### <a id="errors-any-request"></a>Errors any request can get`,
    table(
      ["Code", "When"],
      COMMON_ERRORS.map(([c, when]) => [code(c), when]),
    ),
  );

  push(
    "## Methods",
    table(
      ["Method", "Summary", "Changes state"],
      m.methods.map((x) => [
        `[${code(x.name)}](#${anchor("method", x.name)})`,
        x.spec.summary,
        x.spec.mutates ? "yes" : "no",
      ]),
    ),
  );
  for (const x of m.methods) {
    const spec = x.spec;
    push(`### <a id="${anchor("method", x.name)}"></a>\`${x.name}\``, spec.summary);
    const facts = [
      spec.mutates
        ? "- **Changes state:** yes. The request needs an `idempotencyKey`."
        : "- **Changes state:** no. Send no `idempotencyKey`.",
    ];
    for (const key of spec.redact ?? [])
      facts.push(`- **Redacted:** \`${key}\` is never echoed, logged or stored with the idempotency key.`);
    push(facts);
    push(
      "**Params**",
      Object.keys(x.params.properties ?? {}).length === 0
        ? "None: send `{}` or omit `params`."
        : fields(x.params),
    );
    push("**Result**", x.result.$ref ? `A ${typeOf(x.result)}.` : fields(x.result));
    const own: [string, string][] = Object.entries(spec.errors ?? {});
    if (spec.mutates) {
      const reuse =
        "The `idempotencyKey` was already used for a different request (`reason: idempotency_key_reused`).";
      const i = own.findIndex(([c]) => c === "conflict");
      if (i === -1) own.unshift(["conflict", reuse]);
      else own[i] = ["conflict", `${reuse} ${(own[i] as [string, string])[1]}`];
    }
    push(
      "**Errors**",
      own.length === 0
        ? "Only [those any request can get](#errors-any-request)."
        : [
            `Besides [those any request can get](#errors-any-request):`,
            "",
            ...table(
              ["Code", "When"],
              own.map(([c, w]) => [code(c), w]),
            ),
          ],
    );
    const request = exampleRequest(x.name, "1");
    const result = methodExamples[x.name].result;
    checkExact(v1.methods[x.name].result, result, `${x.name} result`);
    const response = { type: "response", id: "1", ok: true, result };
    checkServer(response, `${x.name} response`);
    push("**Example**", block("json", pretty(request)), block("json", pretty(response)));
  }

  push(
    "## Events",
    table(
      ["Event", "Sent when"],
      m.events.map((e) => [`[${code(e.name)}](#${anchor("event", e.name)})`, e.data.description ?? ""]),
    ),
  );
  for (const e of m.events) {
    push(
      `### <a id="${anchor("event", e.name)}"></a>\`${e.name}\``,
      e.data.description ?? "",
      "**Data**",
      fields(e.data),
    );
    push(
      v1.isLive(e.name)
        ? "**Durable:** no. Live only: never stored or replayed, no `seq`."
        : "**Durable:** yes. Stored with a `seq` and replayable with `sinceSeq`.",
      `**Topics:** ${eventTopicsDoc(e.name)}.`,
    );
    push("**Example**", block("json", pretty(eventMessage(42, LATER, e.name))));
  }

  push(
    "## Types",
    "Shared types, referenced from the tables above. Every timestamp is a [Timestamp](#type-timestamp).",
  );
  for (const name of [...m.named.keys()].toSorted()) {
    if (name === "ProtocolError") continue;
    const n = m.named.get(name) as Node;
    const body: string[] = [];
    if (n.type === "object") body.push(...fields(n));
    else if (n.enum) body.push(`One of ${n.enum.map((v) => code(json(v))).join(", ")}.`);
    else body.push(`${typeOf(n)}${constraints(n) ? `; ${constraints(n)}` : ""}.`);
    push(`### <a id="${anchor("type", name)}"></a>${name}`, n.description ?? "", body);
  }

  push(
    "## Sample conversation",
    "`→` client to server, `←` server to client, one message per line as on the wire; `#` lines are notes.",
    block("text", conversation.join("\n")),
  );

  push(
    "## Rules",
    "Behaviour the schemas alone don't show. Nothing in v1 is left unspecified.",
    table(["Point", "Rule"], RULES),
  );

  return `${out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()}\n`;
}

/** Builds both files in memory. */
export async function generate(): Promise<Outputs> {
  const model = buildModel();
  return { markdown: await buildMarkdown(model), schema: buildSchema(model) };
}

if (import.meta.main) {
  const outputs = await generate();
  for (const key of Object.keys(OUTPUTS) as (keyof typeof OUTPUTS)[]) {
    const path = join(ROOT, OUTPUTS[key]);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, outputs[key]);
    console.log(`wrote ${OUTPUTS[key]}`);
  }
}
