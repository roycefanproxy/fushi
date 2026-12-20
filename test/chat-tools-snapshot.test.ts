// fushid's chat tools as every profile is served them (src/core/sessions/tools.ts), pinned against a snapshot
// made from main before the tools moved to one definition each (test/fixtures/chat-tools-main.json):
// - each case's tool list in its order, each tool's name, description and input JSON schema, and the
//   server's `names`, code tools, risky tools and manifest-tool rules, for every profile with every
//   implementation wired, in a job run, bare (only what every session has), and with only the core topic
//   tools; a pack's manifest tools ride along;
// - every tool's answers, with stub implementations answering each way they can (success, the other success,
//   empty, refused with candidates, refused bare, throwing): the answer, the calls the tool made (with their
//   arguments, and whether they were called on the options, on the topic tools or unbound), and what reached
//   `toolFailed`.
// Entries are keyed by the tool's name (with the first case that serves it, for a tool whose definition
// differs between cases), never by a hash of its text, so a description edit is a one-entry diff.
// A deliberate change to a tool rewrites the snapshot with `UPDATE_TOOL_SNAPSHOT=1` and is reviewed as one;
// never regenerate it to make a refactor pass.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { parseToolsYaml, type ToolSpec } from "../src/core/manifests/schema.ts";
import { PROFILE_IDS, type SessionProfile } from "../src/core/sessions/profile-registry.ts";
import { buildFushiServer, type FushiToolsOptions } from "../src/core/sessions/tools.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/chat-tools-main.json", import.meta.url));
const UPDATE = process.env.UPDATE_TOOL_SNAPSHOT === "1";

/** A pack's manifest tools: one plain, one risky code tool, and one named like a fushid tool (never served). */
const MANIFEST = parseToolsYaml(`tools:
  - name: acme_stats
    description: Error rate for one service.
    args:
      service: { type: pattern, regex: '[a-z0-9-]+', maxLen: 60, description: The service. }
      window: { type: enum, values: [1h, 1d], optional: true }
      limit: { type: int, min: 1, max: 50, optional: true, default: 10 }
    command: [metrics-cli, query, '--service={service}', '--window={window}', '--limit={limit}']
    hosts: [metrics.example.internal]
    timeoutMs: 15000
    cap: { bytes: 65536, lines: 300 }
    dataClass: aggregate
    profiles: [owner, group, coding]
  - name: acme_code
    description: Read one file of a repo.
    args:
      path: { type: string, maxLen: 200, description: The file. }
    command: [code-cli, read, '{path}']
    hosts: [code.example.internal]
    timeoutMs: 15000
    cap: { bytes: 65536, lines: 300 }
    dataClass: code
    risky: true
    profiles: [owner, coding]
  - name: reply
    description: A pack tool named like fushid's own.
    command: [echo, hi]
    timeoutMs: 1000
    cap: { bytes: 100, lines: 5 }
    dataClass: aggregate
    profiles: [owner, group, coding]
`).tools as ToolSpec[];

type Mode = "ok" | "alt" | "empty" | "refused" | "bare" | "throws";
const MODES: readonly Mode[] = ["ok", "alt", "empty", "refused", "bare", "throws"];

const FACT = { title: "A fact", type: "other", factId: "f1", text: "The fact's text." };
const LONG = { title: "Long", type: "style", factId: "f2", text: `${"long ".repeat(20)}end` };

/** What every implementation answers in a mode: one object with every field any of them reads. */
const ANSWERS: Record<Exclude<Mode, "throws">, Record<string, unknown>> = {
  ok: {
    ok: true,
    text: "T",
    note: "N",
    written: true,
    type: "other",
    factId: "f1",
    entries: 3,
    approvalId: "a1",
    changeId: "c2",
    undid: "c1",
    lines: ["l1", "l2"],
    diff: "D",
    fact: FACT,
    proposed: true,
    proposalId: "p1",
    facts: [FACT],
    mediaType: "image/png",
    data: "QQ==",
    isError: false,
    outcome: "ok",
    dataClass: "aggregate",
  },
  alt: {
    ok: true,
    text: "T2",
    note: "N2",
    written: false,
    approvalId: "a2",
    type: "style",
    factId: "f2",
    changeId: "s6",
    undid: "s5",
    lines: ["only"],
    diff: "D2",
    fact: LONG,
    proposed: false,
    facts: [FACT, LONG],
    mediaType: "image/jpeg",
    data: "Qg==",
    isError: true,
    outcome: "timedOut",
    hint: "H",
    dataClass: "code",
  },
  empty: {
    ok: true,
    text: "",
    written: true,
    type: "other",
    factId: "f3",
    lines: [],
    diff: "",
    proposed: false,
    facts: [],
    isError: false,
    outcome: "ok",
    dataClass: "user-level",
  },
  refused: { ok: false, reason: "R", candidates: ["Pat (a)", "Pat (b)"], outcome: "refused", hint: "H" },
  bare: { ok: false, reason: "R2", outcome: "failed" },
};

