// The options every git command fushid starts carries, and the read hardening the manifest runner adds to
// every `git` tool command (packs/git/tools.yaml and any pack's). They make git ignore the parts of a repo's
// config (and the owner's global config) that run a program: none of what a repo's config names runs in
// fushid or in a code tool. A manifest can't undo them: the schema refuses a git command with its own global
// options, a command git doesn't build in, or a switch that turns a program back on (../manifests/git.ts).

/** No hooks, no fsmonitor, no `ext::` transport: every fushid git command (trees, clones, skill sources). */
export const SAFE: readonly string[] = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "protocol.ext.allow=never",
];

/**
 * Files in a git folder that move where git reads its config, refs and objects (`commondir`, `gitdir`) or add
 * config to it (`config.worktree`): gitrepository-layout(5). No sandbox lets a process write them
 * (./git-denies.ts), and fushid runs no git in a tree that has one (src/core/workspace/worktrees.ts `pinTree`).
 */
export const GIT_REDIRECTS: readonly string[] = ["commondir", "gitdir", "config.worktree"];

/** A program git may run for a signature: one that always fails, so nothing a config names runs. */
const NO_PROGRAM = "/usr/bin/false";

/**
 * What else git can run from config during a read (git-config(1)): the pager (`core.pager`, `pager.<cmd>`;
 * `--no-pager` wins over both), signature checks (`log.showSignature` and every `gpg.*` program), and the
 * alternates' refs command (`true` prints no refs). Per-driver diff commands and textconv filters have no
 * config override: SWITCHES turns them off per command.
 */
const NO_RUN: readonly string[] = [
  "-c",
  "core.pager=cat",
  "-c",
  "log.showSignature=false",
  "-c",
  `gpg.program=${NO_PROGRAM}`,
  "-c",
  `gpg.openpgp.program=${NO_PROGRAM}`,
  "-c",
  `gpg.x509.program=${NO_PROGRAM}`,
  "-c",
  `gpg.ssh.program=${NO_PROGRAM}`,
  "-c",
  `gpg.ssh.defaultKeyCommand=${NO_PROGRAM}`,
  "-c",
  "core.alternateRefsCommand=true",
];

/** SAFE plus NO_RUN, after `--no-pager`: git's global options, right after `git`. */
export const READ_SAFE: readonly string[] = ["--no-pager", ...SAFE, ...NO_RUN];

/**
 * A tool with no network gets no transport at all (git(1)): `GIT_ALLOW_PROTOCOL` names no protocol, which
 * overrides every `protocol.*` config, and `GIT_NO_LAZY_FETCH` stops a partial clone's fetch of a missing
 * object. So no `core.sshCommand`, `core.gitProxy` or remote helper a config names runs.
 */
export const NO_TRANSPORT: Readonly<Record<string, string>> = {
  GIT_ALLOW_PROTOCOL: "none",
  GIT_NO_LAZY_FETCH: "1",
};

/**
 * The switches a read command takes so that no diff driver (`diff.external`, `diff.<driver>.command`), textconv
 * filter or signature program runs, whatever the config and `.gitattributes` say.
 */
const SWITCHES: Readonly<Record<string, readonly string[]>> = {
  log: ["--no-show-signature", "--no-ext-diff", "--no-textconv"],
  show: ["--no-show-signature", "--no-ext-diff", "--no-textconv"],
  diff: ["--no-ext-diff", "--no-textconv"],
  grep: ["--no-textconv"],
  blame: ["--no-textconv"],
};

/** git's global options that take their value as the next word (git(1)). */
const VALUED = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--attr-source",
]);

/** Whether a program is git: its name folded, as macOS finds `GIT` on its case-insensitive disk. */
export const isGitProgram = (program: string): boolean =>
  (program.split("/").at(-1) ?? "").toLowerCase() === "git";

/**
 * A manifest command as the runner starts it: a `git` command gets READ_SAFE right after the program and its
 * command's SWITCHES right after the command, ahead of the manifest's own arguments, and NO_TRANSPORT when the
 * tool declares no hosts; any other program as it is. The argv the manifest built (audited, recorded) is
 * unchanged.
 */
export function hardenGit(
  argv: readonly string[],
  hosts: readonly string[],
): { argv: string[]; env: Record<string, string> } {
  const [program, ...rest] = argv;
  if (program === undefined || !isGitProgram(program)) return { argv: [...argv], env: {} };
  let at = 0;
  while (at < rest.length && (rest[at] as string).startsWith("-"))
    at += VALUED.has(rest[at] as string) ? 2 : 1;
  const command = rest[at];
  const switches = command === undefined ? [] : (SWITCHES[command] ?? []);
  return {
    argv: [program, ...READ_SAFE, ...rest.slice(0, at + 1), ...switches, ...rest.slice(at + 1)],
    env: hosts.length === 0 ? { ...NO_TRANSPORT } : {},
  };
}
