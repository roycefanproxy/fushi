// The owner commands' grammar (T18, walkthrough owner-commands.md §2.1–2.2): what counts as a command, how
// its arguments split, number lists (`1 3`, `1,3`, `1-3`), the closest known command for a typo, and the
// help text, grouped, one example each, with a detail line per command.
import type { MentionSpan } from "../adapter/contract.ts";
import { isRunningQuestion, OWNER_COMMAND, sendWords } from "../adapter/intake.ts";

export interface ParsedCommand {
  /** The first word, lowercased (`help` for a bare `/fushi`); `running` for "what's running?". */
  verb: string;
  /** The words after it, `"quoted names"` kept whole (quotes removed), case kept. */
  args: string[];
  /** Everything after the verb, trimmed (free text: a note, a name list). */
  rest: string;
}

/** Splits on spaces, keeping `"quoted"` (straight or curly) runs whole. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|“([^”]*)”|(\S+)/g;
  for (const m of text.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

/** The command in `text` (mentions of FUSHI already removed), or undefined when it isn't one. */
export function parseCommand(text: string, inDm: boolean): ParsedCommand | undefined {
  const t = text.trim();
  if (inDm && isRunningQuestion(t)) return { verb: "running", args: [], rest: "" };
  // Safeguards §2.5: "send it to <group>" (the intake passes it only as a quote-reply in the owner's DM).
  const sendTo = inDm ? sendWords(t) : undefined;
  if (sendTo !== undefined) return { verb: "send", args: tokenize(sendTo), rest: sendTo };
  if (!OWNER_COMMAND.test(t)) return undefined;
  const body = t.slice("/fushi".length).trim();
  if (body === "") return { verb: "help", args: [], rest: "" };
  const words = tokenize(body);
  const verb = (words[0] ?? "help").toLowerCase();
  const first = body.match(/^\S+\s*/)?.[0] ?? "";
  return { verb, args: words.slice(1), rest: body.slice(first.length).trim() };
}

// A mention's stand-in while a command is parsed: one word of private-use characters nobody types (every
// adapter drops them from message text: the contract's `withoutStandIns`, M7), numbered by the mention's
// place in the message's spans.
const MARK = /\uE000(\d+)\uE001/g;
const ONE_MARK = /^\uE000(\d+)\uE001$/;

/**
 * `text` with each mention (`MessageEvent.mentionSpans`) replaced by its stand-in, so a person argument is
 * read from the mention list by position, never from the name text. A span that doesn't cover `@…` is left.
 */
export function markMentions(text: string, spans: readonly MentionSpan[]): string {
  let out = text;
  const order = spans
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s.start >= 0 && s.end <= text.length && s.end > s.start && text[s.start] === "@")
    .sort((a, b) => b.s.start - a.s.start);
  let floor = Number.POSITIVE_INFINITY;
  for (const { s, i } of order) {
    if (s.end > floor) continue; // overlapping spans: the later one is kept
    out = `${out.slice(0, s.start)}\uE000${i}\uE001${out.slice(s.end)}`;
    floor = s.start;
  }
  return out;
}

/** The mention a word is, exactly (its index in the spans); undefined when it is anything else. */
export function mentionIndex(word: string): number | undefined {
  const m = word.match(ONE_MARK);
  return m ? Number(m[1]) : undefined;
}

/** Whether `text` holds a mention's stand-in anywhere. */
export function hasMention(text: string): boolean {
  return /\uE000\d+\uE001/.test(text);
}

/** Splits `text` into mention stand-ins (their indexes) and the text between them, in order. */
export function splitMentions(text: string): Array<{ mention: number } | { text: string }> {
  const out: Array<{ mention: number } | { text: string }> = [];
  let last = 0;
  for (const m of text.matchAll(MARK)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ mention: Number(m[1]) });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

/** `text` with the stand-ins shown as their `@name` again (for answers that quote the command). */
export function showMentions(text: string, names: readonly string[]): string {
  return text.replace(MARK, (_m, i: string) => `@${names[Number(i)] ?? "?"}`);
}