/** Implementations that answer something other than the shared object. */
const OWN_ANSWERS: Record<string, (mode: Exclude<Mode, "throws">) => unknown> = {
  recall: (m) => ({ ok: [FACT], alt: [FACT, LONG], empty: [], refused: [], bare: [] })[m],
  personInfo: (m) => `people notes (${m})`,
  whoIs: (m) => `who is (${m})`,
  workspaceView: (m) => `workspace (${m})`,
  misrouted: (m) => `misrouted (${m})`,
  groupsList: (m) => `groups (${m})`,
  forget: (m) => (m === "refused" ? { ...ANSWERS.refused, candidates: [FACT, LONG] } : ANSWERS[m]),
};

const OPTIONAL = [
  "post",
  "groupsList",
  "remember",
  "rememberPerson",
  "recall",
  "personInfo",
  "whoIs",
  "knowledgeSearch",
  "knowledgeRead",
  "serviceLookup",
  "forget",
  "undo",
  "tidy",
  "stickerUpdate",
  "stickerUndo",
  "askOwner",
  "brief",
  "draftMr",
  "pushBranch",
  "updateMr",
  "requestSetup",
  "runChecks",
  "commit",
  "repoStatus",
  "chatHistory",
  "viewImage",
  "sendImage",
  "research",
  "jobDraft",
  "followUp",
  "followUpCancel",
  "jobResult",
  "workspaceRequest",
  "workspaceView",
  "workspaceFetch",
  "skillsList",
  "skillsRequest",
  "configRequest",
  "packRequest",
] as const;
const TOPIC_CORE = ["read", "add", "suggestTopic"] as const;
const TOPIC_MORE = ["suggestLink", "list", "link", "unlink", "relate"] as const;

interface Call {
  call: string;
  on: string;
  args: unknown[];
}

interface Wiring {
  profile: SessionProfile;
  jobRun?: boolean;
  /** `all`: every implementation; `core`: every one, but only the core topic tools; `bare`: the required. */
  wired: "all" | "core" | "bare";
  /** Implementations left out of `all`. */
  without?: readonly string[];
  /** Every post goes on the owner's card (the owner's keep, owner decision 2026-12-14). */
  postOnCard?: boolean;
}

/** fushid's tools options with stubs answering in `mode`, logging each call into `calls`. */
function options(w: Wiring, mode: Mode, calls: Call[], failed: string[][]): FushiToolsOptions {
  const o: Record<string, unknown> = {};
  const topics: Record<string, unknown> = {};
  const on = (self: unknown) =>
    self === o ? "options" : self === topics ? "topics" : self === undefined ? "unbound" : "other";
  const stub = (name: string) =>
    function (this: unknown, ...args: unknown[]) {
      // A manifest tool's spec by its name: the spec is the case's own.
      const logged = name === "runManifest" ? [`spec ${(args[0] as ToolSpec).name}`, ...args.slice(1)] : args;
      calls.push({ call: name, on: on(this), args: logged });
      if (mode === "throws") throw new Error(`${name} threw`);
      return OWN_ANSWERS[name]?.(mode) ?? ANSWERS[mode];
    };
  Object.assign(o, {
    profile: w.profile,
    toolFailed: (tool: string, err: unknown) => failed.push([tool, (err as Error).message]),
    reply: stub("reply"),
    sessionNote: stub("sessionNote"),
    misrouted: stub("misrouted"),
    manifest: MANIFEST,
    runManifest: stub("runManifest"),
    ...(w.jobRun ? { jobRun: true } : {}),
    ...(w.postOnCard ? { postOnCard: true } : {}),
  });
  if (w.wired === "bare") return o as unknown as FushiToolsOptions;
  for (const k of OPTIONAL) if (!w.without?.includes(k)) o[k] = stub(k);
  // Read when the server is built, for the manifest tools' rules: never throws.
  o.taintOf = (spec: ToolSpec) => (spec.risky ? { mode: "clean", pack: "acme", hash: "h1" } : undefined);
  o.packOf = () => "acme";
  for (const k of TOPIC_CORE) topics[k] = stub(`topics.${k}`);
  if (w.wired === "all") for (const k of TOPIC_MORE) topics[k] = stub(`topics.${k}`);
  o.topics = topics;
  return o as unknown as FushiToolsOptions;
}

