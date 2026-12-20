// A repo's clean commands (owner decision 2026-12-20, "own build/test output stays clean"; coding walkthrough
// §2.12, safeguards §4): repos.yaml `cleanCommands`, patterns the owner writes for the repo's own build and
// test commands. A coding session's Bash call that is exactly one of them, run at its own worktree's root,
// doesn't mark the session: what it prints is the repo's own code (which the session reads directly anyway)
// and its dependencies at work. The owner accepted the rest (./trust.ts runs the match first, for a coding
// session; it also checks the working folder and where the arguments lead on disk).
//
// The match is on the command string as the session wrote it, never on a shell parse:
//   - a pattern is a literal command (`pnpm typecheck`), or a literal prefix and ` *` (`go test *`): the
//     prefix, then any further arguments, each a plain word, separated by single spaces;
//   - a plain word holds only ASCII letters, digits and `_ . , : = @ + / -`: no shell syntax anywhere (no
//     `;`, `&`, `|`, quote, `$`, backtick, redirect, wildcard, brace, `~`, `#`, `!`, `\`, line break, or `%`,
//     a URL's encoding), so the call is one simple command that runs what its first word names with
//     exactly these words;
//   - no word, in any part (after `=`, `,` or `:`, or a short option's letter: `-C/x`), names an absolute
//     path, a `..` segment or a dependency, vendored or `.git` folder; none names something to fetch
//     (`name@version`, `user@host`, a scheme such as `npm:`, `data:` or `https:`), an `@file` some tools
//     read their arguments from, or another program or shell for the tool to run (`-exec`, `-toolexec`,
//     `--script-shell`, `--config.…`); an argument is never a variable (`NAME=value`, `NAME+=value`,
//     `NAME:=value`: a word that holds `=` and isn't an option).
// A pattern is refused when it loads (`cleanCommandProblem`) when it would run whatever it is given or reach
// the network by itself: see `refusal`. Program names are compared in lower case, without a version suffix
// (macOS's file system finds `BASH` and `bash5` as readily as `bash`). Pure.

/** The most clean commands a repo declares. */
export const CLEAN_COMMANDS_MAX = 20;
/** The longest pattern. */
export const CLEAN_COMMAND_MAX_CHARS = 200;
/** A call longer than this is never matched. */
const COMMAND_MAX = 4_000;

/** A plain word: no shell syntax, quoting, expansion, encoding or wildcard in zsh or bash. */
const PLAIN_WORD = /^[A-Za-z0-9_.,:=@+/-]+$/;
const PLAIN_CHAR = /[A-Za-z0-9_.,:=@+/-]/;
const PLAIN_HINT = " (a word holds only letters, digits and `_ . , : = @ + / -`)";
/** `NAME=value`, strictly: what a pattern may start with. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** The variables a pattern's leading `NAME=value` may set: how output looks or what it builds for. */
const SAFE_VARIABLES =
  /^(CI|NODE_ENV|GOOS|GOARCH|CGO_ENABLED|TZ|LANG|LC_[A-Z]+|NO_COLOR|FORCE_COLOR|TERM|COLUMNS|V|VERBOSE|RUST_BACKTRACE|RUST_LOG|PYTHONUNBUFFERED|PYTHONDONTWRITEBYTECODE)$/;
/** Such a variable's value: no path, variable or fetch. */
const SAFE_VALUE = /^[A-Za-z0-9_.,:+-]*$/;
/** Folders that hold someone else's code, or git's own (./trust.ts `VENDORED`, and a Python venv). */
const VENDORED = new Set([
  "node_modules",
  "vendor",
  "third_party",
  "bower_components",
  ".yarn",
  ".git",
  ".venv",
]);
/** A scheme naming what a tool would fetch or run, anywhere in a word (`--import=data:…` is code). */
const FETCH_SCHEME =
  /(^|[^A-Za-z0-9+.-])(npm|jsr|github|gitlab|bitbucket|git|data|blob|file|http|https|ssh|ftp|ws|wss)(\+[a-z]+)?:/i;
