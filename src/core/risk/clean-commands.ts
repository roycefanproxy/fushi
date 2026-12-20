// A repo's clean commands (owner decision 2026-12-20, "own build/test output stays clean"; coding walkthrough
// §2.12, safeguards §4): repos.yaml `cleanCommands`, patterns the owner writes for the repo's own build and
// test commands. A coding session's Bash call that is exactly one of them, run in its own worktree, doesn't
// mark the session: what it prints is the repo's own code and its dependencies at work, which the session
// reads directly anyway (./trust.ts runs the match before anything else, for a coding session only).
//
// The match is on the command string as the session wrote it, never on a shell parse:
//   - a pattern is a literal command (`pnpm typecheck`), or a literal prefix and ` *` (`go test *`): the
//     prefix, then any further arguments, each a plain word, separated by single spaces;
//   - a plain word holds only ASCII letters, digits and `_ . , : = @ % + / -`: no shell syntax anywhere (no
//     `;`, `&`, `|`, quote, `$`, backtick, redirect, wildcard, brace, `~`, `#`, `!`, `\` or line break), so the
//     call is one simple command that runs what its first word names with exactly these words;
//   - an argument names nothing outside the worktree (no absolute path, `..` or URL), no remote package or
//     host (`name@version`, `user@host`), no variable (`NAME=value`: leading, or a build tool's), and no option
//     that names another program to run (`-exec`, `-toolexec`, `-vettool`); a tool's subcommands that fetch,
//     install or run whatever they are given are refused wherever they appear.
// A pattern is refused when it loads (`cleanCommandProblem`) when it would run whatever it is given or reach
// the network by itself: see `refusal`. Pure.

/** The most clean commands a repo declares. */
export const CLEAN_COMMANDS_MAX = 20;
/** The longest pattern. */
export const CLEAN_COMMAND_MAX_CHARS = 200;
/** A call longer than this is never matched. */
const COMMAND_MAX = 4_000;

/** A plain word: no shell syntax, quoting, expansion or wildcard in any shell FUSHI's sessions run (zsh, bash). */
const PLAIN_WORD = /^[A-Za-z0-9_.,:=@%+/-]+$/;
const PLAIN_CHAR = /[A-Za-z0-9_.,:=@%+/-]/;
const PLAIN_HINT = " (a word holds only letters, digits and `_ . , : = @ % + / -`)";
/** `NAME=value`: a variable for the shell (leading) or for a build tool (`make V=1`). */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** A word naming what a tool would fetch by its scheme (`npm:cowsay`, `jsr:@x/y`, `github:x/y`). */
const FETCH_SCHEME = /^(npm|jsr|github|gitlab|bitbucket|git|data|file|http|https|ssh|ftp)(\+[a-z]+)?:/i;
/** Options that name another program for the tool to run. */
const EXEC_OPTION = /^--?(exec|toolexec|vettool)(=|$)/;

/** Variables a pattern's own leading `NAME=value` may not set: they change what runs, or where it reads. */
const REFUSED_VARIABLES =
  /^(PATH|HOME|IFS|ENV|BASH_ENV|ZDOTDIR|SHELLOPTS|BASHOPTS|PS4|PROMPT_COMMAND|CDPATH|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*|GIT_[A-Z0-9_]*)$/;

/** Why a pattern is refused, by what its program is. */
const RUNS_ANYTHING = "a shell or a command runner runs whatever it is given";
const NETWORK = "it reaches the network or another machine";
const FETCHES = "it fetches a package and runs it";
const INSTALLS = "an installer fetches from the network";
const JUDGED = "FUSHI already judges it by its own rules for known-local commands (where it reads)";
const READS = "it prints files' contents: FUSHI judges such a read by where it looks";

