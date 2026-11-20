// What a manifest's `git` command may say (T8, after the git hardening of src/core/process/git-safe.ts). The
// runner puts the hardening `-c` options and switches first, so a manifest that names its own global option
// or a switch that turns a program back on would win (git takes the last value), and a command git doesn't
// build in resolves through the repo's `alias.<name>`, which can run a shell command. So a git command is
// `git --git-dir={repo} <built-in read command> …` with only harmless global options (GIT_SAFE_GLOBALS)
// before the command, and the schema refuses anything else when a pack loads or a source is synced.
import { isGitProgram } from "../process/git-safe.ts";

export { isGitProgram };

/**
 * Programs that are git under another name: a dashed built-in (`git-log` in git's exec path) and `scalar`
 * run git's commands without `git` first, so the runner couldn't harden them.
 */
export const isGitAlias = (program: string): boolean => {
  const base = (program.split("/").at(-1) ?? "").toLowerCase();
  return base.startsWith("git-") || base === "scalar";
};

/**
 * git's own read commands a manifest may run: the git pack's (`grep`, `show`, `log`, `for-each-ref`) and
 * the other built-in reads. All are built in, so no `alias.<name>` of the repo's config is ever consulted.
 */
export const GIT_READ_COMMANDS: ReadonlySet<string> = new Set([
  "grep",
  "show",
  "log",
  "for-each-ref",
  "diff",
  "blame",
  "ls-tree",
  "cat-file",
  "rev-parse",
  "merge-base",
  "rev-list",
  "ls-files",
  "describe",
  "name-rev",
]);

/**
 * git's global options (git(1), the options before the command) that change its config, the paths it reads,
 * where it finds commands, or that run no read command, each with the reason a manifest may not pass it.
 * `--super-prefix` is gone from current git but older ones take it; `--shallow-file` is undocumented but
 * still parsed.
 */
export const GIT_REFUSED_GLOBALS: Readonly<Record<string, string>> = {
  "-c": "sets config",
  "--config-env": "sets config",
  "-C": "changes the folder git starts in",
  "--git-dir": "names another repo (only --git-dir={repo}, once)",
  "--work-tree": "names a working tree",
  "--namespace": "changes the refs git reads",
  "--super-prefix": "changes the paths git reports",
  "--bare": "changes how git finds the repo",
  "--shallow-file": "changes the file git reads shallow commits from",
  "--attr-source": "changes where git reads attributes (which name diff drivers and filters)",
  "--exec-path": "changes where git finds its commands",
  "--list-cmds": "lists commands (aliases included) instead of reading",
  "--html-path": "prints a path instead of reading",
  "--man-path": "prints a path instead of reading",
  "--info-path": "prints a path instead of reading",
  "-p": "turns the pager back on",
  "--paginate": "turns the pager back on",
  "-h": "prints help instead of reading",
  "--help": "prints help instead of reading",
  "-v": "prints the version instead of reading",
  "--version": "prints the version instead of reading",
};

/** Global options that take their value as the next element (git(1)). */
const VALUED_GLOBALS = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"]);

/** git's global options that change nothing a read could be hurt by: a manifest may pass these. */
export const GIT_SAFE_GLOBALS: ReadonlySet<string> = new Set([
  "-P",
  "--no-pager",
  "--no-replace-objects",
  "--no-lazy-fetch",
  "--no-optional-locks",
  "--no-advice",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
]);

/**
 * Command options that turn back on what the runner's switches turn off, so a program a repo's config or
 * `.gitattributes` names would run: an external diff, a textconv or smudge filter, a signature program, and
 * `grep`'s pager (run through a shell). Commands built on parse-options (`grep`, `cat-file`) take any
 * unambiguous abbreviation, so a long option is refused when it starts one of these.
 */
export const GIT_REFUSED_OPTIONS: readonly string[] = [
  "--ext-diff",
  "--textconv",
  "--filters",
  "--show-signature",
  "--open-files-in-pager",
];

/** Real options that are a prefix of a refused one, matched exactly (parse-options prefers an exact name). */
const EXACT_OPTIONS = new Set(["--text", "--filter"]);

/** Short options that do the same, per command: `grep -O` opens the files in a pager. */
const REFUSED_SHORT: Readonly<Record<string, string>> = { grep: "O" };

