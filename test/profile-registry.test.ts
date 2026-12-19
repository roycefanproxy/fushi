// The session profile registry (src/core/sessions/profile-registry.ts, genericity design PR 12): one
// definition per profile. Its ids are exactly the registry's `sessions.profile` CHECK (a new one needs its
// own migration first); a profile's tools never exceed its declaration (the fushi server with every tool
// wired, the built-ins with a wider list asked for, and the manifest tools by the profile's key); its
// declared outflows are exactly what `taintedRefusal` refuses once tainted; an enum value a reader doesn't
// know takes the narrowest answer, and an unknown id throws; a profile built without private data that has
// file tools reads none of the owner's credentials; the keys it reads exist in the files' own vocabularies;
// and the views other modules read are the definitions'. The tainted owner (safeguards §4 step 4) is a
// variant of `owner` picked by the session's mark: same id, no new row value, never wider, the owner's
// outflows kept, and the lookup needs the mark by type.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PROFILES as MANIFEST_PROFILES, parseToolsYaml } from "../src/core/manifests/schema.ts";
import { builtinsFor } from "../src/core/sessions/manager-tools.ts";
import {
  chatStyle,
  cleanFetchesTyped,
  credentialsLocked,
  hasChat,
  hasVariant,
  inGroup,
  isProfile,
  mayResearch,
  offers,
  othersAsk,
  outflowsMayClose,
  outflowsRefused,
  PROFILE_IDS,
  PROFILES,
  type ProfileDef,
  profileDef,
  type SessionProfile,
  VARIANTS,
  variantKey,
  writtenQuestions,
} from "../src/core/sessions/profile-registry.ts";
import { BUILTIN_AGENTS, FUSHI_TOOLS, JOB_RUN_EXCLUDED, mcpName } from "../src/core/sessions/profiles.ts";
import { taintedRefusal } from "../src/core/sessions/ruleoftwo.ts";
import { buildFushiServer, type FushiToolsOptions } from "../src/core/sessions/tools.ts";
import { migratedRegistry } from "./support/registry.ts";

/** A value that is any implementation: a function whose every property is itself (a topic tool set, too). */
const anything: unknown = new Proxy(() => anything, { get: () => anything });

/** fushid's tools options with every optional implementation wired, for one profile. */
function everyTool(profile: SessionProfile, manifest: FushiToolsOptions["manifest"] = [], jobRun = false) {
  const own: Partial<FushiToolsOptions> = {
    profile,
    manifest,
    runManifest: async () => {
      throw new Error("not run");
    },
    ...(jobRun ? { jobRun } : {}),
  };
  return new Proxy(own, {
    get: (t, k) => (k in t ? t[k as keyof FushiToolsOptions] : k === "jobRun" ? undefined : anything),
    has: () => true,
  }) as FushiToolsOptions;
}

/** A profile's clean definition (a session that read no outside content). */
const clean = (id: SessionProfile): ProfileDef => profileDef(id, { outside: false });

/** Both marks a session can have. */
const MARKS = [{ outside: false }, { outside: true }] as const;

const MANIFEST = parseToolsYaml(
  MANIFEST_PROFILES.map(
    (p) => `  - name: probe_${p}
    description: A probe for ${p} sessions.
    args: {}
    command: [probe-cli, read]
    timeoutMs: 1000
    cap: { bytes: 1024, lines: 10 }
    dataClass: aggregate
    profiles: [${p}]
`,
  ).reduce((a, b) => a + b, "tools:\n"),
).tools;

