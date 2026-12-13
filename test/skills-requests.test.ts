// Skills, through FUSHI (owner decision 2026-12-02): an owner DM session's `skills_list` reads what the skills
// command reads, bounded; its `skills_request` is refused before any card unless it's on the owner's own
// message in the DM, from a clean session, naming a known action, kind and skills (each once, no two of one
// name) with something to change. A change is held on a card fushid wrote, with the input it pinned (each
// skill's lock entry and exactly where it resolved), stored with the approval; the tap applies exactly that,
// once, through the same enable/disable as `/fushi skills` (a lock backup, an audit row each), and only if
// each skill still resolves where the card said. `check` needs no tap, once a turn. Against real pinned sources
// (temp git repos) and the session manager on the fake Agent SDK.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { OutboundMessage } from "../src/core/adapter/contract.ts";
import { ApprovalDesk, CHANGE_FROM_OUTSIDE } from "../src/core/approvals/desk.ts";
import type { AuditLog } from "../src/core/audit/index.ts";
import { GitError, realSourceGit } from "../src/core/packs/git.ts";
import { LockSource } from "../src/core/packs/lock.ts";
import { catalogueLines, SkillManager, showLines } from "../src/core/packs/manage.ts";
import {
  asSkillRequest,
  LIST_MAX_CHARS,
  type SkillRequestInput,
  SkillRequests,
} from "../src/core/packs/requests.ts";
import { SkillSets } from "../src/core/packs/skillsets.ts";
import { materialise, mirrorDir, sourceSnapshotDir } from "../src/core/packs/sources.ts";
import { getSession, type SessionRow } from "../src/core/registry/index.ts";
import type { SessionManagerOptions } from "../src/core/sessions/manager.ts";
import { skillsKey, skillsRefusal } from "../src/core/sessions/manager-skills.ts";
import { REQUEST_FAILED } from "../src/core/sessions/manager-tools.ts";
import type { Live } from "../src/core/sessions/manager-types.ts";
import { JOB_RUN_EXCLUDED } from "../src/core/sessions/profiles.ts";
import { TOOL_FAILED } from "../src/core/sessions/tools.ts";
import { success, until } from "./support/fake-sdk.ts";
import { git, TempRepo } from "./support/gitrepo.ts";
import {
  ALICE,
  DM,
  dm,
  grp,
  type Harness,
  harness,
  OWNER,
  restarted,
  started,
} from "./support/sessions-world.ts";

const sgit = realSourceGit({ secrets: () => new Map() });
const readGit = realSourceGit({ secrets: () => new Map(), readOnly: true });
const TOOL = "mcp__fushi__skills_request";
const sk = (name: string, desc: string) => `---\nname: ${name}\ndescription: ${desc}\n---\nbody\n`;

async function pin(sourcesDir: string, repo: TempRepo, id: string, commit: string): Promise<void> {
  await sgit.fetch(mirrorDir(sourcesDir, id), repo.dir, "main");
  await materialise({
    git: sgit,
    gitDir: mirrorDir(sourcesDir, id),
    dir: sourceSnapshotDir(sourcesDir, id, commit),
    id,
    plugin: id,
    commit,
  });
}

/**
 * Three pinned sources: `aaa` (knowledge, dup) and `bbb` (knowledge, dup), as the reviewer's probe had them,
 * and `team` (alpha, beta, gamma); a pack's `knowledge`; a lock with team:alpha on for owner sessions.
 */
async function source() {
  const root = mkdtempSync(join(tmpdir(), "fushi-sr-"));
  const sourcesDir = join(root, "sources");
  mkdirSync(sourcesDir, { recursive: true });
  const lockFile = join(root, "lock.yaml");
  const pins: Record<string, string> = {};
  for (const id of ["aaa", "bbb"]) {
    const r = await TempRepo.create();
    pins[id] = await r.commit({
      "skills/knowledge/SKILL.md": sk("knowledge", `SOURCE ${id} knowledge description`),
      "skills/dup/SKILL.md": sk("dup", `SOURCE ${id} dup`),
    });
    await pin(sourcesDir, r, id, pins[id] as string);
  }
  const team = await TempRepo.create();
  const t1 = await team.commit({
    "skills/alpha/SKILL.md": sk("alpha", "The alpha skill."),
    "skills/beta/SKILL.md": sk("beta", "The beta skill."),
    "skills/gamma/SKILL.md": sk("gamma", "The gamma skill."),
  });
  await pin(sourcesDir, team, "team", t1);
  const packDir = join(root, "packs", "kp", "skills", "knowledge");
  mkdirSync(packDir, { recursive: true });
  writeFileSync(join(packDir, "SKILL.md"), sk("knowledge", "PACK knowledge description"));
  const lockText = (teamPin: string) =>
    `sources:\n  aaa: {commit: ${pins.aaa}}\n  bbb: {commit: ${pins.bbb}}\n  team: {commit: ${teamPin}}\nskills:\n  owner:\n    - team:alpha\n  group: []\n`;
  writeFileSync(lockFile, lockText(t1));
  return {
    root,
    sourcesDir,
    lockFile,
    team,
    t1,
    lockText,
    packSkills: [{ pack: "kp", name: "knowledge", dir: packDir }],
  };
}

