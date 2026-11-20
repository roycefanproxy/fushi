// What a session read (T9, walkthrough replies.md default 2): the hashes of the output lines of the tools
// that read files or code, from `PostToolUse` (subagents included), kept per session in the registry so the
// overlap check holds across a resume. No code is stored, only line hashes, at most 50,000 per session.
import { addSessionReads, type Db, SESSION_READS_MAX, sessionReadHashes } from "../registry/index.ts";
import { readLineHashes } from "./checks.ts";

/** Built-in tools whose output is file or code content. */
export const READ_TOOLS: ReadonlySet<string> = new Set(["Read", "Grep", "Bash", "Agent", "NotebookRead"]);

/** Every string inside a tool's response (the SDK's shapes differ by tool), at most `max` characters. */
export function responseText(response: unknown, max = 512 * 1024): string {
  const out: string[] = [];
  let size = 0;
  const walk = (v: unknown, depth: number): void => {
    if (size >= max || depth > 6) return;
    if (typeof v === "string") {
      out.push(v);
      size += v.length;
    } else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else if (typeof v === "object" && v !== null) for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(response, 0);
  return out.join("\n").slice(0, max);
}

export interface SessionReadsOptions {
  db: Db;
  minChars: () => number;
  max?: number;
}

export class SessionReads {
  readonly #o: SessionReadsOptions;
  readonly #cache = new Map<string, Set<string>>();

  constructor(options: SessionReadsOptions) {
    this.#o = options;
  }

  #set(sessionId: string): Set<string> {
    let s = this.#cache.get(sessionId);
    if (!s) {
      s = new Set(sessionReadHashes(this.#o.db, sessionId));
      this.#cache.set(sessionId, s);
    }
    return s;
  }

  /** Records the lines of one tool result the session read. */
  add(sessionId: string, text: string): number {
    const set = this.#set(sessionId);
    const room = (this.#o.max ?? SESSION_READS_MAX) - set.size;
    if (room <= 0) return 0;
    const fresh = readLineHashes(text, this.#o.minChars()).filter((h) => !set.has(h));
    const kept = fresh.slice(0, room);
    if (kept.length === 0) return 0;
    addSessionReads(this.#o.db, sessionId, kept, room);
    for (const h of kept) set.add(h);
    return kept.length;
  }

  has(sessionId: string): (hash: string) => boolean {
    const set = this.#set(sessionId);
    return (h) => set.has(h);
  }

  size(sessionId: string): number {
    return this.#set(sessionId).size;
  }

  /** A closed session's cache entry goes; its rows stay with the session row. */
  forget(sessionId: string): void {
    this.#cache.delete(sessionId);
  }
}
