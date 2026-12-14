// A marked owner DM that keeps its capabilities (owner decision 2026-12-13, `sessions.ownerDm.whenMarked:
// keep`; safeguards §4 "What taint changes"). Against the session manager on the fake Agent SDK: under
// `keep` a marked owner DM session keeps the web, the shell network and its folder grants; with its
// credentials locked (the default) its process restarts once, silently, into the kept owner (credentials
// denied, the owner's passed credential variables dropped), and with them open it isn't restarted at all.
// Every outflow but the web stays gated (group-safe topic entries and jobs for a group refused; a post, a push,
// a memory write and research questions it writes on the owner's card), the mark is still recorded and
// carried, and the owner hears the kept notice once, never the restricted one. Restrict (the default) is
// today's behaviour (taint-restart.test.ts and the goldens pin it); groups, coding sessions and job runs are
// unaffected by `keep`. The host card's warning is in the last describe.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PersonaConfig } from "../src/core/config/schema.ts";
import { HOST_FROM_OUTSIDE, HostAccess } from "../src/core/network/access.ts";
import { factMark, getSession } from "../src/core/registry/index.ts";
import { JOB_DRAFTED_OUTSIDE } from "../src/core/scheduler/scheduler.ts";
import type { SessionManagerOptions } from "../src/core/sessions/manager-types.ts";
import { keepWhenMarked, profileDef, variantKey } from "../src/core/sessions/profile-registry.ts";
import { mcpName } from "../src/core/sessions/profiles.ts";
import { OWNER_RULES, OWNER_RULES_KEPT } from "../src/core/sessions/prompt.ts";
import {
  keptMarkLine,
  keptRestartedInput,
  markLine,
  outflowLine,
  outflowRefusal,
  taintedRefusal,
} from "../src/core/sessions/ruleoftwo.ts";
import { settle } from "./support/clock.ts";
import { type FakeQuery, init, until } from "./support/fake-sdk.ts";
import {
  ALICE,
  codingStarted,
  current,
  DM,
  dm,
  finish,
  GROUP,
  grp,
  harness,
  restarted,
  SECRET,
  started,
} from "./support/sessions-world.ts";

const WEB = "web page (WebFetch)";

/** Marks the session as the CLI's PostToolUse would after a fetched page. */
const readPage = (q: FakeQuery, id = "w0") =>
  q.hook("PostToolUse", {
    tool_name: "WebFetch",
    tool_input: { url: "https://blog.example.org/post" },
    tool_use_id: id,
    tool_response: "a page",
  });

const network = (q: FakeQuery) => (q.options.sandbox as { network: Record<string, unknown> }).network;
const allowWrite = (q: FakeQuery) =>
  (q.options.sandbox as { filesystem: { allowWrite: string[] } }).filesystem.allowWrite;
const denyRead = (q: FakeQuery) =>
  (q.options.sandbox as { filesystem: { denyRead: string[] } }).filesystem.denyRead;
/** Credentials a locked session can't read: Keychains, a key, a token file. */
const credentials = (home: string) => [
  `${home}/Library/Keychains`,
  "/Library/Keychains",
  `${home}/.ssh/id_ed25519`,
  `${home}/.config/gh/hosts.yml`,
];

type OwnerDm = { whenMarked?: string; credentialsWhenMarked?: string };

/**
 * An owner world under `ownerDm` (absent: the default, restrict), whose sessions were granted `~/notes`, with
 * the network floor's internal host, and a credential-named variable in the owner's shell that the owner
 * passes on purpose (`sessions.env.pass`).
 */
