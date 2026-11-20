// How the `fushi` command words things (T15, walkthrough §2.4): local times, chats as the DM names them,
// session states as the DM's list shows them, short IDs, and the counts of what a stop did.
import { homedir } from "node:os";
import type { Approval, Chat, DaemonStatus, SessionSummary } from "../../protocol/v1.ts";

/** A command's outcome: the exit code and the lines for stderr. */
export class Exit extends Error {
  override name = "Exit";
  readonly code: number;
  readonly lines: readonly string[];
  constructor(code: number, ...lines: string[]) {
    super(lines.join("\n"));
    this.code = code;
    this.lines = lines;
  }
}

const two = (n: number) => String(n).padStart(2, "0");

/** Local `HH:MM`, with `MM-DD ` in front when it isn't today. */
export function when(at: string | Date, now: Date): string {
  const d = typeof at === "string" ? new Date(at) : at;
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  const today =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return today ? time : `${two(d.getMonth() + 1)}-${two(d.getDate())} ${time}`;
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** A path with the home folder as `~`. */
export function tilde(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Chats by ID, from `chats.list` (when fushid offers it). */
export type ChatIndex = ReadonlyMap<string, Chat>;

/** `"<name>"` for a group, `our DM` for the owner's DM, the internal ID when nothing names it. */
export function chatLabel(chatId: string, chatName: string | undefined, chats: ChatIndex): string {
  const c = chats.get(chatId);
  if (c?.kind === "owner_dm") return "our DM";
  const name = chatName ?? c?.name;
  return name ? `"${name}"` : chatId;
}

/** As the DM's list: working, waiting for you, warm, stopped, else the status. */
export function sessionState(s: Pick<SessionSummary, "status" | "turn" | "warm">): string {
  if (s.status === "closed" || s.status === "stopped") return s.status;
  if (s.turn === "thinking") return "working";
  if (s.turn === "waiting_approval") return "waiting for you";
  if (s.warm === true) return "warm";
  return s.status;
}

/**
 * Short forms of IDs (`s-7f3a91…` → `s-7f3a`): the shortest prefix of at least 4 characters after `s-`/`a-`
 * that no other listed ID shares. IDs without that shape stay whole.
 */
export function shortIds(ids: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const id of ids) {
    const m = /^([a-z]-)(.+)$/.exec(id);
    if (!m || (m[2] as string).length <= 4) {
      out.set(id, id);
      continue;
    }
    const [, head, body] = m as unknown as [string, string, string];
    let n = 4;
    while (n < body.length && ids.some((o) => o !== id && o.startsWith(`${head}${body.slice(0, n)}`))) n++;
    out.set(id, `${head}${body.slice(0, n)}`);
  }
  return out;
}

/** `fushi sessions start <this>`: the short form without its `s-`. */
export const bare = (short: string): string => short.replace(/^[a-z]-/, "");

/** "Interrupted 1 turn · killed 1 tool · dropped 1 reply", nonzero parts only; undefined when all are 0. */
export function effectsLine(parts: ReadonlyArray<[number, string, string, string?]>): string | undefined {
  const shown = parts.filter(([n]) => n > 0).map(([n, verb, one, many]) => `${verb} ${plural(n, one, many)}`);
  if (shown.length === 0) return undefined;
  const line = shown.join(" · ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}

export const KIND_WORDS: Record<Approval["kind"], string> = {
  risky_action: "risky action",
  beyond_group_profile: "beyond the group profile",
  brief: "coding brief",
  memory_write: "memory write",
  job: "job",
};

/** Who turned the kill switch on: the console, or the owner in the DM (the only other one who can). */
export function stoppedByWords(by: string | undefined): string {
  if (by === undefined) return "";
  return by === "console" ? " by you on the console" : " by you in our DM";
}

/** `Running`, `Stopped since …`, `Limited start: …`, `Adapter disconnected` (journey b). */
export function stateLine(st: DaemonStatus, now: Date): string {
  if (st.stopped) {
    const since = st.stoppedAt ? ` since ${when(st.stoppedAt, now)}` : "";
    return `Stopped${since}${stoppedByWords(st.stoppedBy)} (fushi start to start)`;
  }
  if (st.limited) {
    const missing = st.adapters.flatMap((a) => a.missingSecrets);
    return `Limited start: missing ${missing.join(", ")}. Run: fushi secret set ${missing[0] ?? "<NAME>"}`;
  }
  if (st.state === "adapter_disconnected") return "Running, but a chat adapter isn't connected";
  return "Running";
}

export function adapterLine(a: DaemonStatus["adapters"][number]): string {
  if (a.connected) return `${a.name}: connected`;
  if (a.missingSecrets.length > 0) return `${a.name}: waiting for ${a.missingSecrets.join(", ")}`;
  return `${a.name}: not connected${a.error ? ` (${a.error})` : ""}`;
}

/** The first `n` characters on one line, `…` when cut. */
export function excerpt(text: string, n: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}