/** Programs refused whatever follows them, and why. */
const REFUSED_PROGRAMS: ReadonlyMap<string, string> = new Map([
  // Shells and command runners: they run whatever their arguments say.
  ...[
    "sh",
    "bash",
    "zsh",
    "dash",
    "ksh",
    "mksh",
    "fish",
    "csh",
    "tcsh",
    "pwsh",
    "busybox",
    "env",
    "eval",
    "exec",
    "command",
    "builtin",
    "source",
    ".",
    "xargs",
    "nohup",
    "nice",
    "timeout",
    "gtimeout",
    "time",
    "sudo",
    "doas",
    "su",
    "watch",
    "script",
    "parallel",
    "stdbuf",
    "unbuffer",
    "caffeinate",
    "arch",
    "chroot",
    "open",
    "osascript",
  ].map((p): [string, string] => [p, RUNS_ANYTHING]),
  // Network and remote tools.
  ...[
    "curl",
    "wget",
    "nc",
    "ncat",
    "netcat",
    "socat",
    "telnet",
    "ssh",
    "scp",
    "sftp",
    "rsync",
    "ftp",
    "http",
    "https",
    "xh",
    "lynx",
    "w3m",
    "aria2c",
    "gh",
    "glab",
    "hub",
    "aws",
    "gcloud",
    "az",
    "kubectl",
    "docker",
    "podman",
    "nerdctl",
  ].map((p): [string, string] => [p, NETWORK]),
  // Package runners and system installers.
  ...["npx", "pnpx", "bunx", "uvx", "pipx"].map((p): [string, string] => [p, FETCHES]),
  ...["brew", "apt", "apt-get", "port", "nix", "nix-env", "conda", "mamba"].map((p): [string, string] => [
    p,
    INSTALLS,
  ]),
  // Known-local commands (./trust.ts `KNOWN`, and `set`): already clean where they read trusted places.
  ...[
    "echo",
    "printf",
    "pwd",
    "true",
    "false",
    "date",
    "whoami",
    "uname",
    "basename",
    "dirname",
    "sleep",
    "cd",
    "set",
    "touch",
    "mkdir",
    "rmdir",
    "rm",
    "chmod",
    "tee",
    "cp",
    "mv",
    "ln",
    "ls",
    "tree",
    "stat",
    "du",
    "wc",
    "realpath",
    "readlink",
    "find",
    "fd",
    "cat",
    "head",
    "tail",
    "nl",
    "sort",
    "uniq",
    "cut",
    "tr",
    "diff",
    "cmp",
    "grep",
    "egrep",
    "fgrep",
    "rg",
  ].map((p): [string, string] => [p, JUDGED]),
  // Content readers and stream editors: a file's contents, printed.
  ...[
    "less",
    "more",
    "strings",
    "xxd",
    "od",
    "hexdump",
    "jq",
    "yq",
    "awk",
    "gawk",
    "mawk",
    "nawk",
    "sed",
    "gsed",
    "file",
    "base64",
    "zcat",
    "gzcat",
    "bzcat",
    "xzcat",
    "tar",
    "unzip",
  ].map((p): [string, string] => [p, READS]),
]);

/** Interpreters: refused with no script (`node *`, `python3 -c …`). */
const INTERPRETER = /^(node|nodejs|python[0-9.]*|ruby|perl|php|lua|luajit|Rscript|tclsh|deno|bun)$/;
/** Options that make an interpreter run the code it is given, or read it from its input. */
const EVAL_OPTIONS = new Set(["-c", "-e", "-E", "--eval", "-p", "--print", "-", "-i", "--interactive"]);
/** Python modules `-m` may not name: they fetch, serve or open the network. */
const NETWORK_MODULES = new Set([
  "pip",
  "pip3",
  "ensurepip",
  "http.server",
  "webbrowser",
  "pydoc",
  "urllib.request",
  "ftplib",
  "smtplib",
  "telnetlib",
]);

/**
 * Subcommands that fetch, install, publish or run whatever they are given, by tool: refused in a pattern's
 * own words, and in a call's arguments wherever they appear (an option before the subcommand can leave it to
 * the arguments: `pnpm --filter app *`). Such a tool's subcommand must be in the pattern, never left to `*`.
 */
const REFUSED_SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  go: ["get", "install", "download", "tidy"],
  npm: [
    "install",
    "i",
    "ci",
    "add",
    "update",
    "up",
    "upgrade",
    "exec",
    "x",
    "dlx",
    "create",
    "init",
    "publish",
    "login",
    "link",
    "rebuild",
  ],
  pnpm: [
    "install",
    "i",
    "add",
    "update",
    "up",
    "upgrade",
    "exec",
    "dlx",
    "create",
    "init",
    "publish",
    "login",
    "link",
    "rebuild",
    "fetch",
    "env",
    "setup",
    "self-update",
  ],
  yarn: [
    "install",
    "add",
    "up",
    "upgrade",
    "upgrade-interactive",
    "dlx",
    "exec",
    "create",
    "init",
    "publish",
    "login",
    "link",
    "rebuild",
    "set",
    "plugin",
  ],
  bun: ["install", "i", "add", "update", "upgrade", "x", "create", "init", "publish", "link", "pm"],
  deno: ["install", "upgrade", "add", "eval", "repl", "jupyter"],
  cargo: ["install", "fetch", "update", "add", "search", "publish", "login", "vendor"],
  pip: ["install", "download", "wheel", "index", "search"],
  pip3: ["install", "download", "wheel", "index", "search"],
  uv: ["pip", "add", "sync", "lock", "tool", "python", "self"],
  poetry: ["add", "install", "update", "lock", "self", "publish"],
  pipenv: ["install", "update", "lock", "sync"],
  bundle: ["install", "update", "add"],
  gem: ["install", "update", "fetch", "push"],
  git: [
    "fetch",
    "pull",
    "clone",
    "push",
    "ls-remote",
    "remote",
    "submodule",
    "archive",
    "fetch-pack",
    "send-pack",
    "request-pull",
    "config",
    "credential",
    "bisect",
    "rebase",
    "filter-branch",
    "daemon",
    "instaweb",
    "send-email",
    "imap-send",
    "svn",
    "p4",
    "maintenance",
    "lfs",
    "difftool",
    "mergetool",
    "web--browse",
    "help",
    "shell",
    "upload-pack",
    "receive-pack",
    "http-fetch",
    "http-push",
    "cvsimport",
    "cvsexportcommit",
  ],
};
/** git's own reads (./trust.ts `GIT_READS`): known-local already. */
const GIT_READS = new Set([
  "log",
  "show",
  "diff",
  "status",
  "branch",
  "rev-parse",
  "ls-files",
  "blame",
  "describe",
  "shortlog",
]);
/** Subcommands that run any program: refused with `*` right after them (`uv run *`, `bundle exec *`). */
const RUNNER_SUBCOMMANDS = new Set(["run", "exec", "x"]);
/** Tools whose `run` or `exec` runs any program on the PATH, not only the project's own scripts and files. */
const RUNS_PROGRAMS = new Set(["uv", "poetry", "pipenv", "bundle"]);

