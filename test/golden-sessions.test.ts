// Goldens of the Claude runtime's session options (test/support/golden.ts): what a session's `query()` is
// given (src/runtimes/claude/options.ts over the profile builders in src/core/sessions/profiles.ts), taken
// end to end from the session manager with the fake Agent SDK, over a fixed matrix: each profile bare and
// with the network floor (`internalHosts`, `docHosts` and every `hostKinds` kind) and a pack manifest tool;
// an owner session clean and tainted (after the owner allowed it a host on a card: its process now the
// tainted owner, safeguards §4 step 4), with folder grants; the same marked session under the owner's
// `sessions.ownerDm.whenMarked: keep` (owner decision 2026-12-13: the kept owner, credentials locked or open);
// coding sessions restricted (with repo hosts, `writable` and `readable`), `readsHome`, with a short shell
// `$TMPDIR` as a live install has, and in the owner's checkout (the checkout layout, from before the move).
// Pinned: the sandbox, permissions, tools, agents, settings, the hooks by event, name and order, the
// environment (secret values and PATH masked), the model and effort, and the system prompt's shape: each
// part as the rule sets it is made of, by name (the text lives in src/core/sessions/prompt.ts, whose diff
// shows a wording change, and test/session-prompt.test.ts checks each rule).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { HostAccess } from "../src/core/network/access.ts";
import { RUN_VAR } from "../src/core/process/tree.ts";
import { decideHostRequest, getSession, insertHostRequest } from "../src/core/registry/index.ts";
import { RESEARCH_INSTRUCTIONS } from "../src/core/research/model.ts";
import type { SessionManagerOptions } from "../src/core/sessions/manager.ts";
import { keepWhenMarked } from "../src/core/sessions/profile-registry.ts";
import {
  CODING_RULES,
  CORE_RULES,
  checksBlock,
  KNOWLEDGE_RULE,
  OWNER_RULES,
  OWNER_RULES_KEPT,
  systemPrompt,
} from "../src/core/sessions/prompt.ts";
import { researchHooks, researchOptions } from "../src/runtimes/claude/research-model.ts";
import type { Options } from "../src/runtimes/claude/sdk.ts";
import { approve, checkoutSession, session, world } from "./support/coding-world.ts";
import { type FakeQuery, until } from "./support/fake-sdk.ts";
import { assertGolden, goldenJson, MACHINE_KRB5, Normaliser, tempUnderTmp } from "./support/golden.ts";
import { ALICE, current, dm, finish, grp, harness, SECRET, started } from "./support/sessions-world.ts";

tempUnderTmp();

/** The network floor's inputs: one host of every kind, an unclassified one, and a doc host. */
const SESSIONS = {
  internalHosts: [
    "example.internal",
    "registry.example.internal",
    "auth.example.internal",
    "status.example.net",
  ],
  docHosts: ["docs.example.org"],
  hostKinds: {
    private: ["example.internal", "docs.example.org"],
    multiTenant: ["registry.example.internal"],
    credentialed: ["auth.example.internal"],
  },
};

/** The host the owner allowed for one owner session on a blocked-host card (private by that tap). */
const CARD_HOST = "ci.example.net";

/** A pack manifest tool for owner and group sessions. */
const MANIFEST = `tools:
  - name: acme_stats
    description: Error rate for one service.
    args:
      service: { type: pattern, regex: '[a-z0-9-]+', maxLen: 60 }
    command: [metrics-cli, query, '--service={service}']
    hosts: [metrics.example.internal]
    timeoutMs: 15000
    cap: { bytes: 65536, lines: 300 }
    dataClass: aggregate
    profiles: [owner, group]
`;

/** The environment sessions start from: fixed, so the golden doesn't take the machine's. */
const BASE_ENV = {
  PATH: "/usr/bin:/bin",
  LANG: "en_US.UTF-8",
  OWNER_THING: "x",
  LARK_APP_SECRET: SECRET,
  ACME_API_TOKEN: "t0k3n",
  SSH_AUTH_SOCK: "/tmp/agent.sock",
};
const SECRETS = new Set([SECRET, "t0k3n", "abc"]);

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype;

/** Every string normalised, every string list sorted (no option list's order means anything), functions named. */
function walk(v: unknown, n: Normaliser): unknown {
  if (typeof v === "string") return n.text(v);
  if (typeof v === "function") return "<function>";
  if (v instanceof AbortController) return "<AbortController>";
  if (Array.isArray(v)) {
    const items = v.map((x) => walk(x, n));
    if (!items.every((x) => typeof x === "string")) return items;
    return [...new Set(items as string[])].filter((s) => !MACHINE_KRB5.test(s)).sort();
  }
  if (isPlain(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, n)]));
  return v;
}

