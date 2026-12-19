// The Rule of Two (safeguards §2): no session holds private data, untrusted content and a channel out at
// once. A group holds no private data and a coding session reads only its own places, so their outflows go
// with no card; a clean owner session holds no untrusted content, so its posts go with no card. An owner
// session that has read outside content (tainted) holds all three unless its channels out are closed, so
// this module refuses them: a post to a group, a group-safe topic entry, a job that posts to a group, and
// the web (a URL or a search is text sent out). The session writes the text as a reply instead, and the
// owner sends it on with `/fushi send <group>` (src/core/commands), which no session can trigger. One
// outflow goes on a card instead of being refused: research questions the session wrote (safeguards §5), an
// outflow the owner approves on one card that shows them verbatim (src/core/research/card.ts). Under the
// owner's `sessions.ownerDm.whenMarked: keep` (owner decision 2026-12-13) a marked DM session keeps the web,
// and its posts to a group go on the owner's card, as every post of a kept DM does, marked or clean (owner
// decision 2026-12-14, ./group-post.ts): every other outflow is refused or carded as here. Pure; it reads
// only the profile registry (which has no runtime imports): the reply path uses its texts too.

import { type FixedText, fixedText } from "../replychecks/fixed.ts";
import { profileDef, type SessionProfile, writtenQuestions } from "./profile-registry.ts";

/** fushid's tools as a session calls them (`mcpName` in ./profiles.ts; a test checks they agree). */
const fushiTool = (tool: string): string => `mcp__fushi__${tool}`;

/** The tool error a tainted owner session gets for an outflow. */
export function outflowRefusal(source: string | undefined): string {
  return `This session read outside content (${source ?? "outside content"}), so it can't send anything out. Write the text as your reply here, exactly as it should appear, and tell the owner they can send it on.`;
}

/** The tool error a tainted owner session gets for the web. */
export function webRefusal(source: string | undefined): string {
  return `This session read outside content (${source ?? "outside content"}), so it can't use the web: a URL or a search is text sent out. For web research, call \`research\` with the IDs of the owner's own messages that ask the question, or with \`questions\` you write (up to 5), which go to the owner on one card first.`;
}

/**
 * The tool error for `research` with a question the session wrote where no card can take it (safeguards
 * §5): the question would be text sent out. People's own messages still go.
 */
export function researchRefusal(source: string | undefined): string {
  return `This session read outside content (${source ?? "outside content"}), so a question you wrote can't go to the web. Call \`research\` with \`messages\`, the IDs of the owner's own messages that ask it; or write the question as your reply, and the owner can send it on to research by replying to it with \`/fushi research\`.`;
}

/**
 * The tool error for a write outside a tainted owner session's own places (safeguards §4, owner decision
 * 2: its folder grants are paused, and no grant card is offered).
 */
export function grantsPaused(source: string | undefined, folder: string): string {
  return `This session read outside content (${source ?? "outside content"}), so its folder grants are paused and it writes only its own places: ${folder} isn't one. Write the file in your scratch folder and tell the owner where it is, or show the change in your reply.`;
}

/**
 * The tool error for any call between the mark and the restart (safeguards §4 step 4: the guard denies
 * every call from every agent until the session's process runs in its profile's tainted variant; `kept`, the
 * kept owner whose process restarts to lock the owner's credentials, owner decision 2026-12-13).
 */
export function restartRefusal(source: string | undefined, kept = false): string {
  return kept
    ? `This session just read outside content (${source ?? "outside content"}), so FUSHI is restarting it to lock the owner's credentials; this call didn't run. Carry on once it resumes: the web, the shell network and folder grants stay.`
    : `This session just read outside content (${source ?? "outside content"}), so FUSHI is restarting it with outside-content limits; this call didn't run. Carry on once it resumes: the call may need another way then.`;
}

/**
 * What the restarted process is told as the turn carries on in it (safeguards §4 step 4): what changed and
 * why. The owner's request still stands.
 */
export function restartedInput(source: string | undefined): string {
  return `[fushid] Only your process was restarted, not this conversation: its history carries on as it was. This conversation read outside content (${source ?? "outside content"}), so the new process has outside-content limits: no network, no web tools (WebFetch, WebSearch: for web research, call \`research\` with the owner's own messages), folder grants paused (write only in your own scratch folder), and nothing goes out from it on its own (post_to_group, a group-safe topic entry, a job for a group; research questions you write go to the owner on one card first). A call cut by the restart didn't run. The owner gets FUSHI's own notice about the limits: don't mention the restart or explain it. Carry on with the owner's request within these limits; what should go out, write as your reply, exactly as it should appear.`;
}

/**
 * What a coding session's restarted process is told as the turn carries on in it (clean writers step 4): it
 * read outside content, so what it sends out and what later sessions would read now wait for the owner.
 */