/** A command element's piece as ./schema.ts `parseElement` gives it (only its kind and literal text matter). */
export interface ElementPart {
  kind: string;
  text?: string;
}
type Part = ElementPart;

export interface GitProblem {
  message: string;
  /** The command element it is about. */
  at: number;
}

/** The literal text an element opens with, after a guard; undefined when a placeholder opens it. */
function head(parts: readonly Part[]): string | undefined {
  const first = parts[0]?.kind === "if" ? parts[1] : parts[0];
  return first?.kind === "lit" ? (first.text ?? "") : undefined;
}

/**
 * Why a manifest's `git` command can't run, or nothing. `repoArgs` are the tool's arguments of type `repo`:
 * `--git-dir=` must name one, so git reads only the registered repo the runner resolves, never a repo found
 * from its working folder.
 */
export function gitCommandProblems(
  command: readonly string[],
  parsed: readonly (readonly Part[])[],
  repoArgs: ReadonlySet<string>,
): GitProblem[] {
  const out: GitProblem[] = [];
  let gitDirs = 0;
  let at = 1;
  for (; at < command.length; at++) {
    const parts = parsed[at] as readonly Part[];
    const text = head(parts);
    if (text === undefined || !text.startsWith("-")) break;
    if (parts[0]?.kind === "if")
      out.push({ message: "a git option before the command can't be guarded with {if:…}", at });
    const element = command[at] as string;
    const gitDir = /^--git-dir=\{([a-zA-Z][a-zA-Z0-9]{0,31})\}$/.exec(element);
    if (gitDir && repoArgs.has(gitDir[1] as string)) {
      gitDirs++;
      if (gitDirs > 1) out.push({ message: "git takes --git-dir={repo} once", at });
      continue;
    }
    const name = text.split("=")[0] as string;
    const refused = GIT_REFUSED_GLOBALS[name];
    if (refused !== undefined) {
      out.push({ message: `git option ${name} is not allowed: it ${refused}`, at });
      if (VALUED_GLOBALS.has(name) && !text.includes("=")) at++;
      continue;
    }
    if (parts.length > 1 || !GIT_SAFE_GLOBALS.has(element))
      out.push({
        message: `git option ${name} is not one a manifest may pass before the command (${[...GIT_SAFE_GLOBALS].join(", ")}, and --git-dir={repo})`,
        at,
      });
  }
  if (gitDirs === 0)
    out.push({
      message: "a git command names its repo: --git-dir={repo} (a repo argument), before the command",
      at: 0,
    });
  if (at >= command.length) {
    out.push({ message: "a git command needs a command after its options", at: 0 });
    return out;
  }
  const parts = parsed[at] as readonly Part[];
  const sub = command[at] as string;
  if (parts.length !== 1 || parts[0]?.kind !== "lit") {
    out.push({ message: "git's command must be literal: no placeholder or guard can fill it", at });
    return out;
  }
  if (!GIT_READ_COMMANDS.has(sub)) {
    out.push({
      message: `git command "${sub}" is not a built-in read command a manifest may run (${[...GIT_READ_COMMANDS].join(", ")})`,
      at,
    });
    return out;
  }
  const short = REFUSED_SHORT[sub];
  for (let k = at + 1; k < command.length; k++) {
    const element = command[k] as string;
    if (element === "--") break;
    const parts = parsed[k] as readonly Part[];
    const text = head(parts);
    if (text === undefined || !text.startsWith("-")) continue;
    if (parts.some((p) => p.kind === "arg") && !/^(?:--[A-Za-z0-9][A-Za-z0-9-]*=|-[A-Za-z])/.test(text)) {
      out.push({
        message: `${element}: an option's name must be literal (--name={value} or -x{value})`,
        at: k,
      });
      continue;
    }
    if (text.startsWith("--")) {
      const name = text.split("=")[0] as string;
      if (name.length > 2 && !EXACT_OPTIONS.has(name)) {
        const hit = GIT_REFUSED_OPTIONS.find((r) => r.startsWith(name));
        if (hit)
          out.push({
            message: `git option ${name} is not allowed: ${hit} lets git run a program (an external diff, a filter, a signature program or a pager)`,
            at: k,
          });
      }
    } else if (short !== undefined) {
      if (text.slice(1).includes(short))
        out.push({ message: `git ${sub} -${short} is not allowed: it opens the files in a program`, at: k });
    }
  }
  return out;
}
