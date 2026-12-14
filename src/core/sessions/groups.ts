// What an owner session knows of the groups FUSHI is in (owner decision 2026-12-14; walkthrough sessions.md
// item 42, safeguards §4 item 8). Live on 2026-12-14 the owner allowed a group and asked FUSHI to tell it a
// doc was updated, and the DM session said nothing listed the groups it was in. Now it reads them from
// FUSHI's own records: the ACL (the truth for allowed groups, their short names, kinds and modes) and the
// groups table (every group FUSHI was added to or found itself in, with the owner's decision). `groups_list`
// lists them, and when FUSHI is added to a group or the owner allows, ignores or leaves one, the owner DM's
// main conversation gets one fixed line about it in its next turn's notes (`groupNote`), never a chat
// message. A group's name is its members' words (owner decision 2026-12-15: whoever creates or renames the
// group writes it), and so is its short name, which FUSHI makes from the name when the owner allows it: the
// notes name a group by its ID only, and so does the list for a group that isn't allowed; an allowed group's
// name and short name show only in the list, which then counts as outside content (`GROUP_NAMES`, the
// caller marks the session before it returns). Pure.
import type { Acl } from "../config/schema.ts";
import type { GroupRow, GroupStatus } from "../registry/index.ts";

/** A group as an owner session sees it. */
export interface GroupEntry {
  chatId: string;
  /** Its name as FUSHI recorded it (`shownName`); empty when FUSHI never read one. */
  name: string;
  /** The ACL's short name. */
  handle?: string;
  /** `allowed` when the ACL lists it (the ACL is the truth); else the groups table's decision. */
  status: GroupStatus;
  /** An allowed group's kind (`team`, `oncall`) and mode (`mention`, `active`, `post_only`). */
  kind?: string;
  mode?: string;
  /** Members from outside the owner's organisation, as FUSHI last counted them. */
  outsideMembers: number;
  /** The ACL lets FUSHI serve it with such members (`allowExternalMembers`). */
  allowExternalMembers?: boolean;
}

/** A group's name is shown at most this long. */
export const GROUP_NAME_MAX = 80;
/** `groups_list` lists at most this many groups (the allowed ones first). */
export const GROUPS_LIST_MAX = 100;

/**
 * A recorded group name as fushid shows it to a session or on a card: one line (every control, format and
 * line or paragraph separator character dropped, whitespace runs one space), straight quotes for the double
 * ones that would end its quoting, cut at GROUP_NAME_MAX.
 */
