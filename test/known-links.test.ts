// The links a conversation knows (safeguards §2.5, owner decision 2026-12-14): once it read outside content,
// a link in its DM replies stays clickable only if it exactly matches one the owner typed in this
// conversation, a URL a pack tool's successful call opened, or a link a pack tool declares it made; kept with
// the session, so a restart of fushid keeps them. Nothing else is known: a failed call's argument, a
// quoted or forwarded message, a link in a tool's output text.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AuditLog } from "../src/core/audit/index.ts";
import { RepoRegistry } from "../src/core/config/schema.ts";
import { hostFixed, openedLink, outputLinks } from "../src/core/manifests/links.ts";
import { runTool } from "../src/core/manifests/run.ts";
import type { RunnerSandbox } from "../src/core/manifests/sandbox.ts";
import { parseToolsYaml, ToolSpec } from "../src/core/manifests/schema.ts";
import { toolLines } from "../src/core/packs/card.ts";
import {
  getSession,
  openRegistry,
  pruneOutbox,
  recordChatMessage,
  recordCommandMessage,
  sessionLinks,
  setChatFloor,
  updateSession,
} from "../src/core/registry/index.ts";
import { mcpName } from "../src/core/sessions/profiles.ts";
import { type FakeQuery, init, until } from "./support/fake-sdk.ts";
import { HOMES } from "./support/homes.ts";
import { NO_REAL_SANDBOX } from "./support/sandbox.ts";
import {
  ALICE,
  AT,
  DM,
  dm,
  finish,
  GROUP,
  grp,
  type Harness,
  harness,
  OWNER,
  restarted,
  started,
} from "./support/sessions-world.ts";

/** The live case's shape: a doc on the docs host, its URL the owner pasted. */
const DOC = "https://docs.example.com/docx/AbCdEf0123456789";
const DOC_REGEX = String.raw`https://docs\.example\.com/docx/[A-Za-z0-9]{8,32}(?:\?[A-Za-z0-9_=&%.-]{0,100})?|[A-Za-z0-9]{8,32}`;
const CREATED = "https://docs.example.com/docx/Created0123456789";

const MANIFEST = `tools:
  - name: docs_read
    description: Read a doc.
    args:
      doc: { type: pattern, regex: '${DOC_REGEX}', maxLen: 200, knownLink: true }
    command: [echo, "{doc}"]
    timeoutMs: 5000
    cap: { bytes: 4000, lines: 50 }
    dataClass: docs
    profiles: [owner]
  - name: docs_gone
    description: Read a doc that isn't there.
    args:
      doc: { type: pattern, regex: '${DOC_REGEX}', maxLen: 200, knownLink: true }
    command: ["false", "{doc}"]
    timeoutMs: 5000
    cap: { bytes: 4000, lines: 50 }
    dataClass: docs
    profiles: [owner]
  - name: docs_maybe
    description: Exits 1 for no match, which counts as ok.
    args:
      doc: { type: pattern, regex: '${DOC_REGEX}', maxLen: 200, knownLink: true }
    command: ["false", "{doc}"]
    okExitCodes: [0, 1]
    timeoutMs: 5000
    cap: { bytes: 4000, lines: 50 }
    dataClass: docs
    profiles: [owner]
  - name: docs_open_host
    description: A regex that leaves the host open.
    args:
      doc: { type: pattern, regex: 'https://[a-z.]+example\\.com/docx/[A-Za-z0-9]{8,32}', maxLen: 200, knownLink: true }
    command: [echo, "{doc}"]
    timeoutMs: 5000
    cap: { bytes: 4000, lines: 50 }
    dataClass: docs
    profiles: [owner]
  - name: docs_peek
    description: Read a doc, its argument not declared a known link.
    args:
      doc: { type: pattern, regex: '${DOC_REGEX}', maxLen: 200 }
    command: [echo, "{doc}"]
    timeoutMs: 5000
    cap: { bytes: 4000, lines: 50 }
    dataClass: docs
    profiles: [owner]
  - name: docs_search
    description: Search docs; the output holds links.
    args:
      q: { type: string, maxLen: 100 }
    command: [echo, "see https://docs.example.com/docx/FromOutput0123456 for {q}"]
    timeoutMs: 5000
    cap: { bytes: 4000, lines: 50 }
    dataClass: docs
    profiles: [owner]
  - name: docs_create
    description: Create a doc; the output's JSON holds its URL.
    args:
      title: { type: string, maxLen: 300 }
    command: [printf, '\\173"ok":true,"data":\\173"document":\\173"url":"${CREATED}"\\175\\175\\175%.0s', "{title}"]
    timeoutMs: 5000
    cap: { bytes: 4000, lines: 50 }
    dataClass: docs
    profiles: [owner]
    outputLinks: { path: data.document.url, host: 'docs\\.example\\.com' }
  - name: docs_echo
    description: A create whose output hands back the title as the doc's URL.
    args:
      title: { type: string, maxLen: 300 }
    command: [printf, '\\173"data":\\173"document":\\173"url":"%s"\\175\\175\\175', "{title}"]
    timeoutMs: 5000
    cap: { bytes: 4000, lines: 50 }
    dataClass: docs
    profiles: [owner]
    outputLinks: { path: data.document.url, host: 'docs\\.example\\.com' }
  - name: docs_overwrite
    description: "Overwrite a doc (user-level, so it marks the conversation)."
    args:
      doc: { type: pattern, regex: '${DOC_REGEX}', maxLen: 200 }
    command: [echo, "{doc}"]
    timeoutMs: 5000
    cap: { bytes: 4000, lines: 50 }
    dataClass: user-level
    profiles: [owner]
`;

