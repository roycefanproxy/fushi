// What the intake (./intake.ts) and the history read at start (./backfill.ts) share about messages that
// arrived while fushid was down. Types only, so neither module imports the other for them.

/** What happened to one message the history read found: `alert` is queued too, from an alert source. */
export type BackfillOutcome = "duplicate" | "dropped" | "queued" | "alert";

/** A live message sent before fushid started, queued as arrived while down. */
export interface LateArrival {
  dedupId: string;
  chatId: string;
  alert: boolean;
}