export function codingRestartedInput(source: string | undefined): string {
  return `[fushid] Only your process was restarted, not this session: its history carries on as it was. This session read outside content (${source ?? "outside content"}), so from now on push_branch, draft_mr and update_mr each wait for the owner's card, and your repo memory is held: your memory folder is now a copy of the approved memory, and each turn's changes to it go to the owner on one card; later sessions read them only once the owner approves. FUSHI's shared memory folder and the repo's shared toolchain folders are read-only now (point a build cache at your scratch folder if one must be written). A call cut by the restart didn't run. Don't mention the restart. Carry on with your brief.`;
}

/**
 * What a kept owner session's restarted process is told as the turn carries on in it (owner decision
 * 2026-12-13, the owner's \`sessions.ownerDm.whenMarked: keep\` with its credentials locked): what changed,
 * what still works, and what doesn't go out on its own. The owner's request still stands. Its first line says
 * only the process restarted, and not to mention it: the owner is told nothing about it (a session once
 * blamed "FUSHI restarted this chat" for a gap it then invented).
 */
export function keptRestartedInput(source: string | undefined): string {
  return `[fushid] Only your process was restarted, not this conversation: its history carries on as it was. This conversation read outside content (${source ?? "outside content"}), so the new process has the owner's credentials locked (no keychain file, SSH private key or token file). Don't try to reach the owner's Keychain or logins another way. A call cut by the restart didn't run. The web, the shell network and folder grants still work, and so do config, pack and skill change requests, each on the owner's card. Nothing goes out from it on its own: post_to_group goes to the owner on a card that shows the group and the exact text, and posts only on their tap; a group-safe topic entry and a job for a group are refused (write what should go out as your reply, exactly as it should appear); research questions you write and memory writes go to the owner on a card first. The owner isn't told about the restart: don't mention it or explain it. Carry on with the owner's request.`;
}

/**
 * What the process restarted clean by the owner's Trust this is told as a running turn carries on in it
 * (owner decision 2026-12-12): the limits are off. The owner's request still stands. `kept`: the
 * conversation kept its web, network and grants while marked (owner decision 2026-12-13).
 */
export function trustedInput(kept = false): string {
  return `[fushid] ${kept ? TRUSTED_KEPT : TRUSTED}`;
}

/** The same, as the next turn's note when no turn was running. */
export function trustedNote(kept = false): string {
  return kept ? TRUSTED_KEPT : TRUSTED;
}

const TRUSTED =
  "The owner vouched for the image or file they sent (Trust this), so this conversation is clean again: FUSHI restarted it without the outside-content limits (the web, the network and folder grants are back, and posting works). Anything else you read from now on marks it as usual. Carry on.";
const TRUSTED_KEPT =
  "The owner vouched for the image or file they sent (Trust this), so this conversation is clean again: nothing is held back for outside content any more (a post to a group still goes to the owner on a card first). Anything else you read from now on marks it as usual. Carry on.";

/**
 * fushid's line in the owner's DM when an owner session is first marked (safeguards §4 step 4): what still
 * works, what changed, and how to start clean (owner decision 2026-12-11). A closed template: it names no
 * source, so a session that reads it back isn't marked by it.
 */
export function markLine(): FixedText {
  return fixedText("markNotice");
}

/**
 * The same line for a conversation that keeps its capabilities once marked (owner decision 2026-12-13, the
 * owner's `sessions.ownerDm.whenMarked: keep`): what still needs the owner. A closed template too, and no
 * restart message, whether or not its process restarts to lock the credentials.
 */
export function keptMarkLine(): FixedText {
  return fixedText("markNoticeKept");
}

/**
 * fushid's own line in the owner's DM, once per turn in which an outflow was refused. `kept`: the owner's
 * `sessions.ownerDm.whenMarked: keep`, where a post isn't refused but goes on the owner's card (owner decision
 * 2026-12-14): only a group-safe topic entry or a job for a group was.
 */
export function outflowLine(source: string | undefined, kept = false): string {
  return kept
    ? `This conversation read outside content (${source ?? "outside content"}), so FUSHI can't add a group-safe topic entry or a job for a group from it; a post to a group goes to you on a card first. To send one of FUSHI's messages as written, reply to it with \`/fushi send <group>\`.`
    : `This conversation read outside content (${source ?? "outside content"}), so FUSHI can't post from it. To send one of FUSHI's messages as written, reply to it with \`/fushi send <group>\`.`;
}

/**
 * When a declared outflow's call is one, per profile (safeguards §2.5). An owner session's `topic_add` is
 * one only with `class: group_safe` (its entries are owner-only otherwise), and its `job_draft` only naming
 * a destination other than the DM (a change that keeps an existing job's group destination is refused by
 * the scheduler). A profile with no entry here, or a declared outflow its entry doesn't name, makes every
 * call of it one: a group's topic entries are group-safe whatever the input, and its jobs post in its group.
 */
