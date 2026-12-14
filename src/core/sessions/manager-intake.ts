// The session manager's intake (manager.ts): what a turn takes in. A message's queued row, the rows a turn
// holds until it ends (Q2), the outside-content marks a message sets before the model reads it, the
// images it attaches, and the note for a turn redelivering a dead turn's messages. Each takes the
// manager's options as the narrow slice below, and its clock where it reads the time.

import { isForwardText } from "../adapter/forward.ts";
import { imagePlaceholder, TURN_IMAGES_MAX } from "../adapter/images.ts";
import { ranRule } from "../packs/taint.ts";
import {
  enqueueTaken,
  fushiLineMark,
  ownerContentMark,
  type QueuedInbound,
  resolveInbound,
  type SessionRow,
  sessionSendsSince,
  takeInbound,
} from "../registry/index.ts";
import {
  type ContentSource,
  markOutside,
  OWNER_UPLOAD,
  type OwnerUpload,
  privateSource,
} from "../risk/outside.ts";
import { isBookkeeping } from "./activity.ts";
import { see } from "./manager-chat.ts";
import type { Clock } from "./manager-stream.ts";
import type { Live, SessionManagerOptions } from "./manager-types.ts";
import { mcpName } from "./profiles.ts";
import { type ComposedTurn, type QuoteEntry, shortTime, type TurnImage } from "./prompt.ts";
import { typedUrls } from "./ruleoftwo.ts";
import { auditTrusted, type MarkOptions, markPrivate, uploadReread } from "./taint.ts";

/** What the intake functions read of the manager's options. */
export type IntakeOptions = Pick<SessionManagerOptions, "db" | "images" | "shutdownWhy">;

export function queuedRow(
  o: IntakeOptions,
  turn: ComposedTurn,
  reason: "busy" | "session_stopped" | "arrived_while_stopped",
  episodeId: string,
  sessionId: string | undefined,
) {
  const known = o.db.prepare("SELECT 1 FROM episodes WHERE episode_id = ?").get(episodeId) !== undefined;
  return {
    dedupId: turn.dedupId,
    chatId: turn.chatId,
    ...(known ? { episodeId } : {}),
    ...(sessionId ? { sessionId } : {}),
    sender: turn.sender,
    text: turn.text,
    payload: { turn },
    reason,
    ...(turn.alert ? { alert: true } : {}),
    receivedAt: new Date(turn.receivedAt),
  };
}

/**
 * A message the turn takes: its outside-content marks (G11: before the model reads it) and what it shows.
 * Untrusted is the default (safeguards §4): the owner's own typed words are clean, and so is fushid's fixed
 * text of a scheduled turn; a forward, an attachment, a card or a sticker the owner sent marks, and so does
 * every quoted message but the owner's own typed one and a FUSHI message a clean session wrote.
 */