/** A value for every argument any tool takes; a tool is called with its own (`all`) and with none. */
const FULL: Record<string, unknown> = {
  form: "details",
  edit: "last",
  text: "hello",
  title: "Ti",
  sections: [{ title: "s", body: "b" }],
  emoji: "agree",
  on: "m1",
  sticker: "st1",
  group: "g1",
  summary: "S",
  type: "other",
  person: "Pat",
  role: "lead",
  team: "core",
  query: "q",
  name: "svc",
  which: "w",
  change: "c3",
  ref: "img1",
  description: "d",
  draft: false,
  note: "n",
  real_person: true,
  audience: ["Team A"],
  redescribe: false,
  changes: [{ op: "remove", ids: ["f1"], reason: "old" }],
  task: "tk",
  deployedCommit: "abcdef1",
  label: "lb",
  now: "nw",
  before: "m0",
  around: "m2",
  limit: 5,
  messages: ["m1"],
  question: "qq",
  questions: ["q1", "q2"],
  path: "chart.png",
  svg: "<svg/>",
  reason: "why",
  request: "rq",
  why: "wy",
  tool: "acme_stats",
  input: { service: "a" },
  goal: "fix",
  repo: "r1",
  base: "main",
  evidence: ["https://example.com/e"],
  suspectedLocation: "f.ts:1@abc",
  scope: "sc",
  acceptanceTests: "pnpm test",
  topic: "tp1",
  topicId: "t1",
  kind: "fact",
  links: ["https://example.com/l"],
  by: "m1",
  status: "open",
  class: "group_safe",
  target: "t2",
  a: "t1",
  b: "t2",
  relation: "related",
  action: "show",
  command: "brew install jq",
  remote: "https://example.com/r.git",
  defaultBranch: "main",
  tree: "tr",
  purpose: "pu",
  view: "show",
  source: "src",
  skill: "src:sk",
  skills: ["src:sk"],
  planned: [{ entry: "e", place: "p" }],
  file: "config",
  ops: [{ op: "set", path: ["k"], value: 1 }],
  pinned: { base: "b", after: "a" },
  pack: "acme",
  jobId: "j1",
  schedule: "30 9 * * 1-5",
  timeZone: "UTC",
  destination: "dm",
  brief: "br",
  posts: "changed",
  endsAt: "2026-12-31T00:00:00Z",
  budgetMinutes: 5,
  at: "2026-12-13T00:00:00Z",
  condition: { tool: "acme_stats", check: { op: "exists" } },
  id: "fu1",
  state: { n: 1 },
  doc: "index",
  startLine: 1,
  endLine: 2,
  tip: "a".repeat(40),
  service: "api",
  window: "1h",
  message: "fix: retry once",
  paths: ["pay/retry.go"],
  mode: "diff",
  against: "head",
  stat: true,
};

/** Extra argument sets for a tool with a branch the two don't reach. */
const MORE_ARGS: Record<string, Record<string, Record<string, unknown>>> = {
  undo: { sticker: { change: " s5 " }, lastSticker: { change: "sticker" } },
  remember: { fact: { type: "other", title: "Ti", text: "Tx" } },
};

/** A tool whose implementation reads another, optional one, called without it. */
const WITHOUT: ReadonlyArray<[tool: string, missing: string, args: Record<string, unknown>]> = [
  ["remember", "rememberPerson", { person: "Pat" }],
  ["undo", "stickerUndo", { change: "s5" }],
];

const CASES: ReadonlyArray<[string, Wiring]> = PROFILE_IDS.flatMap(
  (profile): Array<[string, Wiring]> => [
    [profile, { profile, wired: "all" }],
    [`${profile} job run`, { profile, jobRun: true, wired: "all" }],
    [`${profile} core topics`, { profile, wired: "core" }],
    [`${profile} bare`, { profile, wired: "bare" }],
    // Owner decision 2026-12-14: under keep, `post_to_group` says every post goes on the owner's card.
    ...(profile === "owner"
      ? [[`${profile} keep`, { profile, wired: "all", postOnCard: true }] as [string, Wiring]]
      : []),
  ],
);

/** JSON with `undefined` spelled out: an argument passed as undefined differs from one left out. */
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (x === undefined ? "<undefined>" : x));

/** A served tool's definition: what the session sees of it. */
const definitionOf = (t: ReturnType<typeof buildFushiServer>["tools"][number]) => ({
  description: t.description,
  inputSchema: z.toJSONSchema(z.object(t.inputSchema), { io: "input", unrepresentable: "any" }),
  alwaysLoad: t.alwaysLoad,
});

/**
 * Each definition's key: the tool's name, or, for a tool served with different definitions in different
 * cases (`reply` per profile, say), its name and the first case that serves each one. No hash of the text: a
 * description edit changes that entry's value, never a key.
 */
