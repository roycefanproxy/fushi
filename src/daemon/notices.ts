// fushid's in-process notices: how a component tells or asks something of one built after it without
// holding it. The composition root (./compose.ts) builds components in dependency order; where a lower one
// has to reach a higher one (the config loader the owner's DM, the session manager the router, the console
// the lifecycle), the lower one publishes or asks here and the higher one subscribes or answers once it
// exists. A notice nobody hears yet is dropped; a question nobody answers yet gets the asker's fallback.
//
// Everything is synchronous, so a notice behaves like the direct call it replaces: listeners run in
// subscription order before `publish` returns, and a listener's throw reaches the publisher.
import type { JobAction } from "../core/approvals/store.ts";
import type { Emit } from "../core/protocol/hub.ts";
import type { ComposedTurn, DeliverResult, StartSpec } from "../core/sessions/index.ts";
import { DaemonStateError } from "./lifecycle.ts";

export type NoticeListener<P> = (payload: P) => void;

/** Each question's argument and answer. */
export type QuestionMap<Q> = { [K in keyof Q]: { ask: unknown; answer: unknown } };

export class Notices<E extends object, Q extends QuestionMap<Q>> {
  readonly #listeners = new Map<keyof E, Set<NoticeListener<never>>>();
  readonly #answerers = new Map<keyof Q, (question: never) => unknown>();

  /** Hears every later `publish` of `kind`; returns the unsubscribe. */
  on<K extends keyof E>(kind: K, listener: NoticeListener<E[K]>): () => void {
    let set = this.#listeners.get(kind);
    if (!set) {
      set = new Set();
      this.#listeners.set(kind, set);
    }
    set.add(listener as NoticeListener<never>);
    return () => set.delete(listener as NoticeListener<never>);
  }

  /** Calls every listener of `kind` now, in subscription order. */
  publish<K extends keyof E>(kind: K, payload: E[K]): void {
    for (const l of [...(this.#listeners.get(kind) ?? [])]) (l as NoticeListener<E[K]>)(payload);
  }

  /** Becomes the one answerer of `kind`, replacing any before; returns the removal. */
  answer<K extends keyof Q>(kind: K, answerer: (question: Q[K]["ask"]) => Q[K]["answer"]): () => void {
    this.#answerers.set(kind, answerer as (question: never) => unknown);
    return () => {
      if (this.#answerers.get(kind) === answerer) this.#answerers.delete(kind);
    };
  }

  /** The answerer's reply; `otherwise()` while nobody answers `kind`. */
  ask<K extends keyof Q>(kind: K, question: Q[K]["ask"], otherwise: () => Q[K]["answer"]): Q[K]["answer"] {
    const a = this.#answerers.get(kind) as ((question: Q[K]["ask"]) => Q[K]["answer"]) | undefined;
    return a ? a(question) : otherwise();
  }
}

/** What fushid's components tell each other. */
export interface DaemonEvents {
  /** The config loader refused an ACL edit and kept the last good ACL; the owner hears of it. */
  "acl.refused": { message: string };
  /** A memory approval was decided; the session that asked gets the note. */
  "approval.outcome": { sessionId: string; note: string };
  /** FUSHI sent a message for a session; the router records it so a reply routes back to the episode. */
  "chat.ownSent": { chatId: string; messageId: string; sessionId: string | undefined; text: string };
  /** A line for the owner's DM from a component built before OwnerDm (the outbox after a restart). */
  "owner.notice": { text: string };
  /** The owner allowed a session more hosts (a blocked-host card): its process restarts with them. */
  "session.networkWidened": { sessionId: string };
  /** An owner session's write grants changed (one session's, or every one's): their sandboxes follow. */
  "session.writeScopeChanged": { sessionId: string | undefined };
  /** A session's turn ended well: the router's refresher updates the episode's label and summary. */
  "session.turnDone": { episodeId: string; lastReply: string };
}

/** What fushid's components ask each other. */
export interface DaemonQuestions {
  /** `secrets.set` stored a secret: the lifecycle reloads the secrets and starts what they now allow. */
  "secrets.changed": { ask: Record<string, never>; answer: Promise<void> };
  /** A session says a message reached it by mistake; the router's reply goes back to the session. */
  "session.misrouted": { ask: { sessionId: string; reason: string; dedupId?: string }; answer: string };
  /** The scheduler (T13) starts a job run's session; the session manager answers with its ID. */
  "scheduler.startRun": { ask: StartSpec; answer: string };
  /** A follow-up fires: its session takes the scheduler's turn (`gone`: stopped or closed meanwhile). */
  "scheduler.resume": { ask: { sessionId: string; turn: ComposedTurn }; answer: DeliverResult | "gone" };
  /** A job run ended: its session closes, inside the scheduler's transaction. */
  "scheduler.closeRun": { ask: { sessionId: string; by: string; emit: Emit }; answer: unknown };
  /** A job was drafted: the approval desk records the `job` approval for the owner's tap. */
  "scheduler.requestJob": {
    ask: {
      from: { sessionId: string; chatId: string; requestedBy?: string; outside: boolean };
      action: JobAction;
      reason: string;
    };
    answer: string;
  };
  /** A built-in job's slot came due (T19: the weekly usage report): the reports run it. */
  "scheduler.builtin": { ask: { slot: Date }; answer: Promise<{ ok: true } | { ok: false; error: string }> };
}

export type DaemonNotices = Notices<DaemonEvents, DaemonQuestions>;

export function daemonNotices(): DaemonNotices {
  return new Notices<DaemonEvents, DaemonQuestions>();
}

/** The lifecycle's answer while there is none yet: what a Daemon that is down says. */
export function noLifecycle(): Promise<void> {
  return Promise.reject(new DaemonStateError("cannot reload secrets while down"));
}