export function takeIn(
  o: Pick<IntakeOptions, "db"> & Pick<MarkOptions, "audit"> & Partial<Pick<SessionManagerOptions, "persona">>,
  live: Live,
  m: ComposedTurn,
): void {
  // A scheduled turn (T13) is fushid's own text from the owner-approved job or the follow-up's note;
  // a condition follow-up's tool output (or its failure's stderr) is marked like the tool's own result.
  const source: ContentSource = m.scheduled
    ? m.scheduled.output
      ? { kind: "tool", tool: mcpName(m.scheduled.output.tool) }
      : { kind: "brief" }
    : m.alert
      ? { kind: "alert" }
      : { kind: "message", senderIsOwner: m.senderIsOwner };
  // A condition's output is judged by the spec that ran it (`RanTool`, from the pack load the check used) and
  // the owner's override for this profile (`sessions.taint`); a turn an older release queued names only the
  // tool, and the session's own entries judge it.
  const out = m.scheduled?.output;
  const rules =
    out?.dataClass !== undefined && out.hash !== undefined && source.kind === "tool"
      ? {
          manifestTools: new Map([
            [
              source.tool,
              ranRule(
                {
                  tool: out.tool,
                  dataClass: out.dataClass,
                  ...(out.passthrough ? { passthrough: true as const } : {}),
                  ...(out.pack !== undefined ? { pack: out.pack } : {}),
                  hash: out.hash,
                },
                o.persona?.sessions.taint?.tools,
                live.profile,
              ),
            ],
          ]),
        }
      : { manifestTools: live.server.manifestTools };
  const wasClean = !live.integrity.outside;
  live.integrity = markOutside(live.integrity, source, rules);
  // Safeguards §5: and a private read (a `docs` tool's output), as the guard records the tool's own call.
  const priv = privateSource(source, rules);
  if (priv !== undefined) markPrivate(o, live, priv);
  if (m.scheduled?.outside !== undefined)
    live.integrity = markOutside(live.integrity, { kind: "carried", source: m.scheduled.outside });
  // What the owner sent but didn't type: a forward, an image or a file, a card, a sticker.
  const notTyped =
    m.senderIsOwner && !m.alert && !m.scheduled
      ? ownerContentMark({
          text: m.text,
          contentType: m.contentType,
          attachments: m.attachments,
          sticker: m.sticker,
        })
      : undefined;
  if (notTyped !== undefined) {
    // An image or file the owner uploaded in their own DM session is kept by kind, the one source the owner
    // may vouch for (Trust this, owner decision 2026-12-12); anything else they didn't type is carried.
    const upload = notTyped === OWNER_UPLOAD ? ownerUpload(live, m) : undefined;
    live.integrity = markOutside(
      live.integrity,
      upload ? { kind: "upload", upload } : { kind: "carried", source: notTyped },
    );
  }
  // Safeguards §2.4: the URLs the owner typed (not a forward, a quote or an alert) are the ones a clean owner
  // session fetches with no card; §2.5 (owner decision 2026-12-14): and links the conversation knows, which
  // its DM replies keep clickable once it read outside content.
  if (m.senderIsOwner && !m.alert && !m.scheduled && !isForwardText(m.text) && notTyped === undefined) {
    const typed = typedUrls(m.text);
    for (const u of typed) {
      live.ownerUrls ??= new Set();
      live.ownerUrls.add(u);
    }
    if (typed.length > 0) live.know?.(typed, "owner");
  }
  if (m.quoteChain) {
    for (const q of m.quoteChain) {
      const why = quoteMark(o, m.chatId, q);
      if (why === undefined) continue;
      // The owner's own upload quoted again (Trust this, owner decision 2026-12-12): clean once trusted in
      // this conversation, else the session's same upload; anything else is carried.
      const again =
        why === OWNER_UPLOAD && q.from === "owner" && q.forward !== true
          ? uploadReread(o, live, q.messageId)
          : undefined;
      if (again && "trusted" in again) continue;
      live.integrity = markOutside(
        live.integrity,
        again ? { kind: "upload", upload: again.upload } : { kind: "carried", source: why },
      );
      // What marked is shown as data, whoever sent it (prompt.ts `quoteBlock`).
      q.outside = true;
    }
  } else if (m.quoted && !(m.quoted.senderIsOwner && ownerContentMark({ text: m.quoted.text }) === undefined))
    live.integrity = markOutside(
      live.integrity,
      m.quoted.sender === "fushi"
        ? { kind: "carried", source: "a quoted FUSHI message" }
        : { kind: "message", senderIsOwner: false },
    );
  // Safeguards §4: a read the owner's `clean` override kept clean, audited only if the whole turn left the
  // session clean (its carried mark, a forward or a quote didn't mark it).
  if (wasClean && !live.integrity.outside) auditTrusted(o, live, source, rules);
  see(live, [...(m.messageId ? [m.messageId] : []), ...(m.quoteChain ?? []).map((q) => q.messageId)]);
}

/**
 * The owner's message as an upload FUSHI can name (Trust this, owner decision 2026-12-12): an image or file
 * the owner sent in their DM, taken by an owner session that isn't a job run, by its message ID and the time
 * it reached FUSHI. Undefined otherwise (no message ID, a group, another profile): the upload is carried as
 * any other content the owner didn't type.
 */
function ownerUpload(live: Live, m: ComposedTurn): OwnerUpload | undefined {
  if (live.profile !== "owner" || live.job || m.chatKind !== "dm" || m.messageId === undefined)
    return undefined;
  const images =
    m.contentType === "image" ||
    (m.contentType === undefined || m.contentType === "text" || m.contentType === "post"
      ? (m.attachments ?? []).length > 0 && (m.attachments ?? []).every((a) => a.kind === "image")
      : false);
  return { messageId: m.messageId, at: m.arrivedAt ?? m.receivedAt, what: images ? "image" : "file" };
}

/**
 * Why a quoted message is outside content (safeguards §4): anyone's but the owner's; the owner's when they
 * didn't type it (a forward, an attachment, a card); FUSHI's unless a session that is clean now wrote it.
 */
