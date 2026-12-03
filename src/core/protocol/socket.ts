// The console socket (T2): a unix socket at ~/.fushi/run/fushid.sock. Node has no peer-credential API, so
// the folder's mode is the owner check: it is created 0700, and fushid refuses to start when it is looser,
// a symlink, or someone else's (socket file modes aren't reliably enforced on macOS, so the folder is what
// counts; the socket is still set 0600). A stale socket left by a crash is removed; a live one means
// another fushid is running, and this one refuses to start.
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { encodeLine } from "../../../protocol/ndjson.ts";
import { error, MAX_CONNECTIONS, SOCKET_DIR_MODE, SOCKET_MODE } from "../../../protocol/v1.ts";
import { Connection, type ConnectionOptions } from "./server.ts";
import { checkSocketDir, lstatOf } from "./socketdir.ts";

export { checkSocketDir } from "./socketdir.ts";

export class SocketError extends Error {
  override name = "SocketError";
}

/** macOS allows 104 bytes for a unix socket path, Linux 108; stay under both. */
const MAX_SOCKET_PATH = 103;
/** How long a closing connection may take to flush before it is destroyed. */
const CLOSE_GRACE_MS = 5000;

/** Creates the socket folder 0700 if missing; throws SocketError when an existing one is looser. */
export function prepareSocketDir(dir: string): void {
  if (!lstatOf(dir)) {
    mkdirSync(dir, { recursive: true, mode: SOCKET_DIR_MODE });
    chmodSync(dir, SOCKET_DIR_MODE);
  }
  const problems = checkSocketDir(dir);
  if (problems.length > 0) throw new SocketError(`refusing to start: ${problems.join("; ")}`);
}

/** Removes a socket nobody listens on; throws when something listens or the path isn't a socket. */
async function removeStale(path: string): Promise<void> {
  const s = lstatOf(path);
  if (!s) return;
  if (!s.isSocket()) throw new SocketError(`refusing to start: ${path} exists and is not a socket`);
  if (await socketListening(path))
    throw new SocketError(`refusing to start: another fushid is listening on ${path}`);
  unlinkSync(path);
}

/**
 * Whether something answers on the console socket at `path`: another fushid running. A missing path, a
 * stale socket or no answer within `timeoutMs` is no.
 */
export function socketListening(path: string, timeoutMs = 2_000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const probe = createConnection(path);
    const timer = setTimeout(() => {
      probe.destroy();
      resolve(false);
    }, timeoutMs);
    probe.once("connect", () => {
      clearTimeout(timer);
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

export interface SocketServerOptions {
  path: string;
  /** Everything a connection needs except its transport. */
  connection: Omit<ConnectionOptions, "write" | "close">;
  maxConnections?: number;
}

/** The console socket; implements the lifecycle's ConsoleServer. */
export class SocketServer {
  readonly #o: SocketServerOptions;
  #server: Server | undefined;
  readonly #sockets = new Map<Socket, Connection>();

  constructor(options: SocketServerOptions) {
    this.#o = options;
  }

  get path(): string {
    return this.#o.path;
  }

  /** Open connections. */
  get connections(): number {
    return this.#sockets.size;
  }

  async start(): Promise<void> {
    if (this.#server) throw new SocketError("already listening");
    const path = this.#o.path;
    if (Buffer.byteLength(path) > MAX_SOCKET_PATH)
      throw new SocketError(`socket path is longer than ${MAX_SOCKET_PATH} bytes: ${path}`);
    prepareSocketDir(dirname(path));
    await removeStale(path);
    const server = createServer((socket) => this.#accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    });
    chmodSync(path, SOCKET_MODE);
    this.#server = server;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    this.#server = undefined;
    for (const [socket, conn] of this.#sockets) {
      conn.dispose();
      socket.destroy();
    }
    this.#sockets.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      unlinkSync(this.#o.path);
    } catch {}
  }

  #accept(socket: Socket): void {
    const max = this.#o.maxConnections ?? MAX_CONNECTIONS;
    if (this.#sockets.size >= max) {
      socket.on("error", () => {});
      socket.end(encodeLine({ type: "error", error: error("unavailable", `at most ${max} connections`) }));
      this.#closeLater(socket);
      return;
    }
    const conn = new Connection({
      ...this.#o.connection,
      write: (line) => socket.write(line),
      close: () => {
        socket.end();
        this.#closeLater(socket);
      },
    });
    this.#sockets.set(socket, conn);
    socket.on("data", (chunk) => {
      void conn.receive(chunk);
    });
    socket.on("drain", () => conn.drain());
    socket.on("error", () => {});
    socket.on("close", () => {
      conn.dispose();
      this.#sockets.delete(socket);
    });
  }

  /** A client that never reads would keep an ended socket open: destroy it after a grace period. */
  #closeLater(socket: Socket): void {
    setTimeout(() => socket.destroy(), CLOSE_GRACE_MS).unref();
  }
}