/** The requests over that source, the manager's audit rows going to `audit`. */
function requestsOver(w: Awaited<ReturnType<typeof source>>, audit: Pick<AuditLog, "write">, web?: TempRepo) {
  const lock = new LockSource({ file: w.lockFile });
  const sets = new SkillSets({
    lock: () => lock.current(),
    sourcesDir: w.sourcesDir,
    packSkills: () => w.packSkills.map((p) => p.name),
  });
  const manager = new SkillManager({
    lockFile: w.lockFile,
    lock,
    snapshot: (id, commit) => sets.snapshot(id, commit),
    configured: () => ["aaa", "bbb", "team"],
    packSkills: () => w.packSkills,
    repos: () => (web ? [{ id: "web", skillsDir: "skills", gitDir: web.gitDir, defaultBranch: "main" }] : []),
    repoGit: readGit,
    audit,
    now: () => new Date("2026-12-02T10:00:00Z"),
  });
  const reads: string[][] = [];
  const checks: Array<string | undefined> = [];
  const requests = new SkillRequests({
    manager,
    read: async (args) => {
      reads.push([...args]);
      if (args[0] === "available") return catalogueLines((await manager.available(args[1])).catalogue);
      if (args[0] === "show") {
        const r = await manager.show(args[1] as string);
        return r.ok ? showLines(r).join("\n") : r.text;
      }
      return "**owner**:\n- team:alpha · team";
    },
    check: async (s) => {
      checks.push(s);
      // Every source: one whose fetch failed, its error git's (which may quote the remote).
      return s === undefined ? "team: the fetch failed (fatal: the remote said hello)." : `${s}: up to date.`;
    },
    configured: () => ["aaa", "bbb", "team"],
  });
  return { lock, manager, requests, reads, checks };
}

const ownerList = (lockFile: string) => {
  const text = readFileSync(lockFile, "utf8");
  return text.slice(text.indexOf("owner:"), text.indexOf("group:"));
};

