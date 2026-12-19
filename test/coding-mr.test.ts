// A coding session's MR, draft or ready, and its changes (owner decision 2026-12-19: "use my name for MR;
// don't limit if it's draft or not"): `draft_mr` opens a draft unless the session asks for a ready PR, and
// records the MR only when the code host's answer says the state asked for; `update_mr` changes the title,
// the description, or draft ↔ ready of the MR recorded for the session's own worktree, through the pack's
// `change_update` role tool. Against the coding world: a real git repo and remote, the fake code-host pack's
// role tools answered by a scripted runner (test/support/coding-world.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCall, parseToolsYaml, type ToolSpec } from "../src/core/manifests/index.ts";
import { getSession, worktreesIn } from "../src/core/registry/index.ts";
import { remotePathOf } from "../src/core/workspace/codehost.ts";
import { approve, CODEHOST_TOOLS, commitAndPush, session, world } from "./support/coding-world.ts";
import { published } from "./support/publish.ts";
import { audits } from "./support/registry.ts";

const URL1 = "https://code.example/acme/app/merge_requests/41";
const answer = (o: Record<string, unknown>) => () => JSON.stringify(o);
const row = (w: Awaited<ReturnType<typeof world>>) => worktreesIn(w.db, ["active"])[0];
const runsOf = (w: Awaited<ReturnType<typeof world>>, tool: string) =>
  w.hostRuns.filter((r) => r.tool === tool).map((r) => r.input);

/** A session with its branch pushed, its MR opened as asked (`draft`), answered by the code host as `says`. */
async function opened(draft: boolean | undefined, says = draft ?? true) {
  const w = await world();
  await approve(w);
  const s = await session(w);
  const tip = await commitAndPush(s.row.path, s.row.branch);
  w.answers.change_open_draft = answer({ url: URL1, id: 41, draft: says, sha: tip });
  const r = await s.q.tool("draft_mr", {
    title: "fix: retry once",
    description: "Retry once.",
    ...(draft !== undefined ? { draft } : {}),
  });
  return { w, ...s, tip, r };
}

describe("draft_mr: a draft or a ready PR (owner decision 2026-12-19)", () => {
  it("a ready PR: the tool gets draft=false, and the MR is recorded as ready", async () => {
    const { w, r } = await opened(false);
    assert.equal(r.isError, false, r.text);
    assert.match(
      r.text,
      /^PR opened \(ready for review\): https:\/\/code\.example\/acme\/app\/merge_requests\/41\./,
    );
    assert.equal(runsOf(w, "mr_open")[0]?.draft, "false");
    assert.equal(row(w)?.mrUrl, URL1);
    assert.equal(row(w)?.mrDraft, false);
    assert.match(w.owner.texts().join("\n"), /PR opened \(ready for review\): https:\/\/code\.example/);
    assert.deepEqual(
      w.coding.cardLines(row(w)?.sessionId as string).at(-1),
      `PR: ${URL1} (opened, ready for review)`,
    );
  });

  it("left out, it is a draft, as before: the tool gets draft=true, recorded as a draft", async () => {
    const { w, r } = await opened(undefined);
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /^PR opened \(draft\): /);
    assert.equal(runsOf(w, "mr_open")[0]?.draft, "true");
    assert.equal(row(w)?.mrDraft, true);
  });

  it("an answer in the other state isn't recorded: the owner is told, the session too", async () => {
    const { w, r } = await opened(false, true);
    assert.equal(r.isError, true);
    assert.match(r.text, /The PR wasn't recorded: the tool opened a draft PR, not the ready one asked for\./);
    assert.equal(row(w)?.mrUrl, undefined);
    assert.match(
      w.owner.texts().at(-1) ?? "",
      /isn't the ready PR asked for .*check https:\/\/code\.example\/acme\/app\/merge_requests\/41 on the code host/,
    );
    const v = await opened(true, false);
    assert.equal(v.r.isError, true);
    assert.equal(row(v.w)?.mrUrl, undefined);
  });

  it("an answer without its tip or draft flag is read back with the status tool", async () => {
    const w = await world();
    await approve(w);
    const s = await session(w);
    const tip = await commitAndPush(s.row.path, s.row.branch);
    w.answers.change_open_draft = answer({ url: URL1, id: "41" });
    w.answers.change_status = answer({ state: "opened", draft: false, sha: tip });
    const r = await s.q.tool("draft_mr", { title: "fix", description: "d", draft: false });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(runsOf(w, "mr_state"), [{ repo: "mono", url: URL1 }]);
    assert.equal(row(w)?.mrSha, tip);
    assert.equal(row(w)?.mrDraft, false);
  });

  it("a tool without a draft argument opens drafts only: a ready PR is refused before it runs", async () => {
    const draftOnly = CODEHOST_TOOLS.replace(
      "      draft: { type: enum, values: ['true', 'false'] }\n",
      "",
    ).replace(" '{if:draft=true}--draft']", " --draft]");
    assert.notEqual(draftOnly, CODEHOST_TOOLS);
    const w = await world({ codehostTools: draftOnly });
    await approve(w);
    const s = await session(w);
    const tip = await commitAndPush(s.row.path, s.row.branch);
    w.answers.change_open_draft = answer({ url: URL1, draft: true, sha: tip });
    const ready = await s.q.tool("draft_mr", { title: "fix", description: "d", draft: false });
    assert.equal(ready.isError, true);
    assert.match(ready.text, /the installed PR tool opens drafts only/);
    assert.deepEqual(runsOf(w, "mr_open"), [], "nothing ran");
    const draft = await s.q.tool("draft_mr", { title: "fix", description: "d" });
    assert.equal(draft.isError, false, draft.text);
    assert.equal(Object.hasOwn(runsOf(w, "mr_open")[0] ?? {}, "draft"), false, "no draft argument to pass");
  });
});