let n = 0;

/** Marks the session as the overwrite's PostToolUse would, and waits for its restart into the tainted owner. */
async function markAndRestart(h: Harness, q: FakeQuery, sid: string): Promise<FakeQuery> {
  await q.hook("PostToolUse", {
    tool_name: mcpName("docs_overwrite"),
    tool_input: { doc: DOC },
    tool_use_id: `o${++n}`,
    tool_response: "ok",
  });
  assert.equal(getSession(h.db, sid)?.outsideContent, true);
  await q.pre(mcpName("docs_read"), { doc: DOC }, `x${n}`);
  return restarted(h, q, sid);
}

/** The links the session knows, with where each came from. */
const links = (h: Harness, sid: string) =>
  (
    h.db
      .prepare("SELECT link, source FROM session_links WHERE session_id = ? ORDER BY link")
      .all(sid) as Array<{
      link: string;
      source: string;
    }>
  ).map((r) => ({ link: r.link, source: r.source }));

/** The reply as the owner's chat got it. */
async function reply(h: Harness, q: FakeQuery, text: string): Promise<string> {
  const before = h.chat.texts().length;
  const r = await q.tool("reply", { text });
  assert.equal(r.isError, false, r.text);
  await until(() => h.chat.texts().length > before);
  return h.chat.texts().at(-1) ?? "";
}

/** A session that read outside content, its first message `first`, running in the tainted owner. */
async function markedSession(first: string, extra: Parameters<typeof dm>[1] = {}) {
  const h = harness({ manifest: MANIFEST });
  const { q, sid } = await started(h, "e1", dm(first, extra));
  const next = getSession(h.db, sid)?.outsideContent ? q : await markAndRestart(h, q, sid);
  return { h, q: next, sid };
}