/** Options that name another program, shell or config for the tool to run with, alone or in a value. */
const EXEC_OPTION = /(^|=)--?(exec|toolexec|vettool|script-shell|shell|extld|extar)(=|$)|(^|=)--?config\./i;
/** An npm scope, the one `@` word allowed (`@acme/web`, `--filter=@acme/web`). */
const SCOPED = /^@[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** Why a pattern is refused, by what its program is. */
const RUNS_ANYTHING = "a shell or a command runner runs whatever it is given";
const NETWORK = "it reaches the network or another machine";
const FETCHES = "it fetches a package and runs it";
const INSTALLS = "an installer fetches from the network";
const JUDGED = "FUSHI already judges it by its own rules for known-local commands (where it reads)";
const READS = "it prints files' contents: FUSHI judges such a read by where it looks";

const words = (s: string): string[] => s.split(" ");

/** Programs refused whatever follows them, and why (by lower-case name without a version suffix). */
const REFUSED_PROGRAMS: ReadonlyMap<string, string> = new Map([
  // Shells, command runners and zsh's precommand modifiers: they run whatever their arguments say.
  ...words(
    "sh bash zsh dash ksh mksh fish csh tcsh pwsh powershell busybox env eval exec command builtin noglob nocorrect coproc repeat source . xargs nohup nice ionice taskset setsid timeout gtimeout time sudo doas su watch script expect tmux screen parallel stdbuf unbuffer caffeinate arch chroot sandbox-exec launchctl open osascript gdb lldb corepack mise asdf direnv nix-shell cross-env dotenv concurrently npm-run-all run-s run-p nodemon entr",
  ).map((p): [string, string] => [p, RUNS_ANYTHING]),
  // Network and remote tools.
  ...words(
    "curl wget nc ncat netcat socat telnet ssh scp sftp rsync ftp http https xh lynx w3m aria2c gh glab hub aws gcloud az kubectl docker podman nerdctl",
  ).map((p): [string, string] => [p, NETWORK]),
  // Package runners and system installers.
  ...words("npx pnpx bunx uvx pipx").map((p): [string, string] => [p, FETCHES]),
  ...words("brew apt apt-get port nix nix-env conda mamba").map((p): [string, string] => [p, INSTALLS]),
  // Known-local commands (./trust.ts `KNOWN`, and `set`): already clean where they read trusted places.
  ...words(
    "echo printf pwd true false date whoami uname basename dirname sleep cd set touch mkdir rmdir rm chmod tee cp mv ln ls tree stat du wc realpath readlink find fd cat head tail nl sort uniq cut tr diff cmp grep egrep fgrep rg",
  ).map((p): [string, string] => [p, JUDGED]),
  // Content readers and stream editors: a file's contents, printed.
  ...words(
    "less more strings xxd od hexdump jq yq awk gawk mawk nawk sed gsed file base64 zcat gzcat bzcat xzcat tar unzip",
  ).map((p): [string, string] => [p, READS]),
]);

/**
 * Interpreters: allowed only with a script (a first word that isn't an option) or one of their test modes,
 * never with options first (`python3 -u *`), code given inline (`-c`, `-e`) or any module (`-m *`).
 */
const INTERPRETERS = new Set(
  words(
    "node nodejs python pypy ruby perl php lua luajit rscript tclsh java jshell tsx ts-node zx elixir iex julia ghci runghc scala groovy kotlin",
  ),
);
/** An interpreter's test modes, the one option it may start with. */
const INTERPRETER_MODES: Readonly<Record<string, readonly string[]>> = {
  node: ["--test", "--run"],
  nodejs: ["--test", "--run"],
};
/** The Python modules `-m` may run: test and lint runners. */
const PYTHON_MODULES = new Set(
  words(
    "pytest unittest doctest mypy ruff black flake8 pylint isort coverage tox nox pyright compileall py_compile",
  ),
);
/** An interpreter's options that run the code they are given (refused in a call's arguments too). */
const EVAL_OPTION = /^(-e|-E|--eval|-p|--print|-c|-i|--interactive|-)(=.*)?$|^-[eEp][^-]/;

/**
 * Subcommands that fetch, install, publish, open or run whatever they are given, by tool. Such a tool's
 * subcommand must be in the pattern, as its first word after the program or after `--option=value` words
 * (a bare option before it could take the next word as its value, leaving the real subcommand to `*`).
 */
const REFUSED_SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  go: words("get install mod work"),
  npm: words(
    "install i in ins inst insta instal isnt isnta isntal isntall add ci clean-install ic install-clean isntall-clean it install-test cit clean-install-test sit update up upgrade udpate exec x dlx create init innit publish unpublish login logout adduser add-user link ln rebuild rb view v info show search s se find audit outdated pack patch deploy ping config c set get whoami token owner access dist-tag deprecate star stars team hook org profile docs home bugs issues repo explore edit doctor fund",
  ),
  pnpm: words(
    "install i add update up upgrade exec dlx create init publish login logout link ln rebuild rb fetch env setup self-update import dedupe view v info show search s audit outdated pack patch patch-commit deploy config c set get recursive multi m store server",
  ),
  yarn: words(
    "install add up upgrade upgrade-interactive dlx exec create init publish login logout link rebuild set plugin node npm info audit outdated pack patch config workspace workspaces",
  ),
  bun: words("install i add a update upgrade x create c init publish link pm repl eval"),
  deno: words("install uninstall upgrade add remove eval repl jupyter cache vendor compile"),
  cargo: words(
    "install fetch update add search publish login logout owner yank vendor generate-lockfile info",
  ),
  pip: words("install download wheel index search config"),
  uv: words("pip add sync lock tool python self venv init export"),
  poetry: words("add install update lock self publish source init new"),
  pipenv: words("install update lock sync uninstall"),
  bundle: words("install update add"),
  gem: words("install update fetch push"),
  dotnet: words("add restore tool new nuget workload sdk"),
  git: words(
    "fetch pull clone push ls-remote remote submodule archive fetch-pack send-pack request-pull config credential bisect rebase filter-branch daemon instaweb send-email imap-send svn p4 maintenance lfs difftool mergetool web--browse help shell upload-pack receive-pack http-fetch http-push cvsimport cvsexportcommit grep cat-file hook var",
  ),
};
/** git's own reads (./trust.ts `GIT_READS`): known-local already. */
const GIT_READS = new Set(words("log show diff status branch rev-parse ls-files blame describe shortlog"));
/**
 * Subcommands that run another program, by tool: the pattern must name that program after them, and it is
 * judged as a pattern of its own (`uv run pytest *` loads; `uv run *`, `uv run curl *` don't).
 */
