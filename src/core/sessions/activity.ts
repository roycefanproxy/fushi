// What the progress card may say about a tool call (T9 progress card; owner decision 2026-11-12, "sanitised
// steps"). One pure function, `describeToolCall`, names a call for both the live activity line and the
// collapsed Steps list, in every chat (the owner's DM included): the tool, and for a shell command its
// programs and their subcommands (`git log | rg`), never an argument, a flag's value, a path, a URL, a hash,
// an ID or a quoted string. Nothing else from a call's input reaches a card; the raw input stays in the
// session's own records (the console transcript, the audit log), never on a card.
import type { ProgressTally } from "../adapter/stream.ts";

/** What a card shows for one tool call, and how it counts in the done line (none: it doesn't count). */
export interface ToolCallLabel {
  label: string;
  tally?: ProgressTally;
}

/** The reply tool's name: its call is the answer itself, never a step. */
export const REPLY_TOOL = "mcp__fushi__reply";

/**
 * FUSHI's own bookkeeping tools: they never count as work for a progress card (no step, no activity, no
 * threshold), though they stay in the transcript, with their step label, and in the audit log.
 */
export const BOOKKEEPING_TOOLS: ReadonlySet<string> = new Set([
  "mcp__fushi__session_note",
  "mcp__fushi__remember",
  "mcp__fushi__recall",
  "mcp__fushi__forget",
  "mcp__fushi__undo",
  "mcp__fushi__tidy",
  "mcp__fushi__sticker_update",
  "mcp__fushi__misrouted",
  "mcp__fushi__topic_read",
  "mcp__fushi__topic_add",
  "mcp__fushi__suggest_topic",
  "mcp__fushi__suggest_topic_link",
  "mcp__fushi__job_draft",
  "mcp__fushi__follow_up",
  "mcp__fushi__follow_up_cancel",
  "mcp__fushi__job_result",
  "TodoWrite",
  "ToolSearch",
]);

/** Whether a tool call is bookkeeping (BOOKKEEPING_TOOLS), not work a progress card counts. */
export function isBookkeeping(tool: string): boolean {
  return BOOKKEEPING_TOOLS.has(tool);
}

/** A shell command shows at most this many programs, then `…`. */
export const SHELL_PROGRAMS_MAX = 4;
/** A label is never longer than this. */
export const LABEL_MAX = 80;

const TALLY = {
  read: { verb: "read", one: "file", many: "files" },
  edit: { verb: "edited", one: "file", many: "files" },
  search: { verb: "ran", one: "search", many: "searches" },
  command: { verb: "ran", one: "command", many: "commands" },
  page: { verb: "read", one: "web page", many: "web pages" },
  research: { verb: "asked", one: "research question", many: "research questions" },
  helper: { verb: "asked", one: "helper", many: "helpers" },
  other: { verb: "used", one: "other tool", many: "other tools" },
} as const satisfies Record<string, ProgressTally>;

/** Built-in tools with a fixed label; anything from their input is left out. */
const FIXED: Record<string, ToolCallLabel> = {
  Read: { label: "Read file", tally: TALLY.read },
  Write: { label: "Write file", tally: TALLY.edit },
  Edit: { label: "Edit file", tally: TALLY.edit },
  MultiEdit: { label: "Edit file", tally: TALLY.edit },
  NotebookEdit: { label: "Edit notebook", tally: TALLY.edit },
  NotebookRead: { label: "Read notebook", tally: TALLY.read },
  Grep: { label: "Grep", tally: TALLY.search },
  Glob: { label: "Glob", tally: TALLY.search },
  WebSearch: { label: "Web search", tally: TALLY.search },
  WebFetch: { label: "Web fetch", tally: TALLY.page },
  // Safeguards §5: the quarantined researcher (never the question: it's someone's words).
  mcp__fushi__research: { label: "Research", tally: TALLY.research },
  TodoWrite: { label: "TodoWrite" },
  ToolSearch: { label: "ToolSearch" },
};

/**
 * The card's name for one tool call; `undefined` for the reply tool (the answer is the message itself).
 * Pure and total: any input, however malformed, gives a label made only of the tool's name and, for a
 * shell command, program and subcommand words.
 */