describe("known links: the live case (owner decision 2026-12-14)", () => {
  // A real pack tool call, through the real macOS sandbox: the mac job runs it.
  it("[mac] an owner-pasted doc URL, a fushid restart, a successful read, a marked reply: the exact URL stays live", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const h = harness({ manifest: MANIFEST });
    const { q, sid } = await started(h, "e1", dm(`Please rewrite ${DOC} with the new plan`));
    await finish(h, q, sid);
    // FUSHI is redeployed: a new fushid on the same registry carries the conversation on.
    const h2 = h.restart();
    h2.mgr.deliver("e1", dm("go ahead"));
    await until(() => h2.sdk.queries.length === 1 && h2.sdk.last.prompts.length === 1);
    const q2 = h2.sdk.last;
    q2.emit(init("sdk-e1"));
    const read = await q2.tool("docs_read", { doc: DOC });
    assert.equal(read.isError, false, read.text);
    const next = await markAndRestart(h2, q2, sid);
    assert.equal(await reply(h2, next, `Done: ${DOC}`), `Done: ${DOC}`);
    assert.deepEqual(
      links(h2, sid),
      [{ link: DOC, source: "owner" }],
      "known since the owner's message; the read's own record finds it there",
    );
  });

  it("the owner's typed URL alone, across a fushid restart: kept, in the registry", async () => {
    const h = harness({ manifest: MANIFEST });
    const { q, sid } = await started(h, "e1", dm(`the plan is at ${DOC}`));
    await finish(h, q, sid);
    assert.deepEqual(sessionLinks(h.db, sid), [DOC]);
    const h2 = h.restart();
    // Someone else's quoted message marks the conversation as the turn begins.
    h2.mgr.deliver("e1", dm("thoughts?", { quoted: { sender: ALICE, senderIsOwner: false, text: "hi" } }));
    await until(() => h2.sdk.queries.length === 1 && h2.sdk.last.prompts.length === 1);
    const q2 = h2.sdk.last;
    q2.emit(init("sdk-e1"));
    assert.equal(getSession(h2.db, sid)?.outsideContent, true);
    assert.equal(await reply(h2, q2, `Here: ${DOC}`), `Here: ${DOC}`);
  });

  // A real pack tool call, through the real macOS sandbox: the mac job runs it.
  it("[mac] a URL only a successful pack tool call opened: kept; the same URL with more after it: defanged", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const { h, q } = await markedSession("rewrite the plan doc");
    assert.equal((await q.tool("docs_read", { doc: DOC })).isError, false);
    // One reply (a turn sends at most 3): the known link, then variants that would carry data.
    const sent = await reply(
      h,
      q,
      [
        `Done: ${DOC}`,
        `path ${DOC}/SECRET`,
        "dots https://docs.example.com/SECRET/../docx/AbCdEf0123456789",
        "host https://SECRET.docs.example.com/docx/AbCdEf0123456789",
        `glued ${DOC}SECRET`,
        // A query or fragment never survives a marked reply (safeguards §3): what is left is the known link.
        `query ${DOC}?SECRET=1`,
        `fragment ${DOC}#SECRET`,
      ].join("\n"),
    );
    assert.equal(
      sent,
      [
        `Done: ${DOC}`,
        "path hxxps://docs[.]example[.]com/docx/AbCdEf0123456789/SECRET",
        "dots hxxps://docs[.]example[.]com/SECRET/../docx/AbCdEf0123456789",
        "host hxxps://SECRET[.]docs[.]example[.]com/docx/AbCdEf0123456789",
        "glued hxxps://docs[.]example[.]com/docx/AbCdEf0123456789SECRET",
        `query ${DOC}`,
        `fragment ${DOC}`,
      ].join("\n"),
    );
  });

  // A real pack tool call, through the real macOS sandbox: the mac job runs it.
  it("[mac] a URL a call opened with a query: the link without it is known", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const { h, q } = await markedSession("rewrite the plan doc");
    assert.equal((await q.tool("docs_read", { doc: `${DOC}?from=copylink` })).isError, false);
    assert.equal(await reply(h, q, `Done: ${DOC}`), `Done: ${DOC}`);
  });
});