/** `1 3 5`, `1,3,5`, `1-3`: the numbers, in order, each once; undefined when anything else is there. */
export function parseNumbers(args: readonly string[]): number[] | undefined {
  const parts = args
    .join(" ")
    .split(/[\s,]+/)
    .filter((p) => p !== "");
  if (parts.length === 0) return undefined;
  const out: number[] = [];
  for (const p of parts) {
    const range = p.match(/^(\d{1,4})-(\d{1,4})$/);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (a < 1 || b < a || b - a > 1000) return undefined;
      for (let n = a; n <= b; n++) if (!out.includes(n)) out.push(n);
      continue;
    }
    if (!/^\d{1,4}$/.test(p)) return undefined;
    const n = Number(p);
    if (n < 1) return undefined;
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/** Edit distance (insertions, deletions, substitutions, adjacent swaps). */
export function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const row = d[i] as number[];
      const up = (d[i - 1] as number[])[j] as number;
      row[j] = Math.min(up + 1, (row[j - 1] as number) + 1, ((d[i - 1] as number[])[j - 1] as number) + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        row[j] = Math.min(row[j] as number, ((d[i - 2] as number[])[j - 2] as number) + 1);
    }
  }
  return (d[a.length] as number[])[b.length] as number;
}

export interface CommandHelp {
  verb: string;
  group: string;
  /** The usage line. */
  usage: string;
  /** What it does, in a sentence or two. */
  detail: string;
  example: string;
  /** Where it works. */
  where: "dm" | "any";
}

