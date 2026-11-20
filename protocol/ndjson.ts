// Newline-delimited JSON framing for the console protocol (T2): one JSON message per line, at most
// MAX_MESSAGE_BYTES of UTF-8 per message (the newline not counted). Splits on the 0x0A byte, which never
// occurs inside a multi-byte UTF-8 character, so chunk boundaries are safe.

export const MAX_MESSAGE_BYTES = 1024 * 1024;

export class MessageTooLarge extends Error {
  override name = "MessageTooLarge";
}

/** Encodes one message as a line. Throws MessageTooLarge rather than send an oversize line. */
export function encodeLine(message: unknown, max = MAX_MESSAGE_BYTES): string {
  const json = JSON.stringify(message);
  if (json === undefined) throw new TypeError("message is not JSON-serialisable");
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > max) throw new MessageTooLarge(`message is ${bytes} bytes, limit ${max}`);
  return `${json}\n`;
}

export type Decoded =
  | { ok: true; value: unknown }
  | { ok: false; error: "too_large" | "bad_json"; detail: string };

/**
 * Incremental line decoder. An oversize line is reported once as too_large and skipped up to its
 * newline, without buffering more than `max` bytes of it.
 */
export class LineDecoder {
  readonly #max: number;
  #parts: Buffer[] = [];
  #size = 0;
  #skipping = false;

  constructor(max = MAX_MESSAGE_BYTES) {
    this.#max = max;
  }

  push(chunk: Buffer | string): Decoded[] {
    const out: Decoded[] = [];
    let buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    while (buf.length > 0) {
      const nl = buf.indexOf(0x0a);
      const piece = nl === -1 ? buf : buf.subarray(0, nl);
      if (!this.#skipping) {
        if (this.#size + piece.length > this.#max) {
          out.push({ ok: false, error: "too_large", detail: `line exceeds ${this.#max} bytes` });
          this.#parts = [];
          this.#size = 0;
          this.#skipping = true;
        } else {
          this.#parts.push(piece);
          this.#size += piece.length;
        }
      }
      if (nl === -1) break;
      if (this.#skipping) this.#skipping = false;
      else {
        const decoded = this.#take();
        if (decoded) out.push(decoded);
      }
      buf = buf.subarray(nl + 1);
    }
    return out;
  }

  /** Bytes buffered for an unfinished line. */
  get pending(): number {
    return this.#size;
  }

  /** Decodes the buffered line; blank lines are skipped. */
  #take(): Decoded | undefined {
    const text = Buffer.concat(this.#parts).toString("utf8").replace(/\r$/, "");
    this.#parts = [];
    this.#size = 0;
    if (text.trim() === "") return undefined;
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch (err) {
      return { ok: false, error: "bad_json", detail: (err as Error).message };
    }
  }
}