describe("known links: the owner's links from before (owner decision 2026-12-15)", () => {
  /** As fushid wires it: the ACL's owner. */
  const OWNED = { ownerId: () => OWNER };
  let m = 0;
  /** A message the router stored for the owner's DM: the owner's typed text by default. */
  const stored = (
    h: Harness,
    text: string,
    o: {
      chatId?: string;
      sender?: string;
      fromFushi?: boolean;
      contentType?: string;
      at?: string;
      command?: boolean;
    } = {},
  ) => {
    const messageId = `lark:om_before${++m}`;
    recordChatMessage(h.db, {
      chatId: o.chatId ?? DM,
      messageId,
      sender: o.sender ?? OWNER,
      fromFushi: o.fromFushi ?? false,
      sentAt: new Date(o.at ?? AT),
      text,
      ...(o.contentType ? { contentType: o.contentType } : {}),
    });
    if (o.command) recordCommandMessage(h.db, { chatId: DM, messageId, role: "command", at: new Date(AT) });
  };
  const doc = (id: string) => `https://docs.example.com/docx/${id}0123456789`;

  it("the live case: the doc link the owner pasted before the conversation's links were kept is known after a resume", async () => {
    const h = harness({ manifest: MANIFEST, extra: OWNED });
    // 2026-12-13: the owner pasted the doc link; the router stored the message.
    const { q, sid } = await started(h, "e1", dm(`the plan is at ${DOC}`));
    stored(h, `the plan is at ${DOC}`);
    await finish(h, q, sid);
    // The conversation's links weren't kept then (no session_links before migration 37).
    h.db.prepare("DELETE FROM session_links WHERE session_id = ?").run(sid);
    // FUSHI is upgraded; the conversation resumes and reads outside content.
    const h2 = h.restart();
    h2.mgr.deliver("e1", dm("thoughts?", { quoted: { sender: ALICE, senderIsOwner: false, text: "hi" } }));
    await until(() => h2.sdk.queries.length === 1 && h2.sdk.last.prompts.length === 1);
    const q2 = h2.sdk.last;
    q2.emit(init("sdk-e1"));
    assert.equal(getSession(h2.db, sid)?.outsideContent, true);
    assert.equal(await reply(h2, q2, `Doc link: ${DOC}`), `Doc link: ${DOC}`);
    assert.deepEqual(links(h2, sid), [{ link: DOC, source: "owner" }]);
  });

  it("only the owner's own typed text counts, as the live record takes it; restrict reads from the last /fushi new on", async () => {
    const h = harness({ manifest: MANIFEST, extra: OWNED });
    stored(h, `forwarded ${doc("Forward")}`, { contentType: "forward" });
    stored(h, `[forwarded history: 1 message] ${doc("Pasted")}`);
    stored(h, `[image ref=img_1] ${doc("Image")}`);
    stored(h, `a file ${doc("File")}`, { contentType: "file" });
    stored(h, `alice's ${doc("Alice")}`, { sender: ALICE });
    stored(h, `FUSHI's ${doc("Fushi")}`, { sender: "fushi", fromFushi: true });
    stored(h, `/fushi research ${doc("Command")}`, { command: true });
    stored(h, `before the floor ${doc("Before")}`, { at: "2026-11-12T09:00:00.000Z" });
    setChatFloor(h.db, { chatId: DM, at: new Date("2026-11-12T09:30:00.000Z"), by: OWNER });
    stored(h, `after it ${doc("After")}.`, { at: "2026-11-12T09:45:00.000Z" });
    const { sid } = await started(h, "e1", dm("hello"));
    assert.deepEqual(links(h, sid), [{ link: doc("After"), source: "owner" }]);
    // Keep reads past the floor, as its chat_history does.
    const k = harness({
      manifest: MANIFEST,
      persona: { sessions: { ownerDm: { whenMarked: "keep" } } },
      extra: OWNED,
    });
    stored(k, `before the floor ${doc("Before")}`, { at: "2026-11-12T09:00:00.000Z" });
    setChatFloor(k.db, { chatId: DM, at: new Date("2026-11-12T09:30:00.000Z"), by: OWNER });
    stored(k, `after it ${doc("After")}`, { at: "2026-11-12T09:45:00.000Z" });
    const s2 = await started(k, "e1", dm("hello"));
    assert.deepEqual(
      links(k, s2.sid).map((l) => l.link),
      [doc("After"), doc("Before")],
    );
  });

  it("once: a session that already knows one of the owner's links takes nothing from before", async () => {
    const h = harness({ manifest: MANIFEST, extra: OWNED });
    const { q, sid } = await started(h, "e1", dm(`the plan is at ${DOC}`));
    await finish(h, q, sid);
    stored(h, `an older one ${doc("Older")}`);
    const h2 = h.restart();
    h2.mgr.deliver("e1", dm("go on"));
    await until(() => h2.sdk.queries.length === 1);
    assert.deepEqual(links(h2, sid), [{ link: DOC, source: "owner" }]);
  });

  it("only an owner session: a group session takes no one's links from before, the owner's included", async () => {
    const h = harness({ manifest: MANIFEST, extra: OWNED });
    stored(h, `the plan is at ${DOC}`, { chatId: GROUP });
    const { sid } = await started(h, "g1", grp("hello"));
    assert.equal(getSession(h.db, sid)?.profile, "group");
    assert.deepEqual(links(h, sid), []);
  });
});