export function quoteMark(o: Pick<IntakeOptions, "db">, chatId: string, q: QuoteEntry): string | undefined {
  switch (q.from) {
    case "alert":
      return "alert";
    case "person":
      return "message from someone other than the owner";
    case "owner":
      return q.forward
        ? "forwarded messages"
        : ownerContentMark({ text: q.text, contentType: q.contentType });
    case "fushi":
      return fushiLineMark(o.db, chatId, q.messageId);
  }
}

/** The turn's durable rows (`#beginTurn`): each message's queued row taken, or a `taken` row written. */
export function takeRows(
  o: IntakeOptions,
  clock: Clock,
  row: SessionRow,
  turnId: string,
  messages: readonly ComposedTurn[],
  queueIds: ReadonlyArray<number | undefined>,
): void {
  const db = o.db;
  const at = clock.now();
  messages.forEach((m, i) => {
    const queueId = queueIds[i];
    // A scheduled turn (a reminder, a job) isn't redone after a restart; a coding session's brief is its
    // task, so it keeps a row like a person's message and resumes after a clean restart (§2.9).
    if (m.scheduled && m.scheduled.kind !== "brief") {
      if (queueId !== undefined) resolveInbound(db, queueId, "handled", at);
      return;
    }
    if (queueId !== undefined) takeInbound(db, queueId, turnId, at);
    else {
      const { reason: _, ...q } = queuedRow(o, m, "busy", row.episodeId, row.sessionId);
      enqueueTaken(db, { ...q, sessionId: row.sessionId }, turnId, at);
    }
  });
}

/**
 * Q2's note for the turn that redelivers a dead turn's messages (`restarted`): after each of them, what
 * the session sent before the restart and what goes out again after it, from its outbox rows.
 */
export function restartNote(
  o: IntakeOptions,
  clock: Clock,
  startedAt: Date | undefined,
  sessionId: string,
  rows: readonly QueuedInbound[],
): string | undefined {
  const back = rows.filter((q) => (q.restarted || q.restartedBy !== undefined) && q.takenAt !== undefined);
  const first = back[0]?.takenAt;
  if (!first) return undefined;
  const sends = sessionSendsSince(o.db, sessionId, first);
  const restart = startedAt?.toISOString() ?? clock.now().toISOString();
  const parts = back.map((q, i) => {
    const from = q.takenAt as string;
    const to = back[i + 1]?.takenAt;
    const mine = sends.filter((s) => s.createdAt >= from && (to === undefined || s.createdAt < to));
    const before = mine.filter((s) => s.status === "sent" && s.updatedAt < restart);
    const again = mine.filter(
      (s) =>
        s.status === "pending" || s.status === "sending" || (s.status === "sent" && s.updatedAt >= restart),
    );
    const lost = mine.filter((s) => s.status === "dropped");
    const said: string[] = [];
    if (before.length > 0)
      said.push(
        `you sent ${before.length === 1 ? "a message" : `${before.length} messages`} (${before.map((s) => shortTime(s.updatedAt)).join(", ")})`,
      );
    if (again.length > 0)
      said.push(
        `${again.length === 1 ? "one more goes" : `${again.length} more go`} out again after the restart`,
      );
    if (lost.length > 0) said.push(`${lost.length === 1 ? "one was" : `${lost.length} were`} never sent`);
    return `After the message sent ${shortTime(q.receivedAt)}: ${said.length > 0 ? said.join("; ") : "nothing was sent"}`;
  });
  const which =
    back.length === rows.length
      ? "These messages"
      : `The first ${back.length === 1 ? "message" : `${back.length} messages`} below`;
  const sent = `${which} reached your last turn before FUSHI restarted, and that turn never finished. ${parts.join(". ")}. Answer only what is still open; if nothing is, send nothing.`;
  return [resumeLines(o, sessionId, back, first), sent].filter((x) => x !== "").join("\n");
}

/** Resume note lines (upgrade walkthrough §2.9): at most this many tool lines. */
export const RESUME_TOOLS_MAX = 20;

/**
 * Why the turn stopped, the tools it ran (from fushid's own transcript, never the runtime's files), the
 * check-before-repeating line and the approvals a restart cancelled.
 */
