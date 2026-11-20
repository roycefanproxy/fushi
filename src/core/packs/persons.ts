// People named in alert cards' person fields (T14, Q8): the oncall and the assignee an alert source's card
// names are never repeated in any reply. Kept in memory for a week from the card they were last seen on;
// rebuilt at start from the alert sources' messages the registry kept (their text, the card as read).
import type { Db } from "../registry/index.ts";
import type { Policy } from "./policy.ts";

export const ALERT_PERSONS_TTL_MS = 7 * 24 * 3_600_000;

export class AlertPersons {
  readonly #seen = new Map<string, number>();
  readonly #now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.#now = now;
  }

  add(persons: Iterable<string>, at = this.#now()): void {
    for (const p of persons) {
      const k = p.trim();
      if (k.length < 2) continue;
      if ((this.#seen.get(k) ?? 0) < at) this.#seen.set(k, at);
    }
  }

  /** The names still in force. */
  values(): string[] {
    const cutoff = this.#now() - ALERT_PERSONS_TTL_MS;
    const out: string[] = [];
    for (const [k, at] of this.#seen) {
      if (at < cutoff) this.#seen.delete(k);
      else out.push(k);
    }
    return out;
  }

  /** At start: the person fields of the last week's alert-source messages in the registry. */
  rebuild(db: Db, policy: Policy, isAlertSource: (sender: string, chatId: string) => boolean): number {
    const since = new Date(this.#now() - ALERT_PERSONS_TTL_MS).toISOString();
    const rows = db
      .prepare(
        "SELECT chat_id, sender, sent_at, text FROM chat_messages WHERE from_fushi = 0 AND sent_at >= ?",
      )
      .all(since) as Array<{ chat_id: string; sender: string; sent_at: string; text: string }>;
    let n = 0;
    for (const r of rows) {
      if (!isAlertSource(r.sender, r.chat_id)) continue;
      const k = policy.alertKeys({ text: r.text, fromAlertSource: true });
      if (!k || k.persons.length === 0) continue;
      this.add(k.persons, Date.parse(r.sent_at) || this.#now());
      n += k.persons.length;
    }
    return n;
  }
}
