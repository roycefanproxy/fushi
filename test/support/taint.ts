// Helpers the taint tests share (docs/m0/walkthroughs/safeguards.md §4): a session's call marked as the CLI's
// hooks would mark it, a fake topic linker, and the parts of a session's sandbox options those tests read.
import assert from "node:assert/strict";
import type { SessionManagerOptions } from "../../src/core/sessions/manager-types.ts";
import { mcpName } from "../../src/core/sessions/profiles.ts";
import type { FakeQuery } from "./fake-sdk.ts";

/** Marks the session as the CLI's PostToolUse would after a fetched page (source "web page (WebFetch)"). */
export async function readPage(q: FakeQuery, id = "w0"): Promise<void> {
  await q.hook("PostToolUse", {
    tool_name: "WebFetch",
    tool_input: { url: "https://blog.example.org/post" },
    tool_use_id: id,
    tool_response: "a page",
  });
}

/** A pack tool's call as the runtime makes it: the guard allows it (and marks), then its result comes in. */
export async function packRead(
  q: FakeQuery,
  tool: string,
  input: Record<string, unknown>,
  response = "rows",
): Promise<void> {
  const id = `read-${tool}-${Math.random()}`;
  const d = await q.pre(mcpName(tool), input, id);
  assert.equal(d.permissionDecision, "allow", String(d.permissionDecisionReason));
  await q.hook("PostToolUse", {
    tool_name: mcpName(tool),
    tool_input: input,
    tool_use_id: id,
    tool_response: response,
  });
}

/** The session's sandbox network settings, as its process was started with them. */
export const network = (q: FakeQuery) => (q.options.sandbox as { network: Record<string, unknown> }).network;

/** The hosts the session's sandbox lets the shell reach: none for a tainted owner. */
export const allowedDomains = (q: FakeQuery): string[] =>
  (network(q).allowedDomains as string[] | undefined) ?? [];

/** The folders the session's sandbox lets it write. */
export const allowWrite = (q: FakeQuery) =>
  (q.options.sandbox as { filesystem: { allowWrite: string[] } }).filesystem.allowWrite;

/** What a sandbox denies reading: a process's start options' `sandbox`, or the settings sent to it live. */
export const denyRead = (sandbox: unknown) =>
  (sandbox as { filesystem: { denyRead: string[] } }).filesystem.denyRead;

/** Credentials a locked or tainted owner session can't read (owner decision 2026-12-05): Keychains, a key, a
 * token file. */
export const credentials = (home: string) => [
  `${home}/Library/Keychains`,
  "/Library/Keychains",
  `${home}/.ssh/id_ed25519`,
  `${home}/.config/gh/hosts.yml`,
];

type Topics = NonNullable<SessionManagerOptions["topics"]>;

/**
 * A topic linker that records the entries it adds. A marked session's group-safe entry is refused, as the real
 * linker refuses it (src/core/topics/linker.ts, tested there too).
 */
export function fakeTopics(): { topics: Topics; added: Array<Record<string, unknown>> } {
  const added: Array<Record<string, unknown>> = [];
  const topics = {
    topicOf: () => ({ topicId: "T7", title: "Checkout 5xx" }),
    read: () => ({ ok: true, text: "T7" }),
    add: (ctx: { outside?: boolean; outsideRefusal?: string }, a: Record<string, unknown>) => {
      if (a.class === "group_safe" && ctx.outside) return { ok: false, reason: ctx.outsideRefusal ?? "" };
      added.push(a);
      return { ok: true, text: `added e${added.length}` };
    },
    suggestTopic: async () => ({ ok: true, text: "" }),
    suggestLink: async () => ({ ok: true, text: "" }),
    list: () => ({ ok: true, text: "" }),
    link: () => ({ ok: true, text: "" }),
    unlink: () => ({ ok: true, text: "" }),
    relate: () => ({ ok: true, text: "" }),
    turnNote: () => undefined,
    cardLine: () => undefined,
  } as unknown as Topics;
  return { topics, added };
}