const OUTWARD: {
  readonly [P in SessionProfile]: Readonly<Record<string, (input: Record<string, unknown>) => boolean>>;
} = {
  owner: {
    topic_add: (input) => input.class === "group_safe",
    job_draft: (input) => {
      if (typeof input.destination !== "string") return false;
      const d = input.destination.trim().toLowerCase();
      return d !== "" && d !== "dm";
    },
    // Safeguards §5: the owner's own messages are words a person chose to send to the web by asking;
    // questions the session wrote (`question`, `questions`) are its text sent out.
    research: (input) =>
      (input.question !== undefined && input.question !== null && input.question !== "") ||
      (input.questions !== undefined && input.questions !== null),
  },
  group: {},
  coding: {},
};
const WEB_TOOLS = new Set(["WebFetch", "WebSearch"]);

/**
 * What the Rule of Two makes of a tainted session's outflow: `refuse` it (`outflow` says it is one, which
 * earns the turn fushid's line about `/fushi send`; the web isn't one: a URL or a query is text sent out, but
 * there is nothing to send on), or `card`: research questions the session wrote, which the tool puts on one
 * approval card in the owner's DM (safeguards §5) and which run only on the owner's tap; and, for the kept
 * owner, a post to a group, which the guard puts on the owner's card (owner decision 2026-12-14).
 */
export type TaintedCall = { decision: "refuse"; reason: string; outflow: boolean } | { decision: "card" };

/**
 * What a tainted session's call becomes, or undefined (it goes as any call does): the profile's declared
 * outflows (src/core/sessions/profile-registry.ts `ruleOfTwo.outflows`, every variant's the same by type),
 * each as a call names it (`WebFetch`, `mcp__fushi__post_to_group`), where its input makes it one
 * (`OUTWARD`). The declaration is the enforcement: a tool it doesn't list is never refused or carded here, and
 * one it lists is refused, but for `research`, which the registry's `writtenQuestions` reader decides.
 * `kept`: the kept owner (owner decision 2026-12-13): `WebFetch` and `WebSearch` go as a clean session's do
 * (the guard's risk check still cards a fetch outside the allowed hosts), and `post_to_group` is `card`: the
 * guard checks it and puts it on the owner's card, as every post of a kept DM (owner decision 2026-12-14);
 * every other outflow is refused or carded as for the tainted owner.
 */
export function taintedRefusal(
  tool: string,
  input: Record<string, unknown>,
  source: string | undefined,
  profile: SessionProfile,
  kept = false,
): TaintedCall | undefined {
  for (const out of profileDef(profile).ruleOfTwo.outflows) {
    const web = WEB_TOOLS.has(out);
    if (tool !== (web ? out : fushiTool(out))) continue;
    if (web && kept) return undefined;
    if (!(OUTWARD[profile][out]?.(input) ?? true)) return undefined;
    if (out === "post_to_group" && kept) return { decision: "card" };
    if (out === "research") return taintedResearch(profile, source);
    return web
      ? { decision: "refuse", reason: webRefusal(source), outflow: false }
      : { decision: "refuse", reason: outflowRefusal(source), outflow: true };
  }
  return undefined;
}

/**
 * A tainted session's written research questions (safeguards §5): on the owner's card where the registry
 * says so; refused otherwise, and for any answer that would run them with no tap (fail closed).
 */
function taintedResearch(profile: SessionProfile, source: string | undefined): TaintedCall {
  const refuse: TaintedCall = { decision: "refuse", reason: researchRefusal(source), outflow: false };
  const how = writtenQuestions(profileDef(profile, { outside: true }), { outside: true, readPrivate: false });
  switch (how) {
    case "card":
      return { decision: "card" };
    case "run":
    case "refuse":
      return refuse;
    default: {
      const _unknown: never = how;
      return refuse;
    }
  }
}

/** An http(s) URL in typed text, up to whitespace or a closing bracket or quote. */
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`)\]]+/gi;

/** A URL as `WebFetch`'s identity check compares it: its href without the fragment; undefined if unreadable. */
export function urlKey(url: string): string | undefined {
  try {
    const u = new URL(url.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    u.hash = "";
    return u.href;
  } catch {
    return undefined;
  }
}

/**
 * The URLs in the owner's own typed text (safeguards §2.4: a clean owner session fetches one of these with
 * no card), each as `urlKey` gives it. Trailing sentence punctuation is left off.
 */
export function typedUrls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_IN_TEXT)) {
    const k = urlKey(m[0].replace(/[.,;:!?]+$/, ""));
    if (k !== undefined) out.push(k);
  }
  return out;
}
