// fushid's process lifecycle as a small state machine (T3, T2): the console socket always starts; a chat
// adapter starts only once its secrets are set. Without the bot secret, fushid runs a limited start
// (console only) so `fushi secret set` can reach it; `secretsChanged()` then starts the adapter. An
// adapter whose secrets are set but that failed or dropped is `adapter_disconnected`, not limited.
//
//   down ──start()──▶ starting ──▶ limited ◀──▶ adapter_disconnected ◀──▶ running
//    ▲                               │                  │                    │
//    └──────────── stopping ◀──stop()┴──────────────────┴────────────────────┘
//
// A secrets file with loose permissions is never read: start() refuses and fushid stays down. (The kill
// switch, `daemon.stop`, is separate: see src/core/killswitch.)
import type { AuditLog } from "../core/audit/index.ts";
import type { Secrets } from "../core/secrets/file.ts";

/** The owner-only console socket (T2 provides the real one). */
export interface ConsoleServer {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** A running chat adapter (T5; compose wraps the module map's). */
export interface ChatAdapter {
  /** Resolves once the first connection attempt finished; the adapter reconnects by itself after that. */
  start(): Promise<void>;
  stop(): Promise<void>;
  /** The connection after `start` (still connecting, or retrying after a failure); connected if absent. */
  connection?(): { connected: boolean; error?: string };
}

/** How a started adapter reports its connection later (it drops, or reconnects by itself). */
export interface AdapterLink {
  connected(): void;
  /** `error` must not hold a secret value; fushid redacts known values anyway. */
  disconnected(error?: string): void;
}

/** How to make an adapter, and which secrets it needs before it may start. */
export interface AdapterSpec {
  readonly name: string;
  readonly requiredSecrets: readonly string[];
  create(secrets: Secrets, link: AdapterLink): ChatAdapter;
}

/** Reads the secrets file: `undefined` while it doesn't exist; throws SecretsError when it is loose. */
export type SecretsSource = () => Secrets | undefined;

export type DaemonState = "down" | "starting" | "limited" | "adapter_disconnected" | "running" | "stopping";

export interface AdapterStatus {
  name: string;
  connected: boolean;
  /** Names only, never values. */
  missingSecrets: string[];
  error?: string;
}

export interface DaemonSnapshot {
  state: DaemonState;
  /** True while some adapter lacks its secrets: the console runs alone (a limited start). */
  limited: boolean;
  adapters: AdapterStatus[];
}

export interface DaemonOptions {
  console: ConsoleServer;
  adapters: readonly AdapterSpec[];
  loadSecrets: SecretsSource;
  audit?: AuditLog;
  /** Where the Daemon keeps what it shows; created before it by fushid (see LifecycleState). */
  state?: LifecycleState;
}

export class DaemonStateError extends Error {
  override name = "DaemonStateError";
}

export type DaemonListener = (snapshot: DaemonSnapshot) => void;

/** What the lifecycle shows: what the console's `daemon.status`, the audit log and child environments read. */
export interface LifecycleView {
  readonly state: DaemonState;
  /** The secrets loaded so far, for stripping child environments and redacting the audit log. */
  readonly secrets: Secrets;
  snapshot(): DaemonSnapshot;
  /** Called after every change of state or of an adapter's status. */
  onChange(listener: DaemonListener): () => void;
}

/**
 * The lifecycle's state, kept apart from the Daemon that drives it: fushid creates it first and hands it to
 * its readers (the console's status, the audit log's redaction, child environments) and to the Daemon, its
 * only writer, so none of them needs the Daemon, which is created last.
 */
export class LifecycleState implements LifecycleView {
  state: DaemonState = "down";
  secrets: Secrets = new Map();
  readonly adapters = new Map<string, AdapterStatus>();
  readonly #listeners = new Set<DaemonListener>();

  snapshot(): DaemonSnapshot {
    const adapters = [...this.adapters.values()].map((s) => ({
      ...s,
      missingSecrets: [...s.missingSecrets],
    }));
    return { state: this.state, limited: adapters.some((a) => a.missingSecrets.length > 0), adapters };
  }

  onChange(listener: DaemonListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The Daemon, after every change: tells every listener the new snapshot. */
  changed(): void {
    const snap = this.snapshot();
    for (const l of this.#listeners) l(snap);
  }
}

export class Daemon implements LifecycleView {
  readonly #o: DaemonOptions;
  readonly #s: LifecycleState;
  readonly #running = new Map<string, ChatAdapter>();
  /** Adapters inside their `start()`: what they report goes into their status; the state settles after. */
  readonly #starting = new Set<string>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: DaemonOptions) {
    this.#o = options;
    this.#s = options.state ?? new LifecycleState();
    for (const spec of options.adapters) {
      this.#s.adapters.set(spec.name, {
        name: spec.name,
        connected: false,
        missingSecrets: [...spec.requiredSecrets],
      });
    }
  }

  get state(): DaemonState {
    return this.#s.state;
  }

  /** The secrets loaded so far, for stripping child environments and redacting the audit log. */
  get secrets(): Secrets {
    return this.#s.secrets;
  }

  snapshot(): DaemonSnapshot {
    return this.#s.snapshot();
  }

  /** Called after every change of state or of an adapter's status. */
  onChange(listener: DaemonListener): () => void {
    return this.#s.onChange(listener);
  }

  start(): Promise<void> {
    return this.#serial(async () => {
      if (this.#s.state !== "down") throw new DaemonStateError(`cannot start while ${this.#s.state}`);
      this.#s.state = "starting";
      try {
        const secrets = this.#o.loadSecrets() ?? new Map();
        await this.#o.console.start();
        this.#s.secrets = secrets;
      } catch (err) {
        this.#s.state = "down";
        this.#audit("daemon.start", "refused", (err as Error).message);
        throw err;
      }
      await this.#startAdapters();
      this.#audit("daemon.start", this.#s.state);
      this.#changed();
    });
  }