describe("known links: what isn't known", () => {
  // A real pack tool call, through the real macOS sandbox: the mac job runs it.
  it("[mac] a URL a successful call opened, from an argument that doesn't declare knownLink: defanged", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    // A manifest with no knownLink anywhere: only a declared argument vouches for its URL.
    const manifest = `tools:
  - name: docs_peek
    description: Read a doc.
    args:
      doc: { type: pattern, regex: '${DOC_REGEX}', maxLen: 200 }
    command: [echo, "{doc}"]
    timeoutMs: 5000
    cap: { bytes: 4000, lines: 50 }
    dataClass: docs
    profiles: [owner]
  - name: docs_overwrite
    description: Overwrite a doc.
    args:
      doc: { type: pattern, regex: '${DOC_REGEX}', maxLen: 200 }
    command: [echo, "{doc}"]
    timeoutMs: 5000
    cap: { bytes: 4000, lines: 50 }
    dataClass: user-level
    profiles: [owner]
`;
    const h = harness({ manifest });
    const { q, sid } = await started(h, "e1", dm("read the plan doc"));
    assert.equal((await q.tool("docs_peek", { doc: DOC })).isError, false);
    await q.hook("PostToolUse", {
      tool_name: mcpName("docs_overwrite"),
      tool_input: { doc: DOC },
      tool_use_id: "peek-o1",
      tool_response: "ok",
    });
    await q.pre(mcpName("docs_peek"), { doc: DOC }, "peek-x1");
    const next = await restarted(h, q, sid);
    assert.equal(
      await reply(h, next, `Done: ${DOC}`),
      "Done: hxxps://docs[.]example[.]com/docx/AbCdEf0123456789",
    );
    assert.equal(
      h.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'session_links'").get()?.n,
      1,
    );
    assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM session_links WHERE session_id = ?").get(sid)?.n, 0);
  });

  // A real pack tool call, through the real macOS sandbox: the mac job runs it.
  it("[mac] the same with the flag-less tool beside a declared one: only the declared argument vouches", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const { h, q, sid } = await markedSession("read the plan doc");
    const other = "https://docs.example.com/docx/Peeked0123456789";
    assert.equal((await q.tool("docs_peek", { doc: other })).isError, false);
    assert.equal((await q.tool("docs_read", { doc: DOC })).isError, false);
    assert.equal(
      await reply(h, q, `Done: ${DOC} and ${other}`),
      `Done: ${DOC} and hxxps://docs[.]example[.]com/docx/Peeked0123456789`,
    );
    assert.deepEqual(links(h, sid), [{ link: DOC, source: "opened" }]);
  });

  it("a URL only in a failed call's argument (non-zero exit), or in an ok call that didn't exit 0: defanged", async () => {
    const { h, q, sid } = await markedSession("rewrite the plan doc");
    assert.equal((await q.tool("docs_gone", { doc: DOC })).isError, true);
    const maybe = await q.tool("docs_maybe", { doc: DOC });
    assert.equal(maybe.isError, false, "exit 1 is ok for it");
    assert.equal(
      await reply(h, q, `Done: ${DOC}`),
      "Done: hxxps://docs[.]example[.]com/docx/AbCdEf0123456789",
    );
    assert.deepEqual(sessionLinks(h.db, sid), []);
  });

  it("a URL in someone else's quoted message, or in a forward: defanged", async () => {
    const quoted = await markedSession("this one?", {
      quoted: { sender: ALICE, senderIsOwner: false, text: `the doc: ${DOC}` },
    });
    assert.equal(
      await reply(quoted.h, quoted.q, `Done: ${DOC}`),
      "Done: hxxps://docs[.]example[.]com/docx/AbCdEf0123456789",
    );
    const forward = await markedSession(`[forwarded history]\nAlice: the doc is ${DOC}`, {
      contentType: "forward",
    });
    assert.equal(
      await reply(forward.h, forward.q, `Done: ${DOC}`),
      "Done: hxxps://docs[.]example[.]com/docx/AbCdEf0123456789",
    );
    assert.deepEqual(sessionLinks(forward.h.db, forward.sid), []);
  });

  // A real pack tool call, through the real macOS sandbox: the mac job runs it.
  it("[mac] a link that only appears in a tool's output text: defanged", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const { h, q, sid } = await markedSession("find the plan doc");
    const r = await q.tool("docs_search", { q: "plan" });
    assert.match(r.text, /FromOutput0123456/);
    assert.equal(
      await reply(h, q, "It is https://docs.example.com/docx/FromOutput0123456"),
      "It is hxxps://docs[.]example[.]com/docx/FromOutput0123456",
    );
    assert.deepEqual(sessionLinks(h.db, sid), []);
  });

  // A real pack tool call, through the real macOS sandbox: the mac job runs it.
  it("[mac] a URL whose host the tool's regex leaves open: defanged, though the call succeeded", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const { h, q } = await markedSession("read it");
    const open = "https://secret.example.com/docx/AbCdEf0123456789";
    assert.equal((await q.tool("docs_open_host", { doc: open })).isError, false);
    assert.equal(
      await reply(h, q, `Done: ${open}`),
      "Done: hxxps://secret[.]example[.]com/docx/AbCdEf0123456789",
    );
  });
});

