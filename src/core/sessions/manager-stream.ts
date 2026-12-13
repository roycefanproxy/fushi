// The session manager's stream and progress (manager.ts): the runtime's streamed text and `reply` input as
// `session.delta`s, and a segment's progress card with the bounded wait before a reply goes out. Each takes
// the manager's options as the narrow slice below, its clock and timers, or its delta coalescer.
import { bindCardToken, issueCardToken } from "../adapter/cards.ts";
import { formatDuration, ProgressCard } from "../adapter/stream.ts";
import type { DeltaCoalescer } from "../protocol/delta.ts";
import { getSession } from "../registry/index.ts";
import type { TurnOut } from "../replychecks/path.ts";
import type { RuntimeEvent } from "../runtime/port.ts";
import {
  CARD_WAIT_MS,
  type Live,
  type LiveReply,
  type SessionManagerOptions,
  type Turn,
} from "./manager-types.ts";
import { inGroup, profileDef } from "./profile-registry.ts";
import { mcpName } from "./profiles.ts";
import type { ComposedTurn } from "./prompt.ts";
import { activityLine, ReplyTextStream } from "./stream.ts";

/** What the stream and progress functions read of the manager's options. */
export type StreamOptions = Pick<SessionManagerOptions, "chat" | "db" | "persona" | "log" | "coding">;

/** How long a turn's summary waits for its commit count before it goes without one. */
export const TURN_FACTS_MS = 2_000;

/** The manager's clock and timers (its `now`, `setTimer` and `clearTimer` options, or their defaults). */
export interface Clock {
  now: () => Date;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
}

export function onStreamEvent(
  deltas: DeltaCoalescer,
  live: Live,
  t: Turn,
  e: Extract<RuntimeEvent, { kind: "message_start" | "tool_call_start" | "text_delta" | "tool_input_delta" }>,
): void {
  if (e.kind === "message_start") {
    t.blocks.clear();
    return;
  }
  if (e.kind === "tool_call_start") {
    if (e.name === mcpName("reply")) {
      const r: LiveReply = {
        stream: new ReplyTextStream(),
        entryId: `${live.sessionId}:tool:${e.id}`,
        done: false,
      };
      t.blocks.set(e.index, r);
      t.replies_.push(r);
      t.progress?.activity(activityLine(e.name, undefined));
    }
    return;
  }
  if (e.kind === "text_delta") {
    if (!t.assistant) t.assistant = { entryId: `${live.sessionId}:a:${live.seq}:${Date.now()}`, text: "" };
    t.assistant.text += e.text;
    deltas.append(live.sessionId, t.assistant.entryId, e.text);
    t.progress?.working();
    return;
  }
  const r = t.blocks.get(e.index);
  if (!r || r.done) return;
  const d = r.stream.push(e.partial);
  if (d === "") return;
  deltas.append(live.sessionId, r.entryId, d);
}

/**
 * A segment's progress card, where the chat port and the adapter have one: activity only (steps and the
 * elapsed time), the same in every chat; no text of the answer or the model's thinking is ever given to it.
 */
export function progressFor(
  o: StreamOptions,
  clock: Clock,
  out: TurnOut,
  messages: readonly ComposedTurn[],
  since?: number,
): ProgressCard | undefined {
  const port = o.chat?.progress;
  const caps = o.chat?.capabilities();
  if (!port || !caps || caps.progressCards === false) return undefined;
  // Never in a group: there only the ack reaction shows that FUSHI is working.
  if (inGroup(profileDef(out.info.profile)) || messages.some((m) => m.chatKind === "group")) return undefined;
  // Never for a job run (T13): a silent run must leave nothing in the chat.
  if (out.info.scheduled?.hold) return undefined;
  const chatId = out.info.chatId;
  const sessionId = out.info.sessionId;
  return new ProgressCard({
    target: {
      open: async (view) => {
        if (!out.canSend()) return undefined;
        // The Stop button: a `stop` token for this session; only the owner's click counts (intake).
        const stop = issueCardToken(o.db, {
          purpose: "stop",
          refId: sessionId,
          chatId,
          choices: ["stop"],
          now: clock.now(),
        });
        // In a thread of the owner's DM (a thread conversation, a coding session), the card goes in it.
        const handle = await port.open(chatId, view, { stop, ...out.threadTarget() });
        if (handle) bindCardToken(o.db, stop, handle.messageId);
        return handle;
      },
      update: (handle, view) => (out.canSend() ? port.update(handle, view) : Promise.resolve(false)),
      close: (handle, summary) => port.close(handle, summary),
    },
    afterMs: o.persona.replies.progressAfterMs,
    ...(since !== undefined ? { since } : {}),
    minIntervalMs: caps.progressCards.minIntervalMs,
    now: () => clock.now().getTime(),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...(o.log ? { log: o.log } : {}),
  });
}

/** Waits for a progress-card call at most CARD_WAIT_MS; past that, or on a failure, logs once and goes on. */
export function cardWait(o: StreamOptions, clock: Clock, p: Promise<void>, what: string): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (late?: string) => {
      if (settled) return;
      settled = true;
      if (late) o.log?.(`progress card ${what}: ${late}; the message goes out anyway`);
      resolve();
    };
    const timer = clock.setTimer(() => finish(`no answer within ${CARD_WAIT_MS / 1000} s`), CARD_WAIT_MS);
    p.then(
      () => {
        clock.clearTimer(timer);
        finish();
      },
      (err: unknown) => {
        clock.clearTimer(timer);
        finish((err as Error)?.message ?? "failed");
      },
    );
  });
}

/**
 * The turn's own line under its last card's summary (owner decision 2026-11-17: the result can't be lost):
 * fushid's facts only, never model text: how long the turn took and, for a coding turn, the commits made
 * in its tree since it began, its push (`push_branch`'s outcome) and why it stopped, if it did. Undefined on
 * a non-coding turn's first card, whose own line already says how long it took. The commit count waits at
 * most TURN_FACTS_MS.
 */
export async function turnLine(
  o: StreamOptions,
  clock: Clock,
  live: Live,
  t: Turn,
  card: ProgressCard,
): Promise<string | undefined> {
  if (!live.coding && card === t.firstCard) return undefined;
  const parts = [`Turn: ${formatDuration(clock.now().getTime() - t.since)}`];
  if (live.coding) {
    const count = t.headAt ? o.coding?.commitsSince?.(live.sessionId, t.headAt) : undefined;
    let timer: unknown;
    const n = count
      ? await Promise.race([
          count.catch(() => undefined),
          new Promise<undefined>((resolve) => {
            timer = clock.setTimer(() => resolve(undefined), TURN_FACTS_MS);
          }),
        ])
      : undefined;
    if (timer !== undefined) clock.clearTimer(timer);
    if (n !== undefined) parts.push(`${n} ${n === 1 ? "commit" : "commits"}`);
    if (t.push === "pushed") {
      const branch = getSession(o.db, live.sessionId)?.branch;
      parts.push(branch ? `pushed ${branch}` : "pushed");
    } else if (t.push === "failed") parts.push("push failed");
  }
  if (t.interrupted) parts.push(t.interrupted);
  return parts.join(" · ");
}