  /** Re-reads the secrets (after `secrets.set`) and starts every adapter that now has what it needs. */
  secretsChanged(): Promise<void> {
    return this.#serial(async () => {
      if (!this.#up()) {
        throw new DaemonStateError(`cannot reload secrets while ${this.#s.state}`);
      }
      try {
        this.#s.secrets = this.#o.loadSecrets() ?? new Map();
      } catch (err) {
        this.#audit("daemon.secrets", "refused", (err as Error).message);
        throw err;
      }
      const before = this.#s.state;
      await this.#startAdapters();
      this.#audit("daemon.secrets", this.#s.state, before === this.#s.state ? "unchanged" : `was ${before}`);
      this.#changed();
    });
  }

  stop(): Promise<void> {
    return this.#serial(async () => {
      if (this.#s.state === "down") return;
      this.#s.state = "stopping";
      const errors: string[] = [];
      for (const [name, adapter] of this.#running) {
        try {
          await adapter.stop();
        } catch (err) {
          errors.push(`${name}: ${(err as Error).message}`);
        }
        const s = this.#s.adapters.get(name);
        if (s) s.connected = false;
      }
      this.#running.clear();
      try {
        await this.#o.console.stop();
      } catch (err) {
        errors.push(`console: ${(err as Error).message}`);
      }
      this.#s.state = "down";
      this.#audit("daemon.stop", "down", errors.length > 0 ? errors.join("; ") : undefined);
    });
  }

  async #startAdapters(): Promise<void> {
    for (const spec of this.#o.adapters) {
      if (this.#running.has(spec.name)) continue;
      const missingSecrets = spec.requiredSecrets.filter((n) => !this.#s.secrets.get(n));
      const status: AdapterStatus = { name: spec.name, connected: false, missingSecrets };
      // Set before the start, so a status read while it connects (the controls card, posted on the first
      // connection) sees an adapter with its secrets rather than the missing ones from before.
      this.#s.adapters.set(spec.name, status);
      if (missingSecrets.length === 0) {
        this.#starting.add(spec.name);
        try {
          const adapter = spec.create(this.#s.secrets, this.#link(spec.name));
          await adapter.start();
          this.#running.set(spec.name, adapter);
          const c = adapter.connection?.() ?? { connected: true };
          status.connected = c.connected;
          if (c.connected) delete status.error;
          else if (c.error !== undefined) status.error = this.#redact(c.error);
        } catch (err) {
          status.connected = false;
          status.error = this.#redact((err as Error).message);
        } finally {
          this.#starting.delete(spec.name);
        }
      }
    }
    this.#s.state = this.#computeState();
  }

  #computeState(): DaemonState {
    const snap = this.snapshot();
    if (snap.limited) return "limited";
    return snap.adapters.every((a) => a.connected) ? "running" : "adapter_disconnected";
  }

  #up(): boolean {
    return (
      this.#s.state === "limited" || this.#s.state === "adapter_disconnected" || this.#s.state === "running"
    );
  }

  #link(name: string): AdapterLink {
    const update = (connected: boolean, error?: string) => {
      const s = this.#s.adapters.get(name);
      if (!s) return;
      const starting = this.#starting.has(name);
      if (!starting && (!this.#up() || !this.#running.has(name))) return;
      if (s.connected === connected && s.error === error) return;
      s.connected = connected;
      if (error === undefined) delete s.error;
      else s.error = this.#redact(error);
      // Inside `start()`: the start settles the state and reports it once.
      if (starting) return;
      this.#s.state = this.#computeState();
      this.#audit("daemon.adapter", connected ? "connected" : "disconnected", s.error);
      this.#changed();
    };
    return { connected: () => update(true), disconnected: (error) => update(false, error) };
  }

  /** Error text never carries a secret value. */
  #redact(text: string): string {
    let out = text;
    for (const v of this.#s.secrets.values()) if (v !== "") out = out.split(v).join("[redacted]");
    return out;
  }

  #changed(): void {
    this.#s.changed();
  }

  #audit(kind: string, decision: string, reason?: string): void {
    if (!this.#o.audit) return;
    const entry = {
      actor: "fushid",
      kind,
      decision,
      refs: { adapters: this.snapshot().adapters },
      ...(reason === undefined ? {} : { reason }),
    };
    this.#o.audit.write(entry);
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(fn, fn);
    this.#queue = next.catch(() => undefined);
    return next;
  }
}