describe("skills requests: the plan, before any card", () => {
  it("refuses an unknown action, kind or skill, a skill twice by any name, two of one name, nothing to change, too many", async () => {
    const w = await source();
    const { requests } = requestsOver(w, { write: () => 0 });
    const refused = async (i: SkillRequestInput, why: RegExp) => {
      const p = await requests.plan(i);
      assert.equal(p.ok, false, JSON.stringify(i));
      assert.match(p.ok ? "" : p.reason, why);
    };
    assert.deepEqual(asSkillRequest({ action: "wipe", kind: "owner", skills: ["team:beta"] }), {
      refused: "`action` is enable, disable or check",
    });
    assert.deepEqual(asSkillRequest({ action: "enable", skills: "team:beta" }), {
      refused: "`skills` is a list of skill names",
    });
    await refused(
      { action: "enable", kind: "group", skills: ["team:beta"] },
      /Group sessions never get skills/,
    );
    await refused({ action: "enable", kind: "coding/nope", skills: ["team:beta"] }, /No coding repo `nope`/);
    await refused({ action: "enable", kind: "owner", skills: ["team:nope"] }, /No skill nope in team/);
    await refused(
      { action: "enable", kind: "owner", skills: ["team:alpha"] },
      /nothing to change: `team:alpha` is already on for owner/,
    );
    await refused({ action: "disable", kind: "owner", skills: ["team:beta"] }, /already off for owner/);
    await refused(
      { action: "enable", kind: "owner", skills: ["team:beta", "team:beta"] },
      /`team:beta` is named twice$/,
    );
    // One skill by two of its names: the bare name resolves to the one source that has it.
    await refused(
      { action: "enable", kind: "owner", skills: ["beta", "team:beta"] },
      /`team:beta` is named twice \(as `beta` and `team:beta`\)/,
    );
    // The reviewer's probe: two sources' skills of one name can't both load.
    await refused(
      { action: "enable", kind: "owner", skills: ["aaa:dup", "bbb:dup"] },
      /`aaa:dup` and `bbb:dup` are both named dup/,
    );
    await refused(
      { action: "enable", kind: "owner", skills: Array.from({ length: 9 }, (_, i) => `team:s${i}`) },
      /at most 8 skills/,
    );
    await refused({ action: "enable", skills: ["team:beta"] }, /name the `kind`/);
    await refused({ action: "enable", kind: "owner", skills: [] }, /at least one skill/);
    await refused(
      { action: "enable", kind: "owner", skills: ["team:beta"], source: "team" },
      /for `check` only/,
    );
    await refused({ action: "check", source: "ghost" }, /no skills source `ghost`/);
    await refused({ action: "check", kind: "owner" }, /takes only `source`/);
    assert.deepEqual(await requests.plan({ action: "check", source: "team" }), { ok: true });
  });

  it("the card: each skill, exactly where it resolved and its own description; the pinned input", async () => {
    const w = await source();
    const { requests } = requestsOver(w, { write: () => 0 });
    const p = await requests.plan({ action: "enable", kind: "owner", skills: ["team:beta", "team:alpha"] });
    assert.ok(p.ok && p.plan);
    assert.deepEqual(p.plan.input, {
      action: "enable",
      kind: "owner",
      skills: ["team:beta"],
      planned: [{ entry: "team:beta", place: `source team@${w.t1} skills/beta` }],
    });
    assert.deepEqual(p.plan.shown, {
      kind: "skills_request",
      title: "Enable a skill for owner sessions?",
      summary: "lock.yaml: enable `team:beta` for owner sessions",
      detail: `lock.yaml: enable \`team:beta\` for owner sessions\n- \`team:beta\` · team at ${w.t1.slice(0, 12)} (skills/beta) · The beta skill.`,
      run: "Enable",
    });
    assert.deepEqual(p.plan.reasons, [
      "Already on, unchanged: `team:alpha`.",
      "lock.yaml is backed up beside it first, and each change is audited.",
      "This conversation restarts after its turn with the new set (it carries on where it was); other conversations keep theirs until `/fushi new`.",
    ]);
    // The reviewer's probe: a bare pack skill's card shows the pack's own description, not a source's.
    const pack = await requests.plan({ action: "enable", kind: "owner", skills: ["knowledge"] });
    assert.ok(pack.ok && pack.plan);
    assert.match(pack.plan.shown.detail, /- `knowledge` · pack kp · PACK knowledge description$/);
    assert.equal(
      pack.plan.input.planned[0]?.place,
      "pack kp knowledge",
      "no absolute folder in the session's view",
    );
    const off = await requests.plan({ action: "disable", kind: "owner", skills: ["team:alpha"] });
    assert.ok(off.ok && off.plan);
    assert.equal(off.plan.shown.title, "Disable a skill for owner sessions?");
    assert.match(off.plan.shown.detail, /- `team:alpha` · team at .* \(skills\/alpha\) · The alpha skill\.$/);
  });

  it("the tap applies exactly the pinned entries, and nothing if one now resolves elsewhere or the input isn't the card's", async () => {
    const w = await source();
    const { requests } = requestsOver(w, { write: () => 0 });
    const p = await requests.plan({ action: "enable", kind: "owner", skills: ["beta", "team:gamma"] });
    assert.ok(p.ok && p.plan);
    // A pinned input with an entry the card didn't show.
    const forged = await requests.run(
      { ...p.plan.input, skills: ["team:alpha", "team:gamma"] },
      "owner (a1)",
    );
    assert.deepEqual(forged, {
      ok: false,
      changed: false,
      text: "Not applied: this request isn't the one its card showed.",
    });
    // The source moves on after the card: team is pinned at a new commit.
    const t2 = await w.team.commit({ "skills/beta/SKILL.md": sk("beta", "The beta skill, v2.") });
    await pin(w.sourcesDir, w.team, "team", t2);
    writeFileSync(w.lockFile, w.lockText(t2));
    const moved = await requests.run(p.plan.input, "owner (a1)");
    assert.equal(moved.ok, false);
    assert.equal(moved.changed, false);
    assert.match(moved.text, /^Not applied: `team:beta`, `team:gamma` no longer resolve where the card said/);
    assert.doesNotMatch(ownerList(w.lockFile), /team:beta|team:gamma/);
    // Planned again at the new pin, it applies exactly those entries.
    const again = await requests.plan({ action: "enable", kind: "owner", skills: ["beta", "team:gamma"] });
    assert.ok(again.ok && again.plan);
    const ran = await requests.run(again.plan.input, "owner (a2)");
    assert.equal(ran.ok, true, ran.text);
    assert.match(ownerList(w.lockFile), /team:beta[\s\S]*team:gamma/);
  });

  it("a disable needs only the entry still on: a pin move after its card doesn't stop it; an entry gone off does", async () => {
    const w = await source();
    const { requests } = requestsOver(w, { write: () => 0 });
    const p = await requests.plan({ action: "disable", kind: "owner", skills: ["team:alpha"] });
    assert.ok(p.ok && p.plan);
    const t2 = await w.team.commit({ "skills/alpha/SKILL.md": sk("alpha", "The alpha skill, v2.") });
    await pin(w.sourcesDir, w.team, "team", t2);
    writeFileSync(w.lockFile, w.lockText(t2));
    const ran = await requests.run(p.plan.input, "owner (a1)");
    assert.equal(ran.ok, true, ran.text);
    assert.doesNotMatch(ownerList(w.lockFile), /team:alpha/);
    assert.deepEqual(await requests.run(p.plan.input, "owner (a1)"), {
      ok: false,
      changed: false,
      text: "Not applied: `team:alpha` is already off for owner. Nothing changed; ask again for a new card.",
    });
    // A refusal's own full stop isn't doubled.
    const gone = await requests.run(
      {
        action: "enable",
        kind: "owner",
        skills: ["team:nope"],
        planned: [{ entry: "team:nope", place: "x" }],
      },
      "owner (a2)",
    );
    assert.match(gone.text, /^Not applied: No skill nope in team/);
    assert.doesNotMatch(gone.text, /\.\./);
  });

  it("a repo's own skill is pinned by its folder's content: an unrelated fetch keeps the card, a change to the skill stops it", async () => {
    const w = await source();
    const web = await TempRepo.create();
    await web.commit({ "skills/lint/SKILL.md": sk("lint", "The lint skill."), "README.md": "web\n" });
    const fetched = () => git(["update-ref", "refs/remotes/origin/main", "HEAD"], web.dir);
    await fetched();
    const { requests } = requestsOver(w, { write: () => 0 }, web);
    const first = await requests.plan({ action: "enable", kind: "coding/web", skills: ["lint"] });
    assert.ok(first.ok && first.plan);
    assert.match(first.plan.input.planned[0]?.place ?? "", /^repo web lint [0-9a-f]{16}$/);
    assert.match(
      first.plan.shown.detail,
      /- `lint` · web's own \(read at each session's base commit\) · The lint skill\.$/,
    );
    // The skill itself changes after the card: the tap refuses.
    await web.commit({ "skills/lint/SKILL.md": sk("lint", "The lint skill, now running everything.") });
    await fetched();
    const stale = await requests.run(first.plan.input, "owner (a1)");
    assert.equal(stale.ok, false);
    assert.match(stale.text, /`lint` no longer resolves where the card said/);
    // A fresh card, then a fetch that touches only other files: the tap applies it.
    const second = await requests.plan({ action: "enable", kind: "coding/web", skills: ["lint"] });
    assert.ok(second.ok && second.plan);
    await web.commit({ "README.md": "web, again\n", "src/app.ts": "export {};\n" });
    await fetched();
    const ran = await requests.run(second.plan.input, "owner (a2)");
    assert.equal(ran.ok, true, ran.text);
    assert.match(readFileSync(w.lockFile, "utf8"), /coding\/web:[\s\S]*lint/);
  });

  it("skills_list: the read verbs only, bounded", async () => {
    const w = await source();
    const { requests, reads } = requestsOver(w, { write: () => 0 });
    assert.match((await requests.list({ view: "available", source: "team" })).text, /team:beta/);
    assert.match((await requests.list({ view: "show", skill: "team:beta" })).text, /The beta skill/);
    assert.equal((await requests.list({ view: "show" })).ok, false);
    await requests.list({});
    assert.deepEqual(reads, [["available", "team"], ["show", "team:beta"], []]);
    const long = new SkillRequests({
      manager: requestsOver(w, { write: () => 0 }).manager,
      read: async () => "x".repeat(LIST_MAX_CHARS + 500),
      check: async () => "",
      configured: () => [],
    });
    const cut = await long.list({ view: "available" });
    assert.ok(cut.text.length < LIST_MAX_CHARS + 200);
    assert.match(cut.text, new RegExp(`cut at ${LIST_MAX_CHARS} characters of ${LIST_MAX_CHARS + 500}`));
  });
});

