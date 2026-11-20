// Cutting a live episode into a case (T17, docs/m0/walkthroughs/evals.md §1b step 5, G10): the episode's
// messages from `chat_messages` (pruned after 14 days, so the case is cut at Save), its context (chat kind,
// group kind, mode, dial) and FUSHI's live replies for reference. People become roles (`owner`, `alert`,
// `person_a`…) in order of appearance; no real ID or name is written anywhere in the case: each sender's
// ID (and its platform part), every internal ID, and the names the adapter knows are replaced in the text.

import type { Acl } from "../config/schema.ts";
import type { Db } from "../registry/index.ts";
import { builtinIdentifiers } from "../replychecks/checks.ts";
import type { CaseChat, CaseFile, CaseMessage } from "./case.ts";
import { isoWithOffset } from "./window.ts";

interface MessageRow {
  chat_id: string;
  message_id: string;
  sender: string;
  from_fushi: number;
  sent_at: string;
  parent_id: string | null;
  text: string;
}

export interface CutInput {
  db: Db;
  acl: Acl;
  caseId: string;
  episodeId: string;
  /** The session's dial as it ran (the first session of the episode). */
  dial?: "serious" | "light" | "relaxed";
  via: "incident" | "rating";
  rated?: { at: string };
  /** The chat's name and member count, where known. */
  chatInfo?: (chatId: string) => { name?: string; members?: number };
  /** Display names of the senders (the adapter's member lists), replaced in the text too. */
  names?: ReadonlyMap<string, string>;
  /** Adapter prefixes of internal IDs, scrubbed from the text: the names in fushid's module map. */
  adapters: readonly string[];
  now: Date;
}

const ALPHA = "abcdefghijklmnopqrstuvwxyz";
/** `person_a` … `person_z`, then `person_aa` …: the n-th other person (0-based). */
export function personRole(n: number): string {
  let s = "";
  let k = n;
  do {
    s = ALPHA[k % 26] + s;
    k = Math.floor(k / 26) - 1;
  } while (k >= 0);
  return `person_${s}`;
}

const at = (iso: string) => {
  const d = new Date(iso);
  return isoWithOffset(d, -d.getTimezoneOffset());
};

/** The case for an episode, as the save card cuts it: a draft until the owner gives its cause. */
export function cutCase(i: CutInput): { case: CaseFile; messages: number } {
  const { db, acl } = i;
  const rows = db
    .prepare("SELECT * FROM chat_messages WHERE episode_id = ? ORDER BY sent_at, rowid")
    .all(i.episodeId) as unknown as MessageRow[];
  const episode = db.prepare("SELECT chat_id, label FROM episodes WHERE episode_id = ?").get(i.episodeId) as
    | { chat_id: string; label: string }
    | undefined;
  const chatId = episode?.chat_id ?? rows[0]?.chat_id ?? "";
  const aclChat = acl.chats.find((c) => c.id === chatId);
  const key = aclChat ? aclChat.kind : "dm";
  const alertIds = new Set(acl.alertSources.map((a) => a.id));
  // Mentions and alert marks from the routed turns, where the router still has them.
  const routed = new Map<string, { mentionsBot?: boolean; alert?: boolean }>();
  for (const r of db
    .prepare("SELECT message_id, turn FROM routing_decisions WHERE episode_id = ? AND turn IS NOT NULL")
    .all(i.episodeId) as Array<{ message_id: string | null; turn: string }>) {
    if (!r.message_id) continue;
    try {
      routed.set(r.message_id, JSON.parse(r.turn) as { mentionsBot?: boolean; alert?: boolean });
    } catch {}
  }

  // Follow-ups: the messages a live turn took mid-turn (`session.followup`, any outcome but `next`).
  const followups = new Set(
    (
      db
        .prepare(
          "SELECT json_extract(refs, '$.messageId') AS m FROM audit WHERE kind = 'session.followup' AND decision <> 'next'",
        )
        .all() as Array<{ m: string | null }>
    ).flatMap((r) => (r.m ? [r.m] : [])),
  );

  const roles = new Map<string, string>();
  const roleOf = (sender: string, messageId: string): string => {
    if (sender === acl.owner.id) return "owner";
    if (alertIds.has(sender) || routed.get(messageId)?.alert === true) return "alert";
    let r = roles.get(sender);
    if (!r) {
      r = personRole(roles.size);
      roles.set(sender, r);
    }
    return r;
  };
  for (const r of rows) if (r.from_fushi !== 1) roleOf(r.sender, r.message_id);
  const scrub = scrubber(acl, roles, i.names, chatId, rows, i.adapters);

  const messages: CaseMessage[] = [];
  const index = new Map<string, number>();
  const replies: Array<{ at: string; text: string }> = [];
  for (const r of rows) {
    if (r.from_fushi === 1) {
      replies.push({ at: at(r.sent_at), text: scrub(r.text) });
      continue;
    }
    const quoted = r.parent_id ? index.get(r.parent_id) : undefined;
    const m: CaseMessage = {
      at: at(r.sent_at),
      chat: key,
      from: roleOf(r.sender, r.message_id),
      text: scrub(r.text),
      ...(routed.get(r.message_id)?.mentionsBot ? { mentions: ["fushi"] } : {}),
      ...(quoted !== undefined ? { quotes: quoted } : {}),
      ...(followups.has(r.message_id) ? { followup: true as const } : {}),
    };
    messages.push(m);
    index.set(r.message_id, messages.length);
  }
  if (messages.length === 0)
    messages.push({ at: at(i.now.toISOString()), chat: key, from: "owner", text: "(no messages left)" });

  const chats: Record<string, CaseChat> = {};
  if (aclChat) {
    const info = i.chatInfo?.(chatId) ?? {};
    chats[key] = {
      kind: aclChat.kind,
      mode: aclChat.mode,
      ...(info.name ? { name: scrub(info.name).slice(0, 200) } : {}),
      ...(info.members !== undefined ? { members: info.members } : {}),
    };
  }
  const label = scrub(episode?.label ?? "").trim();
  const first = messages[0]?.text.replace(/\s+/g, " ").trim() ?? "";
  const title = (label || first || `live case ${i.caseId}`).slice(0, 200);
  return {
    messages: messages.length,
    case: {
      id: i.caseId,
      title,
      source: "live",
      status: "draft",
      questions: [],
      notes: [],
      chats,
      variants: { [key]: { messages, ...(i.dial ? { dial: i.dial } : {}) } },
      approvals: "deny",
      recordings: `cases/${i.caseId}/capture/`,
      live: {
        ...(label ? { episodeLabel: label.slice(0, 200) } : {}),
        replies,
        ...(i.rated ? { rated: { at: at(i.rated.at), rating: "down" as const } } : {}),
        via: i.via,
        savedAt: at(i.now.toISOString()),
      },
    },
  };
}