describe("the profile registry", () => {
  it("holds exactly the ids of the registry's sessions.profile CHECK, each keyed by its own id", () => {
    const db = migratedRegistry(join(mkdtempSync(join(tmpdir(), "fushi-profiles-")), "r", "fushi.sqlite"));
    const sql = (
      db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'sessions'").get() as {
        sql: string;
      }
    ).sql;
    db.close();
    const check = /profile\s+TEXT NOT NULL CHECK \(profile IN \(([^)]*)\)\)/.exec(sql)?.[1];
    assert.ok(check, "the sessions table has its profile CHECK");
    const listed = [...check.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual(
      listed,
      [...PROFILE_IDS],
      "a new profile needs its own migration first: a rebuild of `sessions` that grows the CHECK",
    );
    assert.deepEqual(Object.keys(PROFILES), [...PROFILE_IDS]);
    for (const id of PROFILE_IDS) {
      assert.equal(PROFILES[id].id, id);
      assert.equal(profileDef(id), PROFILES[id]);
      assert.ok(isProfile(id));
    }
    assert.ok(!isProfile("colleague_dm"));
  });

  it("serves a profile exactly the fushid tools it declares, and a job run's never wider", () => {
    for (const id of PROFILE_IDS) {
      const declared = profileDef(id).tools.fushi;
      const served = buildFushiServer(everyTool(id)).tools.map((t) => t.name);
      assert.deepEqual([...served].sort(), [...declared].sort(), `${id}: every tool wired`);
      const run = buildFushiServer(everyTool(id, [], true)).tools.map((t) => t.name);
      const allowed = new Set([...declared.filter((t) => !JOB_RUN_EXCLUDED.has(t)), "job_result"]);
      for (const t of run) assert.ok(allowed.has(t), `${id} job run: ${t}`);
      for (const t of declared) assert.equal(offers(id, t), true);
      assert.equal(offers(id, "no_such_tool"), false);
    }
  });

  it("gives a profile only the manifest tools its key names, and the built-ins it declares", () => {
    for (const id of PROFILE_IDS) {
      const served = buildFushiServer(everyTool(id, MANIFEST)).tools.map((t) => t.name);
      const probes = served.filter((t) => t.startsWith("probe_"));
      assert.deepEqual(probes, [`probe_${profileDef(id).keys.manifest}`], id);
      for (const mark of MARKS) {
        const d = profileDef(id, mark);
        // A wider list asked for (an eval replay's) is narrowed to the declaration.
        const ask = { builtinTools: () => ["Bash", "WebSearch", "NewTool"] } as never;
        const wider = builtinsFor(ask, id, mark);
        for (const t of wider) assert.ok(d.tools.builtin.includes(t), `${id}: ${t}`);
        assert.ok(!wider.includes("NewTool"));
        assert.deepEqual(builtinsFor({} as never, id, mark), d.tools.builtin);
      }
    }
  });

  it("enforces exactly the declared outflows: each refused once tainted, nothing undeclared refused", () => {
    // Safeguards §2.5: the input that makes each one a channel out.
    const outward: Record<string, Record<string, unknown>> = {
      topic_add: { class: "group_safe" },
      job_draft: { destination: "ops group" },
      // Safeguards §5: a question the session wrote.
      research: { question: "what changed?" },
    };
    for (const id of PROFILE_IDS) {
      const d = clean(id);
      const tools = [...d.tools.builtin, ...d.tools.fushi];
      for (const out of d.ruleOfTwo.outflows)
        assert.ok(tools.includes(out), `${id}: outflow ${out} isn't a tool`);
      for (const out of d.ruleOfTwo.outflows) {
        const name = d.tools.builtin.includes(out) ? out : mcpName(out);
        // Safeguards §5: written research questions go on the owner's card, every other outflow is refused.
        assert.equal(
          taintedRefusal(name, outward[out] ?? {}, "a web page", id)?.decision,
          out === "research" && d.research === "messagesOrQuestion" ? "card" : "refuse",
          `${id}: ${out} refused or carded`,
        );
      }
      // The other direction: whatever is refused is declared, for every tool any profile has.
      const every = PROFILE_IDS.flatMap((p) => [...clean(p).tools.builtin, ...clean(p).tools.fushi]);
      for (const t of new Set(every)) {
        const name =
          clean("owner").tools.builtin.includes(t) || clean("coding").tools.builtin.includes(t)
            ? t
            : mcpName(t);
        if (taintedRefusal(name, outward[t] ?? {}, "a web page", id))
          assert.ok(d.ruleOfTwo.outflows.includes(t), `${id}: ${t} refused but not declared`);
      }
      // Each refused once tainted only where the profile holds private data (the guard's hook).
      assert.equal(outflowsRefused(d, false), false, id);
      assert.equal(outflowsRefused(d, true), d.ruleOfTwo.without === "untrustedContent", id);
    }
  });

  it("keys the input that makes a call an outflow by profile (OUTWARD)", () => {
    // An owner session's topic entry is owner-only unless it asks for group-safe, and its job posts to the
    // DM unless it names another destination.
    assert.equal(taintedRefusal(mcpName("topic_add"), {}, "x", "owner"), undefined);
    assert.ok(taintedRefusal(mcpName("topic_add"), { class: "group_safe" }, "x", "owner"));
    assert.equal(taintedRefusal(mcpName("job_draft"), { destination: "dm" }, "x", "owner"), undefined);
    assert.ok(taintedRefusal(mcpName("job_draft"), { destination: "ops" }, "x", "owner"));
    // A group's entries are group-safe whatever the input, and its jobs post in its group: every call of a
    // declared outflow is one (never refused there: a group holds no private data).
    assert.ok(taintedRefusal(mcpName("topic_add"), {}, "x", "group"));
    assert.ok(taintedRefusal(mcpName("topic_add"), { class: "owner_only" }, "x", "group"));
    assert.equal(outflowsRefused(profileDef("group"), true), false);
  });

  it("offers the researcher where §5 does, and its readers fail closed (safeguards §5)", () => {
    // Group and owner sessions research; coding sessions don't. The field and the tool agree.
    assert.equal(clean("group").research, "messages");
    assert.equal(clean("owner").research, "messagesOrQuestion");
    assert.equal(clean("coding").research, "none");
    for (const id of PROFILE_IDS) assert.equal(mayResearch(clean(id)), offers(id, "research"), id);
    // Written questions: a clean owner session runs them; a tainted one's are an outflow the owner approves
    // on a card, and so are a clean one's once it read private content through a pack's tool; a group or a
    // coding session never writes one.
    const st = (outside: boolean, readPrivate = false) => ({ outside, readPrivate });
    assert.equal(writtenQuestions(clean("owner"), st(false)), "run");
    assert.equal(writtenQuestions(clean("owner"), st(false, true)), "card");
    assert.equal(writtenQuestions(profileDef("owner", { outside: true }), st(true)), "card");
    assert.equal(writtenQuestions(profileDef("owner", { outside: true }), st(true, true)), "card");
    for (const [o, p] of [
      [false, false],
      [false, true],
      [true, false],
      [true, true],
    ] as const) {
      assert.equal(writtenQuestions(clean("group"), st(o, p)), "refuse");
      assert.equal(writtenQuestions(clean("coding"), st(o, p)), "refuse");
    }
    // A private-read flag that isn't a plain false reads as read (fail closed).
    assert.equal(
      writtenQuestions(clean("owner"), { outside: false, readPrivate: undefined as unknown as boolean }),
      "card",
    );
    assert.equal(taintedRefusal(mcpName("research"), { messages: ["m1"] }, "x", "owner"), undefined);
    assert.deepEqual(taintedRefusal(mcpName("research"), { question: "q" }, "x", "owner"), {
      decision: "card",
    });
    assert.deepEqual(taintedRefusal(mcpName("research"), { questions: ["q"] }, "x", "owner"), {
      decision: "card",
    });
    // A value they don't know reads as no research, and a written question as refused.
    const odd = { ...clean("owner"), research: "anything" } as unknown as ProfileDef;
    assert.equal(mayResearch(odd), false);
    assert.equal(writtenQuestions(odd, st(false)), "refuse");
    assert.equal(writtenQuestions(odd, st(true)), "refuse");
    assert.equal(writtenQuestions(odd, st(false, true)), "refuse");
    // An unknown leg fails closed too: its outflows read as refused, so written questions go on the card.
    const leg = {
      ...clean("owner"),
      ruleOfTwo: { without: "anything", outflows: [] },
    } as unknown as ProfileDef;
    assert.equal(writtenQuestions(leg, st(false)), "card");
    // The researcher is no session profile: no id, no row (it runs with no sessions row).
    assert.ok(!isProfile("researcher"));
  });

  it("reads a value it doesn't know as the narrowest, and an unknown id throws", () => {
    const odd = <K extends keyof ProfileDef>(k: K, v: unknown): ProfileDef => ({ ...clean("owner"), [k]: v });
    const refusesAlways = odd("ruleOfTwo", { without: "channelOut", outflows: [] });
    assert.equal(outflowsRefused(refusesAlways, false), true);
    assert.equal(outflowsMayClose(refusesAlways), true);
    assert.equal(cleanFetchesTyped(refusesAlways), false);
    assert.equal(othersAsk(odd("audience", "caller")), true);
    assert.equal(inGroup(odd("chat", "thread")), true);
    assert.equal(hasChat(odd("chat", "thread")), false);
    assert.equal(chatStyle(odd("replies", "terse")), "compact");
    assert.equal(credentialsLocked({ credentials: "sealed" as never }), true);
    assert.throws(() => profileDef("colleague_dm" as SessionProfile), /unknown profile "colleague_dm"/);
    assert.throws(() => offers("colleague_dm" as SessionProfile, "reply"), /unknown profile/);
  });

  it("is built without private data where its tools would reach the owner's", () => {
    for (const id of PROFILE_IDS) {
      const d = clean(id);
      if (d.ruleOfTwo.without !== "privateData") continue;
      // No persona memory, people notes or other chats' topics (safeguards §2.2, §2.3).
      for (const t of ["remember", "recall", "person_info", "topics_list", "post_to_group"])
        assert.ok(!d.tools.fushi.includes(t), `${id}: ${t}`);
      assert.notEqual(d.knowledge, "all", id);
      assert.notEqual(d.topics.read, "any", id);
      assert.equal(d.sandbox.grants, false, id);
      // Either no file tools at all, or reads held to its own places.
      const files = d.tools.builtin.some((t) => ["Bash", "Read", "Glob", "Grep"].includes(t));
      assert.ok(!files || d.sandbox.reads === "ownPlaces", id);
    }
  });

  it("locks the owner's credentials wherever a profile without private data has file tools, clean or marked", () => {
    // Owner decision 2026-12-09: a coding session in either layout (a checkout-layout tree reads the home).
    for (const id of PROFILE_IDS) {
      if (clean(id).ruleOfTwo.without !== "privateData") continue;
      for (const mark of MARKS) {
        const d = profileDef(id, mark);
        const files = d.tools.builtin.some((t) => ["Bash", "Read", "Glob", "Grep"].includes(t));
        if (files) assert.equal(credentialsLocked(d.sandbox), true, `${id}, outside: ${mark.outside}`);
      }
    }
    for (const mark of MARKS) assert.equal(profileDef("coding", mark).sandbox.credentials, "locked");
  });

  it("reads keys that exist in the files' own vocabularies", () => {
    for (const id of PROFILE_IDS) {
      const k = profileDef(id).keys;
      assert.ok(
        (MANIFEST_PROFILES as readonly string[]).includes(k.manifest),
        `${id}: manifest ${k.manifest}`,
      );
      assert.ok(["owner", "group", "coding"].includes(k.lock), id);
      // Bash's time limit is read only by a profile that has Bash.
      assert.equal(k.bashTimeout !== undefined, clean(id).tools.builtin.includes("Bash"), id);
    }
  });

  it("agrees with the views other modules read", () => {
    for (const id of PROFILE_IDS) {
      const d = clean(id);
      assert.equal(FUSHI_TOOLS[id], d.tools.fushi);
      // Subagents: a profile without `Agent` starts none.
      if (!d.tools.builtin.includes("Agent")) assert.equal(d.tools.agents.builtin, false, id);
      if (d.tools.agents.codeSearch) assert.equal(d.tools.agents.builtin, true, id);
    }
    assert.ok(Object.keys(BUILTIN_AGENTS).length > 0);
  });
});