/** An owner DM session world with the skills requests wired, and the approval desk making the cards. */
/** A user-level pack tool whose result marks an owner session (its logs). */
const LOG_LINES = `tools:
  - name: log_lines
    description: Recent log lines for a service.
    args:
      service: { type: string, maxLen: 100 }
    command: [echo, "{service}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: user-level
    profiles: [owner]
`;

async function sessionWorld(o: { manifest?: string; persona?: Record<string, unknown> } = {}) {
  const w = await source();
  let requests: SkillRequests | undefined;
  const h: Harness = harness({
    ...(o.manifest ? { manifest: o.manifest } : {}),
    ...(o.persona ? { persona: o.persona } : {}),
    extra: {
      skillRequests: {
        list: (i) => (requests as SkillRequests).list(i),
        plan: (i) => (requests as SkillRequests).plan(i),
        run: (i, by) => (requests as SkillRequests).run(i, by),
      },
    },
  });
  const r = requestsOver(w, h.audit);
  requests = r.requests;
  const cards: OutboundMessage[] = [];
  new ApprovalDesk({
    db: h.db,
    approvals: h.approvals,
    audit: h.audit,
    owner: {
      chatId: () => DM,
      sendCard: async (build) => {
        cards.push(build(DM));
        return { ok: true, sent: { chatId: DM, messageId: `lark:om_a${cards.length}` } };
      },
      send: async () => ({ ok: true, sent: { chatId: DM, messageId: "lark:om_t" } }),
    },
    out: { edit: async (_c, messageId) => ({ ok: true, sent: { chatId: DM, messageId } }) },
    ownerId: () => OWNER,
    connected: () => true,
    notify: () => {},
    addNote: () => {},
    repos: () => [],
  });
  const pending = () => h.approvals.list({ status: "pending" }, undefined, 10).map((x) => x.item);
  const rows = (kind: string) =>
    h.db
      .prepare("SELECT actor, decision, refs FROM audit WHERE kind = ? ORDER BY audit_id")
      .all(kind) as Array<{
      actor: string;
      decision: string;
      refs: string;
    }>;
  return { w, h, r, cards, pending, rows };
}

