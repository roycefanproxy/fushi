// The sticker send rule (owner's design, enforced in code on the reply path, never by prompt): a sticker
// that shows a real person is never sent while unlabelled (or skipped, or not yet described). A labelled
// one goes only where the labelled person is: a group they are a member of, or a DM with them. The owner
// may widen that on the sticker card: groups FUSHI is in, and DMs with people they name. A group with
// anyone from outside your organisation is refused whatever the owner allowed. The same rule decides where a
// session may read the person's name; elsewhere it reads "a colleague's photo". Reading and describing a
// sticker are always allowed. Every unknown (a member list that can't be read, a label by name only where
// membership would decide) refuses. Departments play no part: the chat platform's app can't read them.
import type { ChatAdapter } from "../adapter/contract.ts";
import { outsideMembers } from "../adapter/membership.ts";
import type { StickerNote } from "../registry/index.ts";

/** Member lookups reused for this long (a join event clears the adapter's cache at once). */
export const AUDIENCE_MEMBERSHIP_MAX_AGE_MS = 60_000;

export type Audience = { ok: true } | { ok: false; reason: string };

export interface AudienceDeps {
  adapter: () => ChatAdapter | undefined;
  ownerTenant: () => string;
}

/** Whether the sticker shows a real person as far as fushid knows (the owner's "Not a real person" clears it). */
export function showsPerson(note: StickerNote): boolean {
  return note.showsPerson === true && note.personState !== "not_person";
}

/** Whether FUSHI may send this sticker into `chatId`, and show the person's name there. */
export async function stickerAudience(
  note: StickerNote,
  chatId: string,
  deps: AudienceDeps,
): Promise<Audience> {
  if (note.description === undefined)
    return { ok: false, reason: "that sticker hasn't been looked at yet: it might show a real person" };
  if (!showsPerson(note)) return { ok: true };
  if (note.personState !== "labelled")
    return { ok: false, reason: "it shows a real person the owner hasn't labelled: it is never sent" };
  const adapter = deps.adapter();
  if (!adapter) return { ok: false, reason: "the chat platform is not connected" };
  let m: Awaited<ReturnType<ChatAdapter["membership"]>>;
  try {
    m = await adapter.membership(chatId, { maxAgeMs: AUDIENCE_MEMBERSHIP_MAX_AGE_MS });
  } catch {
    return { ok: false, reason: "this chat's members couldn't be checked" };
  }
  if (m.kind === "group") {
    if (!m.botIsMember) return { ok: false, reason: "FUSHI isn't in this group" };
    if (outsideMembers(m, deps.ownerTenant()) > 0)
      return {
        ok: false,
        reason: "it shows a real person and this group has people from outside your organisation",
      };
    if (note.audience?.groups.includes(chatId)) return { ok: true };
    if (note.personId === undefined)
      return {
        ok: false,
        reason: "it shows a real person labelled by name only: their membership can't be checked",
      };
    if (!m.memberIds) return { ok: false, reason: "this group's members can't be listed" };
    if (!m.memberIds.includes(note.personId))
      return { ok: false, reason: "it shows a real person who isn't in this group" };
    return { ok: true };
  }
  if (note.personId !== undefined && m.peerId === note.personId) return { ok: true };
  if (note.audience?.people.some((p) => p.id === m.peerId)) return { ok: true };
  return {
    ok: false,
    reason: "it shows a real person and this DM is with someone the owner hasn't allowed",
  };
}