describe("the marked coding session: a variant of coding (clean writers step 4)", () => {
  it("changes only that it doesn't write the places its repo's sessions share; its process restarts at the mark", () => {
    const base = clean("coding");
    const v = profileDef("coding", { outside: true });
    assert.equal(v.id, "coding");
    assert.equal(base.sandbox.repoShared, "write");
    assert.equal(v.sandbox.repoShared, "read");
    assert.deepEqual([...v.tools.builtin], [...base.tools.builtin]);
    assert.equal(v.sandbox.network, base.sandbox.network);
    assert.equal(v.sandbox.credentials, base.sandbox.credentials);
    assert.equal(v.env, base.env);
    assert.deepEqual(v.ruleOfTwo, base.ruleOfTwo);
    // A different process: the restart machinery compares the variant key.
    assert.notEqual(variantKey(v), variantKey(base));
    // The owner's keys are as they were (the new field is appended only when it reads).
    assert.equal(
      variantKey(profileDef("owner", { outside: false })),
      JSON.stringify([
        [...clean("owner").tools.builtin].sort(),
        "floor",
        true,
        "readable",
        "ownerMinusSecrets",
      ]),
    );
    // No kept variant: a `keep` on a coding mark picks the tainted one (fail closed).
    assert.equal(profileDef("coding", { outside: true, keep: { credentials: "readable" } }), v);
  });
});

