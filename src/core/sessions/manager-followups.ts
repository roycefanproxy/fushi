// The session manager's follow-ups (manager.ts, docs/m0/walkthroughs/followups.md): the Gate deciding
// whether a message joins the running turn, its input, the owner's message denying a held call (Q4), the
// session reading one, and each one's outcome at the turn's end (§2.8). The release into the input (§2.2)
// stays in manager.ts. Each takes the manager's options as the narrow slice below, and its clock where it
// reads the time.
import type { InboundReason, SessionProfile, SessionRow } from "../registry/index.ts";
import { markFollowupSeen, untakeInbound } from "../registry/index.ts";
import { auditFollowup } from "./manager-audit.ts";
import { unseen } from "./manager-chat.ts";
import { clockTime, groupEligible, turnImages, turnStickers } from "./manager-helpers.ts";
import { quoteMark, readTurnImages } from "./manager-intake.ts";
import type { Clock } from "./manager-stream.ts";
import {
  type FollowUp,
  type Live,
  type SessionManagerOptions,
  TURN_BATCH,
  type Turn,
} from "./manager-types.ts";
import { inGroup, profileDef } from "./profile-registry.ts";
import { type ComposedTurn, renderFollowup, shortTime, turnContent } from "./prompt.ts";

/** What the follow-up functions read of the manager's options. */
export type FollowupOptions = Pick<
  SessionManagerOptions,
  | "db"
  | "hub"
  | "audit"
  | "log"
  | "persona"
  | "approvals"
  | "chatLog"
  | "images"
  | "stickers"
  | "personNames"
  | "writeGrants"
  | "services"
>;

/**
 * The Gate (§2.2): a message for the running turn, already kept as a busy row. True when it joins the
 * turn (released at the next main-thread tool hook); false when it waits for the next turn, as before.
 */
export function followUp(
  o: FollowupOptions,
  live: Live,
  row: SessionRow,
  t: Turn,
  m: ComposedTurn,
  queueId: number,
): boolean {
  const why = gate(o, live, row, t, m);
  if (why === "ineligible") return false;
  const when = clockTime(m.receivedAt);
  if (why !== undefined) {
    t.next++;
    live.wentNext.add(m.dedupId);
    t.progress?.followUp(`↳ your ${when} message: answered next`);
    auditFollowup(o, live, t, { queueId, message: m, arrived: Date.now() }, "next", why);
    return false;
  }
  const f: FollowUp = {
    queueId,
    message: m,
    uuid: crypto.randomUUID(),
    arrived: Date.now(),
    state: "waiting",
  };
  t.followups.push(f);
  compose(o, live, row, f);
  t.progress?.followUp(`↳ your ${when} message: read at the next step`);
  denyHeld(o, live, row.profile, t);
  return true;
}

/**
 * Q4: the owner's own message while a main-thread call waits for their tap denies that call; words never
 * approve. The follow-up goes in with the denial, before the hook answers. Never in a group. Called when
 * a follow-up arrives and when a call starts waiting (the message may have come first).
 */
export function denyHeld(o: FollowupOptions, live: Live, profile: SessionProfile, t: Turn): void {
  if (t.approvals.size === 0 || inGroup(profileDef(profile)) || live.turn !== t) return;
  const owner = t.followups.find(
    (f) =>
      f.state === "waiting" &&
      f.message.senderIsOwner &&
      f.message.alert !== true &&
      f.message.chatKind === "dm",
  );
  if (!owner) return;
  for (const id of [...t.approvals])
    if (!o.approvals.supersede(id, "owner_message", owner.message.sender))
      o.writeGrants?.supersede(id, "owner_message", owner.message.sender);
}

/**
 * Whether `m` may join `t`: `undefined` yes; `ineligible` (never a follow-up: it waits as before); or why
 * it goes to the next turn instead (`cap`, `time`, `batch`), which the card and the audit say.
 */
export function gate(
  o: FollowupOptions,
  live: Live,
  row: SessionRow,
  t: Turn,
  m: ComposedTurn,
): "ineligible" | "cap" | "time" | "batch" | undefined {
  const cfg = o.persona.sessions;
  // A job run takes no person's messages; a turn being interrupted, reading its images, or past its
  // result (background work) takes none either.
  if (live.job || t.interrupted || t.pending || t.held || !live.input || live.input.closed)
    return "ineligible";
  // A scheduled turn (a reminder, a job) takes no person's message; a coding session's brief is its task,
  // not a schedule, so the owner can steer it mid-turn (followups §2.1; live: a "speed up" waited).
  if (
    m.scheduled ||
    m.sender === "fushid" ||
    t.messages.some((x) => x.scheduled && x.scheduled.kind !== "brief")
  )
    return "ineligible";
  const def = profileDef(row.profile);
  if (!cfg.followUps[def.keys.followUps]) return "ineligible";
  if (inGroup(def) && !groupEligible(t, m)) return "ineligible";
  const cap = cfg.followUpCap[def.keys.followUpCap];
  if (t.followups.length >= cap) return "cap";
  if (t.late) return "time";
  const all = [...t.messages, ...t.followups.filter((f) => f.state === "waiting").map((f) => f.message), m];
  const chars = all.reduce((n, x) => n + x.text.length, 0);
  if (all.length > TURN_BATCH.messages || chars > TURN_BATCH.chars) return "batch";
  return undefined;
}

