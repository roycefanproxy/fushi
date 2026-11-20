// Host-block detection (T7): which hosts a session's sandboxed Bash command was refused. The signal is
// Claude Code's own: when the sandbox denies a connection it appends a `<sandbox_violations>` block to the
// Bash tool's result (stdout on success, the error text on failure), one line per denial:
//
//   deny network-outbound <host>:<port> (<reason>)      a connection through the sandbox's proxy
//   deny http-request <METHOD> <url or host:port> (<reason>)
//
// (read from the sandbox runtime bundled with the Agent SDK's Claude Code, 2.1.x). Only the last block that
// starts a line is read, as Claude Code itself does; a program can still print a block of its own, so a
// host read here is only ever offered to the owner (a card), never allowed by itself. No stderr guessing.
import { isConnectableHost, normaliseHost } from "./hosts.ts";

const OPEN = "<sandbox_violations>";
const CLOSE = "</sandbox_violations>";
const OUTBOUND = /^deny network-outbound (\S+):(\d+)(?:\s|$)/;
const HTTP = /^deny http-request \S+ (\S+)/;
const LOCAL = new Set(["localhost", "127.0.0.1", "::1"]);

/** The violation block's lines, or [] when the text has none. */
export function violationLines(text: string): string[] {
  let i = text.lastIndexOf(OPEN);
  while (i > 0 && text[i - 1] !== "\n") i = text.lastIndexOf(OPEN, i - 1);
  if (i < 0) return [];
  const body = text.slice(i + OPEN.length);
  const end = body.indexOf(CLOSE);
  return (end < 0 ? body : body.slice(0, end))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
}

/** Hosts the sandbox refused, in order, each once; local addresses and unreadable names left out. */
export function blockedHosts(text: string): string[] {
  const out: string[] = [];
  for (const line of violationLines(text)) {
    let host: string | undefined;
    const o = OUTBOUND.exec(line);
    if (o?.[1]) host = o[1];
    else {
      const h = HTTP.exec(line)?.[1];
      if (h) host = hostOfTarget(h);
    }
    if (host === undefined) continue;
    const n = normaliseHost(host);
    if (LOCAL.has(n) || !isConnectableHost(n) || out.includes(n)) continue;
    out.push(n);
  }
  return out;
}

function hostOfTarget(target: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    try {
      return new URL(target).hostname;
    } catch {
      return undefined;
    }
  }
  return /^(\[[^\]]+\]|[^:/]+)/.exec(target)?.[1];
}

/** The text of a Bash tool's result or error, where Claude Code puts the block. */
export function bashResultText(response: unknown): string {
  if (typeof response === "string") return response;
  if (typeof response !== "object" || response === null) return "";
  const r = response as Record<string, unknown>;
  return [r.stdout, r.stderr].filter((s): s is string => typeof s === "string").join("\n");
}
