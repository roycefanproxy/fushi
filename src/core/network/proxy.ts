// The manifest runner's egress proxy (T8): an HTTP proxy on 127.0.0.1 for one tool call, letting through
// only the hosts the tool's manifest declares. HTTPS goes as `CONNECT host:port` (a tunnel; the proxy sees
// the host name, never the content), plain HTTP as an absolute-URI request it forwards. Anything else is
// refused with a 403 and recorded, so the runner can tell the model which undeclared host was refused.
// Name resolution happens here, in fushid; the sandboxed command reaches nothing but this proxy.
import { createServer, type IncomingMessage, request, type Server, type ServerResponse } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { matchesAny, normaliseHost } from "./hosts.ts";

/** Opens the upstream connection; tests replace it (no real network). */
export type Connector = (host: string, port: number) => Socket;

export interface HostProxyOptions {
  /** The tool's declared host patterns. */
  allowed: readonly string[];
  /** Host patterns denied even if matched by `allowed` (e.g. multi-tenant subdomains under an allowed domain). */
  denied?: readonly string[];
  connect?: Connector;
}

export const REFUSED_HEADER = "x-fushi-refused";

export class HostProxy {
  readonly #allowed: readonly string[];
  readonly #denied: readonly string[];
  readonly #connect: Connector;
  readonly #server: Server;
  readonly #sockets = new Set<Duplex>();
  /** Refused hosts, each once, in order. */
  readonly denied: string[] = [];
  /** Hosts let through. */
  readonly reached: string[] = [];

  constructor(options: HostProxyOptions) {
    this.#allowed = options.allowed;
    this.#denied = options.denied ?? [];
    this.#connect = options.connect ?? ((host, port) => netConnect({ host, port }));
    this.#server = createServer((req, res) => this.#request(req, res));
    this.#server.on("connect", (req: IncomingMessage, socket: Duplex, head: Buffer) =>
      this.#tunnel(req, socket, head),
    );
    this.#server.on("connection", (s: Socket) => this.#track(s));
    this.#server.on("clientError", (_err, socket) => socket.destroy());
  }

  /** Listens on 127.0.0.1; resolves with the port. */
  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(0, "127.0.0.1", () => {
        const a = this.#server.address();
        if (a && typeof a === "object") resolve(a.port);
        else reject(new Error("proxy: no port"));
      });
    });
  }

  close(): Promise<void> {
    for (const s of this.#sockets) s.destroy();
    return new Promise((resolve) => this.#server.close(() => resolve()));
  }

  #track(s: Duplex): void {
    this.#sockets.add(s);
    s.once("close", () => this.#sockets.delete(s));
  }

  #permit(host: string): boolean {
    const h = normaliseHost(host);
    if (h !== "" && matchesAny(h, this.#allowed) && !matchesAny(h, this.#denied)) {
      if (!this.reached.includes(h)) this.reached.push(h);
      return true;
    }
    if (!this.denied.includes(h)) this.denied.push(h);
    return false;
  }

  #tunnel(req: IncomingMessage, client: Duplex, head: Buffer): void {
    this.#track(client);
    client.on("error", () => client.destroy());
    const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(req.url ?? "");
    const port = Number(m?.[2]);
    if (!m?.[1] || !(port > 0 && port < 65536)) {
      client.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }
    if (!this.#permit(m[1])) {
      client.end(
        `HTTP/1.1 403 Forbidden\r\n${REFUSED_HEADER}: host not declared by the tool\r\nConnection: close\r\n\r\n`,
      );
      return;
    }
    const upstream = this.#connect(normaliseHost(m[1]), port);
    this.#track(upstream);
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => {
      if (client.writable) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      upstream.destroy();
    });
    client.once("close", () => upstream.destroy());
  }

  #request(req: IncomingMessage, res: ServerResponse): void {
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url.protocol !== "http:") {
      res.writeHead(400).end();
      return;
    }
    if (!this.#permit(url.hostname)) {
      res.writeHead(403, { [REFUSED_HEADER]: "host not declared by the tool" }).end();
      return;
    }
    const headers = { ...req.headers };
    for (const k of Object.keys(headers)) if (k.startsWith("proxy-")) delete headers[k];
    const host = normaliseHost(url.hostname);
    const port = Number(url.port || 80);
    const up = request({
      method: req.method,
      path: `${url.pathname}${url.search}`,
      headers,
      createConnection: () => this.#connect(host, port),
    });
    up.on("response", (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(up);
  }
}