/** Every command, in the help's order (design §16; walkthrough §2.1). */
export const COMMANDS: readonly CommandHelp[] = [
  {
    verb: "stop",
    group: "Stop and start",
    usage: "/fushi stop all · /fushi stop (as a reply, or alone) · /fushi stop <n|label>",
    detail:
      "`all` is the kill switch, like Ctrl+C: every turn, tool and job run stops, waiting replies are dropped. As a reply: the replied message's session. Alone: every session in that chat. `<n|label>`: a number from \"what's running?\" or part of a session's label. Works in any allowlisted chat.",
    example: "/fushi stop all",
    where: "any",
  },
  {
    verb: "start",
    group: "Stop and start",
    usage: "/fushi start all · /fushi start (as a reply to a stop line) · /fushi start <n|label>",
    detail:
      '`all` turns the kill switch off and lists what arrived meanwhile. As a reply to a "Stopped: …" line: those sessions. `<n|label>`: one stopped session. Alone: what can be started. Only here in our DM.',
    example: "/fushi start all",
    where: "dm",
  },
  {
    verb: "running",
    group: "Stop and start",
    usage: "what's running? · /fushi running",
    detail:
      "The numbered list of sessions working, waiting for you, warm or stopped; the numbers work with `/fushi stop <n>` and `/fushi start <n>`.",
    example: "what's running?",
    where: "dm",
  },
  {
    verb: "new",
    group: "Stop and start",
    usage: "/fushi new",
    detail:
      "Ends our conversation here, so your next message starts a new, clean one: with your environment, the web and your folder grants again (a turn still running in it is stopped). It is the only thing that ends it: idle time, restarts and upgrades don't. Threads stay as they are, and so do coding sessions and job runs. It also closes earlier conversations here that read outside content (web pages, logs, forwards, other people's messages), and those still running with the skills they started with before a `/fushi skills enable` or `disable`. Nothing from before it is read back into a conversation here: not its history, and a reply to an earlier message starts without it (unless your `sessions.ownerDm.whenMarked` is `keep`: then they stay readable). Only here in our DM.",
    example: "/fushi new",
    where: "dm",
  },
  {
    verb: "send",
    group: "Groups",
    usage: "/fushi send <group> (as a reply to one of FUSHI's messages) · send it to <group>",
    detail:
      "Sends that message of FUSHI's to the group exactly as written, with invisible characters and link queries removed. For a conversation that read outside content, which can't post itself. Only here in our DM.",
    example: "/fushi send payments-team",
    where: "dm",
  },
  {
    verb: "groups",
    group: "Groups",
    usage: "/fushi groups [<n>]",
    detail:
      "Every group FUSHI is in, with its status (allowed, undecided, ignored); `<n>` sends that group's setup card again.",
    example: "/fushi groups 2",
    where: "dm",
  },
  {
    verb: "allow",
    group: "Groups",
    usage: "/fushi allow <chat> [everyone|<person>…]",
    detail:
      "Allows a group (as team, answering everyone who @mentions FUSHI), or sets whom it answers there: alone, a card to pick people from the group's members; `everyone`; or @mentions, names (comma-separated) or IDs. `<chat>`: a number from `/fushi groups`, a quoted part of its name, or its ID. Sent in a group, it sets that group only (leave `<chat>` out: `/fushi allow @Alice @Bob`), answered here.",
    example: '/fushi allow 2 "Alice Wong", Bob Li',
    where: "any",
  },
  {
    verb: "kind",
    group: "Groups",
    usage: "/fushi kind <chat> team|oncall",
    detail: "Changes only the group's kind: team (light dial) or oncall (serious dial).",
    example: "/fushi kind 2 oncall",
    where: "dm",
  },
  {
    verb: "name",
    group: "Groups",
    usage: "/fushi name <chat> <short-name>",
    detail:
      "Sets or changes a group's short name: lowercase letters, digits and hyphens, starting with a letter. Restricted knowledge docs name the groups that may read them by it.",
    example: "/fushi name 2 checkout-incident",
    where: "dm",
  },
  {
    verb: "mode",
    group: "Groups",
    usage: "/fushi mode <chat> mention|active|post_only",
    detail:
      "How FUSHI listens in a group. mention: answers @mentions. active: reads every message, alerts start triage. post_only: only you are heard; FUSHI posts only when you tell it to.",
    example: "/fushi mode 2 active",
    where: "dm",
  },
  {
    verb: "ignore",
    group: "Groups",
    usage: "/fushi ignore <chat>",
    detail:
      "Removes a group from the allowlist: everything there is dropped. `/fushi groups <n>` allows it again.",
    example: "/fushi ignore 3",
    where: "dm",
  },
  {
    verb: "userlevel",
    group: "Groups",
    usage: "/fushi userlevel <chat> on|off",
    detail:
      "Lets replies in a group carry user-level identifiers (IDs such as user, account and record IDs, raw log lines); phone numbers, emails and secrets are still blocked, and each such reply is audited. Never while the group has members from outside your organisation. An incident room the alert source shared gets it by itself while its incident is open. The packs' user-level tools (log queries) work in every allowed group without outside members either way: this decides only what replies may show.",
    example: "/fushi userlevel 2 on",
    where: "dm",
  },
  {
    verb: "alert-source",
    group: "Groups",
    usage: "/fushi alert-source [add|remove <n|bot> [<chat>|all]]",
    detail:
      "Alone: the bots seen posting in served groups (last 7 days: their messages FUSHI saw, and each group's last 50 messages) and the alert sources. `add <n>` reads that bot as data in that group (`all`: every allowlisted group); `remove <n>` stops.",
    example: "/fushi alert-source add 1",
    where: "dm",
  },
  {
    verb: "handle",
    group: "Away list",
    usage: "/fushi handle <numbers>|all|none · /fushi handle",
    detail:
      "Picks from the list of messages that came while FUSHI was away or stopped: the picked ones are answered in the order sent, the rest skipped. Numbers like `1 3 5`, `1,3` or `1-3`. Alone: the list again.",
    example: "/fushi handle 1-3",
    where: "dm",
  },
  {
    verb: "topics",
    group: "Topics",
    usage: "/fushi topics [archived|<n> [all]]",
    detail:
      "Incidents (T…) and projects (P…) shared across chats, with their chats and relations; `<n>` (or an ID) shows one's log; `archived` the archive. In our DM also: `merge T3 and T7`, `unmerge T7`, `T3 was caused by T5`, `relate T3 and P1`, `unrelate T3 and P1`, `archive T3`, `reopen T3`, `delete T3`, `rename T3 <title>`.",
    example: "/fushi topics",
    where: "dm",
  },
  {
    verb: "coding",
    group: "Coding",
    usage: "/fushi coding [<n>] · close <n> · keep <n> [days] · mr <n> <url> · done <n>",
    detail:
      "Coding sessions started from approved briefs, numbered: repo, branch, PR, how long idle. `<n>` shows one's brief and worktree; `close` ends it (its worktree removed if clean and pushed; the PR and the remote branch stay); `keep` holds off the idle card; `mr` records a PR you opened yourself (only without a PR tool); `done` closes it as finished.",
    example: "/fushi coding",
    where: "dm",
  },
  {
    verb: "repos",
    group: "Coding",
    usage: "/fushi repos · fetch <id>",
    detail:
      "Each registered repo and FUSHI's own clone of it: its state, size, when it was last fetched, its default branch's tip and the coding trees on it; a clone kept after its repo left repos.yaml shows as not registered. `fetch <id>` fetches it now, or tries a failed first clone again.",
    example: "/fushi repos fetch app",
    where: "dm",
  },
  {
    verb: "grants",
    group: "FUSHI",
    usage: "/fushi grants · revoke <n>",
    detail:
      "The folders owner sessions may write beyond their own places, each granted by your tap on a write card: for one session, or always. `revoke <n>` takes one back; running sessions lose it at once.",
    example: "/fushi grants",
    where: "dm",
  },
  {
    verb: "knowledge",
    group: "FUSHI",
    usage: "/fushi knowledge overrides · reset <n|doc>",
    detail:
      "The knowledge docs you made owner-only on a change notice, numbered. `reset <n>` (or the doc's id) takes one back: every reader gets the doc with its own class again.",
    example: "/fushi knowledge reset 1",
    where: "dm",
  },
  {
    verb: "fix",
    group: "FUSHI",
    usage: "/fushi fix [<tool>]",
    detail:
      "Applies the pack fix FUSHI's own diagnosis of a tool named (its sandbox kept it from the Keychain, a host, a folder or a credential file) on one card: what FUSHI saw and when, the edit to the pack's source folder, and the install; your Apply makes it. No conversation takes part, so it works while ours have read outside content. Alone: the tools it can fix, one line each. Only here in our DM.",
    example: "/fushi fix doc_read",
    where: "dm",
  },
  {
    verb: "status",
    group: "FUSHI",
    usage: "/fushi status",
    detail:
      "The version FUSHI runs, how long it has been up, whether it runs, and whether a newer release is available (from the last check; no fetch). During an upgrade, where it stands.",
    example: "/fushi status",
    where: "dm",
  },
  {
    verb: "upgrade",
    group: "FUSHI",
    usage: "/fushi upgrade [vX.Y.Z | cancel]",
    detail:
      "Installs a release: the newest one, or the one named (older goes back). FUSHI checks it first (nothing stops), then asks on a card: when idle (new coding work and job runs wait; conversation goes on), now (running turns are interrupted and resume after), or cancel. The new version runs on trial for a minute and becomes live only if it stays healthy; otherwise the old one starts again by itself. `cancel` stops an upgrade still waiting. Only release tags are installed.",
    example: "/fushi upgrade",
    where: "dm",
  },
  {
    verb: "skills",
    group: "Skills",
    usage:
      "/fushi skills · available [<source>] · enable <kind> <skill> · disable <kind> <skill> · show <skill> · pin <source> <commit> · check [<source>]",
    detail:
      "The skills each kind of session gets (owner, each repo's coding sessions; groups get none), with their source and pinned commit, how many more are available but off, and the updates waiting or skipped. `available` lists every skill you could enable (the pinned sources, the packs, each coding repo's own), on or off per kind, with its description. `enable` and `disable` change one kind's list in lock.yaml (kind: `owner` or `coding/<repo>`; skill: `<source>:<skill>`, or a bare name for a pack's or the repo's own): a backup is kept beside it, new sessions get the change, running ones keep theirs. `show` prints a skill's SKILL.md at the pinned commit without enabling it. `pin` sets a source back (or forward) to a commit: its snapshot is written if it isn't kept already and the lock is updated at once. `check` looks for updates now and offers a card even when the change touches none of the skills you use.",
    example: "/fushi skills enable owner team_skills:querying-logs",
    where: "dm",
  },
  {
    verb: "memory",
    group: "Memory",
    usage: "/fushi memory list [persona|repo:<id>] · show <id> · forget <id>",
    detail: "FUSHI's persona and repo memory, as the console shows it. A forget is audited with its diff.",
    example: "/fushi memory list",
    where: "dm",
  },
  {
    verb: "people",
    group: "People",
    usage: "/fushi people · /fushi people undo",
    detail: "Your notes on people (name, role, team, notes), numbered; `undo` reverts the last change.",
    example: "/fushi people",
    where: "dm",
  },
  {
    verb: "person",
    group: "People",
    usage: "/fushi person <@mention|name|id|n> [role|team|note <text> · clear role|team|notes]",
    detail:
      "Shows one person's notes, or sets their role, team or notes. An @mention names exactly that person (easiest in a group they're in: sent there, it's answered here). Group sessions see only name, role and team of their group's members; notes never leave your sessions.",
    example: "/fushi person @Alice role QA lead",
    where: "any",
  },
  {
    verb: "jobs",
    group: "Jobs",
    usage: "/fushi jobs [list|show|pause|resume|delete|run|edit <n|id>]",
    detail:
      "Timed jobs and follow-ups, numbered. `pause`/`resume` a timed job (resumed from its next slot), `run` it now, `delete` it (a follow-up: cancels it), `show` its last runs. To change one, tell me in words; `edit` says how.",
    example: "/fushi jobs pause 1",
    where: "dm",
  },
  {
    verb: "login",
    group: "Jobs",
    usage: "/fushi login [<id>]",
    detail:
      "Records that you just logged in to an internal tool (an id from the persona config's `logins`), so its reminders count from now: 3 days and 1 day before it runs out, and when it has. Alone: each login and when it runs out.",
    example: "/fushi login telemetry",
    where: "dm",
  },
  {
    verb: "sticker",
    group: "Stickers",
    usage: "/fushi sticker (as a reply to a sticker)",
    detail:
      'The sticker\'s label card: what it shows, who is in it, what it means. Or just tell me in our DM what to change on a sticker (its description, your note, real person or not, who it shows, where else it may go, or to describe it again); "undo that" reverts my last sticker change.',
    example: "/fushi sticker",
    where: "dm",
  },
  {
    verb: "stickers",
    group: "Stickers",
    usage: "/fushi stickers on|off",
    detail: "Whether FUSHI sends stickers.",
    example: "/fushi stickers off",
    where: "dm",
  },
  {
    verb: "voice",
    group: "Settings",
    usage: "/fushi voice on|off",
    detail: "off: plain replies, only ✅/👀 reactions.",
    example: "/fushi voice off",
    where: "dm",
  },
  {
    verb: "env",
    group: "Settings",
    usage: "/fushi env",
    detail:
      "The variables sessions get from your shell (owner, coding, group) and the ones dropped, with why: names only, never values. Change it in config.yaml under `process` (read live).",
    example: "/fushi env",
    where: "dm",
  },
  {
    verb: "saved",
    group: "Settings",
    usage: "/fushi saved <minutes>",
    detail: "Logs time FUSHI saved you (for the weekly report): as a reply, on that message's topic.",
    example: "/fushi saved 30",
    where: "dm",
  },
  {
    verb: "stats",
    group: "Settings",
    usage: "/fushi stats [last]",
    detail:
      "The usage numbers the weekly report shows: reliability, useful (your 👍/👎), used, speed, time saved, the safety review and the estimated cost, for this week so far or (`last`) the last full week.",
    example: "/fushi stats last",
    where: "dm",
  },
  {
    verb: "evals",
    group: "Settings",
    usage: "/fushi evals [on|off]",
    detail:
      "The eval suite's recording: typed-tool calls recorded under ~/.fushi/evals/, and the card that offers an incident (or a reply you rated 👎) as an eval case. off stops both; what's kept stays (`fushi eval forget` removes recordings).",
    example: "/fushi evals off",
    where: "dm",
  },
  {
    verb: "research",
    group: "Research",
    usage: "/fushi research (as a reply to one of FUSHI's messages)",
    detail:
      "Sends the question that message of FUSHI's wrote to the researcher (web search and fetch only, nothing private), exactly as written; the answer goes back to that conversation. For a conversation that read outside content, which can't send a question it wrote to the web itself. Only here in our DM.",
    example: "/fushi research",
    where: "dm",
  },
  {
    verb: "help",
    group: "Help",
    usage: "/fushi · /fushi help [<command>]",
    detail: "This list, or one command's detail. In a group your help is answered here.",
    example: "/fushi help mode",
    where: "any",
  },
];

