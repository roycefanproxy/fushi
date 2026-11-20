// User-level data per chat (skills and packs, owner decision 2026-11-14). A group chat allows user-level
// data when the owner turned it on (ACL `userLevel: allowed`: `/fushi userlevel <chat> on`, the setup card)
// or, automatically, while it is the war room of an open incident topic (the alarm bot shared it, T11):
// it switches off when the incident is resolved or archived. Never while the group has members from outside
// the company (the ACL's `allowExternalMembers`, or the membership the adapter last saw). Decided on every
// use, from the ACL and the registry: there is no state to go stale.
import type { Acl } from "../config/schema.ts";
import { type Db, getGroup } from "../registry/index.ts";
import { roomTopic } from "../topics/store.ts";

export type UserLevelWhy = "owner" | "incident";

export interface UserLevelState {
  allowed: boolean;
  /** Why it is allowed: the owner's setting, or an open incident's war room (with its topic). */
  why?: UserLevelWhy;
  topicId?: string;
  /** Why not, when the owner's setting or an incident would allow it. */
  blocked?: "outside-members";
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
