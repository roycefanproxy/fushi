// A post to a group from the owner's DM under the owner's `sessions.ownerDm.whenMarked: keep` (owner decision
// 2026-12-14; safeguards §2.5, §4 item 8). The owner's choice for keep was "only group posts and outgoing
// actions need your tap", so a post isn't refused for the mark: every post of a kept DM session, marked or
// clean, goes to the owner on an approval card first. The guard's `pinned` hook (`groupPostHold`) checks it
// as the reply path would send it (`TurnOut.preparePost`: the owner's own words this turn, an allowed group,
// the form, the platform's limit, the group reply checks, a marked session's links held to the ones the
// conversation knows or the group already saw, and refused for any other: a defanged link never reaches a
// card or a group, owner decision 2026-12-15) and refuses it back to the session with the reason; or it
// pins the group's ID and the exact text and shows both, whole, on the card (the approval desk's publish
// card, sent through the owner-card helper: owner only, single use, expiring, cancelled by the kill switch;
// the first line says the chat read outside content when it did). The tap releases exactly that input, once
// (`approvedPosts`), and the tool sends it as it is (`TurnOut.postApproved`). Restrict (the default) is
// unchanged: a clean session posts with no card, a marked one is refused and the owner sends its text on
// with `/fushi send`.
import { redactor } from "../approvals/redact.ts";
import { APPROVAL_DETAIL_MAX, GROUP_POST_KIND, type PublishShown } from "../approvals/store.ts";
import type { SessionRow } from "../registry/index.ts";
import {
  POST_CARD_MAX_CHARS,
  type PostRequest,
  postPreview,
  type SessionText,
} from "../replychecks/fields.ts";
import { groupLabel, shownName } from "./groups.ts";
import type { PublishHold } from "./guard.ts";
import type { JobRunSpec, Live, SessionManagerOptions } from "./manager-types.ts";
import { keepWhenMarked, offers } from "./profile-registry.ts";

/**
 * Whether every post of this session goes to the owner on a card: an owner DM session, never a job run's,
 * under the owner's `sessions.ownerDm.whenMarked: keep` as fushid read it at start (`Live.keep` is the same
 * setting), marked or clean.
 */
export function postsOnCardFor(
  o: Pick<SessionManagerOptions, "persona">,
  row: SessionRow,
  job: JobRunSpec | undefined,
): boolean {
  return (
    offers(row.profile, "post_to_group") &&
    keepWhenMarked(row.profile, job !== undefined || row.jobId !== undefined, o.persona.sessions.ownerDm) !==
      undefined
  );
}

/** What the tool's schema takes (`post_to_group` in ./tools/replies.ts): a pinned post stays within it. */
const TEXT_MAX = 8000;
const TITLE_MAX = 200;

type PostOptions = Pick<SessionManagerOptions, "secrets" | "groupList" | "knowledge">;

/** The call's input as a post, or why it isn't one (the guard runs before the tool's schema does). */
function asPost(input: Record<string, unknown>): PostRequest | string {
  const str = (v: unknown) => v === undefined || typeof v === "string";
  if (typeof input.group !== "string") return "a post needs `group`";
  if (!str(input.text) || !str(input.title) || !str(input.summary))
    return "`text`, `title` and `summary` are texts";
  const sections = input.sections;
  if (
    sections !== undefined &&
    !(
      Array.isArray(sections) &&
      sections.every(
        (x) =>
          typeof x === "object" &&
          x !== null &&
          typeof (x as Record<string, unknown>).title === "string" &&
          typeof (x as Record<string, unknown>).body === "string",
      )
    )
  )
    return "`sections` is a list of `title` and `body`";
  return {
    group: input.group,
    ...(input.text !== undefined ? { text: input.text as string } : {}),
    ...(input.title !== undefined ? { title: input.title as string } : {}),
    ...(input.summary !== undefined ? { summary: input.summary as string } : {}),
    ...(sections !== undefined ? { sections: sections as Array<{ title: string; body: string }> } : {}),
  };
}