/** The help text: the groups in order, each command's usage and one example. */
export function helpText(): string {
  const lines: string[] = [
    "FUSHI commands (only yours count; in groups only `/fushi stop`, `/fushi help`, `/fushi person` and `/fushi allow`, answered here):",
  ];
  let group = "";
  for (const c of COMMANDS) {
    if (c.group !== group) {
      group = c.group;
      lines.push("", `**${group}**`);
    }
    lines.push(`- \`${c.usage}\` — e.g. \`${c.example}\``);
  }
  lines.push("", "`/fushi help <command>` explains one.");
  return lines.join("\n");
}

/** One command's detail, or undefined when there is no such command. */
export function commandHelp(verb: string): string | undefined {
  const v = verb.toLowerCase().replace(/^\/fushi\s+/, "");
  const c = COMMANDS.find((x) => x.verb === v || (v === "what's" && x.verb === "running"));
  if (!c) return undefined;
  return `\`${c.usage}\` — ${c.detail}${c.where === "dm" ? " (in our DM)" : ""}\nExample: \`${c.example}\``;
}

/** The closest known command to `verb`: edit distance at most 2, or a prefix of one. */
export function closestCommand(verb: string): string | undefined {
  const v = verb.toLowerCase();
  let best: { verb: string; d: number } | undefined;
  for (const c of COMMANDS) {
    const d = c.verb.startsWith(v) && v.length >= 2 ? 0.5 : editDistance(v, c.verb);
    if (d <= 2 && (!best || d < best.d)) best = { verb: c.verb, d };
  }
  return best?.verb;
}

export const KNOWN_VERBS = new Set(COMMANDS.map((c) => c.verb));