const RUNNERS: Readonly<Record<string, string>> = {
  uv: "run",
  poetry: "run",
  pipenv: "run",
  bundle: "exec",
  bun: "run",
  deno: "run",
};
/** Tools that run every goal their arguments name, from plugins they fetch: never with ` *`. */
const GOALS = new Set(["mvn", "mvnw"]);

/** A pattern, parsed: its literal words and whether further arguments follow (` *`). */
export interface CleanPattern {
  text: string;
  words: readonly string[];
  more: boolean;
  /** The program's name, as `refusal` compares it: its last path part, in lower case, with no version. */
  program: string;
}

/** A program's name as the refusals compare it: `/usr/bin/Python3.12` is `python`, `go1.23` is `go`. */
function programName(word: string): string {
  const base = (word.split("/").pop() ?? word).toLowerCase();
  return base.replace(/[0-9][0-9.]*$/, "") || base;
}

/** The parts of a word a tool may read as a path or a value: after `=`, `,` or `:`, and after `-C`. */
function partsOf(w: string): string[] {
  const parts = [w, ...w.split(/[=,:]/)];
  const short = /^-[A-Za-z](.+)$/.exec(w);
  if (short && !w.startsWith("--")) parts.push(short[1] as string);
  return parts;
}

/** Why a word isn't a plain word that stays in the worktree, or undefined. */
function wordProblem(w: string): string | undefined {
  if (!PLAIN_WORD.test(w)) return "shell syntax, a quote, a wildcard or `~`";
  if (/(^|[=:])=/.test(w)) return "a `=` the shell may expand (`=cmd`)";
  for (const part of partsOf(w)) {
    if (part.startsWith("/")) return "an absolute path or a URL (only paths in the worktree)";
    const segments = part.split("/");
    if (segments.includes("..")) return "a `..` path (only paths in the worktree)";
    if (segments.some((s) => VENDORED.has(s.toLowerCase())))
      return "a dependency, vendored or `.git` folder (only the repo's own files)";
    if (part.startsWith("@") && !SCOPED.test(part))
      return "an `@` word (some tools read their arguments from an `@file`)";
  }
  if (/[^=,]@/.test(w)) return "a `name@version` or `user@host` word (it names something to fetch)";
  if (FETCH_SCHEME.test(w))
    return "a scheme such as `npm:`, `data:` or `https:` (it names something to fetch or run)";
  if (EXEC_OPTION.test(w)) return "an option that names another program, shell or config to run with";
  return undefined;
}

