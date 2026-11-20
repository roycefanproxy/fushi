// The local OS notification (T10; §7 Approvals "chat platform down"): when an approval's card can't reach
// the owner (the chat adapter is disconnected, or the send failed), fushid shows one fixed notification
// pointing to `fushi approvals`. It never carries the action, the session or anything a session wrote, so
// nothing private shows on the lock screen. On macOS it runs `osascript` through the shared spawn helper
// (argv only, basics-only environment, a time limit); elsewhere it only logs. Several approvals within a
// minute make one notification.
import { type SpawnOptions, type SpawnResult, spawnProcess } from "../process/spawn.ts";
import type { Secrets } from "../secrets/file.ts";

export const NOTIFICATION_TITLE = "FUSHI";
export const NOTIFICATION_TEXT = "An approval is waiting for you. Run: fushi approvals";
/** At most one notification this often. */
export const NOTIFY_INTERVAL_MS = 60_000;
const OSASCRIPT = "/usr/bin/osascript";

export interface OsNotifierOptions {
  secrets: () => Secrets;
  platform?: NodeJS.Platform;
  spawn?: (argv: readonly string[], options: SpawnOptions) => Promise<SpawnResult>;
  now?: () => Date;
  log?: (message: string) => void;
}

export class OsNotifier {
  readonly #o: OsNotifierOptions;
  #last = -Infinity;
  /** Notifications shown (for tests and the log). */
  shown = 0;

  constructor(options: OsNotifierOptions) {
    this.#o = options;
  }

  /** The fixed notification, unless one was shown in the last minute. Never throws. */
  async notify(): Promise<boolean> {
    const now = (this.#o.now ?? (() => new Date()))().getTime();
    if (now - this.#last < NOTIFY_INTERVAL_MS) return false;
    this.#last = now;
    const platform = this.#o.platform ?? process.platform;
    if (platform !== "darwin") {
      this.#o.log?.(`approvals: no OS notification on ${platform}; ${NOTIFICATION_TEXT}`);
      return false;
    }
    const script = `display notification ${JSON.stringify(NOTIFICATION_TEXT)} with title ${JSON.stringify(NOTIFICATION_TITLE)}`;
    try {
      const r = await (this.#o.spawn ?? spawnProcess)([OSASCRIPT, "-e", script], {
        env: { kind: "allowlist" },
        secrets: this.#o.secrets(),
        timeoutMs: 10_000,
        capture: { bytes: 4096 },
      });
      if (r.exitCode !== 0) {
        this.#o.log?.(`approvals: OS notification failed (${r.error ?? `exit ${r.exitCode}`})`);
        return false;
      }
      this.shown++;
      return true;
    } catch (err) {
      this.#o.log?.(`approvals: OS notification failed (${(err as Error).message})`);
      return false;
    }
  }
}
