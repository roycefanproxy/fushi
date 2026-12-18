// User-level data per chat (skills and packs, owner decision 2026-11-14). A group chat allows user-level
// data when the owner turned it on (ACL `userLevel: allowed`: `/fushi userlevel <chat> on`, the setup card)
// or, automatically, while it is the incident room of an open incident topic (the alert source shared it,
// T11): it switches off when the incident is resolved or archived. Never while the group has members from
// outside your organisation (the ACL's `allowExternalMembers`, or the membership the adapter last saw).
// Decided on every use, from the ACL and the registry: there is no state to go stale. Who may see
// user-level data during an incident is a data-access policy core applies to every install today; it moves
// to M1's entitlement sources (docs/design/genericity.md §3.5), and the outside-members refusal stays.
import type { Acl } from "../config/schema.ts";
import { type Db, getGroup } from "../registry/index.ts";
import { roomTopic } from "../topics/store.ts";

export type UserLevelWhy = "owner" | "incident";

export interface UserLevelState {
  allowed: boolean;
  /** Why it is allowed: the owner's setting, or an open incident's room (with its topic). */
  why?: UserLevelWhy;
  topicId?: string;
  /** Why not, when the owner's setting or an incident would allow it. */
  blocked?: "outside-members";
}

/**
 * Whether a group session in `chatId` may use the packs' `user-level` tools now (owner decision 2026-12-18):
 * any group the owner allowed, team or oncall, that FUSHI answers in, with no members from outside the
 * organisation. Querying logs to debug isn't showing their data: what a reply may carry stays
 * `userLevelState` (the per-chat switch, or an open incident's room), and the reply checks still hide
 * identifiers and raw lines in a group without it.
 */
export function userLevelToolsAllowed(db: Db, acl: Acl, chatId: string): boolean {
  const chat = acl.chats.find((c) => c.id === chatId);
  if (!chat || chat.mode === "post_only") return false;
  if (chat.allowExternalMembers || (getGroup(db, chatId)?.outsideMembers ?? 0) > 0) return false;
  return true;
}

/** Whether `chatId` allows user-level data now. */
export function userLevelState(db: Db, acl: Acl, chatId: string): UserLevelState {
  const chat = acl.chats.find((c) => c.id === chatId);
  if (!chat) return { allowed: false };
  const room = roomTopic(db, chatId);
  const incident = room?.kind === "incident" && (room.status === "open" || room.status === "mitigated");
  const owner = chat.userLevel === "allowed";
  if (!owner && !incident) return { allowed: false };
  if (chat.allowExternalMembers || (getGroup(db, chatId)?.outsideMembers ?? 0) > 0)
    return { allowed: false, blocked: "outside-members" };
  return owner
    ? { allowed: true, why: "owner" }
    : { allowed: true, why: "incident", ...(room ? { topicId: room.topicId } : {}) };
}