function resumeLines(
  o: IntakeOptions,
  sessionId: string,
  back: readonly QueuedInbound[],
  since: string,
): string {
  const entries = o.db
    .prepare(
      `SELECT role, name, text, step, at FROM transcript WHERE session_id = ? AND at >= ? AND role = 'tool'
       ORDER BY seq`,
    )
    .all(sessionId, since) as Array<{ name: string | null; text: string; step: string | null; at: string }>;
  const shutdown = back.some((q) => q.restartedBy === "shutdown");
  const interrupted = [...entries]
    .reverse()
    .find((e) => e.name === "fushid" && e.text.startsWith("interrupted:"));
  const why = shutdown ? (o.shutdownWhy?.() ?? "a restart of FUSHI") : "a crash of FUSHI";
  const lines: string[] = [
    `Your last turn was interrupted${interrupted ? ` at ${shortTime(interrupted.at)}` : ""} by ${why}; this turn continues it.`,
  ];
  const tools = entries.filter(
    (e) => e.name !== null && e.name !== "fushid" && e.name !== mcpName("reply") && !isBookkeeping(e.name),
  );
  if (tools.length > 0) {
    const shown = tools.slice(-RESUME_TOOLS_MAX);
    const outcome = (e: { text: string }) => {
      if (e.text.startsWith("cut: ")) return "cut by the restart (no result)";
      const exit = e.text.match(/\bexit(?: code|ed with)?:? (\d+)/i);
      return exit && exit[1] !== "0" ? `failed (exit ${exit[1]})` : "ok";
    };
    lines.push(
      `What that turn ran${tools.length > shown.length ? ` (+ ${tools.length - shown.length} earlier)` : ""}:`,
      ...shown.map((e) => `- ${(e.step ?? e.name ?? "tool").slice(0, 160)}: ${outcome(e)}`),
    );
  }
  lines.push(
    "Every process the turn started was killed. Check the state before repeating anything (git status, the files, whether a push, a send or an approval went through): don't redo what finished.",
  );
  const cancelled = o.db
    .prepare(
      `SELECT action FROM approvals WHERE session_id = ? AND status = 'cancelled' AND resolved_reason = 'restart'
       AND decided_at >= ? ORDER BY requested_at`,
    )
    .all(sessionId, since) as Array<{ action: string }>;
  for (const c of cancelled)
    lines.push(
      `Your request to approve \`${actionLine(c.action)}\` was cancelled by the restart; it was not refused. Ask again if you still need it.`,
    );
  return lines.join("\n");
}

/** An approval's recorded action in one line: its command, path or text, else its kind. */
function actionLine(action: string): string {
  try {
    const a = JSON.parse(action) as Record<string, unknown>;
    const input = (a.input ?? {}) as Record<string, unknown>;
    const pick = [a.command, input.command, a.path, input.file_path, a.text, a.tool, a.kind].find(
      (x) => typeof x === "string" && x.trim() !== "",
    ) as string | undefined;
    return (pick ?? "the action").replace(/\s+/g, " ").slice(0, 120);
  } catch {
    return "the action";
  }
}

/**
 * The images of a turn's messages, read in parallel (each bounded by the image reader's timeout): the
 * first `TURN_IMAGES_MAX` are attached, each named in the text (`[image 1: attached below]`); one that
 * couldn't be read, or past the cap, is a placeholder saying why. Never throws.
 */
export async function readTurnImages(
  o: IntakeOptions,
  row: SessionRow,
  images: ReadonlyArray<{ ref: string; message: ComposedTurn }>,
): Promise<{ media: Map<string, string>; attached: TurnImage[] }> {
  const reader = o.images;
  const media = new Map<string, string>();
  const attached: TurnImage[] = [];
  const eager = images.slice(0, TURN_IMAGES_MAX);
  for (const im of images.slice(TURN_IMAGES_MAX))
    media.set(
      im.ref,
      `[image ref=${im.ref}: not attached, at most ${TURN_IMAGES_MAX} images a turn; view_image opens it]`,
    );
  const results = await Promise.all(
    eager.map((im) =>
      reader
        ? reader.read(im.message.chatId, im.ref, { actor: row.sessionId, via: "turn" }).catch(() => undefined)
        : Promise.resolve(undefined),
    ),
  );
  eager.forEach((im, i) => {
    const r = results[i];
    if (!r?.ok) {
      media.set(im.ref, imagePlaceholder(r?.failure ?? "unreadable"));
      return;
    }
    const label = `image ${attached.length + 1}`;
    media.set(im.ref, `[${label}: attached below]`);
    const m = im.message;
    attached.push({
      label,
      from: m.senderIsOwner && !m.alert ? "the owner" : m.alert ? `alert source ${m.sender}` : m.sender,
      outside: !m.senderIsOwner || m.alert === true,
      mediaType: r.image.mediaType,
      data: r.image.data,
    });
  });
  return { media, attached };
}
