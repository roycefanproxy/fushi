// A DNS server on localhost that answers every query NXDOMAIN and records the names it was asked, over
// UDP and TCP on the same port: what a resolver that can be pointed at a server (`dig @127.0.0.1 -p`,
// `nslookup -port=`, Node's `dns.Resolver#setServers`) sends, observed rather than inferred.
import { createSocket, type Socket } from "node:dgram";
import { createServer, type Server } from "node:net";

/** The question name of a DNS message, lower case, and where the question ends; undefined when unreadable. */
function question(msg: Buffer): { name: string; end: number } | undefined {
  if (msg.length < 12 || msg.readUInt16BE(4) < 1) return undefined;
  const labels: string[] = [];
  for (let i = 12; i < msg.length; ) {
    const n = msg[i] as number;
    if (n === 0)
      return i + 5 <= msg.length ? { name: labels.join(".").toLowerCase(), end: i + 5 } : undefined;
    if (n > 63 || i + 1 + n > msg.length) return undefined;
    labels.push(msg.subarray(i + 1, i + 1 + n).toString("latin1"));
    i += 1 + n;
  }
  return undefined;
}

/** The query answered NXDOMAIN: its header and question, no records. */
function nxdomain(msg: Buffer, end: number): Buffer {
  const out = Buffer.from(msg.subarray(0, end));
  out.writeUInt16BE(0x8183 | (msg.readUInt16BE(2) & 0x0100), 2); // QR, RD as asked, RA, rcode 3
  out.writeUInt16BE(1, 4); // one question
  out.fill(0, 6, 12); // no answer, authority or additional records
  return out;
}

export class DnsStub {
  /** Every name asked, in order, with the transport. */
  readonly asked: Array<{ name: string; via: "udp" | "tcp" }> = [];
  readonly #udp: Socket;
  readonly #tcp: Server;

  private constructor(udp: Socket, tcp: Server) {
    this.#udp = udp;
    this.#tcp = tcp;
  }

  /** Starts on one free port, both transports. */
  static async start(): Promise<DnsStub> {
    for (;;) {
      const udp = createSocket("udp4");
      await new Promise<void>((r) => udp.bind(0, "127.0.0.1", () => r()));
      const port = udp.address().port;
      const tcp = createServer();
      const ok = await new Promise<boolean>((r) => {
        tcp.once("error", () => r(false));
        tcp.listen(port, "127.0.0.1", () => r(true));
      });
      if (!ok) {
        udp.close();
        continue;
      }
      const stub = new DnsStub(udp, tcp);
      udp.on("message", (m, from) => {
        const q = question(m);
        if (q === undefined) return;
        stub.asked.push({ name: q.name, via: "udp" });
        udp.send(nxdomain(m, q.end), from.port, from.address);
      });
      tcp.on("connection", (c) => {
        let buf = Buffer.alloc(0);
        c.on("error", () => {});
        c.on("data", (d: Buffer) => {
          buf = Buffer.concat([buf, d]);
          while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
            const m = buf.subarray(2, 2 + buf.readUInt16BE(0));
            buf = buf.subarray(2 + m.length);
            const q = question(m);
            if (q === undefined) continue;
            stub.asked.push({ name: q.name, via: "tcp" });
            const r = nxdomain(m, q.end);
            const len = Buffer.alloc(2);
            len.writeUInt16BE(r.length);
            c.write(Buffer.concat([len, r]));
          }
        });
      });
      return stub;
    }
  }

  get port(): number {
    return this.#udp.address().port;
  }

  /** Whether `name` was asked (either transport). */
  saw(name: string, via?: "udp" | "tcp"): boolean {
    return this.asked.some((a) => a.name === name.toLowerCase() && (via === undefined || a.via === via));
  }

  close(): void {
    this.#udp.close();
    this.#tcp.close();
  }
}