function keptWorld(ownerDm?: OwnerDm, extra: Partial<SessionManagerOptions> = {}) {
  const home = join(mkdtempSync(join(tmpdir(), "fushi-keep-")), "home");
  const notes = `${home}/notes`;
  const h = harness({
    home,
    persona: {
      sessions: {
        internalHosts: ["example.internal"],
        hostKinds: { private: ["example.internal"] },
        env: { pass: ["ACME_TOKEN"] },
        ...(ownerDm ? { ownerDm } : {}),
      },
    },
    extra: {
      baseEnv: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        OWNER_THING: "x",
        ACME_TOKEN: "t0k3n",
        LARK_APP_SECRET: SECRET,
      },
      writeGrants: {
        folders: () => [notes],
        ask: () => ({ refused: "no card in this test" }),
        supersede: () => false,
      } as unknown as NonNullable<SessionManagerOptions["writeGrants"]>,
      ...extra,
    },
  });
  return { h, notes };
}

describe("whenMarked: keep, credentials locked (the default sub-option)", () => {
  it("the marked session keeps the web, the network and its grants; its credentials lock in one silent restart", async () => {
    const { h, notes } = keptWorld({ whenMarked: "keep" });
    const { q, sid } = await started(h, "e1", dm("read this page and tell me what it says"));
    // Clean: the owner's options, and the variable the owner passes on purpose.
    assert.ok((q.options.tools as string[]).includes("WebFetch"));
    assert.ok(allowWrite(q).includes(notes));
    assert.equal(q.options.env?.ACME_TOKEN, "t0k3n");
    for (const c of credentials(h.home)) assert.ok(!denyRead(q).includes(c), `clean: ${c}`);
    await readPage(q);
    assert.equal(getSession(h.db, sid)?.outsideContent, true, "the mark is still recorded");
    // The call after the mark is refused while the process restarts to lock the credentials.
    const cut = await q.pre("Read", { file_path: "/etc/hosts" }, "r1");
    assert.equal(cut.permissionDecision, "deny");
    assert.match(String(cut.permissionDecisionReason), /restarting it to lock the owner's credentials/);
    const next = await restarted(h, q, sid);
    assert.equal(next.options.resume, getSession(h.db, sid)?.sdkSessionId);
    // The kept owner: the web, the floor's hosts and the granted folder stay.
    const tools = next.options.tools as string[];
    assert.ok(tools.includes("WebFetch") && tools.includes("WebSearch"), tools.join(","));
    assert.deepEqual([...(network(next).allowedDomains as string[])].sort(), [
      "*.example.internal",
      "example.internal",
    ]);
    assert.ok(allowWrite(next).includes(notes), "grants kept");
    // Credentials locked: the secrets row denied, the passed credential variable dropped, the rest of the
    // owner's environment kept.
    for (const c of credentials(h.home)) assert.ok(denyRead(next).includes(c), `locked: ${c}`);
    assert.equal(next.options.env?.ACME_TOKEN, undefined);
    assert.equal(next.options.env?.OWNER_THING, "x", "the owner's shell, not fushid's basics");
    // The turn carries on, told what changed; the web and the internal host run with no card.
    await until(() => next.prompts.length === 1);
    assert.equal(next.prompts[0]?.message.content, keptRestartedInput(WEB));
    const fetched = await next.pre(
      "WebFetch",
      { url: "https://example.internal/runbook", prompt: "x" },
      "f1",
    );
    assert.equal(fetched.permissionDecision, "allow", String(fetched.permissionDecisionReason));
    assert.equal((await next.pre("WebSearch", { query: "error 503" }, "s1")).permissionDecision, "allow");
    assert.equal(h.approvals.pending().length, 0, "no card for either");
    // A write in the granted folder needs no card.
    const wrote = await next.pre("Write", { file_path: `${notes}/todo.md`, content: "x" }, "w1");
    assert.equal(wrote.permissionDecision, "allow", String(wrote.permissionDecisionReason));
    // A credential file stays unreadable to the file tools.
    const key = await next.pre("Read", { file_path: `${h.home}/.ssh/id_ed25519` }, "k1");
    assert.equal(key.permissionDecision, "deny");
    await finish(h, next, sid);
    await settle();
    // The owner hears the kept notice once, never the restricted one, and no restart message.
    const texts = h.chat.texts();
    assert.equal(texts.filter((t) => t === keptMarkLine().text).length, 1, texts.join("\n"));
    assert.equal(texts.filter((t) => t === markLine().text).length, 0);
    assert.ok(!texts.some((t) => /restart/i.test(t)), texts.join("\n"));
    const decisions = h.db.prepare("SELECT decision FROM audit WHERE kind = 'session.tainted'").all();
    assert.deepEqual(
      decisions.map((r) => r.decision),
      ["restart"],
    );
  });

  it("outgoing actions still need the owner: a post on a card, a group-safe entry and a group job refused; a push carded", async () => {
    const { h } = keptWorld({ whenMarked: "keep" }, { groups: () => [{ chatId: GROUP, kind: "team" }] });
    const { q, sid } = await started(
      h,
      "e1",
      dm("look at this and post a summary", {
        quoted: { sender: ALICE, senderIsOwner: false, text: "alert text" },
      }),
    );
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    // The turn's own message marked it: it runs in the kept owner from its first process.
    assert.ok((q.options.tools as string[]).includes("WebFetch"));
    for (const [tool, input] of [
      [mcpName("topic_add"), { kind: "note", text: "x", class: "group_safe" }],
      [mcpName("job_draft"), { destination: "oncall", schedule: "daily" }],
    ] as const) {
      const d = await q.pre(tool, input, `o-${tool}`);
      assert.equal(d.permissionDecision, "deny", tool);
      assert.equal(d.permissionDecisionReason, outflowRefusal("message from someone other than the owner"));
    }
    // Owner decision 2026-12-14: a post isn't refused for the mark; it waits on the owner's card.
    const post = q.pre(mcpName("post_to_group"), { group: GROUP, text: "summary" }, "o-post");
    await until(() => h.approvals.pending().length === 1);
    const [postCard] = h.approvals.pending();
    assert.equal(postCard?.action.kind, "group_post");
    assert.equal(postCard?.outsideContent, true);
    h.approvals.decide(
      postCard?.approvalId as string,
      postCard?.actionHash as string,
      "deny",
      "chat",
      "lark:owner",
    );
    assert.equal((await post).permissionDecision, "deny");
    // The post path refuses on its own too: nothing reached the group without the tap.
    const direct = await q.tool("post_to_group", { group: GROUP, text: "summary" });
    assert.equal(direct.isError, true);
    assert.equal(h.chat.sent.filter((s) => s.chatId === GROUP).length, 0);
    // A push sends data out: the owner's card, as in any owner session.
    const push = q.pre("Bash", { command: "git push origin main" }, "p1");
    await until(() => h.approvals.pending().length === 1);
    const [card] = h.approvals.pending();
    assert.equal(card?.kind, "risky_action");
    assert.equal(card?.outsideContent, true, "the card says the session read outside content");
    h.approvals.decide(card?.approvalId as string, card?.actionHash as string, "deny", "chat", "lark:owner");
    assert.equal((await push).permissionDecision, "deny");
    // A reply still goes.
    assert.equal((await q.pre(mcpName("reply"), { text: "here" }, "r1")).permissionDecision, "allow");
    await finish(h, q, sid);
    await settle();
    // The turn's end tells the owner what was refused, how to send it on, and that a post goes on a card.
    assert.ok(
      h.chat.texts().some((t) => t === outflowLine("message from someone other than the owner", true)),
      h.chat.texts().join("\n"),
    );
  });

  it("a memory fact the kept session writes takes the owner's tap and carries the mark", async () => {
    const { h } = keptWorld({ whenMarked: "keep" });
    const { q, sid } = await started(
      h,
      "e1",
      dm("remember this", { quoted: { sender: ALICE, senderIsOwner: false, text: "alert text" } }),
    );
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    const r = await q.tool("remember", {
      type: "other",
      title: "Payments oncall",
      text: "Payments oncall handles checkout.",
    });
    assert.match(r.text, /waiting for the owner's confirmation/);
    const a = h.approvals.list({ status: "pending" }, undefined, 10)[0]?.item;
    assert.equal(a?.kind, "memory_write");
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "approve", "chat", "lark:owner");
    await until(() => factMark(h.db, "persona", "payments-oncall") !== undefined);
    assert.equal(factMark(h.db, "persona", "payments-oncall"), "a memory fact a marked session wrote");
  });
});

describe("whenMarked: keep, credentialsWhenMarked: open", () => {
  it("no restart at the mark: the same process runs on, with the web, the network, grants and credentials", async () => {
    const { h, notes } = keptWorld(
      { whenMarked: "keep", credentialsWhenMarked: "open" },
      { groups: () => [{ chatId: GROUP, kind: "team" }] },
    );
    const { q, sid } = await started(h, "e1", dm("read this page"));
    await readPage(q);
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    // The next call runs in the same process: nothing to restart into.
    assert.equal((await q.pre("Read", { file_path: "/etc/hosts" }, "r1")).permissionDecision, "allow");
    const fetched = await q.pre("WebFetch", { url: "https://example.internal/runbook", prompt: "x" }, "f1");
    assert.equal(fetched.permissionDecision, "allow", String(fetched.permissionDecisionReason));
    // Credentials open: a key read is the owner's card, as in a clean session, not refused outright.
    const key = q.pre("Read", { file_path: `${h.home}/.ssh/id_ed25519` }, "k1");
    await until(() => h.approvals.pending().length === 1);
    const [card] = h.approvals.pending();
    h.approvals.decide(card?.approvalId as string, card?.actionHash as string, "deny", "chat", "lark:owner");
    assert.equal((await key).permissionDecision, "deny");
    for (const c of credentials(h.home)) assert.ok(!denyRead(q).includes(c), `open: ${c}`);
    await settle();
    assert.equal(q.closed, false);
    assert.equal(q.flagSettings.length, 0, "nothing narrowed live");
    assert.equal(h.sdk.queries.length, 1);
    assert.ok(allowWrite(q).includes(notes));
    // Outflows still need the owner: a post goes on the owner's card (owner decision 2026-12-14).
    const post = q.pre(mcpName("post_to_group"), { group: GROUP, text: "x" }, "p1");
    await until(() => h.approvals.pending().length === 1);
    const [postCard] = h.approvals.pending();
    assert.equal(postCard?.action.kind, "group_post");
    h.approvals.decide(
      postCard?.approvalId as string,
      postCard?.actionHash as string,
      "deny",
      "chat",
      "lark:owner",
    );
    assert.equal((await post).permissionDecision, "deny");
    await finish(h, q, sid);
    // A later process opens in the kept owner with the credentials open: the clean owner's shape.
    h.mgr.deliver("e1", dm("and now?"));
    await until(() => q.prompts.length === 2);
    assert.equal(h.sdk.queries.length, 1);
    await settle();
    assert.equal(h.chat.texts().filter((t) => t === keptMarkLine().text).length, 1);
    const decisions = h.db.prepare("SELECT decision FROM audit WHERE kind = 'session.tainted'").all();
    assert.deepEqual(
      decisions.map((r) => r.decision),
      ["kept"],
    );
  });

  it("a new process of a marked session opens with the credentials and the passed variable", async () => {
    const { h } = keptWorld({ whenMarked: "keep", credentialsWhenMarked: "open" });
    const { q, sid } = await started(
      h,
      "e1",
      dm("look", { quoted: { sender: ALICE, senderIsOwner: false, text: "x" } }),
    );
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    for (const c of credentials(h.home)) assert.ok(!denyRead(q).includes(c), `open: ${c}`);
    assert.equal(q.options.env?.ACME_TOKEN, "t0k3n");
    assert.ok((q.options.tools as string[]).includes("WebSearch"));
  });
});

describe("the owner rules under keep (owner decision 2026-12-13)", () => {
  const append = (q: FakeQuery) => (q.options.systemPrompt as { append: string }).append;
  const BLOCKS = "which blocks both tools until the owner sends `/fushi new`";

  it("a keep session isn't told that reading a pack folder blocks pack changes until /fushi new", async () => {
    for (const credentialsWhenMarked of ["locked", "open"]) {
      const { h } = keptWorld({ whenMarked: "keep", credentialsWhenMarked });
      const { q } = await started(h, "e1", dm("hi"));
      assert.ok(!append(q).includes(BLOCKS), credentialsWhenMarked);
      assert.ok(append(q).includes("on a card that warns that this chat read outside content"));
      assert.ok(append(q).includes(OWNER_RULES_KEPT));
    }
  });

  it("a restrict session (the default) keeps today's lines, and the two rule sets differ only there", async () => {
    const { h } = keptWorld();
    const { q } = await started(h, "e1", dm("hi"));
    assert.ok(append(q).includes(BLOCKS));
    assert.ok(append(q).includes(OWNER_RULES));
    const [a, b] = [OWNER_RULES.split("\n"), OWNER_RULES_KEPT.split("\n")];
    assert.equal(a.length, b.length);
    // The pack rule's reason, and the group post card (owner decision 2026-12-14).
    assert.deepEqual(
      a.flatMap((l, i) => (l === b[i] ? [] : [i])),
      [
        a.findIndex((l) => l.startsWith("Your packs:")),
        a.findIndex((l) => l.startsWith("The groups FUSHI is in:")),
      ],
    );
    const groups = b.find((l) => l.startsWith("The groups FUSHI is in:")) ?? "";
    assert.match(groups, /each post goes to the owner on a card that shows the group and the exact text/);
  });
});

describe("whenMarked: restrict (the default) is unchanged", () => {
  it("absent or restrict: the marked session restarts restricted and hears the restricted notice", async () => {
    for (const ownerDm of [undefined, { whenMarked: "restrict" }]) {
      const { h, notes } = keptWorld(ownerDm);
      const { q, sid } = await started(h, "e1", dm("read this page"));
      await readPage(q);
      await q.pre("Read", { file_path: "/etc/hosts" }, "r1");
      const next = await restarted(h, q, sid);
      const tools = next.options.tools as string[];
      assert.ok(!tools.includes("WebFetch") && !tools.includes("WebSearch"));
      assert.deepEqual(network(next), { allowedDomains: [], strictAllowlist: true });
      assert.ok(!allowWrite(next).includes(notes));
      assert.equal(next.options.env?.OWNER_THING, undefined);
      await finish(h, next, sid);
      await settle();
      assert.equal(h.chat.texts().filter((t) => t === markLine().text).length, 1);
      assert.equal(h.chat.texts().filter((t) => t === keptMarkLine().text).length, 0);
    }
  });
});

describe("whenMarked: keep leaves groups, job runs and coding sessions as they are", () => {
  it("only the owner's own DM, never a job run: the registry's answer", () => {
    const keep = { whenMarked: "keep", credentialsWhenMarked: "locked" } as const;
    assert.deepEqual(keepWhenMarked("owner", false, keep), { credentials: "locked" });
    assert.deepEqual(keepWhenMarked("owner", false, { ...keep, credentialsWhenMarked: "open" }), {
      credentials: "readable",
    });
    assert.equal(keepWhenMarked("owner", true, keep), undefined, "a job run");
    assert.equal(keepWhenMarked("group", false, keep), undefined);
    assert.equal(keepWhenMarked("coding", false, keep), undefined);
    assert.equal(keepWhenMarked("owner", false, { ...keep, whenMarked: "restrict" }), undefined);
    assert.equal(keepWhenMarked("owner", false, undefined), undefined);
  });

  it("a DM job run seeded by marked text starts in the tainted owner", async () => {
    const { h } = keptWorld({ whenMarked: "keep" });
    const sid = h.mgr.start({
      episodeId: "ej",
      chatId: DM,
      profile: "owner",
      first: [
        dm('[scheduled run] Job j1 "Digest". Brief (from the owner): send me a digest', {
          sender: "fushid",
          senderIsOwner: false,
          scheduled: { kind: "job", jobId: "j1", ownerSetUp: true, outside: JOB_DRAFTED_OUTSIDE },
        }),
      ],
      job: { jobId: "j1", slot: "2026-11-12T10:00", minutes: 10, usd: 1 },
    });
    await until(() => h.sdk.queries.length === 1 && h.sdk.last.prompts.length === 1);
    const q = h.sdk.last;
    q.emit(init("sdk-ej"));
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    const tools = q.options.tools as string[];
    assert.ok(!tools.includes("WebFetch") && !tools.includes("WebSearch"), tools.join(","));
    assert.deepEqual(network(q), { allowedDomains: [], strictAllowlist: true });
    for (const c of credentials(h.home)) assert.ok(denyRead(q).includes(c), `locked: ${c}`);
    const web = await q.pre("WebSearch", { query: "x" }, "s1");
    assert.equal(web.permissionDecision, "deny");
  });

  it("a group session's options are the same with keep as without", async () => {
    const shape = async (ownerDm?: OwnerDm) => {
      const { h } = keptWorld(ownerDm);
      const { q } = await started(h, "g1", grp("p99?"));
      const {
        abortController: _a,
        spawnClaudeCodeProcess: _s,
        hooks: _h,
        mcpServers: _m,
        ...rest
      } = q.options;
      return JSON.stringify(rest)
        .replaceAll(h.home, "<home>")
        .replace(/sessions\/s\d+\//g, "sessions/<id>/")
        .replace(/"FUSHI_RUN":"[^"]*"/, '"FUSHI_RUN":"<run>"');
    };
    assert.equal(await shape({ whenMarked: "keep", credentialsWhenMarked: "open" }), await shape());
  });

  it("a coding session in a keep world: marked, it keeps its process, tools and locked credentials", async () => {
    const { h, q, sid } = await codingStarted({
      persona: PersonaConfig.parse({
        sessions: { ownerDm: { whenMarked: "keep", credentialsWhenMarked: "open" } },
      }),
    });
    const before = { tools: q.options.tools, sandbox: JSON.stringify(q.options.sandbox) };
    for (const c of credentials(h.home)) assert.ok(denyRead(q).includes(c), `locked: ${c}`);
    await readPage(q);
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    assert.equal((await q.pre("Read", { file_path: "/etc/hosts" }, "r1")).permissionDecision, "allow");
    await settle();
    assert.equal(q.closed, false);
    assert.equal(h.sdk.queries.length, 1);
    assert.deepEqual({ tools: q.options.tools, sandbox: JSON.stringify(q.options.sandbox) }, before);
    // A coding session is never offered the owner's choice: no variant, whatever the config says.
    assert.equal(
      keepWhenMarked("coding", false, { whenMarked: "keep", credentialsWhenMarked: "open" }),
      undefined,
    );
    assert.equal(
      profileDef("coding", { outside: true, keep: { credentials: "readable" } }).sandbox.credentials,
      "locked",
    );
    assert.equal(current(h, q, sid), q);
  });
});

describe("the kept owner in the registry and the Rule of Two", () => {
  it("keeps the clean built-ins, network and grants; locked credentials drop the passed variables", () => {
    const clean = profileDef("owner", { outside: false });
    const locked = profileDef("owner", { outside: true, keep: { credentials: "locked" } });
    const open = profileDef("owner", { outside: true, keep: { credentials: "readable" } });
    const tainted = profileDef("owner", { outside: true });
    assert.deepEqual([...locked.tools.builtin], [...clean.tools.builtin]);
    assert.equal(locked.sandbox.network, "floor");
    assert.equal(locked.sandbox.grants, true);
    assert.equal(locked.sandbox.credentials, "locked");
    assert.equal(locked.env, "ownerMinusCredentials");
    assert.deepEqual(locked.ruleOfTwo, tainted.ruleOfTwo, "the same outflows");
    // Open: the clean owner's shape, so no restart at the mark.
    assert.equal(variantKey(open), variantKey(clean));
    assert.notEqual(variantKey(locked), variantKey(clean));
    assert.notEqual(variantKey(tainted), variantKey(locked));
    // A mark without the owner's choice is the tainted owner (fail closed), and a clean one ignores it.
    assert.equal(profileDef("owner", { outside: false, keep: { credentials: "locked" } }), clean);
  });

  it("the web is let through and a post is carded; every other outflow is refused or carded as for the tainted owner", () => {
    for (const tool of ["WebFetch", "WebSearch"]) {
      assert.equal(taintedRefusal(tool, {}, "x", "owner", true), undefined, tool);
      assert.equal(taintedRefusal(tool, {}, "x", "owner")?.decision, "refuse", tool);
    }
    // Owner decision 2026-12-14: the kept owner's post goes on the owner's card; the tainted owner's is refused.
    assert.deepEqual(taintedRefusal(mcpName("post_to_group"), {}, "x", "owner", true), { decision: "card" });
    assert.equal(taintedRefusal(mcpName("post_to_group"), {}, "x", "owner")?.decision, "refuse");
    assert.equal(
      taintedRefusal(mcpName("topic_add"), { class: "group_safe" }, "x", "owner", true)?.decision,
      "refuse",
    );
    assert.equal(
      taintedRefusal(mcpName("job_draft"), { destination: "ops" }, "x", "owner", true)?.decision,
      "refuse",
    );
    assert.deepEqual(taintedRefusal(mcpName("research"), { question: "q" }, "x", "owner", true), {
      decision: "card",
    });
  });
});

describe("the host card of a session that keeps its network (owner decision 2026-12-13)", () => {
  function access(keeps: boolean) {
    const h = harness();
    const cards: Array<{ summary: string; buttons: string[] }> = [];
    const a = new HostAccess({
      db: h.db,
      audit: h.audit,
      configFile: h.paths.personaConfigFile,
      internalHosts: ["example.internal"],
      hostKinds: { private: ["example.internal"], multiTenant: [], credentialed: [] },
      owner: {
        sendCard: async (build: (chatId: string) => unknown) => {
          const m = build(DM) as { summary: string; buttons?: Array<{ label: string }> };
          cards.push({ summary: m.summary, buttons: (m.buttons ?? []).map((b) => b.label) });
          return { ok: true, sent: { chatId: DM, messageId: `lark:om_h${cards.length}` } };
        },
      } as never,
      out: { edit: async () => ({ ok: true }) } as never,
      ownerId: () => "lark:owner",
      sessions: { addNote: () => {}, widened: () => {} },
      outside: () => true,
      keeps: () => keeps,
    });
    return { a, cards, h };
  }

  it("a marked session that keeps its network: a clean card, the warning first; the allow it got stays", async () => {
    const { a, cards } = access(true);
    await a.blocked({ sessionId: "s1", hosts: ["ci.example.net"], source: "Bash: curl" });
    assert.equal(cards.length, 1);
    assert.equal(cards[0]?.summary.split("\n")[0], HOST_FROM_OUTSIDE);
    assert.deepEqual(cards[0]?.buttons, ["Allow for sessions", "Allow for this session", "Deny"]);
    assert.deepEqual(a.sessionHosts("s1"), ["example.internal"]);
  });

  it("a marked session that doesn't keep it: Deny only, no warning line", async () => {
    const { a, cards } = access(false);
    await a.blocked({ sessionId: "s1", hosts: ["ci.example.net"], source: "Bash: curl" });
    assert.deepEqual(cards[0]?.buttons, ["Deny"]);
    assert.ok(!cards[0]?.summary.includes(HOST_FROM_OUTSIDE));
  });
});