/** A pattern, parsed: its literal words and whether further arguments follow (` *`). */
export interface CleanPattern {
  text: string;
  words: readonly string[];
  more: boolean;
  /** The program's name (the first word after any `NAME=value`, its last path part). */
  program: string;
}

/** Why a word isn't a plain word that stays in the worktree, or undefined. */
function wordProblem(w: string): string | undefined {
  if (!PLAIN_WORD.test(w)) return "shell syntax, a quote, a wildcard or `~`";
  if (/(^|=)=/.test(w)) return "a word starting with `=` (the shell expands it)";
  if (/(^|[=:,@])\//.test(w)) return "an absolute path or a URL (only paths in the worktree)";
  if (w.split(/[/=:,@]/).includes("..")) return "a `..` path (only paths in the worktree)";
  if (/[^=]@/.test(w)) return "a `name@version` or `user@host` word (it names something to fetch)";
  if (FETCH_SCHEME.test(w)) return "a `npm:`, `jsr:` or other fetch scheme (it names something to fetch)";
  if (EXEC_OPTION.test(w)) return "an option that names another program to run";
  return undefined;
}

/** A pattern parsed, or why it is refused. */
export function parseCleanCommand(
  p: unknown,
): { ok: true; pattern: CleanPattern } | { ok: false; why: string } {
  const no = (why: string) => ({ ok: false as const, why });
  if (typeof p !== "string" || p === "") return no("a command, as text");
  if (p.length > CLEAN_COMMAND_MAX_CHARS) return no(`at most ${CLEAN_COMMAND_MAX_CHARS} characters`);
  const all = p.split(" ");
  if (all.some((w) => w === "")) return no("words separated by single spaces, nothing before or after");
  const more = all.at(-1) === "*";
  const words = more ? all.slice(0, -1) : all;
  if (words.length === 0) return no("a command before ` *`");
  for (const w of words) {
    if (w === "*") return no("`*` only as the last word, for further arguments");
    const why = wordProblem(w);
    if (why) return no(`\`${w}\`: ${why}${PLAIN_WORD.test(w) ? "" : PLAIN_HINT}`);
  }
  let i = 0;
  for (; i < words.length && ASSIGNMENT.test(words[i] as string); i++) {
    const name = (words[i] as string).split("=", 1)[0] as string;
    if (REFUSED_VARIABLES.test(name)) return no(`it sets ${name}, which changes what runs or where it reads`);
  }
  const head = words[i];
  if (head === undefined) return no("a command after its `NAME=value` words");
  const program = head.split("/").pop() ?? head;
  const pattern: CleanPattern = { text: p, words, more, program };
  const why = refusal(pattern, words.slice(i + 1));
  return why ? no(`\`${program}\`: ${why}`) : { ok: true, pattern };
}

/**
 * Why a pattern is refused for what it runs, or undefined: `rest` is its literal words after the program.
 * Refused: a shell or command runner, a network or remote tool, a package runner or installer, a known-local
 * command or content reader (FUSHI judges those by where they read), an interpreter with no script, a tool's
 * subcommand that fetches, installs or runs anything (or one left to `*`), and git's options before its
 * subcommand.
 */
function refusal(p: CleanPattern, rest: readonly string[]): string | undefined {
  const named = REFUSED_PROGRAMS.get(p.program);
  if (named) return named;
  if (INTERPRETER.test(p.program)) {
    const first = rest[0];
    if (first === undefined) return "an interpreter with no script runs code it is given: name the script";
    if (EVAL_OPTIONS.has(first)) return `\`${first}\` runs the code it is given`;
    const m = rest.indexOf("-m");
    if (m >= 0) {
      const mod = rest[m + 1];
      if (mod === undefined) return "`-m` with no module runs any module: name it (`-m pytest`)";
      if (NETWORK_MODULES.has(mod)) return `\`-m ${mod}\` fetches, serves or opens the network`;
    }
  }
  const subs = REFUSED_SUBCOMMANDS[p.program];
  if (subs) {
    const bad = rest.find((w) => subs.includes(w));
    if (bad) return `\`${bad}\` fetches, installs, publishes or runs whatever it is given`;
    if (!rest.some((w) => !w.startsWith("-")))
      return "name its subcommand in the pattern (`go test *`, not `go *`)";
  }
  if (p.program === "git") {
    if (rest[0]?.startsWith("-"))
      return "git's options before its subcommand change its config or where it runs";
    if (rest[0] !== undefined && GIT_READS.has(rest[0])) return JUDGED;
  }
  // `uv run *`, `bundle exec *`: the runner's subcommand with `*` right after it runs any program.
  const last = rest.at(-1);
  if (p.more && last !== undefined && RUNNER_SUBCOMMANDS.has(last) && RUNS_PROGRAMS.has(p.program))
    return `\`${last}\` followed by \`*\` runs any program: name it (\`${p.program} ${last} pytest *\`)`;
  return undefined;
}

/** Why a repos.yaml `cleanCommands` pattern is refused, or undefined (the schema's check). */
export function cleanCommandProblem(p: unknown): string | undefined {
  const r = parseCleanCommand(p);
  return r.ok ? undefined : r.why;
}

/** Why a call's further arguments don't fit the pattern's ` *`, or undefined. */
function argumentsProblem(p: CleanPattern, args: readonly string[]): string | undefined {
  if (args.some((a) => a === "")) return "has extra spaces";
  const subs = REFUSED_SUBCOMMANDS[p.program];
  for (const a of args) {
    if (ASSIGNMENT.test(a)) return "has a `NAME=value` argument";
    const why = wordProblem(a);
    if (why) return `has an argument with ${why}`;
    if (subs?.includes(a)) return `has \`${a}\`, which fetches, installs or runs something else`;
  }
  return undefined;
}

/** A call matched: the pattern it is; or not, with why when it looked like one but broke a rule. */
export type CleanMatch = { clean: true; pattern: string } | { clean: false; why?: string };

/** Whether `command` is exactly one of `patterns` (each checked again here, so a bad one never matches). */
export function cleanCommandMatch(command: string, patterns: readonly string[]): CleanMatch {
  if (command.length > COMMAND_MAX) return { clean: false };
  let why: string | undefined;
  for (const text of patterns) {
    const parsed = parseCleanCommand(text);
    if (!parsed.ok) continue;
    const p = parsed.pattern;
    const literal = p.words.join(" ");
    if (command === literal) return { clean: true, pattern: text };
    if (!command.startsWith(literal)) continue;
    const after = command.slice(literal.length);
    if (p.more && after.startsWith(" ")) {
      const bad = argumentsProblem(p, after.slice(1).split(" "));
      if (bad === undefined) return { clean: true, pattern: text };
      why ??= `output of \`${text}\`, run as a call that ${bad}`;
    } else if (!PLAIN_CHAR.test(after[0] ?? "")) {
      why ??= `output of \`${text}\`, run with shell syntax or words it doesn't take`;
    }
  }
  return why === undefined ? { clean: false } : { clean: false, why };
}

/** The Bash tool's input fields a clean call may carry: its command and how it runs, nothing that moves it. */
const BASH_FIELDS = new Set([
  "command",
  "description",
  "timeout",
  "run_in_background",
  "dangerouslyDisableSandbox",
]);

/**
 * Whether a Bash call is one of a repo's clean commands, by its input as the session wrote it: only the
 * command and the Bash tool's own fields (a field this doesn't know, such as a working folder, doesn't
 * match), never asking to run outside the sandbox. The caller checks where it runs (its worktree).
 */
export function cleanBashCall(input: unknown, patterns: readonly string[]): CleanMatch {
  if (patterns.length === 0 || typeof input !== "object" || input === null || Array.isArray(input))
    return { clean: false };
  const rec = input as Record<string, unknown>;
  const command = rec.command;
  if (typeof command !== "string") return { clean: false };
  const m = cleanCommandMatch(command, patterns);
  if (!m.clean) return m;
  if (Object.keys(rec).some((k) => !BASH_FIELDS.has(k)))
    return { clean: false, why: `output of \`${m.pattern}\`, run with a Bash field other than its command` };
  if (rec.dangerouslyDisableSandbox === true)
    return { clean: false, why: `output of \`${m.pattern}\`, asked to run outside the sandbox` };
  return m;
}