export function describeToolCall(tool: string, input: unknown): ToolCallLabel | undefined {
  if (tool === REPLY_TOOL) return undefined;
  const fixed = FIXED[tool];
  if (fixed) return { ...fixed };
  const o = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  switch (tool) {
    case "Bash":
      return { label: sanitizeShell(typeof o.command === "string" ? o.command : ""), tally: TALLY.command };
    case "Agent":
    case "Task": {
      const type = o.subagent_type;
      return {
        label: typeof type === "string" && SUBAGENT_TYPE.test(type) ? `Subagent: ${type}` : "Subagent",
        tally: TALLY.helper,
      };
    }
  }
  return { label: toolName(tool), tally: TALLY.other };
}

/** `code_search` for FUSHI's own and manifest tools, `server/tool` for another MCP server's, else the name. */
function toolName(tool: string): string {
  const parts = tool.split("__");
  const name =
    parts[0] === "mcp" && parts.length >= 3
      ? parts[1] === "fushi"
        ? parts.slice(2).join("__")
        : `${parts[1]}/${parts.slice(2).join("__")}`
      : tool;
  return TOOL_NAME.test(name) ? name : "tool";
}

const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_./:-]{0,59}$/;
const SUBAGENT_TYPE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

// ─── shell commands ─────────────────────────────────────────────────────────────────────────────────

/**
 * A shell command as its programs and subcommands: `git log | rg`, `cd && pnpm test`, `bash -c`. Each
 * simple command shows its program (env-var prefixes and wrappers like `env`, `nohup`, `timeout` dropped;
 * `sudo` kept as a prefix) and, for a known multi-word tool, the first token after it when that is a
 * plain lowercase word; anything else — arguments, flags, paths, quoted strings, substitutions, heredoc
 * bodies, redirections — is left out. Unparseable input gives `Bash`.
 */
export function sanitizeShell(command: string): string {
  const parts: string[] = [];
  let more = false;
  let joiner = "";
  for (const seg of segments(lex(command))) {
    const name = simpleCommand(seg.words);
    if (name === undefined) continue;
    if (parts.length >= SHELL_PROGRAMS_MAX) {
      more = true;
      break;
    }
    parts.push(parts.length === 0 ? name : `${joiner}${name}`);
    joiner = "";
    if (seg.after) joiner = seg.after === "|" ? " | " : seg.after === ";" ? "; " : ` ${seg.after} `;
  }
  if (parts.length === 0) return "Bash";
  let label = parts.join("");
  if (more) label += " …";
  return label.length > LABEL_MAX ? `${label.slice(0, LABEL_MAX - 1)}…` : label;
}

type Tok = { kind: "word"; text: string; quoted: boolean } | { kind: "op"; op: string };

const OP_CHARS = new Set(["|", "&", ";", "(", ")", "<", ">"]);