type Matcher = { matcher?: string; hooks: Array<{ name: string }>; timeout?: number; onFailure?: string };

/** The hooks by event, in order: each matcher's callbacks by name, its timeout and failure mode. */
const hooksShape = (hooks: Options["hooks"]) =>
  Object.fromEntries(
    Object.entries(hooks ?? {}).map(([event, matchers]) => [
      event,
      (matchers as Matcher[]).map((m) => ({
        ...(m.matcher !== undefined ? { matcher: m.matcher } : {}),
        hooks: m.hooks.map((f) => f.name || "<anonymous>"),
        ...(m.timeout !== undefined ? { timeout: m.timeout } : {}),
        ...(m.onFailure !== undefined ? { onFailure: m.onFailure } : {}),
      })),
    ]),
  );

/** The group rules: a group session's last prompt part with no voice seed or style entries (not exported alone). */
const GROUP_RULES = (() => {
  const p = systemPrompt("group", { voiceSeed: "", styleEntries: [] });
  return p.type === "custom" ? (p.prompt.at(-1) ?? "") : "";
})();

/** The declared checks of the restricted coding sessions' repo (owner decision 2026-12-20). */
const REPO_CHECKS = {
  test: { command: ["go", "test"], pathArg: true },
  lint: ["make", "lint"],
} as const;

/** The rule sets a session's prompt is made of, each by its name in src/core/sessions/prompt.ts. */
const RULE_SETS: ReadonlyArray<readonly [name: string, text: string]> = [
  ["CORE_RULES", CORE_RULES],
  ["KNOWLEDGE_RULE", KNOWLEDGE_RULE],
  ["OWNER_RULES", OWNER_RULES],
  ["OWNER_RULES_KEPT", OWNER_RULES_KEPT],
  ["GROUP_RULES", GROUP_RULES],
  ["CODING_RULES", CODING_RULES],
  ["RESEARCH_INSTRUCTIONS", RESEARCH_INSTRUCTIONS],
  // A coding session's repo's declared checks, as `checksBlock` lists `REPO_CHECKS`.
  ["REPO_CHECKS", checksBlock(REPO_CHECKS)],
];

/**
 * A prompt text as the rule sets it holds, by name, in order, and "<other text>" for anything else in it (a
 * voice seed, style entries, a repo's instructions). No hash or size: a wording change shows in prompt.ts's
 * diff and leaves the goldens alone; a session given another rule set, or one more, changes its golden.
 */
const textShape = (t: string): string[] => {
  const found = RULE_SETS.flatMap(([name, text]) => {
    const at = t.indexOf(text);
    return text === "" || at < 0 ? [] : [{ name, at, text }];
  }).sort((a, b) => a.at - b.at);
  let rest = t;
  for (const f of found) rest = rest.replace(f.text, "");
  return [...found.map((f) => f.name), ...(rest.trim() === "" ? [] : ["<other text>"])];
};

function promptShape(p: Options["systemPrompt"]): unknown {
  if (typeof p === "string") return { text: textShape(p) };
  if (Array.isArray(p)) return { parts: p.map((t) => textShape(t)) };
  if (p && p.type === "preset") {
    const { append, ...rest } = p as { append?: string } & Record<string, unknown>;
    return { ...rest, ...(append !== undefined ? { append: textShape(append) } : {}) };
  }
  const custom = p as { prompt: string | string[] } & Record<string, unknown>;
  const parts = Array.isArray(custom.prompt) ? custom.prompt : [custom.prompt];
  return { ...custom, prompt: parts.map((t) => textShape(t)) };
}

/** A run's tag as the golden shows it: random, so its shape only (src/core/process/tree.ts `newRunTag`). */
const runTag = (v: string) => (/^[0-9a-f]{16}\.[0-9a-f]{32}$/.test(v) ? "<scope>.<random>" : v);

/** The env: every key; values normalised, PATH, secret values and the run's tag masked. */
const envShape = (env: Record<string, string | undefined> | undefined, n: Normaliser) =>
  Object.fromEntries(
    Object.keys(env ?? {})
      .sort()
      .map((k) => {
        const v = env?.[k] ?? "";
        if (k === RUN_VAR) return [k, runTag(v)];
        return [k, k === "PATH" ? "<PATH>" : SECRETS.has(v) ? "<secret>" : n.text(v)];
      }),
  );

