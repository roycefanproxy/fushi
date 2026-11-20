// List pagination and response size (T2): an opaque cursor per method, a `limit`, and a page cut so the
// response stays under the 1 MiB message limit. A port returns items with a key in its own order; the
// cursor wraps the last key sent.
import { ENTRY_MAX_CHARS, error, type SessionDetail } from "../../../protocol/v1.ts";
import { HandlerError, RESPONSE_BUDGET } from "./server.ts";

/** An item with the key that `after` resumes from. */
export interface Keyed<T> {
  item: T;
  key: string;
}

export function encodeCursor(method: string, key: string): string {
  return Buffer.from(JSON.stringify({ m: method, k: key }), "utf8").toString("base64url");
}

/** The key inside a cursor; `bad_request` (`reason: bad_cursor`) if it isn't one this method returned. */
export function decodeCursor(method: string, cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { m?: unknown; k?: unknown };
    if (v.m === method && typeof v.k === "string") return v.k;
  } catch {}
  throw new HandlerError(
    error("bad_request", `cursor was not returned by ${method}`, { reason: "bad_cursor" }),
  );
}

/**
 * One page: asks `fetch` for `limit + 1` items after the cursor's key, keeps `limit` of them, then cuts
 * the page where the items would pass `budget` bytes. `nextCursor` is set while anything is left.
 */
export async function page<T>(
  method: string,
  params: { cursor?: string | undefined; limit?: number | undefined },
  defaultLimit: number,
  fetch: (after: string | undefined, n: number) => Promise<Keyed<T>[]> | Keyed<T>[],
  budget = RESPONSE_BUDGET,
): Promise<{ items: T[]; nextCursor?: string }> {
  const after = decodeCursor(method, params.cursor);
  const limit = params.limit ?? defaultLimit;
  const rows = await fetch(after, limit + 1);
  let more = rows.length > limit;
  const kept: Keyed<T>[] = [];
  let bytes = 0;
  for (const row of rows.slice(0, limit)) {
    const size = Buffer.byteLength(JSON.stringify(row.item), "utf8") + 1;
    if (kept.length > 0 && bytes + size > budget) {
      more = true;
      break;
    }
    kept.push(row);
    bytes += size;
  }
  const last = kept.at(-1);
  const items = kept.map((r) => r.item);
  return more && last ? { items, nextCursor: encodeCursor(method, last.key) } : { items };
}

/** Cuts text to ENTRY_MAX_CHARS without splitting a surrogate pair. */
export function capText(text: string, max = ENTRY_MAX_CHARS): { text: string; truncated?: true } {
  if (text.length <= max) return { text };
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return { text: text.slice(0, end), truncated: true };
}

/** Drops the oldest transcript entries, counting them, until the session fits the response budget. */
export function fitTranscript(session: SessionDetail, budget = RESPONSE_BUDGET): SessionDetail {
  const out = { ...session, transcript: [...session.transcript] };
  let size = Buffer.byteLength(JSON.stringify(out), "utf8");
  while (size > budget && out.transcript.length > 0) {
    const dropped = out.transcript.shift();
    size -= Buffer.byteLength(JSON.stringify(dropped), "utf8") + 1;
    out.transcriptOmitted++;
  }
  return out;
}