/** A small POSIX-ish lexer: quotes, escapes, substitutions (opaque), comments, operators, heredoc bodies. */
function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let word = "";
  let inWord = false;
  let quoted = false;
  let heredocs: Array<{ delim: string }> = [];
  const flush = () => {
    if (inWord) out.push({ kind: "word", text: word, quoted });
    word = "";
    inWord = false;
    quoted = false;
  };
  const balanced = (from: number): number => {
    // from points at "("; returns the index of its matching ")" (or the end).
    let depth = 0;
    for (let j = from; j < src.length; j++) {
      const ch = src[j];
      if (ch === "\\") j++;
      else if (ch === "'") {
        const k = src.indexOf("'", j + 1);
        j = k < 0 ? src.length : k;
      } else if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) return j;
    }
    return src.length;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i] as string;
    if (c === "\\") {
      if (src[i + 1] === "\n") {
        i += 2;
        continue;
      }
      word += src[i + 1] ?? "";
      inWord = true;
      quoted = true;
      i += 2;
      continue;
    }
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      const end = j < 0 ? src.length : j;
      word += src.slice(i + 1, end);
      inWord = true;
      quoted = true;
      i = end + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      word += src.slice(i + 1, j);
      inWord = true;
      quoted = true;
      i = j + 1;
      continue;
    }
    if ((c === "$" || c === "<" || c === ">") && src[i + 1] === "(") {
      // $( … ), <( … ), >( … ): opaque, part of the word.
      const j = balanced(i + 1);
      word += src.slice(i, j + 1);
      inWord = true;
      quoted = true;
      i = j + 1;
      continue;
    }
    if (c === "$" && src[i + 1] === "{") {
      const j = src.indexOf("}", i + 2);
      const end = j < 0 ? src.length : j;
      word += src.slice(i, end + 1);
      inWord = true;
      quoted = true;
      i = end + 1;
      continue;
    }
    if (c === "`") {
      const j = src.indexOf("`", i + 1);
      const end = j < 0 ? src.length : j;
      word += src.slice(i, end + 1);
      inWord = true;
      quoted = true;
      i = end + 1;
      continue;
    }
    if (c === "#" && !inWord) {
      const j = src.indexOf("\n", i);
      i = j < 0 ? src.length : j;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      flush();
      i++;
      continue;
    }
    if (c === "\n") {
      flush();
      out.push({ kind: "op", op: ";" });
      i++;
      if (heredocs.length > 0) {
        i = skipHeredocBodies(src, i, heredocs);
        heredocs = [];
      }
      continue;
    }
    if (c === "<" || c === ">" || (c === "&" && src[i + 1] === ">")) {
      // A redirection; a leading fd number (`2>`) is part of it, not a word.
      if (inWord && !quoted && /^\d+$/.test(word)) {
        word = "";
        inWord = false;
      }
      flush();
      if (src.startsWith("<<<", i)) {
        out.push({ kind: "op", op: "redir" });
        i += 3;
        continue;
      }
      if (src.startsWith("<<", i)) {
        i += src.startsWith("<<-", i) ? 3 : 2;
        while (src[i] === " " || src[i] === "\t") i++;
        let delim = "";
        while (i < src.length && !/[\s;&|()<>]/.test(src[i] as string)) {
          const ch = src[i] as string;
          if (ch !== "'" && ch !== '"' && ch !== "\\") delim += ch;
          i++;
        }
        if (delim !== "") heredocs.push({ delim });
        out.push({ kind: "op", op: "heredoc" });
        continue;
      }
      let j = i + 1;
      while (j < src.length && (src[j] === ">" || src[j] === "&" || src[j] === "|") && j - i < 3) j++;
      out.push({ kind: "op", op: "redir" });
      i = j;
      continue;
    }
    if (OP_CHARS.has(c)) {
      flush();
      const two = src.slice(i, i + 2);
      const op = ["&&", "||", "|&", ";;"].includes(two) ? two : c;
      out.push({ kind: "op", op });
      i += op.length;
      continue;
    }
    word += c;
    inWord = true;
    i++;
  }
  flush();
  return out;
}

/** Skips heredoc bodies starting at `from` (just after a newline); returns where the command resumes. */
function skipHeredocBodies(src: string, from: number, docs: Array<{ delim: string }>): number {
  let i = from;
  for (const { delim } of docs) {
    while (i < src.length) {
      const j = src.indexOf("\n", i);
      const line = src.slice(i, j < 0 ? src.length : j);
      i = j < 0 ? src.length : j + 1;
      if (line.trim() === delim) break;
    }
  }
  return i;
}

/** Simple commands, each with the operator that follows it (`|`, `&&`, `||`, `;`, `&`). */
function segments(toks: Tok[]): Array<{ words: Array<{ text: string; quoted: boolean }>; after?: string }> {
  const out: Array<{ words: Array<{ text: string; quoted: boolean }>; after?: string }> = [];
  let words: Array<{ text: string; quoted: boolean }> = [];
  let skipNext = false;
  for (const t of toks) {
    if (t.kind === "word") {
      if (skipNext) skipNext = false;
      else words.push({ text: t.text, quoted: t.quoted });
      continue;
    }
    if (t.op === "redir") {
      skipNext = true;
      continue;
    }
    if (t.op === "heredoc") continue;
    skipNext = false;
    const after = t.op === "|&" ? "|" : t.op === ";;" || t.op === "(" || t.op === ")" ? ";" : t.op;
    if (words.length > 0) out.push({ words, after });
    else if (out.length > 0 && (after === "|" || after === "&&" || after === "||")) {
      const last = out.at(-1);
      if (last) last.after = after;
    }
    words = [];
  }
  if (words.length > 0) out.push({ words });
  return out;
}