describe("the tainted owner: a variant of owner, picked by the session's mark (safeguards §4 step 4)", () => {
  it("keeps the owner's id, adds no profile id or row value, and only profiles with variants change", () => {
    const tainted = profileDef("owner", { outside: true });
    assert.equal(tainted.id, "owner");
    assert.notEqual(tainted, PROFILES.owner);
    assert.equal(profileDef("owner", { outside: false }), PROFILES.owner);
    // No new id: the sessions CHECK (the first test) is unchanged, and so is `sessions_profile_fixed`.
    assert.deepEqual([...PROFILE_IDS], ["owner", "group", "coding"]);
    // Clean writers step 4: the coding profile has a tainted variant too (the marked coding session).
    assert.deepEqual(Object.keys(VARIANTS), ["owner", "coding"]);
    for (const id of PROFILE_IDS) {
      assert.equal(hasVariant(id), id === "owner" || id === "coding", id);
      if (!hasVariant(id)) assert.equal(profileDef(id, { outside: true }), PROFILES[id], id);
    }
  });

  it("narrows what the design says: no web, no network, grants paused, credentials locked, basic environment", () => {
    const d = profileDef("owner", { outside: true });
    assert.deepEqual(
      [...d.tools.builtin],
      clean("owner").tools.builtin.filter((t) => t !== "WebFetch" && t !== "WebSearch"),
    );
    assert.equal(d.sandbox.network, "none");
    assert.equal(d.sandbox.grants, false);
    assert.equal(d.sandbox.credentials, "locked");
    assert.equal(profileDef("owner", { outside: false }).sandbox.credentials, "readable");
    assert.equal(d.sandbox.writes, "own", "writes only its own places");
    assert.equal(d.env, "basic");
  });

  it("is never wider than its profile, the kept owner included", () => {
    // From the narrowest: each env value and network value only lets in more than the one before.
    const envOrder: ProfileDef["env"][] = [
      "basic",
      "developer",
      "ownerMinusCredentials",
      "ownerMinusSecrets",
    ];
    const netOrder: ProfileDef["sandbox"]["network"][] = ["none", "floor"];
    const credOrder: ProfileDef["sandbox"]["credentials"][] = ["locked", "readable"];
    const sharedOrder: ProfileDef["sandbox"]["repoShared"][] = ["read", "write"];
    // The tainted owner, and the kept owner (owner decision 2026-12-13) with its credentials locked or open.
    const marks = [
      { outside: true },
      { outside: true, keep: { credentials: "locked" as const } },
      { outside: true, keep: { credentials: "readable" as const } },
    ];
    for (const id of PROFILE_IDS)
      for (const mark of marks) {
        const base = clean(id);
        const v = profileDef(id, mark);
        const at = `${id} ${JSON.stringify(mark)}`;
        assert.ok(envOrder.includes(v.env), at);
        for (const t of v.tools.builtin) assert.ok(base.tools.builtin.includes(t), `${at}: ${t}`);
        assert.ok(netOrder.indexOf(v.sandbox.network) <= netOrder.indexOf(base.sandbox.network), at);
        assert.ok(!v.sandbox.grants || base.sandbox.grants, at);
        assert.ok(
          credOrder.indexOf(v.sandbox.credentials) <= credOrder.indexOf(base.sandbox.credentials),
          at,
        );
        assert.ok(envOrder.indexOf(v.env) <= envOrder.indexOf(base.env), at);
        assert.ok(
          sharedOrder.indexOf(v.sandbox.repoShared) <= sharedOrder.indexOf(base.sandbox.repoShared),
          at,
        );
        // Every other field, the outflows included, is the profile's own.
        assert.deepEqual(v.ruleOfTwo, base.ruleOfTwo, at);
        assert.equal(v.tools.fushi, base.tools.fushi, at);
      }
  });

  it("shares every other field with its profile, its outflows included, so it can't fail open", () => {
    const base = clean("owner");
    const v = profileDef("owner", { outside: true });
    for (const k of Object.keys(base) as (keyof ProfileDef)[]) {
      if (k === "tools" || k === "sandbox" || k === "env") continue;
      assert.equal(v[k], base[k], k);
    }
    assert.equal(v.tools.fushi, base.tools.fushi, "fushid's tools: the server built once serves both");
    assert.equal(v.tools.agents, base.tools.agents);
    for (const k of Object.keys(base.sandbox) as (keyof ProfileDef["sandbox"])[])
      if (k !== "network" && k !== "grants" && k !== "credentials" && k !== "repoShared")
        assert.equal(v.sandbox[k], base.sandbox[k], k);
    // The owner's outflow list, every one refused once tainted: a variant with none would refuse nothing.
    assert.deepEqual(v.ruleOfTwo, base.ruleOfTwo);
    assert.ok(v.ruleOfTwo.outflows.length > 0);
    for (const out of v.ruleOfTwo.outflows) {
      const name = base.tools.builtin.includes(out) ? out : mcpName(out);
      const input =
        out === "topic_add"
          ? { class: "group_safe" }
          : out === "job_draft"
            ? { destination: "ops" }
            : out === "research"
              ? { question: "what changed?" }
              : {};
      assert.equal(
        taintedRefusal(name, input, "a web page", v.id)?.decision,
        out === "research" ? "card" : "refuse",
        out,
      );
    }
    assert.equal(outflowsRefused(v, true), true);
  });

  it("is looked up only with the session's mark: without it, none of the fields a variant changes", () => {
    const id: SessionProfile = "owner";
    const shared = profileDef(id);
    // Compile-time: `pnpm typecheck` fails if a lookup without the mark could read a variant's fields.
    // @ts-expect-error a profile with variants gives no built-ins without the session's mark
    void shared.tools.builtin;
    // @ts-expect-error nor its sandbox's network
    void shared.sandbox.network;
    // @ts-expect-error nor its grants
    void shared.sandbox.grants;
    // @ts-expect-error nor its credentials
    void shared.sandbox.credentials;
    // @ts-expect-error nor its environment
    void shared.env;
    // Nor does the registry's map give them (only `profileDef` with the mark does).
    // @ts-expect-error the map holds the shared fields only
    void PROFILES.owner.tools.builtin;
    // @ts-expect-error nor its environment
    void PROFILES.owner.env;
    // The fields every variant shares read without it, and a profile with no variants needs none.
    assert.equal(shared.tools.fushi, PROFILES.owner.tools.fushi);
    assert.equal(profileDef("group").tools.builtin.length, 0);
    assert.equal(profileDef(id, { outside: true }).env, "basic");
  });
});