describe("known links: a link a pack tool made (outputLinks)", () => {
  // A real pack tool call, through the real macOS sandbox: the mac job runs it.
  it("[mac] the created doc's URL from the declared field stays live", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const { h, q, sid } = await markedSession("make a doc for the plan");
    assert.equal((await q.tool("docs_create", { title: "Plan" })).isError, false);
    assert.equal(await reply(h, q, `Created: ${CREATED}`), `Created: ${CREATED}`);
    assert.deepEqual(links(h, sid), [{ link: CREATED, source: "created" }]);
  });

  // A real pack tool call, through the real macOS sandbox: the mac job runs it.
  it("[mac] an output link that hands back what the session passed isn't trusted", {
    skip: NO_REAL_SANDBOX,
  }, async () => {
    const { h, q, sid } = await markedSession("make a doc for the plan");
    const mine = "https://docs.example.com/docx/SessionChose0123";
    assert.equal((await q.tool("docs_echo", { title: mine })).isError, false);
    assert.equal(
      await reply(h, q, `Created: ${mine}`),
      "Created: hxxps://docs[.]example[.]com/docx/SessionChose0123",
    );
    assert.deepEqual(sessionLinks(h.db, sid), []);
  });
});

describe("known links: the pieces", () => {
  it("openedLink: an http(s) URL, whole, in its exact form, with no user, on a host the regex fixes", () => {
    assert.equal(openedLink(DOC, DOC_REGEX), DOC);
    assert.equal(openedLink(`${DOC}?from=x`, DOC_REGEX), DOC);
    assert.equal(openedLink("AbCdEf0123456789", DOC_REGEX), undefined, "a bare token is no link");
    // A regex that fixes the host but takes any path: only the exact form is recorded.
    const anyPath = String.raw`https://docs\.example\.com(?::443)?/.*`;
    assert.equal(
      openedLink("https://docs.example.com/docx/a.b", anyPath),
      "https://docs.example.com/docx/a.b",
    );
    for (const v of [
      "https://docs.example.com:443/docx/AbCdEf0123456789",
      "https://docs.example.com/x/../docx/AbCdEf0123456789",
      "https://docs.example.com/./docx/AbCdEf0123456789",
      "https://docs.example.com/docx/\u00e9",
      "https://docs.example.com/docx/a b",
    ])
      assert.equal(openedLink(v, anyPath), undefined, v);
    for (const v of [
      "https://Docs.example.com/docx/AbCdEf0123456789",
      "https://u@docs.example.com/docx/AbCdEf0123456789",
      "ftp://docs.example.com/docx/AbCdEf0123456789",
    ])
      assert.equal(openedLink(v, ".*"), undefined, v);
  });

  it("hostFixed: a single changed host character, port included, never still matches", () => {
    const fixed = (v: string, re: string) => hostFixed(v, new URL(v), re);
    assert.equal(fixed(DOC, DOC_REGEX), true);
    // A literal choice takes two changes: still fixed.
    assert.equal(
      fixed("https://eu.docs.example.com/x", String.raw`https://(?:eu|us)\.docs\.example\.com/x`),
      true,
    );
    for (const re of [
      String.raw`https://[a-z.]+example\.com/x`,
      String.raw`https://[a-z]{2,3}\.docs\.example\.com/x`,
      String.raw`https://docs\.example\.com:\d+/x`,
      String.raw`https://docs\.example\.[a-z]+/x`,
      "https://[^/]+/x",
    ]) {
      const v = re.includes("{2,3}")
        ? "https://my.docs.example.com/x"
        : re.includes(":\\d+")
          ? "https://docs.example.com:8443/x"
          : "https://docs.example.com/x";
      assert.equal(fixed(v, re), false, re);
    }
  });

  it("outputLinks: only the declared field, on the declared host, exact, not echoing an argument", () => {
    const spec = { path: "data.document.url", host: String.raw`docs\.example\.com` };
    const json = (url: unknown, extra = {}) => JSON.stringify({ data: { document: { url, ...extra } } });
    assert.deepEqual(outputLinks(json(CREATED), spec, false, { title: "Plan" }), [CREATED]);
    assert.deepEqual(outputLinks(`log line\n${json(CREATED)}`, spec, true, {}), [CREATED]);
    assert.deepEqual(
      outputLinks(`log line\n${json(CREATED)}`, spec, false, {}),
      [],
      "not JSON without jsonStart",
    );
    for (const url of [
      "https://evil.example/docx/Created0123456789",
      "https://docs.example.com.evil.example/docx/Created0123456789",
      "https://DOCS.example.com/docx/Created0123456789",
      "https://docs.example.com/a/../docx/Created0123456789",
      "see https://docs.example.com/docx/Created0123456789",
      42,
    ])
      assert.deepEqual(outputLinks(json(url), spec, false, {}), [], String(url));
    // Another field, or a link in text, counts for nothing.
    assert.deepEqual(outputLinks(json(undefined, { body: `see ${CREATED}` }), spec, false, {}), []);
    // An argument holding the link, its key or a long path segment: the session's own text.
    for (const arg of [CREATED, `x ${CREATED.toUpperCase()} y`, "Created0123456789", "created0123456789"])
      assert.deepEqual(outputLinks(json(CREATED), spec, false, { title: arg }), [], arg);
    assert.deepEqual(
      outputLinks(json(CREATED), spec, false, { title: "docx" }),
      [CREATED],
      "a short segment",
    );
  });

  it("a runner call: only a pattern argument that declares knownLink vouches for its URL", async () => {
    const work = mkdtempSync(join(tmpdir(), "fushi-known-"));
    const db = openRegistry(join(work, "registry", "fushi.sqlite"));
    const options = {
      repos: { repos: RepoRegistry.parse({ repos: [] }).repos },
      secrets: new Map<string, string>(),
      homes: HOMES,
      ownerPath: undefined,
      audit: new AuditLog(db, { secretValues: () => [] }),
      actor: "session:test",
      sandbox: {
        kind: "test",
        prepare: async (argv: string[]) => ({
          argv: [...argv],
          env: {},
          finish: async () => ({ denied: [] }),
        }),
      } satisfies RunnerSandbox,
    };
    const spec = (doc: Record<string, unknown>) =>
      ToolSpec.parse({
        name: "docs_tool",
        description: "test",
        args: { doc: { type: "pattern", regex: DOC_REGEX, maxLen: 200, ...doc } },
        command: [process.execPath, "-e", "0", "{doc}"],
        timeoutMs: 5000,
        cap: { bytes: 4000, lines: 50 },
        dataClass: "docs",
        profiles: ["owner"],
      });
    const plain = await runTool(spec({}), { doc: DOC }, options);
    assert.deepEqual([plain.outcome, plain.exitCode, plain.links], ["ok", 0, undefined]);
    assert.deepEqual((await runTool(spec({ knownLink: false }), { doc: DOC }, options)).links, undefined);
    assert.deepEqual((await runTool(spec({ knownLink: true }), { doc: DOC }, options)).links, {
      opened: [DOC],
      created: [],
    });
    // A string argument can't declare it.
    assert.throws(() =>
      ToolSpec.parse({
        name: "t",
        description: "d",
        args: { doc: { type: "string", maxLen: 10, knownLink: true } },
        command: ["x", "{doc}"],
        timeoutMs: 1000,
        cap: { bytes: 10, lines: 1 },
        dataClass: "docs",
        profiles: ["owner"],
      }),
    );
  });

  it("a runner call: links only on exit 0 with an ok outcome, only from arguments in the argv", async () => {
    const work = mkdtempSync(join(tmpdir(), "fushi-known-"));
    const db = openRegistry(join(work, "registry", "fushi.sqlite"));
    const pass: RunnerSandbox = {
      kind: "test",
      prepare: async (argv) => ({ argv: [...argv], env: {}, finish: async () => ({ denied: [] }) }),
    };
    const options = {
      repos: { repos: RepoRegistry.parse({ repos: [] }).repos },
      secrets: new Map<string, string>(),
      homes: HOMES,
      ownerPath: undefined,
      audit: new AuditLog(db, { secretValues: () => [] }),
      actor: "session:test",
      sandbox: pass,
    };
    const tool = (exit: number, okExitCodes = [0], extra: Record<string, unknown> = {}) =>
      ToolSpec.parse({
        name: "docs_tool",
        description: "test",
        args: {
          doc: { type: "pattern", regex: DOC_REGEX, maxLen: 200, knownLink: true },
          part: { type: "enum", values: ["full", "outline"], optional: true, default: "full" },
          other: { type: "pattern", regex: DOC_REGEX, maxLen: 200, optional: true, knownLink: true },
        },
        command: [process.execPath, "-e", `process.exit(${exit})`, "{doc}", "{if:part=outline}--x={other}"],
        timeoutMs: 5000,
        cap: { bytes: 4000, lines: 50 },
        dataClass: "docs",
        profiles: ["owner"],
        okExitCodes,
        ...extra,
      });
    const other = "https://docs.example.com/docx/Other0123456789";
    const ok = await runTool(tool(0), { doc: DOC, other }, options);
    assert.deepEqual(ok.links, { opened: [DOC], created: [] }, "`other` never went into the argv");
    const outline = await runTool(tool(0), { doc: DOC, other, part: "outline" }, options);
    assert.deepEqual(outline.links?.opened.sort(), [DOC, other].sort());
    assert.equal((await runTool(tool(1), { doc: DOC }, options)).links, undefined);
    const one = await runTool(tool(1, [0, 1]), { doc: DOC }, options);
    assert.deepEqual([one.outcome, one.exitCode, one.links], ["ok", 1, undefined]);
    // Output cut at the cap: no output link read from it.
    const big = ToolSpec.parse({
      name: "docs_big",
      description: "test",
      command: [
        process.execPath,
        "-e",
        // No braces: an argv item's `{…}` is a placeholder.
        `process.stdout.write(JSON.stringify(Object.fromEntries([["url", ${JSON.stringify(CREATED)}], ["pad", "x".repeat(5000)]])))`,
      ],
      timeoutMs: 5000,
      cap: { bytes: 4000, lines: 50 },
      dataClass: "docs",
      profiles: ["owner"],
      outputLinks: { path: "url", host: String.raw`docs\.example\.com` },
    });
    assert.equal((await runTool(big, {}, options)).links, undefined);
    assert.deepEqual((await runTool({ ...big, cap: { bytes: 8000, lines: 50 } }, {}, options)).links, {
      opened: [],
      created: [CREATED],
    });
  });

  it("the schema refuses outputLinks on a passthrough or role tool, and a host regex that doesn't compile", () => {
    const base = {
      name: "t",
      description: "d",
      command: ["x"],
      timeoutMs: 1000,
      cap: { bytes: 10, lines: 1 },
    };
    const bad = ToolSpec.safeParse({
      ...base,
      dataClass: "docs",
      profiles: ["owner"],
      outputLinks: { path: "a.b", host: "(" },
    });
    assert.equal(bad.success, false);
    const pass = ToolSpec.safeParse({
      ...base,
      dataClass: "user-level",
      profiles: ["owner"],
      passthrough: { allow: [["get"]] },
      outputLinks: { path: "a.b", host: "x" },
    });
    assert.ok(!pass.success && pass.error.issues.some((i) => /no outputLinks/.test(i.message)));
  });

  it("the pack card shows a tool's output link and an argument that vouches for its URL", () => {
    const tools = parseToolsYaml(MANIFEST).tools;
    const t = tools.find((x) => x.name === "docs_create") as ToolSpec;
    assert.ok(
      toolLines(t, undefined).some((l) => l.startsWith("outputLinks: data.document.url on a host matching")),
    );
    const read = tools.find((x) => x.name === "docs_read") as ToolSpec;
    assert.ok(
      toolLines(read, undefined).includes(
        "knownLink doc: a successful call vouches for this argument's URL: replies keep it clickable",
      ),
    );
    const peek = tools.find((x) => x.name === "docs_peek") as ToolSpec;
    assert.ok(!toolLines(peek, undefined).some((l) => l.startsWith("knownLink")));
  });

  it("a closed session's links go at the start's prune", async () => {
    const h = harness({ manifest: MANIFEST });
    const { q, sid } = await started(h, "e1", dm(`see ${DOC}`));
    await finish(h, q, sid);
    assert.deepEqual(sessionLinks(h.db, sid), [DOC]);
    updateSession(h.db, sid, { status: "closed" });
    assert.equal(pruneOutbox(h.db, new Date()).links, 1);
    assert.deepEqual(sessionLinks(h.db, sid), []);
  });
});