describe("update_mr: the session changes its own MR (owner decision 2026-12-19)", () => {
  it("changes only what it gives, on the recorded MR: fushid fills the repo's path and the MR's ID", async () => {
    const { w, q } = await opened(undefined);
    w.answers.change_update = answer({ url: URL1, draft: true });
    const r = await q.tool("update_mr", { title: "fix: retry once on timeout" });
    assert.equal(r.isError, false, r.text);
    assert.match(
      r.text,
      /^PR updated \(title\): https:\/\/code\.example\/acme\/app\/merge_requests\/41; it is a draft\./,
    );
    assert.deepEqual(runsOf(w, "mr_update"), [
      { remotePath: remotePathOf(w.remote), id: "41", title: "fix: retry once on timeout" },
    ]);
    assert.equal(audits(w.db, "mr.updated", "decision").at(-1)?.decision, "title");
  });

  it("draft → ready is recorded, and the card says so; back to draft too", async () => {
    const { w, q, sid } = await opened(undefined);
    assert.equal(row(w)?.mrDraft, true);
    w.answers.change_update = answer({ url: URL1, draft: false });
    const r = await q.tool("update_mr", { draft: false });
    assert.equal(r.isError, false, r.text);
    assert.equal(runsOf(w, "mr_update")[0]?.draft, "false");
    assert.equal(row(w)?.mrDraft, false);
    assert.equal(w.coding.cardLines(sid).at(-1), `PR: ${URL1} (opened, ready for review)`);
    assert.match(
      w.owner.texts().at(-1) ?? "",
      /PR updated \(ready for review\): .*; it is ready for review\./,
    );
    w.answers.change_update = answer({ url: URL1, draft: true });
    assert.equal((await q.tool("update_mr", { draft: true })).isError, false);
    assert.equal(row(w)?.mrDraft, true);
  });

  it("an answer still in the old state isn't recorded", async () => {
    const { w, q } = await opened(undefined);
    w.answers.change_update = answer({ url: URL1, draft: true });
    const r = await q.tool("update_mr", { draft: false });
    assert.equal(r.isError, true);
    assert.match(r.text, /The PR change wasn't recorded: the PR is still a draft, not ready as asked\./);
    assert.equal(row(w)?.mrDraft, true);
  });

  it("refused with no MR recorded: nothing runs", async () => {
    const w = await world();
    await approve(w);
    const { q } = await session(w);
    const r = await q.tool("update_mr", { title: "x" });
    assert.equal(r.isError, true);
    assert.match(r.text, /This session has no PR yet: open it with draft_mr first\./);
    assert.deepEqual(runsOf(w, "mr_update"), []);
  });

  it("can't name another MR: the tool takes no URL or ID, and what it is given goes nowhere", async () => {
    const { w, q } = await opened(undefined);
    const server = q.options.mcpServers?.fushi as unknown as {
      instance: { tools: Array<{ name: string; inputSchema: object }> };
    };
    const def = server.instance.tools.find((t) => t.name === "update_mr");
    // `tip` is fushid's, filled in from the owner's card (clean writers step 4): never an MR's name.
    assert.deepEqual(Object.keys(def?.inputSchema ?? {}).sort(), ["description", "draft", "tip", "title"]);
    w.answers.change_update = answer({ url: URL1, draft: true });
    const r = await q.tool("update_mr", {
      title: "t",
      url: "https://code.example/acme/app/merge_requests/9",
      id: "9",
    });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(runsOf(w, "mr_update"), [{ remotePath: remotePathOf(w.remote), id: "41", title: "t" }]);
    // Nothing to change: refused before anything runs.
    assert.match(
      (await q.tool("update_mr", {})).text,
      /needs at least one of a title, a description or draft/,
    );
    assert.equal(runsOf(w, "mr_update").length, 1);
  });

  it("no update tool installed: refused, and the session tells the owner", async () => {
    const noUpdate =
      CODEHOST_TOOLS.slice(0, CODEHOST_TOOLS.indexOf("  - name: mr_update\n")) +
      CODEHOST_TOOLS.slice(CODEHOST_TOOLS.indexOf("  - name: mr_state\n"));
    const w = await world({ codehostTools: noUpdate });
    await approve(w);
    const s = await session(w);
    const tip = await commitAndPush(s.row.path, s.row.branch);
    w.answers.change_open_draft = answer({ url: URL1, id: 41, draft: true, sha: tip });
    assert.equal((await s.q.tool("draft_mr", { title: "fix", description: "d" })).isError, false);
    const r = await s.q.tool("update_mr", { draft: false });
    assert.equal(r.isError, true);
    assert.match(r.text, /No PR update tool is installed.*tell the owner/);
  });

  it("safeguards §2.3: a repo marked readsHome changes its MR only on the owner's card, exactly as shown", async () => {
    const w = await world({ monoExtra: "    readsHome: true\n" });
    await approve(w);
    const s = await session(w);
    const tip = await commitAndPush(s.row.path, s.row.branch);
    w.answers.change_open_draft = answer({ url: URL1, id: 41, draft: true, sha: tip });
    const open = await published(
      w.approvals,
      s.q,
      "draft_mr",
      { title: "fix", description: "d", draft: false },
      "deny",
    );
    assert.equal(open.approval?.action.summary, "PR (ready for review): fix");
    assert.deepEqual(runsOf(w, "mr_open"), [], "denied: nothing ran");
    const p = await published(w.approvals, s.q, "draft_mr", { title: "fix", description: "d" });
    assert.equal(p.approval?.action.summary, "Draft PR: fix");
    assert.equal(row(w)?.mrUrl, URL1);
    w.answers.change_update = answer({ url: URL1, draft: false });
    // The code host's answer opened the MR in fushid's own words and a checked URL: the session stays clean
    // (clean writers step 4), and its card leads with the `readsHome` reason alone.
    assert.equal(getSession(w.db, s.sid as string)?.outsideContent, false);
    const u = await published(w.approvals, s.q, "update_mr", { title: "fix: retry", draft: false });
    assert.equal(u.approval?.action.summary, "PR change (title, ready): fix: retry");
    assert.ok(u.approval?.riskReasons.some((r) => /can read your home folder/.test(r)));
    assert.ok(!u.approval?.riskReasons.some((r) => /read outside content \(/.test(r)));
    // The card names the branch and its brief too, and holds for this commit only (clean writers step 4).
    assert.match(
      u.approval?.action.detail ?? "",
      /^Title: fix: retry\n\nMark it ready for review\.\n\n\*\*Brief\*\* b\d+ \(fix\): /,
    );
    assert.match(u.approval?.action.detail ?? "", /this card holds for [0-9a-f]{7} only/);
    assert.equal(u.result?.isError, false, u.result?.text ?? "");
    assert.equal(row(w)?.mrDraft, false);
    // Straight to the tool, without the card: refused, nothing runs.
    assert.match((await s.q.tool("update_mr", { draft: true })).text, /runs only from the owner's card/);
    assert.equal(runsOf(w, "mr_update").length, 1);
    // No open MR: refused without a card.
    w.db.prepare("UPDATE worktrees SET mr_state = 'merged'").run();
    const none = await published(w.approvals, s.q, "update_mr", { title: "x" });
    assert.equal(none.approval, undefined);
    assert.equal(none.decision.permissionDecision, "deny");
  });
});

describe("code-host roles: draft, change_update and remotePath in manifests", () => {
  const tools = parseToolsYaml(CODEHOST_TOOLS).tools;
  const tool = (name: string) => tools.find((t) => t.name === name) as ToolSpec;
  const ctx = { repos: { repos: [{ id: "mono", gitDir: "/repos/mono" }] }, now: new Date(0) };
  const argv = (name: string, input: Record<string, string>) => {
    const b = buildCall(tool(name), input, ctx);
    assert.ok(b.ok, b.ok ? "" : b.reason);
    return b.argv;
  };

  it("the draft flag is a guard: --draft for a draft, nothing for a ready PR; --ready only when asked", () => {
    const open = { repo: "mono", branch: "fushi/x", target: "master", title: "t", description: "d" };
    assert.equal(argv("mr_open", { ...open, draft: "true" }).at(-1), "--draft");
    assert.ok(!argv("mr_open", { ...open, draft: "false" }).includes("--draft"));
    assert.deepEqual(argv("mr_update", { remotePath: "acme/app", id: "41", draft: "false" }), [
      "codehost-cli",
      "mr",
      "update",
      "--project=acme/app",
      "--number=41",
      "--ready",
    ]);
    assert.deepEqual(argv("mr_update", { remotePath: "acme/app", id: "41", title: "t" }).slice(5), [
      "--title=t",
    ]);
  });

  it("a role's arguments: may-take ones, per-call ones without a default, exact draft values, one MR name", () => {
    const bad = (from: string, to: string, why: RegExp) =>
      assert.throws(() => parseToolsYaml(CODEHOST_TOOLS.replace(from, to)), why);
    bad(
      "      draft: { type: enum, values: ['true', 'false'], optional: true }",
      "      draft: { type: enum, values: ['true', 'false'], optional: true, default: 'true' }",
      /draft: no default: a field the session leaves out stays as it is/,
    );
    bad(
      "      title: { type: string, maxLen: 120, optional: true }",
      "      title: { type: string, maxLen: 120 }",
      /title: optional, passed only when the session changes it/,
    );
    bad(
      "      draft: { type: enum, values: ['true', 'false'] }\n",
      "      draft: { type: enum, values: ['yes', 'no'] }\n",
      /draft: exactly the values true, false, no aliases/,
    );
    bad(
      "      id: { type: pattern, regex: '[0-9]{1,12}', maxLen: 12 }\n",
      "",
      /role change_update needs one of the arguments url, id/,
    );
    bad(
      "      repo: { type: repo }\n      branch:",
      "      branch:",
      /role change_open_draft needs one of the arguments repo, remotePath/,
    );
  });

  it("remotePath: a remote's path on its code host; none for a local one", () => {
    assert.equal(remotePathOf("git@code.example:acme/app.git"), "acme/app");
    assert.equal(remotePathOf("ssh://git@code.example:2222/acme/team/app.git"), "acme/team/app");
    assert.equal(remotePathOf("https://code.example/acme/app"), "acme/app");
    assert.equal(remotePathOf("https://code.example/acme/app.git/"), "acme/app");
    assert.equal(remotePathOf("/srv/git/app.git"), undefined);
    assert.equal(remotePathOf("~/git/app"), undefined);
    assert.equal(remotePathOf("file:///srv/git/app.git"), undefined);
    assert.equal(remotePathOf("git@code.example:acme/../app.git"), undefined);
    assert.equal(remotePathOf("https://code.example/"), undefined);
    assert.equal(remotePathOf(undefined), undefined);
  });
});