export function shownName(name: string): string {
  const one = name
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .replace(/\s+/g, " ")
    .replace(/"/g, "'")
    .trim();
  return one.length > GROUP_NAME_MAX ? `${one.slice(0, GROUP_NAME_MAX - 1)}…` : one;
}

/** The order the listing takes: allowed first, then what still waits for the owner, then the rest. */
const ORDER: Readonly<Record<GroupStatus, number>> = { allowed: 0, undecided: 1, ignored: 2, left: 3 };

/** One group as FUSHI records it: the ACL's entry for it (if any) over its groups-table row (if any). */
export function groupEntry(acl: Acl, row: GroupRow | undefined, chatId: string): GroupEntry {
  const c = acl.chats.find((x) => x.id === chatId);
  // The ACL is the truth for allowed: a row the ACL no longer lists isn't allowed, whatever it says.
  const status: GroupStatus = c
    ? "allowed"
    : row?.status === "allowed"
      ? "undecided"
      : (row?.status ?? "undecided");
  return {
    chatId,
    name: shownName(row?.name ?? ""),
    ...(c?.handle ? { handle: c.handle } : {}),
    status,
    ...(c ? { kind: c.kind, mode: c.mode } : {}),
    outsideMembers: row?.outsideMembers ?? 0,
    ...(c?.allowExternalMembers ? { allowExternalMembers: true } : {}),
  };
}

/** Every group FUSHI knows of: the ACL's, then the groups table's others; allowed first, then by status. */
export function groupEntries(acl: Acl, rows: readonly GroupRow[]): GroupEntry[] {
  const byId = new Map(rows.map((r) => [r.chatId, r]));
  const out = acl.chats.map((c) => groupEntry(acl, byId.get(c.id), c.id));
  const listed = new Set(out.map((g) => g.chatId));
  const rest = rows.filter((r) => !listed.has(r.chatId)).map((r) => groupEntry(acl, r, r.chatId));
  // Stable: the table's own order (oldest addition first) within a status.
  rest.sort((a, b) => ORDER[a.status] - ORDER[b.status]);
  return [...out, ...rest];
}

/**
 * How the owner's card names a group: its quoted name and short name, or its ID with neither. Never in a
 * session's own text: a name and a short name are the group's members' words (owner decision 2026-12-15).
 */
export function groupLabel(g: Pick<GroupEntry, "chatId" | "name" | "handle">): string {
  if (g.name === "") return g.handle ? `${g.chatId} (short name ${g.handle})` : g.chatId;
  return `"${g.name}"${g.handle ? ` (short name ${g.handle})` : ""}`;
}

/** The source a session's mark names when `groups_list` showed it a group's name (owner decision 2026-12-15). */
export const GROUP_NAMES = "group names";

/** The outside-members warning, where it applies; FUSHI doesn't serve such a group unless the ACL lets it. */
function outsideLine(g: GroupEntry): string | undefined {
  if (g.outsideMembers <= 0 && g.allowExternalMembers !== true) return undefined;
  const n =
    g.outsideMembers > 0
      ? `⚠ ${g.outsideMembers} ${g.outsideMembers === 1 ? "member is" : "members are"} from outside the owner's organisation`
      : "⚠ it may have members from outside the owner's organisation";
  return g.allowExternalMembers === true
    ? `${n} (the owner lets FUSHI serve it)`
    : `${n}: FUSHI doesn't post there while they are`;
}

/**
 * One group's line in `groups_list`: its ID, then, for an allowed group, its name and short name (outside
 * content); its status. `onCard`: a post goes to the owner on a card (the owner's keep).
 */
function listLine(g: GroupEntry, onCard: boolean): string {
  const parts = [g.chatId];
  if (g.status === "allowed" && (g.name !== "" || g.handle)) parts.push(groupLabel(g));
  switch (g.status) {
    case "allowed":
      parts.push(
        `allowed${g.kind ? ` (${g.kind}${g.mode ? `, ${g.mode}` : ""})` : ""}: post_to_group posts here${onCard ? " on the owner's tap" : ""}`,
      );
      break;
    case "undecided":
      parts.push("undecided: the owner hasn't allowed it yet, so FUSHI reads and posts nothing there");
      break;
    case "ignored":
      parts.push("ignored: FUSHI reads and posts nothing there");
      break;
    case "left":
      parts.push("left: FUSHI is no longer in it");
      break;
    default: {
      const _unknown: never = g.status;
      parts.push("unknown");
    }
  }
  const outside = g.status === "allowed" ? outsideLine(g) : undefined;
  if (outside) parts.push(outside);
  return `- ${parts.join(" · ")}`;
}

/**
 * `groups_list`'s answer: every group FUSHI knows of, from its own records, by ID with its status and the
 * outside-members warning, and an allowed group's name and short name. `names`: it shows at least one, so
 * the caller marks the session (`GROUP_NAMES`) before the session reads it. `onCard`: posts go to the owner
 * on a card first (`sessions.ownerDm.whenMarked: keep`, owner decision 2026-12-14).
 */
export function groupsListing(
  entries: readonly GroupEntry[],
  onCard: boolean,
): { text: string; names: boolean } {
  if (entries.length === 0)
    return {
      text: "FUSHI knows of no group it is in. When the owner adds FUSHI to one, it shows here, undecided until the owner allows it.",
      names: false,
    };
  const shown = entries.slice(0, GROUPS_LIST_MAX);
  const more = entries.length - shown.length;
  return {
    text: [
      "The groups FUSHI is in or was in, by ID, from FUSHI's own records (the owner's ACL and its group decisions). Only an allowed group takes a post: name it by its ID. An allowed group's name and short name are its members' words, so this list counts as outside content when it shows one. The owner allows, ignores or leaves a group on its setup card or with /fushi groups.",
      ...shown.map((g) => listLine(g, onCard)),
      ...(more > 0 ? [`… and ${more} more`] : []),
    ].join("\n"),
    names: shown.some((g) => g.status === "allowed" && (g.name !== "" || g.handle !== undefined)),
  };
}

/** What changed for a group, as the owner DM's main conversation is told. */
export type GroupEvent = "added" | "allowed" | "ignored" | "left";

/**
 * fushid's one-line note for the owner DM's main conversation when FUSHI was added to a group or the owner
 * allowed, ignored or left one (owner decision 2026-12-14): a closed template that names the group by its ID
 * only, never its name or short name (owner decision 2026-12-15), so it keeps the conversation clean.
 * `onCard` as `groupsListing`'s.
 */
export function groupNote(event: GroupEvent, g: GroupEntry, onCard: boolean): string {
  const tap = onCard ? " on the owner's tap" : "";
  switch (event) {
    case "added":
      return g.status === "allowed"
        ? `FUSHI was just added to a group the owner allows (${g.chatId}): post_to_group posts there with that ID${tap}. groups_list shows every group.`
        : `FUSHI was just added to a group (${g.chatId}); it's waiting for the owner's decision, so nothing is posted there. groups_list shows every group.`;
    case "allowed": {
      const outside = outsideLine(g);
      return `The owner just allowed the group ${g.chatId}: post_to_group posts there with that ID${tap}${outside ? ` (${outside})` : ""}. groups_list shows every group.`;
    }
    case "ignored":
      return `The owner just set the group ${g.chatId} to ignored: FUSHI reads and posts nothing there. groups_list shows every group.`;
    case "left":
      return `FUSHI just left the group ${g.chatId}: nothing is posted there. groups_list shows every group.`;
    default: {
      const _unknown: never = event;
      return "A group FUSHI is in changed. groups_list shows every group.";
    }
  }
}

/**
 * Why `want` names no group a post can go to, when it names one FUSHI knows that isn't allowed (by ID,
 * short name or exact name, case aside); undefined otherwise (the reply path's own reason stands).
 */
export function notAllowedReason(entries: readonly GroupEntry[], want0: string): string | undefined {
  const want = want0
    .trim()
    .replace(/^["'“”]|["'“”]$/g, "")
    .toLowerCase();
  if (want === "") return undefined;
  const g = entries.find(
    (e) =>
      e.status !== "allowed" &&
      (e.chatId.toLowerCase() === want || e.handle?.toLowerCase() === want || e.name.toLowerCase() === want),
  );
  if (!g) return undefined;
  // By its ID: a group that isn't allowed is never named to a session (owner decision 2026-12-15).
  const label = `The group ${g.chatId}`;
  switch (g.status) {
    case "undecided":
      return `${label} is undecided: the owner hasn't allowed it, so FUSHI doesn't post there. Tell the owner; they allow it on its setup card or with /fushi groups`;
    case "ignored":
      return `${label} is ignored: FUSHI doesn't post there. Tell the owner if it should be allowed (/fushi groups)`;
    case "left":
      return `FUSHI is no longer in the group ${g.chatId}: nothing can be posted there`;
    default:
      return undefined;
  }
}