/** One session's options as the golden pins them. */
function optionsGolden(q: FakeQuery, n: Normaliser): string {
  const { hooks, systemPrompt: prompt, env, mcpServers, ...rest } = q.options;
  const servers = Object.fromEntries(
    Object.entries(mcpServers ?? {}).map(([name, s]) => {
      const sdk = s as { type?: string; name?: string; instance?: { tools?: Array<{ name: string }> } };
      return [
        name,
        { type: sdk.type, name: sdk.name, tools: (sdk.instance?.tools ?? []).map((t) => t.name).sort() },
      ];
    }),
  );
  const shaped = walk(rest, n) as Record<string, unknown>;
  // The memory files above the persona folder: those above the test's temp folder vary by machine.
  const settings = shaped.settings as { claudeMdExcludes?: string[] } | undefined;
  if (settings?.claudeMdExcludes) {
    const files = ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", ".claude/rules/**"];
    const above = (e: string) => {
      if (e.startsWith("<") || files.some((f) => e === `/${f}`)) return e;
      const f = files.find((x) => e.endsWith(`/${x}`));
      return f ? `<above-root>/${f}` : e;
    };
    settings.claudeMdExcludes = [...new Set(settings.claudeMdExcludes.map(above))].sort();
  }
  return goldenJson({
    ...shaped,
    mcpServers: servers,
    hooks: hooksShape(hooks),
    systemPrompt: promptShape(prompt),
    env: envShape(env, n),
  });
}

const tempRoot = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

/** The owner's `sessions.ownerDm` (owner decision 2026-12-13). */
type OwnerDm = { whenMarked: "keep"; credentialsWhenMarked?: "locked" | "open" };

/** An owner or group world: the sessions harness, the floor as fushid wires it (HostAccess). */
function sessionsWorld(o: { full: boolean; grants?: boolean; ownerDm?: OwnerDm }) {
  const root = tempRoot("fushi-golden-sess-");
  const home = join(root, "home");
  const grant = join(home, "notes");
  mkdirSync(join(grant, "site", ".git"), { recursive: true });
  const ref: { access?: HostAccess } = {};
  const access = () => ref.access as HostAccess;
  const extra: Partial<SessionManagerOptions> = {
    baseEnv: { ...BASE_ENV, HOME: home },
    ...(o.full
      ? {
          networkHosts: (sid: string) => access().sessionHosts(sid),
          networkFloor: (sid: string, list: readonly string[]) => access().floor(sid, list),
          // Safeguards §5: the quarantined researcher, as fushid wires it (its runs are pinned below).
          research: {
            ask: async () => ({ ok: false, reason: "a golden researches nothing" }),
            from: () => "person",
          },
          // Owner decision 2026-12-14: the groups FUSHI knows, as fushid wires them: owner sessions get
          // `groups_list`.
          groupList: () => [],
          // Safeguards §2.8: an adapter with the `images` facet and an image tool, as fushid has on macOS
          // with Lark: owner sessions get `send_image`.
          imageSend: {
            available: () => true,
            send: async () => {
              throw new Error("a golden sends no image");
            },
          },
        }
      : {}),
    ...(o.grants
      ? {
          writeGrants: {
            folders: () => [grant],
            ask: async () => {
              throw new Error("a golden asks for no grant");
            },
            supersede: () => {},
          } as unknown as NonNullable<SessionManagerOptions["writeGrants"]>,
        }
      : {}),
  };
  const h = harness({
    home,
    ...(o.full
      ? {
          persona: { sessions: { ...SESSIONS, ...(o.ownerDm ? { ownerDm: o.ownerDm } : {}) } },
          manifest: MANIFEST,
        }
      : {}),
    extra,
  });
  ref.access = new HostAccess({
    db: h.db,
    audit: h.audit,
    configFile: h.paths.personaConfigFile,
    internalHosts: SESSIONS.internalHosts,
    hostKinds: SESSIONS.hostKinds,
    owner: {} as never,
    out: {} as never,
    ownerId: () => "lark:owner",
    sessions: { addNote: () => {}, widened: () => {} },
    // As fushid wires it: the registry's mark; a session it doesn't know counts as marked.
    outside: (sid) => getSession(h.db, sid)?.outsideContent ?? true,
    // And the owner's `sessions.ownerDm.whenMarked: keep` (owner decision 2026-12-13).
    keeps: (sid) => {
      const row = getSession(h.db, sid);
      return (
        row !== undefined &&
        keepWhenMarked(
          row.profile,
          row.jobId !== undefined,
          o.ownerDm
            ? { whenMarked: "keep", credentialsWhenMarked: o.ownerDm.credentialsWhenMarked ?? "locked" }
            : undefined,
        ) !== undefined
      );
    },
  });
  const n = (sid: string) =>
    new Normaliser().segment(sid, "<session>").path(home, "<home>").path(root, "<root>");
  return { h, n, grant };
}

/**
 * An owner session after the owner allowed it `CARD_HOST` on a blocked-host card: the card's tap closes its
 * process (`widenNetwork`), and the next message starts a new one (a resume) with the session's hosts now.
 */
async function ownerAfterCard(o: { tainted: boolean; grants?: boolean; ownerDm?: OwnerDm }): Promise<string> {
  const w = sessionsWorld({
    full: true,
    ...(o.grants ? { grants: true } : {}),
    ...(o.ownerDm ? { ownerDm: o.ownerDm } : {}),
  });
  const { q, sid } = await started(w.h, "e1", dm("check the deploy"));
  await finish(w.h, q, sid);
  // Tainted: the owner's next message quotes someone else's (outside content marks the session); clean:
  // a plain one. The same process takes both.
  w.h.mgr.deliver(
    "e1",
    o.tainted
      ? dm("look at this", { quoted: { sender: ALICE, senderIsOwner: false, text: "alert text" } })
      : dm("and this"),
  );
  // Tainted, the message marks the session as its turn begins: the turn goes into a new process, resumed in
  // the tainted owner (safeguards §4 step 4).
  await new Promise((r) => setImmediate(r));
  const cur = current(w.h, q, sid);
  await until(() => cur.prompts.length === (cur === q ? 2 : 1));
  await finish(w.h, cur, sid);
  assert.equal(getSession(w.h.db, sid)?.outsideContent, o.tainted);
  const at = new Date("2026-11-12T10:01:00.000Z");
  insertHostRequest(w.h.db, {
    requestId: "host_1",
    host: CARD_HOST,
    sessionId: sid,
    source: "Bash",
    createdAt: at.toISOString(),
  });
  decideHostRequest(w.h.db, "host_1", "allowed_session", "lark:owner", at);
  w.h.mgr.widenNetwork(sid);
  const { q: next } = await started(w.h, "e1", dm("again"));
  return optionsGolden(next, w.n(sid));
}

describe("goldens: owner session options", () => {
  it("bare: no hosts, no manifest tool, no grants", async () => {
    const w = sessionsWorld({ full: false });
    const { q, sid } = await started(w.h, "e1", dm("hi"));
    assertGolden("session-options/owner-bare.json", optionsGolden(q, w.n(sid)));
  });

  it("clean, with the network floor, a manifest tool and a host allowed on a card", async () => {
    assertGolden("session-options/owner-clean.json", await ownerAfterCard({ tainted: false }));
  });

  it("tainted: the same session once it read outside content (the card's host dropped)", async () => {
    assertGolden("session-options/owner-tainted.json", await ownerAfterCard({ tainted: true }));
  });

  it("bare, with a short shell $TMPDIR (a live install's /tmp/fushi-<uid>: the CLI's files go there)", async () => {
    const w = await world({ shortShellTmp: true, codehost: false });
    w.mgr.deliver("e1", dm("hi"));
    await until(() => w.sdk.queries.length === 1 && w.sdk.last.prompts.length === 1);
    const sid = w.mgr.sessionOf("e1")?.sessionId as string;
    const n = new Normaliser()
      .segment(sid, "<session>")
      .path(w.paths.shellTmpDir, "<shell-tmp>")
      .path(w.home, "<home>")
      .path(w.root, "<root>");
    assertGolden("session-options/owner-short-tmp.json", optionsGolden(w.sdk.last, n));
  });

  it("clean, with a folder grant (its .git folders denied)", async () => {
    assertGolden("session-options/owner-grants.json", await ownerAfterCard({ tainted: false, grants: true }));
  });

  it("kept (whenMarked: keep): the marked session keeps the web, the floor, the card's host and its grant; credentials locked", async () => {
    assertGolden(
      "session-options/owner-kept.json",
      await ownerAfterCard({ tainted: true, grants: true, ownerDm: { whenMarked: "keep" } }),
    );
  });

  it("kept with credentials open: the clean owner's options (owner-grants.json), though marked", async () => {
    const kept = await ownerAfterCard({
      tainted: true,
      grants: true,
      ownerDm: { whenMarked: "keep", credentialsWhenMarked: "open" },
    });
    assertGolden("session-options/owner-kept-open.json", kept);
    // Nothing to restart into at the mark: the same options as the clean session's, but for the owner rules'
    // line on what a mark changes for a session under `keep` (the system prompt: OWNER_RULES_KEPT).
    const withoutPrompt = (g: string) => {
      const { systemPrompt: _p, ...rest } = JSON.parse(g) as Record<string, unknown>;
      return rest;
    };
    const clean = await ownerAfterCard({ tainted: false, grants: true });
    assert.deepEqual(withoutPrompt(kept), withoutPrompt(clean));
    assert.notDeepEqual(JSON.parse(kept).systemPrompt, JSON.parse(clean).systemPrompt);
  });
});

describe("goldens: group session options", () => {
  it("bare", async () => {
    const w = sessionsWorld({ full: false });
    const { q, sid } = await started(w.h, "g1", grp("p99?"));
    assertGolden("session-options/group-bare.json", optionsGolden(q, w.n(sid)));
  });

  it("with the network floor and a manifest tool", async () => {
    const w = sessionsWorld({ full: true });
    const { q, sid } = await started(w.h, "g1", grp("p99?"));
    assertGolden("session-options/group-full.json", optionsGolden(q, w.n(sid)));
  });
});

describe("goldens: the quarantined researcher's options (safeguards §5)", () => {
  it("a throwaway run: web search and fetch only, no fushid tools, settings or persistence, the gate's hooks", () => {
    const root = tempRoot("fushi-golden-research-");
    const home = join(root, "home");
    const gate = { before: () => undefined, after: () => {} };
    const options = {
      ...researchOptions({
        secrets: new Map([["LARK_APP_SECRET", SECRET]]),
        never: [],
        claudeConfigDir: join(home, "fushi", "claude"),
        baseEnv: { ...BASE_ENV, HOME: home },
      }),
      cwd: join(home, "fushi", "personas", "fushi", "research"),
      hooks: researchHooks(gate),
    };
    const n = new Normaliser().path(home, "<home>").path(root, "<root>");
    assertGolden("session-options/researcher.json", optionsGolden({ options } as unknown as FakeQuery, n));
  });
});

describe("goldens: coding session options", () => {
  /** A coding session of `mono` (a clone-layout tree), its options normalised. */
  async function coding(o: Parameters<typeof world>[0]): Promise<string> {
    const w = await world(o);
    await approve(w);
    const { q, sid, row } = await session(w);
    const n = new Normaliser()
      .segment(sid, "<session>")
      .path(row.path, "<tree>")
      .path(w.mono, "<checkout>")
      .path(w.origin, "<origin>")
      .path(w.paths.shellTmpDir, "<shell-tmp>")
      .path(w.home, "<home>")
      .path(w.root, "<root>");
    return optionsGolden(q, n);
  }
  const REPO =
    "    hosts: [git.example.internal]\n    writable: [~/.cache/mono-build]\n    readable: [~/.local/share/mono-sdk]\n    checks:\n      test: { command: [go, test], pathArg: true }\n      lint: [make, lint]\n";

  it("bare: no hosts, the git pack only", async () => {
    assertGolden("session-options/coding-bare.json", await coding({ codehost: false }));
  });

  it("restricted (reads only its own places), with the floor, repo hosts and a code-host pack tool", async () => {
    assertGolden(
      "session-options/coding-restricted.json",
      await coding({ persona: { sessions: SESSIONS }, monoExtra: REPO }),
    );
  });

  it("readsHome: reads the owner's home", async () => {
    assertGolden(
      "session-options/coding-reads-home.json",
      await coding({ persona: { sessions: SESSIONS }, monoExtra: `${REPO}    readsHome: true\n` }),
    );
  });

  it("restricted, with a short shell $TMPDIR (a live install's /tmp/fushi-<uid>)", async () => {
    assertGolden(
      "session-options/coding-short-tmp.json",
      await coding({ persona: { sessions: SESSIONS }, monoExtra: REPO, shortShellTmp: true }),
    );
  });

  it("checkout layout: a worktree in the owner's checkout, opened before its repo moved to FUSHI's clone", async () => {
    // Repo-clones Q5: such a session finishes where it is, on T12's commands.
    const w = await world({ codehost: false });
    const { q, sid, tree } = await checkoutSession(w);
    const n = new Normaliser()
      .segment(sid, "<session>")
      .path(tree, "<tree>")
      .path(w.mono, "<checkout>")
      .path(w.origin, "<origin>")
      .path(w.paths.shellTmpDir, "<shell-tmp>")
      .path(w.home, "<home>")
      .path(w.root, "<root>");
    assertGolden("session-options/coding-checkout.json", optionsGolden(q, n));
  });
});