/**
 * The askers' questions as sub-questions once the cause is given: people's messages that ask something
 * (else every person's message), each `answer: unknown` (ungraded) until the owner edits it.
 */
export function askedQuestions(c: CaseFile): CaseFile["questions"] {
  const people = Object.values(c.variants)
    .flatMap((v) => v.messages)
    .filter((m) => m.from !== "alert" && m.from !== "fushi" && m.text.trim() !== "");
  const asking = people.filter((m) => m.text.includes("?"));
  return (asking.length > 0 ? asking : people)
    .slice(0, 10)
    .map((m) => ({ ask: m.text.slice(0, 2000), answer: "unknown" }));
}

/** Replaces real IDs and known names in text with roles or `[id]`. */
function scrubber(
  acl: Acl,
  roles: ReadonlyMap<string, string>,
  names: ReadonlyMap<string, string> | undefined,
  chatId: string,
  rows: readonly MessageRow[],
  known: readonly string[],
): (text: string) => string {
  const swaps = new Map<string, string>();
  const add = (id: string, role: string) => {
    if (id.length < 3) return;
    swaps.set(id, role);
    // The platform's own form, without the adapter prefix (`slack:U1x` → `U1x`).
    const raw = id.includes(":") ? id.slice(id.indexOf(":") + 1) : undefined;
    if (raw && raw.length >= 3 && !swaps.has(raw)) swaps.set(raw, role);
  };
  add(acl.owner.id, "owner");
  add(acl.owner.tenantId, "[id]");
  for (const a of acl.alertSources) add(a.id, "alert");
  for (const [id, role] of roles) add(id, role);
  if (chatId) add(chatId, "[chat]");
  for (const r of rows) add(r.message_id, "[message]");
  for (const [id, name] of names ?? []) {
    const role = id === acl.owner.id ? "owner" : roles.get(id);
    if (role && name.trim().length >= 2) swaps.set(name.trim(), role);
  }
  // Longest first, so an ID's platform part never cuts into its prefixed form.
  const keys = [...swaps.keys()].sort((a, b) => b.length - a.length);
  // The module map's adapters' internal IDs, and those of the adapter the ACL's owner is on.
  const prefix = acl.owner.id.split(":")[0] ?? "";
  const adapters = [...new Set([...known, ...(prefix ? [prefix] : [])])];
  const ids = builtinIdentifiers(adapters).map((p) => new RegExp(p.regex.source, "gu"));
  return (text) => {
    let out = text;
    for (const k of keys) out = out.split(k).join(swaps.get(k) as string);
    for (const re of ids) out = out.replace(re, "[id]");
    return out;
  };
}
