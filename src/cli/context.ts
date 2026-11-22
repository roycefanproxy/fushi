// What every `fushi` command runs with (T15): its terminal, the paths it may touch (the socket, and the
// two folders doctor checks), and the one protocol client it opens. Reads that page, the chats index, and
// the mapping of client failures to the exit codes of walkthrough §2.4.
import type {
  Approval,
  MethodName,
  Params,
  ProtocolError,
  Result,
  SessionSummary,
} from "../../protocol/v1.ts";
import { BadResponse, Client, type ClientOptions, Lost, RequestFailed, Unreachable } from "./client.ts";
import { type ChatIndex, Exit, tilde } from "./format.ts";
import type { InitDeps } from "./initdeps.ts";
import type { Io } from "./io.ts";
import type { Runtime, System } from "./launchd.ts";

export interface CliPaths {
  secretsDir: string;
  secretsFile: string;
  runDir: string;
  socketFile: string;
}

export interface Env {
  io: Io;
  paths: CliPaths;
  /** This command's version, sent in `hello`. */
  version: string;
  /** Tests: shorter timeouts and backoff. */
  client?: Partial<Omit<ClientOptions, "socketPath" | "clientVersion">>;
  /** How long a command waits for the event its request leads to (`approval.ran`, an adapter's status). */
  waitMs?: number;
  /** T16: the machine (`launchctl`, the home folder) and the runtime home, for install and restart. */
  system?: System;
  runtime?: Runtime;
  /** Tests: `fushi init`'s module map, machine, install and timeouts. */
  init?: Partial<InitDeps>;
}

export const WAIT_MS = 30_000;

export const NOT_UNDERSTOOD =
  "fushid sent something this fushi doesn't understand (protocol 1). Check that fushi and fushid are the same version.";

/** The words for a client that can't reach fushid (exit 3). */
export function unreachableLine(e: Unreachable, socketFile: string): string {
  switch (e.reason) {
    case "not_running":
      return `fushid isn't running (no socket at ${tilde(socketFile)}).`;
    case "stale":
      return `fushid isn't running: a stale socket at ${tilde(socketFile)} (it may have crashed).`;
    case "version":
      return `${e.message.charAt(0).toUpperCase()}${e.message.slice(1)}. Check that fushi and fushid are the same version.`;
    default:
      return `Can't reach fushid: ${e.message}.`;
  }
}

export class Ctx {
  readonly env: Env;
  readonly io: Io;
  /** What to check after a lost connection, e.g. `fushi approvals`. */
  checkWith = "fushi status";
  #client: Client | undefined;
  #chats: ChatIndex | undefined;
  #onReconnected: ((r: { gap: boolean }) => void) | undefined;

  constructor(env: Env) {
    this.env = env;
    this.io = env.io;
  }

  get now(): Date {
    return this.io.now();
  }

  /** The client, connected on first use. */
  async client(): Promise<Client> {
    if (this.#client) return this.#client;
    try {
      this.#client = await Client.open({
        socketPath: this.env.paths.socketFile,
        clientVersion: this.env.version,
        onReconnecting: () => this.io.err("(reconnecting…)"),
        onReconnected: (r) => this.#onReconnected?.(r),
        ...this.env.client,
      });
    } catch (err) {
      if (err instanceof Unreachable) throw new Exit(3, unreachableLine(err, this.env.paths.socketFile));
      throw err;
    }
    return this.#client;
  }

  onReconnected(fn: (r: { gap: boolean }) => void): void {
    this.#onReconnected = fn;
  }

  close(): void {
    this.#client?.close();
  }

  /** One request; client failures become exits, protocol errors stay RequestFailed for the command. */
  async call<M extends MethodName>(
    method: M,
    params: Params<M>,
    opts: { retryUnavailable?: boolean; timeoutMs?: number } = {},
  ): Promise<Result<M>> {
    const c = await this.client();
    try {
      return await c.request(method, params, opts);
    } catch (err) {
      throw this.failure(err);
    }
  }

  /** Maps a client failure to the exit it means; anything else passes through. */
  failure(err: unknown): unknown {
    if (err instanceof BadResponse) return new Exit(1, NOT_UNDERSTOOD);
    if (err instanceof Lost)
      return new Exit(
        3,
        `Lost the connection to fushid; the request may or may not have been done. Check with ${this.checkWith}.`,
      );
    if (err instanceof Unreachable) return new Exit(3, unreachableLine(err, this.env.paths.socketFile));
    return err;
  }

  /** Chats by ID from `chats.list`; empty when fushid doesn't offer it. */
  async chats(): Promise<ChatIndex> {
    if (this.#chats) return this.#chats;
    try {
      const r = await this.call("chats.list", {}, { retryUnavailable: false });
      this.#chats = new Map(r.chats.map((c) => [c.chatId, c]));
    } catch (err) {
      if (!(err instanceof RequestFailed)) throw err;
      this.#chats = new Map();
    }
    return this.#chats;
  }

  /** Every page of `sessions.list`, up to `max` rows; closed ones only when asked. */
  async sessions(
    filter: Omit<Params<"sessions.list">, "cursor" | "limit">,
    includeClosed: boolean,
    max = 500,
  ): Promise<SessionSummary[]> {
    const out: SessionSummary[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const r = await this.call("sessions.list", { ...filter, limit: 100, ...(cursor ? { cursor } : {}) });
      for (const s of r.sessions) if (includeClosed || s.status !== "closed") out.push(s);
      cursor = r.nextCursor;
      if (!cursor || out.length >= max) break;
    }
    return out.slice(0, max);
  }

  /** Every page of `approvals.list`, up to `max`. */
  async approvals(
    filter: Omit<Params<"approvals.list">, "cursor" | "limit">,
    max = 500,
  ): Promise<Approval[]> {
    const out: Approval[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const r = await this.call("approvals.list", { ...filter, limit: 100, ...(cursor ? { cursor } : {}) });
      out.push(...r.approvals);
      cursor = r.nextCursor;
      if (!cursor || out.length >= max) break;
    }
    return out.slice(0, max);
  }
}

/** A protocol error's code and `details.reason`, for the commands' own wording. */
export function protocolError(err: unknown): ProtocolError | undefined {
  return err instanceof RequestFailed ? err.error : undefined;
}