/** A pattern parsed, or why it is refused. */
export function parseCleanCommand(
  p: unknown,
): { ok: true; pattern: CleanPattern } | { ok: false; why: string } {
  const no = (why: string) => ({ ok: false as const, why });
  if (typeof p !== "string" || p === "") return no("a command, as text");
  if (p.length > CLEAN_COMMAND_MAX_CHARS) return no(`at most ${CLEAN_COMMAND_MAX_CHARS} characters`);
  const all = words(p);
  if (all.some((w) => w === "")) return no("words separated by single spaces, nothing before or after");
  const more = all.at(-1) === "*";
  const literal = more ? all.slice(0, -1) : all;
  if (literal.length === 0) return no("a command before ` *`");
  for (const w of literal) {
    if (w === "*") return no("`*` only as the last word, for further arguments");
    const why = wordProblem(w);
    if (why) return no(`\`${w}\`: ${why}${PLAIN_WORD.test(w) ? "" : PLAIN_HINT}`);
  }
  // Leading words with `=` are variables for the command (`NAME+=value` too, in zsh and bash): only
  // `NAME=value`, for a variable that changes how output looks or what it builds for.
  let i = 0;
  for (
    ;
    i < literal.length && (literal[i] as string).includes("=") && !(literal[i] as string).startsWith("-");
    i++
  ) {
    const w = literal[i] as string;
    const name = w.split("=", 1)[0] as string;
    if (!ASSIGNMENT.test(w) || !SAFE_VARIABLES.test(name) || !SAFE_VALUE.test(w.slice(name.length + 1)))
      return no(
        `\`${w}\`: a leading \`NAME=value\` sets only CI, NODE_ENV, GOOS, GOARCH, CGO_ENABLED, TZ, LANG, LC_*, NO_COLOR, FORCE_COLOR, TERM, COLUMNS, V, VERBOSE, RUST_BACKTRACE, RUST_LOG or PYTHONUNBUFFERED, to a value with no path`,
      );
  }
  const head = literal[i];
  if (head === undefined) return no("a command after its `NAME=value` words");
  if (head.startsWith("-"))
    return no(`\`${head}\`: a command, not an option (zsh runs \`- cmd\` as \`cmd\`)`);
  const pattern: CleanPattern = { text: p, words: literal, more, program: programName(head) };
  const why = refusal(pattern.program, literal.slice(i + 1), more);
  return why ? no(`\`${head}\`: ${why}`) : { ok: true, pattern };
}

/**
 * Why a pattern is refused for what it runs, or undefined: `program` its name as `programName` gives it,
 * `rest` its literal words after the program, `more` whether ` *` follows. Refused: a shell, command runner,
 * network or remote tool, package runner or installer, a known-local command or content reader (FUSHI judges
 * those by where they read); an interpreter with no script or test mode; a tool's subcommand that fetches,
 * installs, opens or runs anything, or one left to `*`; a runner's program that would be refused itself.
 */
function refusal(program: string, rest: readonly string[], more: boolean): string | undefined {
  const named = REFUSED_PROGRAMS.get(program);
  if (named) return named;
  if (INTERPRETERS.has(program)) return interpreterRefusal(program, rest);
  if (GOALS.has(program) && more)
    return "maven runs every goal its arguments name, from plugins it fetches: write each command whole";
  const subs = REFUSED_SUBCOMMANDS[program];
  if (!subs) return undefined;
  // Options before the subcommand only as `--option=value`, so the first other word is the subcommand.
  let at = 0;
  for (; at < rest.length && (rest[at] as string).startsWith("-"); at++)
    if (program === "git" || !(rest[at] as string).includes("="))
      return program === "git"
        ? "git's options before its subcommand change its config or where it runs"
        : `\`${rest[at]}\` before the subcommand: write it as \`--option=value\`, or after the subcommand`;
  const sub = rest[at]?.toLowerCase();
  if (sub === undefined)
    return `name its subcommand in the pattern (\`${program} test *\`, not \`${program} *\`)`;
  if (subs.includes(sub))
    return `\`${sub}\` fetches, installs, publishes, opens or runs whatever it is given`;
  if (program === "git" && GIT_READS.has(sub)) return JUDGED;
  if (RUNNERS[program] === sub) {
    let t = at + 1;
    for (; t < rest.length && (rest[t] as string).startsWith("-"); t++)
      if (!(rest[t] as string).includes("="))
        return `\`${rest[t]}\` before the program \`${sub}\` runs: write it as \`--option=value\``;
    const target = rest[t];
    if (target === undefined) return `\`${sub}\` runs any program: name it (\`${program} ${sub} pytest *\`)`;
    const why = refusal(programName(target), rest.slice(t + 1), more);
    if (why) return `the program it runs, \`${target}\`: ${why}`;
  }
  return undefined;
}