/** Shell words that start or end a compound command; they are skipped, not shown. */
const KEYWORDS = new Set([
  "!",
  "{",
  "}",
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "esac",
]);
/** A segment that starts with one of these is a loop or case header: nothing in it is a program. */
const HEADERS = new Set(["for", "case", "select", "function", "in"]);
/** Programs that run another program; dropped, with their own flags. Values: flags that take one. */
const WRAPPERS: Record<string, { values: Set<string>; positional?: number }> = {
  env: { values: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]) },
  nohup: { values: new Set() },
  exec: { values: new Set(["-a"]) },
  command: { values: new Set() },
  builtin: { values: new Set() },
  time: { values: new Set(["-o", "-f"]) },
  nice: { values: new Set(["-n", "--adjustment"]) },
  timeout: { values: new Set(["-s", "--signal", "-k", "--kill-after"]), positional: 1 },
  caffeinate: { values: new Set(["-t", "-w"]) },
  stdbuf: { values: new Set(["-i", "-o", "-e"]) },
};
const SUDO_VALUES = new Set([
  "-u",
  "-g",
  "-C",
  "-h",
  "-p",
  "-r",
  "-t",
  "-U",
  "-D",
  "-R",
  "-T",
  "--user",
  "--group",
]);

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "fish", "ksh"]);
/** Interpreters and their inline-code flag (`python -c`, `node -e`). */
const INTERPRETERS: Record<string, Set<string>> = {
  python: new Set(["-c"]),
  python3: new Set(["-c"]),
  node: new Set(["-e", "--eval", "-p", "--print"]),
  ruby: new Set(["-e"]),
  perl: new Set(["-e", "-E"]),
};

/**
 * Multi-word tools: the first token after the program is shown when it is a plain word. Global flags
 * listed here are skipped first (`values` with the token after them); any other flag before the
 * subcommand makes the program show alone (its value could be anything).
 */
const SUBCOMMANDS: Record<string, { values?: string[]; flags?: string[] }> = {
  git: {
    values: ["-C", "-c", "--git-dir", "--work-tree", "--namespace"],
    flags: ["--no-pager", "-P", "-p", "--paginate", "--bare", "--no-optional-locks", "--literal-pathspecs"],
  },
  pnpm: {
    values: ["-C", "--dir", "-F", "--filter"],
    flags: ["-r", "--recursive", "-s", "--silent", "-w", "--workspace-root", "--parallel", "--stream"],
  },
  npm: { values: ["--prefix", "-w", "--workspace", "-C"], flags: ["-s", "--silent", "-g", "--global", "-q"] },
  npx: { flags: ["-y", "--yes", "-q", "--quiet"] },
  yarn: { values: ["--cwd"], flags: ["-s", "--silent"] },
  bun: {},
  go: {},
  cargo: {
    values: ["-C", "--config", "-Z"],
    flags: ["-q", "--quiet", "-v", "--verbose", "--offline", "--locked"],
  },
  rustup: {},
  docker: {
    values: ["-H", "--host", "-c", "--context", "--config", "-l", "--log-level"],
    flags: ["-D", "--debug"],
  },
  podman: {},
  kubectl: {
    values: ["-n", "--namespace", "--context", "--cluster", "--kubeconfig", "-s", "--server", "--user"],
  },
  helm: { values: ["-n", "--namespace", "--kube-context"] },
  gh: { values: ["-R", "--repo"] },
  glab: { values: ["-R", "--repo"] },
  brew: {},
  apt: {},
  "apt-get": {},
  pip: {},
  pip3: {},
  uv: {},
  poetry: {},
  terraform: { values: ["-chdir"] },
  systemctl: { flags: ["--user", "-q", "--quiet", "--no-pager"] },
  launchctl: {},
  make: { values: ["-C", "-f", "--file", "--directory"], flags: ["-s", "--silent", "-n", "-k", "-B"] },
  tmux: {},
  mise: {},
  jj: {},
  fushi: {},
  gcloud: { values: ["--project"] },
  aws: { values: ["--profile", "--region"] },
  az: {},
  bazel: {},
  swift: {},
  xcrun: {},
  dotnet: {},
  mvn: {},
  gradle: {},
  deno: {},
};

/** A program's name: no path, no `=`, no quotes, nothing hash-like. */
const PROGRAM = /^[A-Za-z][A-Za-z0-9._+-]{0,39}$/;
/** A subcommand: a plain lowercase word. */
const PLAIN = /^[a-z][a-z0-9-]{0,24}$/;
/** Hex runs (commit hashes, IDs) are never shown, even when they look like a word. */
const HEXISH = /^[0-9a-f]{7,}$/;