/** A follow-up's input: rendered at once, or once its images and stickers are read (bounded). */
export function compose(o: FollowupOptions, live: Live, row: SessionRow, f: FollowUp): void {
  // Rendered now, before its intake marks the session (`takeIn`, at its release): each quote that will
  // mark is shown as data already (`quoteMark`, on copies; the mark itself is the intake's).
  const m = f.message.quoteChain
    ? {
        ...f.message,
        quoteChain: unseen(o, live, row, f.message.quoteChain).map((q) =>
          quoteMark(o, f.message.chatId, q) === undefined ? { ...q } : { ...q, outside: true as const },
        ),
      }
    : f.message;
  f.message = m;
  const images = o.images ? turnImages([m]) : [];
  const stickers = o.stickers ? turnStickers([m]) : [];
  // §2.8: a known service the follow-up names, once per session, as the turn's message would get.
  const hints = (o.services?.hints(row.sessionId, row.profile, row.chatId, m.text) ?? []).map(
    (h) => `\n[fushid] ${h}`,
  );
  const render = (media?: ReadonlyMap<string, string>) => `${renderFollowup(m, media)}${hints.join("")}`;
  if (images.length === 0 && stickers.length === 0) {
    f.text = render();
    f.content = f.text;
    return;
  }
  void Promise.all([
    readTurnImages(o, row, images),
    stickers.length > 0 && o.stickers
      ? o.stickers.render(stickers, row.chatId).catch(() => new Map<string, string>())
      : Promise.resolve(new Map<string, string>()),
  ]).then(([{ media, attached }, shown]) => {
    for (const [ref, line] of shown) media.set(ref, line);
    f.text = render(media);
    f.content = turnContent(f.text, attached);
  });
}

/** The session read a follow-up: one more message allowed (Q5), the card says so. */
export function seenFollowup(o: FollowupOptions, clock: Clock, live: Live, t: Turn, f: FollowUp): void {
  if (f.state !== "taken") return;
  f.state = "seen";
  f.seenAt = Date.now();
  try {
    markFollowupSeen(o.db, f.queueId, clock.now());
  } catch {}
  t.out.followupSeen();
  t.progress?.followUp(`↳ took in your ${clockTime(f.message.receivedAt)} message`, true);
  auditFollowup(o, live, t, f, "seen");
}

/** At the turn's end, each follow-up's outcome (§2.8); inside the turn's end transaction, before its rows are resolved. */
export function endFollowups(o: FollowupOptions, clock: Clock, live: Live, t: Turn): void {
  const db = o.db;
  const adoptable: FollowUp[] = [];
  for (const f of t.followups) {
    if (f.state === "seen") continue;
    if (f.state === "waiting") {
      // Never released: an ordinary busy row now, taken by the next turn (or moved by the stop).
      t.next++;
      live.wentNext.add(f.message.dedupId);
      auditFollowup(o, live, t, f, "next", "turn ended");
      continue;
    }
    if (t.consumed?.has(f.uuid)) {
      seenFollowup(o, clock, live, t, f);
      continue;
    }
    if (!t.interrupted) {
      // The CLI went idle after taking it (probe 2: it runs a held message before its idle), so it is in
      // the conversation; any CLI activity with no turn now is adopted for it (G4).
      adoptable.push(f);
      auditFollowup(o, live, t, f, "unseen");
      continue;
    }
    const kind = t.interruptKind ?? "other";
    if (kind === "kill" || kind === "shutdown") {
      auditFollowup(o, live, t, f, "unseen", kind);
      continue;
    }
    // An interrupt with the follow-up unread: the process is closed (G5), so it waits again: for the start
    // (a stop), on the away list (the kill switch) or for the next turn (a time limit).
    const survived = t.receipt?.includes(f.uuid) === true;
    const reason: InboundReason =
      kind === "stop" ? "session_stopped" : kind === "all" ? "arrived_while_stopped" : "busy";
    untakeInbound(db, f.queueId, reason);
    if (!survived)
      live.notes.push(
        `your message sent ${shortTime(f.message.receivedAt)} may already be in your conversation: it reached your last turn just before that turn was stopped. Answer it only if you haven't.`,
      );
    auditFollowup(o, live, t, f, survived ? "survived" : "unseen", kind);
  }
  if (adoptable.length > 0) live.adoptable = adoptable;
}
