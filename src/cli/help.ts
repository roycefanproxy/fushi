// The `fushi` command's help (T15, walkthrough §2.1): the groups in their order, each command with its
// usage, a line on what it does and an example; `fushi help <group>` adds the options. Unknown commands
// get the closest match.

export interface CommandHelp {
  usage: string;
  does: string;
  example: string;
  options?: ReadonlyArray<[string, string]>;
}

export interface GroupHelp {
  /** What `fushi help <name>` takes; the group's top-level command where it has one. */
  name: string;
  title: string;
  commands: readonly CommandHelp[];
}

export const GROUPS: readonly GroupHelp[] = [
  {
    name: "init",
    title: "Setup",
    commands: [
      {
        usage: "fushi init [--step <name>] [--from <answers.yaml>] [--yes]",
        does: "sets a persona up: checks this machine, the chat app and its secrets, finds you from one DM, writes config.yaml and acl.yaml, then fushi install",
        example: "fushi init",
        options: [
          [
            "--step <name>",
            "re-run one step: preflight, persona, adapter, owner, chats, repos, packs, review or install",
          ],
          ["--from <file>", "answers instead of questions (never a credential: those are typed hidden)"],
          ["--yes", "ask nothing: answers from --from and the defaults; existing files are kept"],
        ],
      },
    ],
  },
  {
    name: "status",
    title: "Status",
    commands: [
      {
        usage: "fushi status [--json]",
        does: "fushid's state: adapters, sessions, what waits for you, packs, a newer release (from the last check)",
        example: "fushi status",
        options: [["--json", "the status as one JSON line"]],
      },
      {
        usage: "fushi doctor",
        does: "the secrets and socket permissions, the LaunchAgent (its last exit and what it means), then whether fushid answers, its state, whether the pack tools' hosts are reachable, and the programs those tools run: their versions, a change in the last week, a version outside what a pack expects",
        example: "fushi doctor",
      },
      {
        usage: "fushi --version",
        does: "this command's version (works while fushid is down)",
        example: "fushi -v",
      },
      {
        usage: "fushi stats [--last] [--json]",
        does: "the weekly report's usage numbers for this week so far (T19)",
        example: "fushi stats --last",
        options: [
          ["--last", "the last full week (Monday to Monday)"],
          ["--json", "as one JSON line"],
        ],
      },
    ],
  },
  {
    name: "stop",
    title: "Stop and start",
    commands: [
      {
        usage: "fushi stop",
        does: "the kill switch: running turns interrupted, tools killed, nothing new starts",
        example: "fushi stop",
      },
      {
        usage: "fushi start",
        does: "turns it off; messages that arrived meanwhile are picked in the DM",
        example: "fushi start",
      },
    ],
  },
  {
    name: "sessions",
    title: "Sessions",
    commands: [
      {
        usage: "fushi sessions [list] [--all] [--chat <chat>] [--profile <p>] [--status <s>] [--json]",
        does: "the sessions, newest first: ID, chat, state, label",
        example: "fushi sessions --chat checkout",
        options: [
          ["--all", "closed sessions too"],
          ["--chat <chat>", "one chat: its handle or a part of its name"],
          ["--profile <p>", "owner, group or coding"],
          ["--status <s>", "active, idle, stopped or closed"],
          ["--json", "the sessions as one JSON line"],
        ],
      },
      {
        usage: "fushi sessions show <session> [--follow] [--limit <n>] [--json]",
        does: "one session: what it does, what it waits on, its latest entries",
        example: "fushi sessions show 7f3a --follow",
        options: [
          ["--follow", "keep following it live; Ctrl+C stops following, never the session"],
          ["--limit <n>", "this many latest entries (default 50)"],
          ["--json", "the session as one JSON line; with --follow, one line per event"],
        ],
      },
      {
        usage: "fushi sessions stop <session>",
        does: "stops one session: its turn interrupted, its tools killed, new messages wait",
        example: "fushi sessions stop refund retry",
      },
      {
        usage: "fushi sessions start <session>",
        does: "starts a stopped session again; what waited is delivered",
        example: "fushi sessions start 7f3a",
      },
      {
        usage: "fushi sessions kill <session> [--yes]",
        does: "ends a session for good (asks first)",
        example: "fushi sessions kill 0c2e",
        options: [["--yes", "don't ask"]],
      },
    ],
  },
  {
    name: "approvals",
    title: "Approvals",
    commands: [
      {
        usage: "fushi approvals [list] [--all] [--json]",
        does: "what waits for your decision",
        example: "fushi approvals",
        options: [
          ["--all", "every approval with its outcome, newest first"],
          ["--json", "the approvals as one JSON line"],
        ],
      },
      {
        usage: "fushi approvals decide <id> [approve|deny]",
        does: "shows the exact action, then approves or denies it (asks without a choice)",
        example: "fushi approvals decide a7",
      },
    ],
  },
  {
    name: "memory",
    title: "Memory",
    commands: [
      {
        usage: "fushi memory [list] [persona|repo:<id>] [--json]",
        does: "remembered facts",
        example: "fushi memory",
      },
      {
        usage: "fushi memory show [persona|repo:<id>] <fact> [--json]",
        does: "one fact's text",
        example: "fushi memory show release-checklist",
      },
      {
        usage: "fushi memory forget [persona|repo:<id>] <fact> [--yes]",
        does: "forgets a fact (asks first); the registry keeps the diff",
        example: "fushi memory forget release-checklist",
        options: [["--yes", "don't ask"]],
      },
    ],
  },
  {
    name: "jobs",
    title: "Jobs",
    commands: [
      { usage: "fushi jobs [list] [--json]", does: "timed jobs and follow-ups", example: "fushi jobs" },
      { usage: "fushi jobs pause <id>", does: "pauses a job", example: "fushi jobs pause j-weekly-report" },
      {
        usage: "fushi jobs resume <id>",
        does: "resumes it from now",
        example: "fushi jobs resume j-weekly-report",
      },
      {
        usage: "fushi jobs delete <id> [--yes]",
        does: "deletes a job (asks first)",
        example: "fushi jobs delete j-weekly-report",
        options: [["--yes", "don't ask"]],
      },
    ],
  },
  {
    name: "repos",
    title: "Repo clones",
    commands: [
      {
        usage: "fushi repos [list] [--json]",
        does: "each registered repo and FUSHI's clone of it: state, size, last fetch, its default branch's tip, trees",
        example: "fushi repos",
        options: [["--json", "as one JSON line"]],
      },
      {
        usage: "fushi repos fetch <id>",
        does: "fetches that repo's clone now, or tries a failed first clone again",
        example: "fushi repos fetch app",
      },
      {
        usage: "fushi releases fetch [--json]",
        does: "scans FUSHI's releases on GitHub now (upgrade.github), as /fushi upgrade does",
        example: "fushi releases fetch",
        options: [["--json", "as one JSON line"]],
      },
    ],
  },
  {
    name: "eval",
    title: "Eval suite",
    commands: [
      {
        usage: "fushi eval [list] [--json]",
        does: "the eval cases (T17) and the live recordings not saved yet",
        example: "fushi eval list",
      },
      {
        usage: "fushi eval show <case> [--json]",
        does: "one case: its truth, variants, recordings and sub-questions",
        example: "fushi eval show C41",
      },
      {
        usage: 'fushi eval cause <case> "<line>"',
        does: "sets the case's real cause (the last one wins); it is ready then",
        example: 'fushi eval cause C41 "a cache node ran out of memory"',
      },
      {
        usage: "fushi eval delete <case> | --run <run> [--yes]",
        does: "deletes a case with its recordings and its run folders, or one run (asks first)",
        example: "fushi eval delete C41",
        options: [
          ["--run <run>", "one run folder instead of a case"],
          ["--yes", "don't ask"],
        ],
      },
      {
        usage: "fushi eval forget --recordings [--before <YYYY-MM-DD>] [--yes]",
        does: "deletes unsaved live recordings (asks first); saved cases keep theirs",
        example: "fushi eval forget --recordings --before 2026-11-20",
        options: [
          ["--before <date>", "only those from days before this one"],
          ["--yes", "don't ask"],
        ],
      },
      {
        usage: "fushi eval run [--case C04,C21] [--repeat <n>] [--parallel <n>] [--yes]",
        does: "replays the ready cases offline and grades them (asks first, with the estimate); prints progress and the report",
        example: "fushi eval run --case C04",
        options: [
          ["--case <ids>", "only these cases, comma-separated"],
          ["--repeat <n>", "replay each variant n times (1 to 5) and take the majority"],
          ["--yes", "don't ask"],
        ],
      },
      {
        usage: "fushi eval lint [<case>] [--json]",
        does: "a case's recordings under the current tools: usable, stale, artifacts, the window, coarse data",
        example: "fushi eval lint C07",
      },
      {
        usage: "fushi eval check [--run <run>] [-n <n>]",
        does: "spot-checks the judge: one grade at a time, failures first; agree or disagree",
        example: "fushi eval check -n 5",
        options: [
          ["--run <run>", "a run other than the latest"],
          ["-n <n>", "how many grades (default 5)"],
        ],
      },
      {
        usage: "fushi eval fill <case> [--yes]",
        does: "runs a case's recorded gaps now through the real tools, while the data exists (asks first)",
        example: "fushi eval fill C21",
      },
    ],
  },
  {
    name: "secret",
    title: "Secrets",
    commands: [
      {
        usage: "fushi secret set <NAME>",
        does: "stores a secret: typed with echo off, or one line from a pipe; never an argument",
        example: "fushi secret set FUSHI_GITHUB_TOKEN",
      },
    ],
  },
  {
    name: "config",
    title: "Config files",
    commands: [
      {
        usage: "fushi config migrate [--dry-run]",
        does: "rewrites config.yaml and acl.yaml to the current shape (schemaVersion, renamed keys), a backup beside each; refused while an upgrade is on trial",
        example: "fushi config migrate --dry-run",
        options: [["--dry-run", "show the change as a diff; write nothing"]],
      },
    ],
  },
  {
    name: "process",
    title: "The fushid process",
    commands: [
      {
        usage: "fushi install [--yes] [--take-over]",
        does: "installs the LaunchAgent (shown first) and the ~/.local/bin/fushi shim; moves ~/fushi once",
        example: "fushi install",
        options: [
          ["--yes", "don't ask (the plist is still shown)"],
          ["--take-over", "shut a fushid run by hand down cleanly first"],
        ],
      },
      {
        usage: "fushi uninstall [--yes]",
        does: "unloads and removes the LaunchAgent and the shim; ~/.fushi stays",
        example: "fushi uninstall",
        options: [["--yes", "don't ask"]],
      },
      {
        usage: "fushi shutdown [--restart]",
        does: "a clean shutdown of fushid (not the kill switch); launchd leaves it down",
        example: "fushi shutdown",
        options: [["--restart", "exit 75 instead, so launchd starts it again (a terminal deploy's switch)"]],
      },
      {
        usage: "fushi restart",
        does: "a clean shutdown, then launchd starts it again",
        example: "fushi restart",
      },
      {
        usage: "fushi env [--json]",
        does: "the variables sessions get from your shell, and those dropped: names only",
        example: "fushi env",
        options: [["--json", "as one JSON line"]],
      },
    ],
  },
  {
    name: "skills",
    title: "Skills",
    commands: [
      {
        usage: "fushi skills [--json]",
        does: "the skills each kind of session gets, their source and pinned commit, what is available but off, and updates waiting or skipped",
        example: "fushi skills",
        options: [["--json", "as one JSON line"]],
      },
      {
        usage: "fushi skills available [<source>] [--json]",
        does: "every skill that can be enabled (pinned sources, packs, coding repos' own), on or off per kind, with its description",
        example: "fushi skills available team_skills",
        options: [["--json", "as one JSON line"]],
      },
      {
        usage: "fushi skills enable <kind> <skill>",
        does: "adds a skill to a kind's list in lock.yaml (a backup beside it); kind: owner or coding/<repo>; new sessions get it",
        example: "fushi skills enable owner team_skills:querying-logs",
      },
      {
        usage: "fushi skills disable <kind> <skill>",
        does: "takes a skill off a kind's list in lock.yaml (a backup beside it); running sessions keep theirs",
        example: "fushi skills disable coding/web lint",
      },
      {
        usage: "fushi skills show <skill> [--json]",
        does: "a skill's SKILL.md at the pinned commit, read-only and capped, with where to read the rest",
        example: "fushi skills show team_skills:querying-logs",
        options: [["--json", "as one JSON line"]],
      },
    ],
  },
  {
    name: "help",
    title: "Help",
    commands: [
      {
        usage: "fushi help [<group>]",
        does: "this list, or one group's commands",
        example: "fushi help sessions",
      },
    ],
  },
];