function plainWord(w: { text: string; quoted: boolean } | undefined): string | undefined {
  if (!w || w.quoted || !PLAIN.test(w.text) || HEXISH.test(w.text)) return undefined;
  return w.text;
}

/** One simple command's program and subcommand, or `undefined` when nothing in it is a program. */
function simpleCommand(words: Array<{ text: string; quoted: boolean }>): string | undefined {
  let i = 0;
  let sudo = false;
  const isFlag = (k: number) => words[k]?.text.startsWith("-") === true && words[k]?.quoted === false;
  for (;;) {
    const w = words[i];
    if (!w) return undefined;
    if (!w.quoted && HEADERS.has(w.text)) return undefined;
    if (!w.quoted && KEYWORDS.has(w.text)) {
      i++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(w.text)) {
      i++;
      continue;
    }
    if (!w.quoted && w.text === "sudo") {
      sudo = true;
      i++;
      while (isFlag(i)) i += SUDO_VALUES.has(words[i]?.text ?? "") ? 2 : 1;
      continue;
    }
    const wrapper = !w.quoted ? WRAPPERS[w.text] : undefined;
    if (wrapper) {
      i++;
      while (isFlag(i) || (w.text === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]?.text ?? ""))) {
        if (w.text === "nice" && /^-\d+$/.test(words[i]?.text ?? "")) i++;
        else i += wrapper.values.has(words[i]?.text ?? "") ? 2 : 1;
      }
      i += wrapper.positional ?? 0;
      continue;
    }
    break;
  }
  const program = programName(words[i]);
  if (program === undefined) return undefined;
  const rest = words.slice(i + 1);
  const name = sudo ? `sudo ${program}` : program;
  if (SHELLS.has(program)) {
    for (const w of rest) {
      if (w.quoted || !w.text.startsWith("-")) break;
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(w.text)) return `${name} -c`;
    }
    return name;
  }
  const inline = INTERPRETERS[program];
  if (inline) {
    for (let k = 0; k < rest.length; k++) {
      const w = rest[k];
      if (!w || w.quoted) break;
      if (inline.has(w.text)) return `${name} ${w.text}`;
      if (w.text === "-m" && program.startsWith("python")) {
        const mod = plainWord(rest[k + 1]);
        return mod ? `${name} -m ${mod}` : `${name} -m`;
      }
      if (!w.text.startsWith("-")) break;
    }
    return name;
  }
  const sub = SUBCOMMANDS[program];
  if (!sub) return name;
  const values = new Set(sub.values ?? []);
  const flags = new Set(sub.flags ?? []);
  let k = 0;
  while (k < rest.length) {
    const w = rest[k];
    if (!w) break;
    if (w.quoted || !w.text.startsWith("-")) break;
    const flag = w.text.split("=")[0] ?? "";
    if (values.has(flag)) k += w.text.includes("=") ? 1 : 2;
    else if (flags.has(w.text)) k++;
    else return name;
  }
  const word = plainWord(rest[k]);
  return word ? `${name} ${word}` : name;
}

/** Programs shown by name when run by a path (`/usr/bin/git`); any other path is just `script`. */
const KNOWN_PROGRAMS = new Set([
  ...Object.keys(SUBCOMMANDS),
  ...SHELLS,
  ...Object.keys(INTERPRETERS),
  ...["ls", "cat", "rg", "grep", "find", "sed", "awk", "head", "tail", "wc", "sort", "uniq", "jq", "curl"],
  ...["wget", "tsc", "eslint", "biome", "prettier", "vitest", "jest", "env", "echo", "printf", "test"],
]);

function programName(w: { text: string; quoted: boolean } | undefined): string | undefined {
  // A quoted or substituted program (`"$HOME/x"`, `$(which git)`) could be anything: not shown.
  if (!w || w.quoted) return undefined;
  let t = w.text;
  if (t.includes("/")) {
    const base = t.split("/").filter(Boolean).at(-1) ?? "";
    if (!KNOWN_PROGRAMS.has(base)) return t.startsWith("$") ? undefined : "script";
    t = base;
  }
  if (!PROGRAM.test(t) || HEXISH.test(t.toLowerCase())) return undefined;
  return t;
}