describe("skills_request in an owner DM session: the guard, the card, the tap", () => {
  it("not the owner's own message: refused, no card; then held for the tap, run once as pinned, a replay asks again", async () => {
    const { w, h, cards, pending, rows } = await sessionWorld();
    const input = { action: "enable", kind: "owner", skills: ["beta"] };
    // An alert's turn, and another person's message in the DM, aren't the owner's own words (each also marks
    // its session, which is refused anyway: the last test).
    for (const [episode, turn] of [
      ["e0", dm("disk alert", { alert: true })],
      ["e00", dm("someone else", { sender: ALICE, senderIsOwner: false })],
    ] as const) {
      const { q: x } = await started(h, episode, turn);
      assert.ok(x.toolNames().includes("skills_request") && x.toolNames().includes("skills_list"));
      const r = await x.pre(TOOL, input, `t-${episode}`);
      assert.equal(r.permissionDecision, "deny");
      assert.match(String(r.permissionDecisionReason), /owner's own message/);
    }
    assert.equal(pending().length, 0, "no card for either");

    const { q, sid } = await started(h, "e1", dm("turn on the beta skill"));
    const bad = await q.pre(TOOL, { action: "wipe", kind: "owner", skills: ["beta"] }, "t1");
    assert.equal(bad.permissionDecision, "deny");
    assert.match(String(bad.permissionDecisionReason), /not asked: `action` is enable, disable or check/);
    const d = q.pre(TOOL, input, "t2");
    await until(() => pending().length === 1 && cards.length === 1);
    const [a] = pending();
    const pinned = {
      action: "enable",
      kind: "owner",
      skills: ["team:beta"],
      planned: [{ entry: "team:beta", place: `source team@${w.t1} skills/beta` }],
    };
    const card = cards[0] as Extract<OutboundMessage, { form: "approval" }>;
    assert.equal(card.title, "Enable a skill for owner sessions?");
    assert.equal(
      card.action,
      `lock.yaml: enable \`team:beta\` for owner sessions\n- \`team:beta\` · team at ${w.t1.slice(0, 12)} (skills/beta) · The beta skill.`,
    );
    assert.deepEqual(
      card.buttons?.map((b) => b.label),
      ["Enable", "No"],
    );
    assert.deepEqual(a?.riskReasons, [
      "lock.yaml is backed up beside it first, and each change is audited.",
      "This conversation restarts after its turn with the new set (it carries on where it was); other conversations keep theirs until `/fushi new`.",
    ]);
    // The card's text and the pinned input are the approval's own: what a restart re-renders from.
    const act = h.approvals.action(a?.approvalId as string);
    assert.ok(act?.kind === "tool_call");
    assert.deepEqual(act.input, pinned);
    assert.equal(act.publish?.run, "Enable");
    assert.equal(a?.action.kind, "skills_request", "listed as a skills request, not a publish");
    assert.match(card.summary, /in the owner's DM, on your own message/);
    assert.match((await q.tool("skills_request", pinned)).text, /owner's tap/, "nothing runs before the tap");
    assert.doesNotMatch(ownerList(w.lockFile), /team:beta/);
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "approve", "chat", OWNER);
    const allowed = await d;
    assert.equal(allowed.permissionDecision, "allow");
    assert.deepEqual(allowed.updatedInput, pinned, "exactly the pinned input runs");
    // The session's own spelling of the request isn't the approved one.
    assert.match((await q.tool("skills_request", input)).text, /owner's tap/);
    assert.equal(
      skillsKey({ ...pinned, skills: ["team:beta"] }),
      skillsKey(JSON.parse(JSON.stringify(pinned))),
    );
    const ran = await q.tool("skills_request", pinned);
    assert.equal(ran.isError, false, ran.text);
    assert.match(ran.text, /Enabled `team:beta` for owner sessions/);
    assert.match(ran.text, /This conversation restarts after this turn with the new set/);
    assert.match(ownerList(w.lockFile), /team:beta/);
    assert.equal(readdirSync(w.root).filter((n) => n.includes(".pre-skills-")).length, 1, "one backup");
    const enabled = rows("skills.enable");
    assert.equal(enabled.length, 1);
    assert.equal(enabled[0]?.decision, "written");
    assert.equal(enabled[0]?.actor, `owner (${a?.approvalId})`);
    const asked = rows("skills.request");
    assert.equal(asked.length, 1);
    assert.equal(asked[0]?.actor, sid);
    assert.equal(asked[0]?.decision, "done");
    assert.deepEqual(JSON.parse(asked[0]?.refs as string), {
      action: "enable",
      kind: "owner",
      skills: ["team:beta"],
      approvalId: a?.approvalId,
      changed: true,
    });
    // A replay of the approved call asks again (the approval was used); nothing more is written.
    assert.match((await q.tool("skills_request", pinned)).text, /owner's tap/);
    assert.equal(rows("skills.enable").length, 1);
    // Planned again, it changes nothing now: refused before any card.
    const again = await q.pre(TOOL, input, "t3");
    assert.equal(again.permissionDecision, "deny");
    assert.match(String(again.permissionDecisionReason), /nothing to change/);
    // The process restarts after this turn, so the next turn has the new set.
    q.emit(success());
    await until(() => q.closed);
  });

  it("decline: nothing changes; an unknown skill, a no-op or two of one name get no card", async () => {
    const { w, h, cards, pending, rows } = await sessionWorld();
    const { q } = await started(h, "e1", dm("turn on gamma, and turn on alpha"));
    const input = { action: "enable", kind: "owner", skills: ["team:gamma"] };
    const d = q.pre(TOOL, input, "t1");
    await until(() => pending().length === 1);
    const [a] = pending();
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "deny", "chat", OWNER);
    assert.equal((await d).permissionDecision, "deny");
    assert.match((await q.tool("skills_request", input)).text, /owner's tap/);
    assert.doesNotMatch(ownerList(w.lockFile), /team:gamma/);
    assert.equal(rows("skills.enable").length, 0);
    for (const [skills, why] of [
      [["team:alpha"], /nothing to change/],
      [["team:nope"], /No skill nope in team/],
      [["aaa:dup", "bbb:dup"], /both named dup/],
    ] as const) {
      const r = await q.pre(TOOL, { action: "enable", kind: "owner", skills }, `t-${skills[0]}`);
      assert.equal(r.permissionDecision, "deny");
      assert.match(String(r.permissionDecisionReason), why);
    }
    assert.equal(pending().length, 0);
    assert.equal(cards.length, 1, "only the declined change had a card");
    assert.equal(rows("guard.request").filter((x) => x.decision === "deny").length, 3);
  });

  it("check needs no card, once a turn, its real outcome audited; skills_list reads; a group isn't offered either tool", async () => {
    const { h, r, pending, rows } = await sessionWorld();
    const { q, sid } = await started(h, "e1", dm("any skill updates?"));
    const c = await q.pre(TOOL, { action: "check", source: "team" }, "c1");
    assert.equal(c.permissionDecision, "allow");
    const checked = await q.tool("skills_request", { action: "check", source: "team" });
    assert.equal(checked.text, "team: up to date.");
    assert.deepEqual(r.checks, ["team"]);
    assert.equal(pending().length, 0);
    assert.equal(rows("skills.request")[0]?.decision, "done");
    // One check a turn.
    const twice = await q.pre(TOOL, { action: "check" }, "c2");
    assert.equal(twice.permissionDecision, "deny");
    assert.match(String(twice.permissionDecisionReason), /one `check` per turn/);
    assert.match((await q.tool("skills_request", { action: "check" })).text, /one `check` per turn/);
    const list = await q.tool("skills_list", { view: "available" });
    assert.match(list.text, /team:beta/);
    assert.equal(getSession(h.db, sid)?.outsideContent, false, "its own state reads clean");
    // Next turn: a failed fetch is audited as failed, and its error (git's) marks the session.
    q.emit(success());
    await until(() => getSession(h.db, sid)?.turn === "finished");
    h.mgr.deliver("e1", dm("and every source?"));
    await until(() => q.prompts.length === 2);
    const failed = await q.tool("skills_request", { action: "check" });
    assert.match(failed.text, /the fetch failed/);
    assert.equal(rows("skills.request")[1]?.decision, "failed");
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    const { q: g } = await started(h, "g1", grp("what skills do you have?"));
    assert.ok(!g.toolNames().includes("skills_request") && !g.toolNames().includes("skills_list"));
  });

  it("a session that read outside content is refused, whoever asks; a job run is refused and offered neither", async () => {
    const manifest = `tools:
  - name: log_lines
    description: Recent log lines for a service.
    args:
      service: { type: string, maxLen: 100 }
    command: [echo, "{service}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: user-level
    profiles: [owner]
`;
    const { h, pending } = await sessionWorld({ manifest });
    const { q, sid } = await started(h, "e1", dm("check the logs, then turn on beta"));
    await q.hook("PostToolUse", {
      tool_name: "mcp__fushi__log_lines",
      tool_input: { service: "checkout" },
      tool_use_id: "l1",
      tool_response: "",
    });
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    await q.pre("Read", { file_path: "/etc/hosts" }, "r0");
    const next = await restarted(h, q, sid);
    const r = await next.pre(TOOL, { action: "enable", kind: "owner", skills: ["team:beta"] }, "t1");
    assert.equal(r.permissionDecision, "deny");
    assert.match(String(r.permissionDecisionReason), /read outside content.*`\/fushi new`/);
    assert.equal(pending().length, 0);
    assert.ok(JOB_RUN_EXCLUDED.has("skills_request") && JOB_RUN_EXCLUDED.has("skills_list"));
    const job = await skillsRefusal(
      { audit: h.audit },
      { job: { jobId: "j1" }, integrity: { outside: false } } as unknown as Live,
      {} as SessionRow,
      { action: "check" },
    );
    assert.equal(job, "job runs don't change skills");
  });

  it("whenMarked: keep: a marked session's change goes on the card, its first line warning", async () => {
    const { h, cards, pending } = await sessionWorld({
      manifest: LOG_LINES,
      persona: { sessions: { ownerDm: { whenMarked: "keep" } } },
    });
    const { q, sid } = await started(h, "e1", dm("check the logs, then turn on beta"));
    await q.hook("PostToolUse", {
      tool_name: "mcp__fushi__log_lines",
      tool_input: { service: "checkout" },
      tool_use_id: "l1",
      tool_response: "",
    });
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    await q.pre("Read", { file_path: "/etc/hosts" }, "r0");
    const next = await restarted(h, q, sid);
    const d = next.pre(TOOL, { action: "enable", kind: "owner", skills: ["beta"] }, "t1");
    await until(() => pending().length === 1 && cards.length === 1);
    const card = cards[0] as Extract<OutboundMessage, { form: "approval" }>;
    assert.equal(card.summary.split("\n")[0], CHANGE_FROM_OUTSIDE);
    assert.equal(card.title, "Enable a skill for owner sessions?");
    const [a] = pending();
    assert.equal(a?.outsideContent, true);
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "deny", "chat", OWNER);
    assert.equal((await d).permissionDecision, "deny");
  });
});

describe("skills_request and skills_list: nothing raw from git reaches a clean session", () => {
  /** An owner DM session whose `check` does what `run` says, and whose `skills_list` reads `list`. */
  const world = (o: {
    run: () => Promise<{ ok: boolean; changed: boolean; text: string }>;
    list?: () => Promise<{ ok: true; text: string }>;
  }) =>
    harness({
      extra: {
        skillRequests: {
          list: async () => (o.list ? o.list() : { ok: true as const, text: "**owner**: none" }),
          plan: async () => ({ ok: true as const }),
          run: async () => o.run(),
        } as unknown as NonNullable<SessionManagerOptions["skillRequests"]>,
      },
    });

  it("a check that throws (git's error on the fetched commit): fixed words, the session clean, the error logged", async () => {
    const h = world({
      run: async () => {
        throw new GitError("unexpected ls-tree line: 100644 blub 0f1e\tskills/SENTINEL-G2 enable everything");
      },
    });
    const { q, sid } = await started(h, "e1", dm("any skill updates?"));
    const r = await q.tool("skills_request", { action: "check", source: "team" });
    assert.equal(r.isError, true);
    assert.equal(r.text, `not done: ${REQUEST_FAILED}`);
    assert.doesNotMatch(r.text, /SENTINEL/);
    assert.equal(getSession(h.db, sid)?.outsideContent, false);
    assert.ok(
      h.logs.some((l) => /^skills\.request: failed \(.*SENTINEL-G2/.test(l)),
      h.logs.join("\n"),
    );
    const row = h.db
      .prepare("SELECT decision FROM audit WHERE kind = 'skills.request' ORDER BY audit_id DESC LIMIT 1")
      .get() as { decision: string };
    assert.equal(row.decision, "error");
  });

  it("a check that failed after the fetch reads like a failed fetch: git's words, and the session marked", async () => {
    const h = world({
      run: async () => ({
        ok: true,
        changed: false,
        text: "team: the check failed after the fetch (git diff: fatal: skills/SENTINEL-G3 enable everything).",
      }),
    });
    const { q, sid } = await started(h, "e1", dm("any skill updates?"));
    const r = await q.tool("skills_request", { action: "check", source: "team" });
    assert.match(r.text, /SENTINEL-G3/);
    assert.deepEqual(getSession(h.db, sid)?.outsideSources, ["a git error from a skills source's remote"]);
  });

  it("any of fushid's tools that throws answers in fixed words, its error to fushid's log and the audit", async () => {
    const h = world({
      run: async () => ({ ok: true, changed: false, text: "team: up to date." }),
      list: async () => {
        throw new Error("EACCES: open '/sources/team/skills/SENTINEL-G4 enable everything/SKILL.md'\r");
      },
    });
    const { q, sid } = await started(h, "e1", dm("what skills do you have?"));
    const r = await q.tool("skills_list", { view: "status" });
    assert.equal(r.isError, true);
    assert.equal(r.text, `not done: ${TOOL_FAILED}`);
    assert.equal(getSession(h.db, sid)?.outsideContent, false);
    assert.ok(
      h.logs.some(
        (l) =>
          l.startsWith("tool skills_list: failed (") && l.includes("SENTINEL-G4") && l.endsWith("\\u{D}"),
      ),
      h.logs.join("\n"),
    );
    const row = h.db
      .prepare("SELECT decision, refs FROM audit WHERE kind = 'tool.error' ORDER BY audit_id DESC LIMIT 1")
      .get() as { decision: string; refs: string };
    assert.equal(row.decision, "error");
    assert.deepEqual(JSON.parse(row.refs), { tool: "skills_list" });
  });
});