/** The input the tap releases: the group's ID and every field as the card shows it. */
function pinnedInput(chatId: string, m: SessionText): Record<string, unknown> {
  return m.form === "text"
    ? { group: chatId, text: m.text }
    : {
        group: chatId,
        title: m.title,
        summary: m.summary,
        ...(m.sections.length > 0
          ? { sections: m.sections.map((s) => ({ title: s.title, body: s.body })) }
          : {}),
      };
}

/** Why the post, as it would go out (links defanged), no longer fits the tool's own limits; or undefined. */
function overLimits(m: SessionText): string | undefined {
  const over = (what: string, n: number, max: number) =>
    `with its links made safe the post's ${what} has ${n} characters, over the ${max} a post takes: shorten it, then call post_to_group again`;
  if (m.form === "text") return m.text.length > TEXT_MAX ? over("text", m.text.length, TEXT_MAX) : undefined;
  if (m.title.length > TITLE_MAX) return over("title", m.title.length, TITLE_MAX);
  if (m.summary.length > POST_CARD_MAX_CHARS) return over("summary", m.summary.length, POST_CARD_MAX_CHARS);
  for (const s of m.sections) {
    if (s.title.length > TITLE_MAX) return over("section title", s.title.length, TITLE_MAX);
    if (s.body.length > POST_CARD_MAX_CHARS) return over("section", s.body.length, POST_CARD_MAX_CHARS);
  }
  return undefined;
}

/**
 * A kept DM session's `post_to_group`: its card and the input it pins, or why it is refused without one.
 * The text is checked and built by the turn's reply path, so the card shows what the tap sends.
 */
export async function groupPostHold(
  o: PostOptions,
  live: Live,
  row: SessionRow,
  input: Record<string, unknown>,
): Promise<PublishHold> {
  const t = live.turn;
  if (!t) return { refused: "no turn is running" };
  const req = asPost(input);
  if (typeof req === "string") return { refused: req };
  const p = await t.out.preparePost(req);
  if (!p.ok) return { refused: p.reason };
  const tooLong = overLimits(p.message);
  if (tooLong) return { refused: tooLong };
  const chatId = p.group.chatId;
  const entry = o.groupList?.().find((g) => g.chatId === chatId);
  const handle = p.group.handle ?? entry?.handle;
  const label = groupLabel({
    chatId,
    name: shownName(p.group.name ?? entry?.name ?? ""),
    ...(handle ? { handle } : {}),
  });
  const detail = `To: ${label}\n\n${postPreview(p.message)}`;
  // The card shows the post whole, never cut, and as it goes out: nothing on it may be masked.
  if (detail.length > APPROVAL_DETAIL_MAX)
    return {
      refused: `the post is too long to show whole on the owner's card (${detail.length} characters with its group line; at most ${APPROVAL_DETAIL_MAX}): shorten it, or post it as more than one`,
    };
  if (redactor(() => o.secrets().values())(detail) !== detail)
    return {
      refused:
        "it holds something that looks like a credential (a `password=`, `token:` or Bearer value, or a URL's user:password@), which the owner's card would hide: remove it, then call post_to_group again",
    };
  const reasons = [`Your tap posts exactly the text above to ${label}, FUSHI's record of the group.`];
  const outside = entry?.outsideMembers ?? 0;
  if (outside > 0 || entry?.allowExternalMembers === true)
    reasons.push(
      outside > 0
        ? `⚠ ${outside} ${outside === 1 ? "member" : "members"} of this group ${outside === 1 ? "is" : "are"} from outside your organisation${entry?.allowExternalMembers === true ? "" : ": FUSHI doesn't post there while they are"}.`
        : "⚠ You let FUSHI serve this group with members from outside your organisation.",
    );
  // T14: a post after owner-only or restricted knowledge needed this tap anyway; the card says why.
  const why = o.knowledge?.postApproval(row.sessionId, chatId);
  if (why !== undefined) reasons.push(`knowledge: ${why}`);
  const shown: PublishShown = {
    kind: GROUP_POST_KIND,
    title: `Post to ${label}?`,
    summary: `Post ${p.message.form === "details" ? "a card " : ""}to ${label}`,
    detail,
    run: "Post",
  };
  return { input: pinnedInput(chatId, p.message), shown, reasons };
}