/** Every top-level command, with the group whose help covers it. */
export const COMMANDS: Record<string, string> = {
  init: "init",
  status: "status",
  doctor: "status",
  stats: "status",
  stop: "stop",
  start: "stop",
  sessions: "sessions",
  approvals: "approvals",
  memory: "memory",
  jobs: "jobs",
  repos: "repos",
  eval: "eval",
  evals: "eval",
  secret: "secret",
  config: "config",
  install: "process",
  uninstall: "process",
  shutdown: "process",
  restart: "process",
  env: "process",
  skills: "skills",
  help: "help",
};

export function overview(): string[] {
  const lines = ["fushi: the owner's terminal for fushid.", ""];
  for (const g of GROUPS) {
    lines.push(g.title);
    const width = Math.max(...g.commands.map((c) => c.usage.length));
    for (const c of g.commands) lines.push(`  ${c.usage.padEnd(Math.min(width, 48))}  ${c.does}`);
    lines.push(`  e.g. ${g.commands[0]?.example ?? ""}`, "");
  }
  lines.push(
    "fushi help <group> shows a group's options: init, status, stop, sessions, approvals, memory, jobs, secret, config, process, skills.",
  );
  return lines;
}

export function groupHelp(name: string): string[] | undefined {
  const g = GROUPS.find((x) => x.name === name) ?? GROUPS.find((x) => x.name === COMMANDS[name]);
  if (!g) return undefined;
  const lines = [g.title, ""];
  for (const c of g.commands) {
    lines.push(`  ${c.usage}`, `      ${c.does}`);
    for (const [opt, what] of c.options ?? []) lines.push(`      ${opt.padEnd(16)} ${what}`);
    lines.push(`      e.g. ${c.example}`, "");
  }
  return lines;
}

/** Edit distance, for "Did you mean". */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const here = row[j] as number;
      row[j] = Math.min(here + 1, (row[j - 1] as number) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = here;
    }
  }
  return row[b.length] as number;
}

/** The closest of `names` to `word`, if it is close enough to be a typo. */
export function closest(word: string, names: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestD = Number.POSITIVE_INFINITY;
  for (const n of names) {
    const d = n.startsWith(word) && word.length >= 2 ? 0 : distance(word.toLowerCase(), n);
    if (d < bestD) {
      best = n;
      bestD = d;
    }
  }
  return best !== undefined && bestD <= Math.max(2, Math.floor(word.length / 3)) ? best : undefined;
}