function definitionKeys(): (name: string, def: unknown) => string {
  const variants = new Map<string, Array<{ json: string; label: string }>>();
  for (const [label, wiring] of CASES)
    for (const t of buildFushiServer(options(wiring, "ok", [], [])).tools) {
      const json = JSON.stringify(definitionOf(t));
      const seen = variants.get(t.name) ?? [];
      if (!seen.some((v) => v.json === json)) seen.push({ json, label });
      variants.set(t.name, seen);
    }
  return (name, def) => {
    const seen = variants.get(name) ?? [];
    if (seen.length <= 1) return name;
    const json = JSON.stringify(def);
    return `${name} (${seen.find((v) => v.json === json)?.label ?? "?"})`;
  };
}

async function snapshot(): Promise<string> {
  const definitions: Record<string, unknown> = {};
  const cases: Record<string, unknown> = {};
  const answers: string[] = [];
  const seen = new Set<string>();
  const keyOf = definitionKeys();
  for (const [label, wiring] of CASES) {
    const server = buildFushiServer(options(wiring, "ok", [], []));
    const keys = server.tools.map((t) => {
      const def = definitionOf(t);
      const key = keyOf(t.name, def);
      definitions[key] ??= def;
      return key;
    });
    cases[label] = {
      tools: keys,
      names: server.names,
      codeTools: server.codeTools,
      riskyTools: [...server.riskyTools],
      riskySpecs: [...server.riskySpecs.keys()],
      manifestTools: Object.fromEntries(server.manifestTools),
    };
    // Each definition's answers once, from the first case that serves it.
    const fresh = server.tools.flatMap((t, i) => {
      const key = keys[i] ?? "";
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ key, name: t.name, args: Object.keys(t.inputSchema) }];
    });
    for (const { key, name, args } of fresh) {
      const own = Object.fromEntries(args.filter((a) => a in FULL).map((a) => [a, FULL[a]]));
      const sets: Record<string, Record<string, unknown>> = { none: {}, all: own, ...MORE_ARGS[name] };
      for (const mode of MODES) {
        for (const [set, input] of Object.entries(sets)) {
          const calls: Call[] = [];
          const failed: string[][] = [];
          // A fresh server per call: a tool's implementations are picked when it is built.
          const tool = buildFushiServer(options(wiring, mode, calls, failed)).tools.find(
            (t) => t.name === name,
          );
          assert.ok(tool, `${label}: ${name} served in ${mode}`);
          calls.length = 0;
          const result = await tool.handler(structuredClone(input), {});
          answers.push(`    ${JSON.stringify(`${key} ${mode} ${set}`)}: ${json({ calls, failed, result })}`);
        }
      }
    }
  }
  for (const [name, missing, input] of WITHOUT) {
    const calls: Call[] = [];
    const failed: string[][] = [];
    const wiring: Wiring = { profile: "owner", wired: "all", without: [missing] };
    const tool = buildFushiServer(options(wiring, "ok", calls, failed)).tools.find((t) => t.name === name);
    assert.ok(tool, `${name} served without ${missing}`);
    const result = await tool.handler(structuredClone(input), {});
    answers.push(`    ${JSON.stringify(`${name} without ${missing}`)}: ${json({ calls, failed, result })}`);
  }
  const head = JSON.stringify({ cases, definitions }, null, 2);
  return `${head.slice(0, -2)},\n  "answers": {\n${answers.join(",\n")}\n  }\n}\n`;
}

describe("fushid's chat tools, against the snapshot from main", () => {
  it("serves the same tools, in the same order, with the same descriptions, schemas and answers", async () => {
    const text = await snapshot();
    if (UPDATE) {
      writeFileSync(FIXTURE, text);
      return;
    }
    const file = readFileSync(FIXTURE, "utf8");
    const redo =
      "if the change is deliberate, rewrite the snapshot with UPDATE_TOOL_SNAPSHOT=1 pnpm test:files test/chat-tools-snapshot.test.ts and review it as a behaviour change";
    // Part by part first, for a message that names what differs.
    const got = JSON.parse(text) as Record<string, Record<string, unknown>>;
    const want = JSON.parse(file) as Record<string, Record<string, unknown>>;
    for (const part of ["cases", "definitions", "answers"]) {
      const g = got[part] ?? {};
      const w = want[part] ?? {};
      assert.deepEqual(
        Object.keys(g),
        Object.keys(w),
        `${part}: the same entries in the same order; ${redo}`,
      );
      for (const k of Object.keys(w)) assert.deepEqual(g[k], w[k], `${part} ${k}; ${redo}`);
    }
    assert.equal(text, file, redo);
  });
});