/** Why an interpreter's pattern is refused: it needs a script, a test mode or a test runner module first. */
function interpreterRefusal(program: string, rest: readonly string[]): string | undefined {
  const first = rest[0];
  if (first === undefined) return "an interpreter with no script runs code it is given: name the script";
  if (!first.startsWith("-")) return undefined;
  const modes = INTERPRETER_MODES[program];
  if (modes?.includes(first)) return undefined;
  if (program === "python" || program === "pypy") {
    if (first !== "-m") return `\`${first}\`: name the script, or \`-m\` and a test runner, first`;
    const mod = rest[1];
    if (mod === undefined) return "`-m` with no module runs any module: name it (`-m pytest`)";
    if (!PYTHON_MODULES.has(mod))
      return `\`-m ${mod}\`: only a test or lint runner (pytest, unittest, mypy, ruff, …)`;
    return undefined;
  }
  if (EVAL_OPTION.test(first)) return `\`${first}\` runs the code it is given`;
  return `\`${first}\`: name the script${modes ? ` or ${modes.join(" or ")}` : ""} first`;
}

/** Why a repos.yaml `cleanCommands` pattern is refused, or undefined (the schema's check). */
export function cleanCommandProblem(p: unknown): string | undefined {
  const r = parseCleanCommand(p);
  return r.ok ? undefined : r.why;
}

/** Why a call's further arguments don't fit the pattern's ` *`, or undefined. */
function argumentsProblem(p: CleanPattern, args: readonly string[]): string | undefined {
  if (args.some((a) => a === "")) return "has extra spaces";
  const inline =
    p.program === "node" || p.program === "nodejs" || p.program === "deno" || p.program === "bun";
  for (const a of args) {
    if (!a.startsWith("-") && a.includes("="))
      return "has a `NAME=value` argument (a variable for the shell or the build)";
    const why = wordProblem(a);
    if (why) return `has an argument with ${why}`;
    if (inline && EVAL_OPTION.test(a)) return "has an option that runs the code it is given";
  }
  return undefined;
}

/**
 * The parts of a call's words that may name a path, for the caller to check where they lead on disk (a
 * link in the tree can point out of it): every word after the first, its parts after `=`, `,` or `:` and
 * after a short option's letter, without Go's `/...`.
 */
export function cleanCommandPaths(command: string): string[] {
  const out = new Set<string>();
  for (const w of words(command).slice(1))
    for (const part of partsOf(w)) {
      const p = part.replace(/\/?\.\.\.$/, "");
      if (p !== "" && p !== "." && !p.startsWith("-") && /^[A-Za-z0-9_.@+/-]+$/.test(p)) out.add(p);
    }
  return [...out];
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
      const bad = argumentsProblem(p, words(after.slice(1)));
      if (bad === undefined) return { clean: true, pattern: text };
      why ??= `output of \`${text}\`, run as a call that ${bad}`;
    } else if (!PLAIN_CHAR.test(after[0] ?? "")) {
      why ??= `output of \`${text}\`, run with shell syntax or words it doesn't take`;
    }
  }
  return why === undefined ? { clean: false } : { clean: false, why };
}

/**
 * Whether a Bash call is one of a repo's clean commands, by its input as the session wrote it: only the
 * command and the Bash tool's own `description` and `timeout` (a field FUSHI doesn't know, such as a
 * working folder, doesn't match), in the foreground (a background run's command can still be running when
 * the session is marked, with the clean sandbox), never asking to run outside the sandbox. The caller checks
 * where it runs (its worktree's root) and where its arguments lead.
 */
export function cleanBashCall(input: unknown, patterns: readonly string[]): CleanMatch {
  if (patterns.length === 0 || typeof input !== "object" || input === null || Array.isArray(input))
    return { clean: false };
  const rec = input as Record<string, unknown>;
  const command = rec.command;
  if (typeof command !== "string") return { clean: false };
  const m = cleanCommandMatch(command, patterns);
  if (!m.clean) return m;
  const bad = (what: string): CleanMatch => ({ clean: false, why: `output of \`${m.pattern}\`, ${what}` });
  for (const [k, v] of Object.entries(rec)) {
    if (k === "command") continue;
    if (k === "description" && typeof v === "string") continue;
    if (k === "timeout" && typeof v === "number") continue;
    if ((k === "run_in_background" || k === "dangerouslyDisableSandbox") && v === false) continue;
    if (k === "run_in_background") return bad("run in the background");
    if (k === "dangerouslyDisableSandbox") return bad("asked to run outside the sandbox");
    return bad("run with a Bash field other than its command");
  }
  return m;
}
