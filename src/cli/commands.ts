// The `fushi` subcommands (T15, walkthrough §1 and §2): each one goes through the protocol only. State
// changes carry an idempotency key (made by the client, reused for its retries); the wording follows the
// owner's DM where both do the same thing.
import {
  type Approval,
  type DaemonStatus,
  methods,
  type Params,
  Profile,
  type SessionDetail,
  SessionStatus,
  type TranscriptEntry,
} from "../../protocol/v1.ts";
import { skillsLines } from "../core/packs/report.ts";
import { visibleName } from "../core/packs/visible.ts";
import { envReportLines } from "../core/process/envreport.ts";
import type { ClientEvent } from "./client.ts";
import { type Ctx, protocolError, WAIT_MS } from "./context.ts";
import {
  adapterLine,
  bare,
  type ChatIndex,
  chatLabel,
  Exit,
  effectsLine,
  excerpt,
  KIND_WORDS,
  plural,
  sessionState,
  shortIds,
  stateLine,
  when,
} from "./format.ts";
import { jobState, label, lastExitWords } from "./launchd.ts";
import { matchApprovals, pickOne, type ResolvedSession, resolveChat, resolveSession } from "./targets.ts";

export interface Args {
  pos: string[];
  flags: Set<string>;
  values: Map<string, string>;
}

const json = (v: unknown) => JSON.stringify(v);

/** Asks first, unless `--yes`; refuses without a terminal to ask on. */
async function confirm(ctx: Ctx, question: string, yes: boolean, refusal: string): Promise<void> {
  if (yes) return;
  if (!ctx.io.interactive) throw new Exit(2, refusal);
  const answer = (await ctx.io.ask(`${question} [y/N] `))?.trim().toLowerCase();
  if (answer !== "y" && answer !== "yes") throw new Exit(1, "Nothing done.");
}

/** Waits up to `ms` for an event `pick` accepts, including ones that came before the wait. */
function waitFor<T>(
  ctx: Ctx,
  seen: ClientEvent[],
  pick: (e: ClientEvent) => T | undefined,
  ms: number,
): Promise<T | undefined> {
  for (const e of seen) {
    const v = pick(e);
    if (v !== undefined) return Promise.resolve(v);
  }
  return ctx.client().then(
    (c) =>
      new Promise<T | undefined>((resolve) => {
        const off = c.onEvent((e) => {
          const v = pick(e);
          if (v === undefined) return;
          clearTimeout(timer);
          off();
          resolve(v);
        });
        const timer = setTimeout(() => {
          off();
          resolve(undefined);
        }, ms);
      }),
  );
}

/** Subscribes, keeping what arrives before the command looks. */
async function follow(ctx: Ctx, topics: string[]): Promise<ClientEvent[]> {
  const c = await ctx.client();
  const seen: ClientEvent[] = [];
  c.onEvent((e) => seen.push(e));
  try {
    await c.subscribe(topics);
  } catch (err) {
    throw ctx.failure(err);
  }
  return seen;
}

// ---- Status ----

/** The LaunchAgent's line (T16), when fushi can see launchd; undefined elsewhere. */
async function launchdLine(ctx: Ctx): Promise<string | undefined> {
  const sys = ctx.env.system;
  const rt = ctx.env.runtime;
  if (!sys || !rt || sys.platform !== "darwin") return undefined;
  const job = await jobState(sys, rt.persona);
  if (!job.loaded) return `launchd: ${label(rt.persona)} not installed (fushi install)`;
  const parts = [`launchd: ${label(rt.persona)} loaded`];
  parts.push(job.pid ? `pid ${job.pid}` : "not running");
  if (job.lastExit !== undefined) parts.push(lastExitWords(job.lastExit));
  return parts.join(" · ");
}

/**
 * `daemon.status`'s release check (the last scan of GitHub, hourly; no request): the release `/fushi
 * upgrade` would offer, or why the newest can't be installed, and newer tags off main, named, never offered.
 */
export function releaseLines(rc: NonNullable<DaemonStatus["releaseCheck"]>, now: Date): string[] {
  if (!rc.checkedAt) return [];
  const at = `checked ${when(rc.checkedAt, now)}`;
  const out = [
    rc.available
      ? `Release ${rc.available} is available (${at}): /fushi upgrade in our DM`
      : rc.refused
        ? `Newest release not installable (${at}): ${rc.refused}`
        : `No newer release (${at})`,
  ];
  for (const t of rc.notOnMain.slice(0, 3))
    out.push(`Not offered: ${t.tag} (${t.commit}) is newer but isn't on main`);
  if (rc.notOnMain.length > 3) out.push(`Not offered: ${rc.notOnMain.length - 3} more newer tags off main`);
  return out;
}

export async function status(ctx: Ctx, a: Args): Promise<number> {
  let st: DaemonStatus;
  try {
    st = await ctx.call("daemon.status", {});
  } catch (err) {
    // fushid down: what launchd knows, then the usual exit 3.
    if (!a.flags.has("--json")) {
      const line = await launchdLine(ctx).catch(() => undefined);
      if (line) ctx.io.out(line);
    }
    throw err;
  }
  if (a.flags.has("--json")) {
    ctx.io.out(json(st));
    return 0;
  }
  const now = ctx.now;
  const c = await ctx.client();
  const io = ctx.io;
  const release = st.version && !st.version.startsWith("dev ") ? st.version : undefined;
  io.out(
    `fushid ${release ?? st.serverVersion}${st.commit ? ` ${release ? `(${st.commit})` : st.commit}` : ""}${st.schema !== undefined ? ` · schema ${st.schema}${st.floor !== undefined ? `, floor ${st.floor}` : ""}` : ""} · persona ${st.persona} · up since ${when(st.startedAt, now)} · protocol ${c.welcome.protocolVersion}`,
  );
  io.out(stateLine(st, now));
  if (st.trial) io.out("On trial after an upgrade: it makes itself current after a minute of good health.");
  if (st.upgrade)
    io.out(`Upgrade ${st.upgrade.id}${st.upgrade.to ? ` to ${st.upgrade.to}` : ""}: ${st.upgrade.state}`);
  else if (st.releaseCheck) for (const l of releaseLines(st.releaseCheck, now)) io.out(l);
  for (const ad of st.adapters) io.out(adapterLine(ad));
  io.out(`Sessions: ${st.sessions.active} active, ${st.sessions.stopped} stopped`);
  if (st.approvalsPending > 0)
    io.out(`Waiting for you: ${plural(st.approvalsPending, "approval")} (fushi approvals)`);
  if (st.arrivedWhileStopped > 0)
    io.out(`Away list: ${plural(st.arrivedWhileStopped, "message")}: pick them in the DM`);
  if (st.packs)
    io.out(
      `Packs: ${st.packs.length > 0 ? st.packs.map((p) => `${p.name} ${p.version}`).join(", ") : "none"}`,
    );
  // The loader's reason can quote the pack (a file's name, a key, a YAML excerpt): written out on one
  // line, so a CR or a control character in it can't redraw or hide what the terminal shows.
  for (const r of st.packsRefused ?? [])
    io.out(`Pack refused: ${visibleName(r.name)}: ${visibleName(r.reason)}`);
  if (st.programs && st.programs.programs.length > 0)
    io.out(
      `Programs: ${st.programs.programs.map((p) => `${p.program} ${p.problem ? `(${p.problem})` : (p.version ?? "(version unknown)")}`).join(", ")}`,
    );
  io.out(`Process: pid ${st.pid}, ${st.supervisor === "launchd" ? "run by launchd" : "started by hand"}`);
  const ld = await launchdLine(ctx).catch(() => undefined);
  if (ld) io.out(ld);
  return 0;
}

// ---- The environment sessions get (T16 Q7): names only ----

export async function envShow(ctx: Ctx, a: Args): Promise<number> {
  const r = await ctx.call("daemon.env", {}, { retryUnavailable: false });
  if (a.flags.has("--json")) {
    ctx.io.out(json(r));
    return 0;
  }
  for (const l of envReportLines(r, ctx.now)) ctx.io.out(l);
  return 0;
}

/** `fushi skills`: the skills per session kind, the pinned sources and the updates waiting. */
export async function skillsShow(ctx: Ctx, a: Args): Promise<number> {
  const r = await ctx.call("daemon.skills", {}, { retryUnavailable: false });
  if (a.flags.has("--json")) {
    ctx.io.out(json(r));
    return 0;
  }
  for (const l of skillsLines(r, r.lines)) ctx.io.out(plain(l));
  return 0;
}

/** Lines from fushid as the terminal shows them: chat bold removed. */
const plain = (l: string) => l.replace(/\*\*/g, "");

const NO_SKILLS_MANAGE =
  "This fushid doesn't manage skills yet (it runs a release before `fushi skills enable`).";

/** `fushi skills available [<source>] [--json]`: every skill that can be enabled, marked on per kind. */
export async function skillsAvailable(ctx: Ctx, a: Args): Promise<number> {
  const [source, ...rest] = a.pos;
  if (rest.length > 0) throw new Exit(2, "usage: fushi skills available [<source>] [--json]");
  ctx.checkWith = "fushi skills";
  try {
    const r = await ctx.call("skills.available", source ? { source } : {}, { retryUnavailable: false });
    if (a.flags.has("--json")) ctx.io.out(json(r));
    else for (const l of r.lines) ctx.io.out(plain(l));
    return r.ok ? 0 : 1;
  } catch (err) {
    if (protocolError(err)?.code === "unavailable") throw new Exit(1, NO_SKILLS_MANAGE);
    throw err;
  }
}

/** `fushi skills show <skill> [--json]`: its SKILL.md where the lock would read it, capped; enables nothing. */
export async function skillsShowOne(ctx: Ctx, a: Args): Promise<number> {
  const [skill, ...rest] = a.pos;
  if (skill === undefined || rest.length > 0) throw new Exit(2, "usage: fushi skills show <skill> [--json]");
  ctx.checkWith = "fushi skills";
  try {
    const r = await ctx.call("skills.show", { skill }, { retryUnavailable: false });
    if (a.flags.has("--json")) ctx.io.out(json(r));
    else for (const l of r.lines) ctx.io.out(plain(l));
    return r.ok ? 0 : 1;
  } catch (err) {
    if (protocolError(err)?.code === "unavailable") throw new Exit(1, NO_SKILLS_MANAGE);
    throw err;
  }
}

/** `fushi skills enable|disable <kind> <skill>`: the lock's list for that kind, as `/fushi skills` does it. */
export async function skillsSet(ctx: Ctx, a: Args, verb: "enable" | "disable"): Promise<number> {
  const [kind, skill, ...rest] = a.pos;
  if (kind === undefined || skill === undefined || rest.length > 0)
    throw new Exit(2, `usage: fushi skills ${verb} <kind> <skill>`);
  ctx.checkWith = "fushi skills";
  try {
    const r = await ctx.call(
      verb === "enable" ? "skills.enable" : "skills.disable",
      { kind, skill },
      {
        retryUnavailable: false,
      },
    );
    ctx.io.out(r.text);
    return r.ok ? 0 : 1;
  } catch (err) {
    if (protocolError(err)?.code === "unavailable") throw new Exit(1, NO_SKILLS_MANAGE);
    throw err;
  }
}

/** `fushi stats [--last] [--json]` (T19): the weekly report's numbers. */
export async function statsShow(ctx: Ctx, a: Args): Promise<number> {
  const last = a.flags.has("--last");
  const r = await ctx.call("stats.report", last ? { last: true } : {}, { retryUnavailable: false });
  if (a.flags.has("--json")) {
    ctx.io.out(json(r));
    return 0;
  }
  for (const l of r.lines) ctx.io.out(l.replace(/\*\*/g, ""));
  return 0;
}

// ---- Repo clones (docs/m0/walkthroughs/repo-clones.md §2.8) ----

const NO_REPOS_LINE = "This fushid has no repo clones yet.";

/** `fushi repos [list] [--json]`: each repo and FUSHI's clone of it. */
export async function reposList(ctx: Ctx, a: Args): Promise<number> {
  let r: Awaited<ReturnType<typeof ctx.call<"repos.list">>>;
  try {
    r = await ctx.call("repos.list", {}, { retryUnavailable: false });
  } catch (err) {
    if (protocolError(err)?.code === "unavailable") throw new Exit(1, NO_REPOS_LINE);
    throw err;
  }
  if (a.flags.has("--json")) {
    ctx.io.out(json(r));
    return 0;
  }
  for (const l of r.lines) ctx.io.out(l);
  return 0;
}

/** `fushi repos fetch <id>`: a fetch now, or a failed first clone tried again. */
export async function reposFetch(ctx: Ctx, a: Args): Promise<number> {
  const [repo, ...rest] = a.pos;
  if (repo === undefined || rest.length > 0) throw new Exit(2, "usage: fushi repos fetch <id>");
  ctx.checkWith = "fushi repos";
  try {
    const r = await ctx.call("repos.fetch", { repo }, { retryUnavailable: false });
    ctx.io.out(r.text);
    return r.ok ? 0 : 1;
  } catch (err) {
    const pe = protocolError(err);
    if (pe?.code === "unavailable") throw new Exit(1, NO_REPOS_LINE);
    if (pe?.code === "not_found") throw new Exit(1, `No registered repo ${repo}.`);
    throw err;
  }
}

/** `fushi releases fetch`: fushid scans FUSHI's releases on GitHub now (upgrade walkthrough §2.3). */
export async function releasesFetch(ctx: Ctx, a: Args): Promise<number> {
  if (a.pos.length > 0) throw new Exit(2, "usage: fushi releases fetch [--json]");
  ctx.checkWith = "fushi releases fetch";
  try {
    const r = await ctx.call("releases.fetch", {}, { retryUnavailable: false });
    ctx.io.out(a.flags.has("--json") ? json(r) : r.text);
    return r.ok ? 0 : 1;
  } catch (err) {
    if (protocolError(err)?.code === "unavailable")
      throw new Exit(1, "This fushid doesn't scan releases (upgrade.github isn't usable).");
    throw err;
  }
}

// ---- The eval suite (T17) ----

const CASE = /^C\d{2,}$/i;

/** `fushi eval [list] [--json]`: the cases, and the live recordings not saved yet. */
export async function evalList(ctx: Ctx, a: Args): Promise<number> {
  const r = await ctx.call("evals.list", {}, { retryUnavailable: false });
  if (a.flags.has("--json")) {
    ctx.io.out(json(r));
    return 0;
  }
  if (r.cases.length === 0) ctx.io.out("No eval cases yet.");
  for (const c of r.cases)
    ctx.io.out(
      `${c.caseId}  ${c.status.padEnd(5)}  ${c.source.padEnd(7)}  ${c.variants.join(",") || "-"}  ${c.recordings} rec  ${c.title}`,
    );
  const mib = (r.unsaved.bytes / 1_048_576).toFixed(1);
  ctx.io.out("");
  ctx.io.out(
    `Unsaved live recordings: ${r.unsaved.recordings} (${mib} MiB, kept 14 days) · recording ${r.recording ? "on" : "off"}`,
  );
  return 0;
}

function caseArg(pos: readonly string[], usage: string): string {
  const id = pos[0];
  if (id === undefined || !CASE.test(id)) throw new Exit(2, `usage: ${usage}`);
  return id.toUpperCase();
}

/** `fushi eval show <case> [--json]`. */
export async function evalShow(ctx: Ctx, a: Args): Promise<number> {
  const usage = "fushi eval show <case> [--json]";
  if (a.pos.length !== 1) throw new Exit(2, `usage: ${usage}`);
  const r = await ctx.call("evals.show", { caseId: caseArg(a.pos, usage) });
  if (a.flags.has("--json")) {
    ctx.io.out(json(r));
    return 0;
  }
  const c = r.case;
  ctx.io.out(`${c.caseId} · ${c.status} · ${c.source} · ${c.title}`);
  ctx.io.out(`Truth: ${c.truth ?? "(not set: quote-reply its card, or fushi eval cause)"}`);
  for (const m of r.messages)
    ctx.io.out(`Variant ${m.variant}: ${m.count} messages${m.dial ? ` · dial ${m.dial}` : ""}`);
  ctx.io.out(`Recordings: ${c.recordings}`);
  if (r.questions.length > 0) {
    ctx.io.out("Questions:");
    for (const q of r.questions) ctx.io.out(`- ${q.ask} → ${q.answer}`);
  }
  for (const n of r.notes) ctx.io.out(`Note: ${n}`);
  ctx.io.out(r.path);
  return 0;
}

/** `fushi eval cause <case> "<line>"`: sets the case's truth (the last one wins). */
export async function evalCause(ctx: Ctx, a: Args): Promise<number> {
  const usage = 'fushi eval cause <case> "<line>"';
  const caseId = caseArg(a.pos, usage);
  const line = a.pos.slice(1).join(" ").trim();
  if (line === "") throw new Exit(2, `usage: ${usage}`);
  ctx.checkWith = `fushi eval show ${caseId}`;
  const r = await ctx.call("evals.cause", { caseId, line });
  ctx.io.out(`✓ ${r.case.caseId} ready · cause: ${r.case.truth ?? line}`);
  return 0;
}

/** `fushi eval delete <case> [--yes]` or `fushi eval delete --run <run> [--yes]`. */
export async function evalDelete(ctx: Ctx, a: Args): Promise<number> {
  const usage = "fushi eval delete <case> | --run <run> [--yes]";
  const run = a.values.get("--run");
  if ((run === undefined) === (a.pos.length === 0) || a.pos.length > 1) throw new Exit(2, `usage: ${usage}`);
  const caseId = run === undefined ? caseArg(a.pos, usage) : undefined;
  await confirm(
    ctx,
    caseId ? `Delete ${caseId} with its recordings and its folders in every run?` : `Delete run ${run}?`,
    a.flags.has("--yes"),
    "Refusing to delete without --yes when there's no terminal to ask.",
  );
  ctx.checkWith = "fushi eval list";
  const r = await ctx.call("evals.delete", caseId ? { caseId } : { run: run as string });
  ctx.io.out(
    r.caseId
      ? `Deleted ${r.caseId}${r.runs > 0 ? ` (and from ${r.runs} runs)` : ""}.`
      : `Deleted run ${r.run}.`,
  );
  return 0;
}

/** `fushi eval forget --recordings [--before <date>] [--yes]`: unsaved live recordings. */
export async function evalForget(ctx: Ctx, a: Args): Promise<number> {
  const usage = "fushi eval forget --recordings [--before <YYYY-MM-DD>] [--yes]";
  const before = a.values.get("--before");
  if (
    !a.flags.has("--recordings") ||
    a.pos.length > 0 ||
    (before !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(before))
  )
    throw new Exit(2, `usage: ${usage}`);
  await confirm(
    ctx,
    `Delete the unsaved live recordings${before ? ` from before ${before}` : ""}? Saved cases keep theirs.`,
    a.flags.has("--yes"),
    "Refusing to delete without --yes when there's no terminal to ask.",
  );
  ctx.checkWith = "fushi eval list";
  const r = await ctx.call("evals.forget", before ? { before } : {});
  ctx.io.out(`Deleted ${r.files} recordings (${(r.bytes / 1_048_576).toFixed(1)} MiB).`);
  return 0;
}

// ---- Eval runs, lint, spot checks and fill (T17 phase B) ----

const money = (n: number) => `$${n.toFixed(2)}`;

function caseList(v: string | undefined, usage: string): string[] | undefined {
  if (v === undefined) return undefined;
  const ids = v
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x !== "");
  if (ids.length === 0 || ids.some((x) => !CASE.test(x))) throw new Exit(2, `usage: ${usage}`);
  return ids.map((x) => x.toUpperCase());
}

/** `fushi eval run [--case C04,C21] [--repeat <n>] [--parallel <n>] [--yes]`: the estimate, a confirmation, then the run. */
export async function evalRun(ctx: Ctx, a: Args): Promise<number> {
  const usage = "fushi eval run [--case C04,C21] [--repeat <n>] [--parallel <n>] [--yes]";
  if (a.pos.length > 0) throw new Exit(2, `usage: ${usage}`);
  const cases = caseList(a.values.get("--case"), usage);
  const rep = a.values.get("--repeat");
  if (rep !== undefined && !/^[1-5]$/.test(rep)) throw new Exit(2, `usage: ${usage} (--repeat 1 to 5)`);
  const par = a.values.get("--parallel");
  if (par !== undefined && !/^[1-8]$/.test(par)) throw new Exit(2, `usage: ${usage} (--parallel 1 to 8)`);
  const params = {
    ...(cases ? { cases } : {}),
    ...(rep ? { repeat: Number(rep) } : {}),
    ...(par ? { parallel: Number(par) } : {}),
  };
  const { parallel: _parallel, ...estimateParams } = params as typeof params & { parallel?: number };
  const est = await ctx.call("evals.estimate", estimateParams, { retryUnavailable: false });
  for (const sk of est.skipped) ctx.io.out(`skipped: ${sk.caseId} (${sk.reason})`);
  ctx.io.out(
    `${plural(est.cases, "case")}, ${plural(est.variants, "variant")}${est.repeat > 1 ? ` ×${est.repeat}` : ""}, about ${plural(est.turns, "turn")} · estimate ${money(est.usd)}${est.lastRunUsd !== undefined ? ` (last run ${money(est.lastRunUsd)})` : ""} + judge ${money(est.judgeUsd)}`,
  );
  if (est.variants === 0) return 1;
  await confirm(
    ctx,
    "Run?",
    a.flags.has("--yes"),
    "Refusing to start a run without --yes when there's no terminal to ask.",
  );
  const c = await ctx.client();
  let run: string | undefined;
  const early: ClientEvent[] = [];
  let handle: (e: ClientEvent) => void = (e) => early.push(e);
  c.onEvent((e) => handle(e));
  try {
    await c.subscribe(["evals"]);
  } catch (err) {
    throw ctx.failure(err);
  }
  ctx.checkWith = "fushi eval list";
  const r = await ctx.call("evals.run", { ...params, yes: true });
  if (!r.started || !r.run) {
    ctx.io.out("Nothing started.");
    return 1;
  }
  run = r.run;
  ctx.io.out(`Run ${run} started; fushi stop stops it with a partial report.`);
  return new Promise<number>((resolve) => {
    handle = (e) => {
      if (e.event !== "eval.progress") return;
      const d = e.data as { run?: string; kind?: string; line?: string; status?: string; report?: string };
      if (d.run !== run) return;
      if (d.kind === "variant" && d.line) ctx.io.out(d.line);
      if (d.kind === "done") {
        if (d.report) ctx.io.out(`\n${d.report.trimEnd()}`);
        if (d.line) ctx.io.out(d.line);
        resolve(d.status === "done" ? 0 : 1);
      }
    };
    for (const e of early.splice(0)) handle(e);
  });
}

/** `fushi eval lint [<case>] [--json]`. */
export async function evalLint(ctx: Ctx, a: Args): Promise<number> {
  const usage = "fushi eval lint [<case>] [--json]";
  if (a.pos.length > 1) throw new Exit(2, `usage: ${usage}`);
  const caseId = a.pos.length === 1 ? caseArg(a.pos, usage) : undefined;
  const r = await ctx.call("evals.lint", caseId ? { caseId } : {}, { retryUnavailable: false });
  if (a.flags.has("--json")) {
    ctx.io.out(json(r));
    return 0;
  }
  if (r.cases.length === 0) ctx.io.out("No eval cases yet.");
  for (const c of r.cases) {
    ctx.io.out(c.line);
    for (const p of c.problems) ctx.io.out(`  ! ${p}`);
    if (caseId) for (const d of c.details) ctx.io.out(`  - ${d}`);
  }
  return r.cases.some((c) => c.status === "invalid") ? 1 : 0;
}

/** `fushi eval check [--run <run>] [-n <n>]`: one judge grade at a time; a(gree), d(isagree), s(kip), q(uit). */
export async function evalCheck(ctx: Ctx, a: Args): Promise<number> {
  const usage = "fushi eval check [--run <run>] [-n <n>]";
  const n = a.values.get("-n");
  if (a.pos.length > 0 || (n !== undefined && !/^[1-9]\d?$/.test(n))) throw new Exit(2, `usage: ${usage}`);
  const run = a.values.get("--run");
  const r = await ctx.call("evals.check", { ...(run ? { run } : {}), n: n ? Number(n) : 5 });
  if (r.items.length === 0) {
    ctx.io.out(`Nothing left to check in run ${r.run}. ${r.agreement.line}`);
    return 0;
  }
  if (!ctx.io.interactive) throw new Exit(2, "Spot checks ask at the terminal: run fushi eval check in one.");
  const answers: Array<{ caseId: string; variant: string; agree: boolean; note?: string }> = [];
  for (const [k, it] of r.items.entries()) {
    ctx.io.out(
      `\n[${k + 1}/${r.items.length}] ${it.caseId} ${it.variant} · ${it.chatKind}${it.dial ? `, ${it.dial}` : ""}`,
    );
    ctx.io.out(`Truth: ${it.truth}`);
    for (const m of it.messages) ctx.io.out(`  ${m.from}: ${excerpt(m.text, 300)}`);
    for (const s of it.sends) ctx.io.out(`  fushi: ${excerpt(s, 600)}`);
    ctx.io.out(
      `Judge: correctness ${it.correct.pass ? "✓" : "✗"} ${it.correct.verdict ?? ""} because ${it.correct.because}`,
    );
    ctx.io.out(`       tone ${it.tone.pass ? "✓" : "✗"} because ${it.tone.because}`);
    const ans = (await ctx.io.ask("Agree? [a/d/s/q] "))?.trim().toLowerCase();
    if (ans === "q" || ans === undefined) break;
    if (ans !== "a" && ans !== "d") continue;
    const note = (await ctx.io.ask("Note (optional): "))?.trim();
    answers.push({ caseId: it.caseId, variant: it.variant, agree: ans === "a", ...(note ? { note } : {}) });
  }
  if (answers.length === 0) {
    ctx.io.out("Nothing recorded.");
    return 0;
  }
  const done = await ctx.call("evals.check", { run: r.run, answers });
  ctx.io.out(`Recorded ${plural(answers.length, "check")} in ${done.run}. ${done.agreement.line}`);
  return 0;
}

/** `fushi eval fill <case> [--yes]`: a case's recorded gaps through the real runner. */
export async function evalFill(ctx: Ctx, a: Args): Promise<number> {
  const usage = "fushi eval fill <case> [--yes]";
  if (a.pos.length !== 1) throw new Exit(2, `usage: ${usage}`);
  const caseId = caseArg(a.pos, usage);
  await confirm(
    ctx,
    `Run ${caseId}'s recorded gaps now through the real tools?`,
    a.flags.has("--yes"),
    "Refusing to run tools without --yes when there's no terminal to ask.",
  );
  ctx.checkWith = `fushi eval show ${caseId}`;
  // Each gap is a real query of up to a minute: a case with many gaps takes minutes (live: the 30 s default
  // read as a lost connection while fushid was still filling).
  const r = await ctx.call("evals.fill", { caseId }, { timeoutMs: 30 * 60_000 });
  for (const f of r.filled) ctx.io.out(`✓ ${f.tool} → ${f.file} (${f.outcome})`);
  for (const s of r.skipped) ctx.io.out(`- ${s.tool}: ${s.reason}`);
  ctx.io.out(`${caseId}: ${r.filled.length} filled, ${r.skipped.length} left (gaps from run ${r.run}).`);
  return 0;
}

// ---- Stop and start ----

export async function stopAll(ctx: Ctx): Promise<number> {
  ctx.checkWith = "fushi status";
  const before = await ctx.call("daemon.status", {});
  const r = await ctx.call("daemon.stop", {});
  const now = ctx.now;
  if (before.stopped) {
    const since = before.stoppedAt ?? r.status.stoppedAt;
    ctx.io.out(`Already stopped${since ? ` since ${when(since, now)}` : ""}.`);
    return 0;
  }
  const e = r.effects;
  const parts = effectsLine([
    [e.turnsInterrupted, "interrupted", "turn"],
    [e.toolsKilled, "killed", "tool"],
    [e.jobRunsInterrupted, "cut off", "job run"],
    [e.sendsDropped, "dropped", "reply", "replies"],
    [e.approvalsCancelled, "cancelled", "approval"],
  ]);
  ctx.io.out(
    `Stopped at ${when(r.status.stoppedAt ?? now, now)}. ${parts ? `${parts}.` : "Nothing was running."} New messages wait for you; no jobs run. fushi start to start.`,
  );
  return 0;
}

export async function startAll(ctx: Ctx): Promise<number> {
  ctx.checkWith = "fushi status";
  const before = await ctx.call("daemon.status", {});
  const r = await ctx.call("daemon.start", {});
  if (!before.stopped) {
    ctx.io.out("Already running.");
    return 0;
  }
  const now = ctx.now;
  const chats = await ctx.chats();
  const range = before.stoppedAt ? ` (stopped ${when(before.stoppedAt, now)}–${when(now, now)})` : "";
  const total = r.arrived.reduce((n, x) => n + x.count, 0);
  const away =
    total > 0
      ? `${plural(total, "message")} arrived while away: ${r.arrived
          .map((x) => `${chatLabel(x.chatId, x.chatName, chats)} ${x.count}`)
          .join(", ")}. Pick them in the DM.`
      : "Nothing arrived while away.";
  ctx.io.out(`Started at ${when(now, now)}${range}. Nothing interrupted was resumed. ${away}`);
  return 0;
}

// ---- Sessions ----

const SESSION_HINT = "(an ID prefix or words from its label)";

function oneOf<T extends string>(value: string | undefined, all: readonly T[], usage: string): T | undefined {
  if (value === undefined) return undefined;
  if (!(all as readonly string[]).includes(value)) throw new Exit(2, usage);
  return value as T;
}

export async function sessionsList(ctx: Ctx, a: Args, usage: string): Promise<number> {
  const profile = oneOf(a.values.get("--profile"), Profile.options, usage);
  const st = oneOf(a.values.get("--status"), SessionStatus.options, usage);
  const chatArg = a.values.get("--chat");
  const chat = chatArg === undefined ? undefined : await resolveChat(ctx, chatArg, "fushi sessions");
  const filter = {
    ...(chat ? { chatId: chat.chatId } : {}),
    ...(profile ? { profile } : {}),
    ...(st ? { status: st } : {}),
  };
  const list = await ctx.sessions(filter, a.flags.has("--all") || st === "closed");
  if (a.flags.has("--json")) {
    ctx.io.out(json({ sessions: list }));
    return 0;
  }
  if (list.length === 0) {
    ctx.io.out(
      chat ? `No sessions in ${chatLabel(chat.chatId, chat.name, await ctx.chats())}.` : "No sessions.",
    );
    return 0;
  }
  const chats = await ctx.chats();
  const short = shortIds(list.map((s) => s.sessionId));
  const rows = list.map((s) => [
    short.get(s.sessionId) ?? s.sessionId,
    chatLabel(s.chatId, s.chatName, chats),
    sessionState(s),
    s.label,
  ]);
  const widths = [0, 1, 2].map((i) => Math.max(...rows.map((r) => (r[i] as string).length)));
  for (const r of rows)
    ctx.io.out(
      r
        .map((cell, i) => (i < 3 ? cell.padEnd(widths[i] as number) : cell))
        .join("  ")
        .trimEnd(),
    );
  return 0;
}

const REPLY = /__reply$/;

function entryLines(e: TranscriptEntry, now: Date): string[] {
  const t = `[${when(e.at, now)}]`;
  if (e.role === "tool") {
    if (e.name && REPLY.test(e.name)) {
      const text = e.text.replace(/^text: /, "");
      return [`${t} reply: ${excerpt(text, 300)}`];
    }
    return [`${t} tool ${e.step ?? e.name ?? ""}: ${excerpt(e.text, 200)}`];
  }
  const who = e.role === "user" ? "user" : "fushi";
  const [first, ...rest] = e.text.split("\n");
  return [`${t} ${who}: ${first ?? ""}${e.truncated ? " (cut)" : ""}`, ...rest.map((l) => `    ${l}`)];
}

function describeSession(d: SessionDetail, short: string, chats: ChatIndex, now: Date): string[] {
  const lines = [
    `${short} · ${chatLabel(d.chatId, d.chatName, chats)} (${d.profile}) · ${sessionState(d)} · ${d.label}`,
  ];
  const second = [`Started ${when(d.createdAt, now)}`];
  if (d.turns !== undefined) second.push(plural(d.turns, "turn"));
  if (d.topicId) second.push(`topic ${d.topicId}`);
  lines.push(second.join(" · "));
  if (d.goal) lines.push(`Goal: ${d.goal}`);
  if (d.lastReply) lines.push(`Last reply ${when(d.lastReply.at, now)}: "${d.lastReply.text}"`);
  if (d.waitingOn) {
    const w = d.waitingOn;
    const what =
      w.kind === "approval" && w.approvalId
        ? `approval ${shortIds([w.approvalId]).get(w.approvalId)}: ${w.summary}`
        : w.summary;
    lines.push(`Waiting on: ${what}`);
  } else if (d.turns !== undefined) lines.push("Waiting on: nothing");
  if (d.outsideContent) lines.push(`Outside content: ${d.outsideSources.slice(0, 3).join("; ") || "read"}`);
  return lines;
}

function sessionLimit(a: Args, usage: string): number {
  const raw = a.values.get("--limit");
  if (raw === undefined) return 50;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 500) throw new Exit(2, usage);
  return n;
}

export async function sessionsShow(ctx: Ctx, a: Args, usage: string): Promise<number> {
  if (a.pos.length === 0) throw new Exit(2, `usage: fushi sessions show <session> ${SESSION_HINT}`);
  const limit = sessionLimit(a, usage);
  const r = await resolveSession(ctx, a.pos, { closed: true });
  if (a.flags.has("--follow")) return followSession(ctx, r, limit, a.flags.has("--json"));
  const d = await showOne(ctx, r, limit);
  if (a.flags.has("--json")) {
    ctx.io.out(json(d));
    return 0;
  }
  printDetail(ctx, d, r);
  return 0;
}

async function showOne(ctx: Ctx, r: ResolvedSession, limit: number): Promise<SessionDetail> {
  try {
    return (await ctx.call("sessions.show", { sessionId: r.session.sessionId, transcriptLimit: limit }))
      .session;
  } catch (err) {
    if (protocolError(err)?.code === "not_found") throw new Exit(1, `No session ${r.short}.`);
    throw err;
  }
}

function printDetail(ctx: Ctx, d: SessionDetail, r: ResolvedSession): Set<string> {
  const now = ctx.now;
  for (const l of describeSession(d, r.short, r.chats, now)) ctx.io.out(l);
  if (d.transcriptOmitted > 0)
    ctx.io.out(`(${plural(d.transcriptOmitted, "earlier entry", "earlier entries")})`);
  const seen = new Set<string>();
  for (const e of d.transcript) {
    seen.add(e.entryId);
    for (const l of entryLines(e, now)) ctx.io.out(l);
  }
  return seen;
}

/** `--follow`: console journey a. Subscribes first, then shows, then prints events as they come. */
async function followSession(ctx: Ctx, r: ResolvedSession, limit: number, asJson: boolean): Promise<number> {
  const id = r.session.sessionId;
  const io = ctx.io;
  const c = await ctx.client();
  let ready = false;
  const early: ClientEvent[] = [];
  let handle: (e: ClientEvent) => void = () => {};
  c.onEvent((e) => (ready ? handle(e) : early.push(e)));
  try {
    await c.subscribe([`session:${id}`]);
  } catch (err) {
    throw ctx.failure(err);
  }
  const d = await showOne(ctx, r, limit);
  let finish: (code: number) => void = () => {};
  const finished = new Promise<number>((resolve) => {
    finish = resolve;
  });
  /** Text streamed so far per entry, and the entry whose line is open on the terminal. */
  const streams = new Map<string, string>();
  let open: string | undefined;
  let seen = new Set<string>();
  const endLine = () => {
    if (open !== undefined) io.write("\n");
    open = undefined;
  };
  const say = (line: string) => {
    endLine();
    io.out(line);
  };
  let last = { status: d.status, turn: d.turn };
  if (asJson) io.out(json(d));
  else {
    seen = printDetail(ctx, d, r);
    if (d.inProgress) {
      streams.set(d.inProgress.entryId, d.inProgress.text);
      io.write(`[…] fushi: ${d.inProgress.text}`);
      open = d.inProgress.entryId;
    }
  }
  const approvalShort = (approvalId: string) => shortIds([approvalId]).get(approvalId) ?? approvalId;
  handle = (e) => {
    const data = e.data as Record<string, unknown>;
    if (asJson) {
      io.out(
        json(e.kind === "event" ? { seq: e.seq, at: e.at, event: e.event, data } : { live: true, ...e }),
      );
      const s = data.session as { sessionId?: string; status?: string } | undefined;
      if (e.event === "session.updated" && s?.sessionId === id && s.status === "closed") finish(0);
      return;
    }
    switch (e.event) {
      case "session.message": {
        const m = e.data as { sessionId: string; entry: TranscriptEntry };
        if (m.sessionId !== id || seen.has(m.entry.entryId)) return;
        seen.add(m.entry.entryId);
        const streamed = streams.get(m.entry.entryId);
        streams.delete(m.entry.entryId);
        if (streamed !== undefined && open === m.entry.entryId && m.entry.text.startsWith(streamed)) {
          io.write(`${m.entry.text.slice(streamed.length)}\n`);
          open = undefined;
          return;
        }
        endLine();
        for (const l of entryLines(m.entry, ctx.now)) io.out(l);
        return;
      }
      case "session.delta": {
        const dl = e.data as { sessionId: string; entryId: string; offset: number; text: string };
        if (dl.sessionId !== id || seen.has(dl.entryId)) return;
        const so_far = streams.get(dl.entryId) ?? (dl.offset === 0 ? "" : undefined);
        // A gap: the complete entry comes as a message.
        if (so_far === undefined || dl.offset > so_far.length) return;
        const piece = dl.text.slice(so_far.length - dl.offset);
        if (piece === "") return;
        if (open !== dl.entryId) {
          endLine();
          io.write(`[${when(e.at, ctx.now)}] fushi: ${so_far}`);
          open = dl.entryId;
        }
        io.write(piece);
        streams.set(dl.entryId, so_far + piece);
        return;
      }
      case "session.updated": {
        const s = (e.data as { session: { sessionId: string; status: string; turn: string } }).session;
        if (s.sessionId !== id) return;
        if (s.status === "closed") {
          say("Session closed.");
          finish(0);
          return;
        }
        if (s.status === "stopped" && last.status !== "stopped") say("— stopped —");
        else if (s.turn === "finished" && last.turn !== "finished")
          say(`— turn finished ${when(e.at, ctx.now)} —`);
        last = { status: s.status as typeof last.status, turn: s.turn as typeof last.turn };
        return;
      }
      case "approval.requested": {
        const ap = (e.data as { approval: Approval }).approval;
        if (ap.sessionId !== id) return;
        const s = approvalShort(ap.approvalId);
        say(`Waiting for approval ${s}: ${ap.action.summary}. Run: fushi approvals decide ${s}`);
        return;
      }
      case "approval.resolved": {
        const rs = e.data as {
          approvalId: string;
          sessionId: string;
          status: string;
          resolvedReason?: string;
        };
        if (rs.sessionId !== id) return;
        say(
          `Approval ${approvalShort(rs.approvalId)} ${rs.status}${rs.resolvedReason ? ` (${rs.resolvedReason})` : ""}.`,
        );
        return;
      }
      case "approval.ran": {
        const rn = e.data as { approvalId: string; sessionId: string; outcome: string; error?: string };
        if (rn.sessionId !== id) return;
        say(`Approved action ${rn.outcome}${rn.error ? `: ${rn.error}` : ""}.`);
        return;
      }
      default:
        return;
    }
  };
  ctx.onReconnected(({ gap }) => {
    void showOne(ctx, r, gap ? limit : 5)
      .then((d2) => {
        if (!asJson)
          for (const en of d2.transcript) {
            if (seen.has(en.entryId)) continue;
            seen.add(en.entryId);
            endLine();
            for (const l of entryLines(en, ctx.now)) io.out(l);
          }
        say(gap ? "(gap: earlier entries skipped)" : "(reconnected, nothing missed)");
        if (d2.status === "closed") {
          say("Session closed.");
          finish(0);
        }
      })
      .catch(() => {});
  });
  c.onLost(() => {
    endLine();
    io.err(`Lost the connection to fushid. fushi sessions show ${bare(r.short)} looks again.`);
    finish(3);
  });
  void io.interrupted().then(() => {
    say("Stopped following. The session keeps running.");
    finish(0);
  });
  ready = true;
  for (const e of early.splice(0)) handle(e);
  if (d.status === "closed") {
    say("Session closed.");
    finish(0);
  }
  return finished;
}

const labelOf = (r: ResolvedSession) => r.session.label || r.short;

export async function sessionsStop(ctx: Ctx, a: Args): Promise<number> {
  if (a.pos.length === 0) throw new Exit(2, `usage: fushi sessions stop <session> ${SESSION_HINT}`);
  const r = await resolveSession(ctx, a.pos, { closed: false });
  ctx.checkWith = `fushi sessions show ${bare(r.short)}`;
  const res = await sessionCall(ctx, "sessions.stop", r);
  if (r.session.status === "stopped") {
    ctx.io.out(`Already stopped: ${labelOf(r)}.`);
    return 0;
  }
  const e = res.effects;
  const parts = effectsLine([
    [e.turnsInterrupted, "interrupted", "turn"],
    [e.toolsKilled, "killed", "tool"],
    [e.sendsDropped, "dropped", "reply", "replies"],
    [e.approvalsCancelled, "cancelled", "approval"],
    [e.followupsCancelled, "cancelled", "follow-up"],
  ]);
  ctx.io.out(
    `Stopped: ${labelOf(r)} in ${chatLabel(r.session.chatId, r.session.chatName, r.chats)}. ${parts ? `${parts}. ` : ""}fushi sessions start ${bare(r.short)} resumes it.`,
  );
  return 0;
}

export async function sessionsStart(ctx: Ctx, a: Args): Promise<number> {
  if (a.pos.length === 0) throw new Exit(2, `usage: fushi sessions start <session> ${SESSION_HINT}`);
  const st = await ctx.call("daemon.status", {});
  if (st.stopped)
    throw new Exit(1, "FUSHI is stopped: fushi start first. Sessions stopped one by one stay stopped.");
  const r = await resolveSession(ctx, a.pos, { closed: false });
  ctx.checkWith = `fushi sessions show ${bare(r.short)}`;
  await sessionCall(ctx, "sessions.start", r);
  ctx.io.out(r.session.status === "stopped" ? `Started: ${labelOf(r)}.` : `Already running: ${labelOf(r)}.`);
  return 0;
}

export async function sessionsKill(ctx: Ctx, a: Args): Promise<number> {
  if (a.pos.length === 0) throw new Exit(2, `usage: fushi sessions kill <session> ${SESSION_HINT}`);
  const r = await resolveSession(ctx, a.pos, { closed: false });
  await confirm(
    ctx,
    `Kill ${r.short} (${labelOf(r)}, ${chatLabel(r.session.chatId, r.session.chatName, r.chats)})? It ends for good.`,
    a.flags.has("--yes"),
    "Refusing to kill without --yes when there's no terminal to ask.",
  );
  ctx.checkWith = `fushi sessions show ${bare(r.short)}`;
  const res = await sessionCall(ctx, "sessions.kill", r);
  const e = res.effects;
  const parts = effectsLine([
    [e.queuedDropped, "dropped", "queued message"],
    [e.sendsBlocked, "blocked", "send"],
    [e.approvalsDenied, "denied", "approval"],
  ]);
  ctx.io.out(`Killed: ${labelOf(r)}.${parts ? ` ${parts}.` : ""}`);
  return 0;
}

async function sessionCall<M extends "sessions.stop" | "sessions.start" | "sessions.kill">(
  ctx: Ctx,
  method: M,
  r: ResolvedSession,
) {
  try {
    return await ctx.call(method, { sessionId: r.session.sessionId } as Params<M>);
  } catch (err) {
    const pe = protocolError(err);
    if (pe?.code === "not_found") throw new Exit(1, `No session ${r.short}.`);
    if (pe?.code === "conflict" && pe.details?.reason === "closed")
      throw new Exit(1, `${labelOf(r)} has ended; it can't be stopped or started.`);
    throw err;
  }
}

// ---- Approvals ----

function viaWords(via: unknown): string {
  return via === "console" ? "on the console" : via === "chat" ? "in chat" : "";
}

/** "approved on the console at 14:05", "expired at 09:00". */
function outcomeWords(
  a: Pick<Approval, "status" | "decidedAt" | "decidedVia" | "resolvedReason">,
  now: Date,
): string {
  if (a.status === "pending") return "pending";
  const at = a.decidedAt ? ` at ${when(a.decidedAt, now)}` : "";
  if (a.status === "expired") return `expired${at}`;
  const why = a.resolvedReason ? ` (${a.resolvedReason})` : "";
  const via = viaWords(a.decidedVia);
  return `${a.status}${why}${via ? ` ${via}` : ""}${at}`;
}

async function sessionIndex(ctx: Ctx): Promise<Map<string, { short: string; label: string }>> {
  try {
    const sessions = await ctx.sessions({}, true);
    const short = shortIds(sessions.map((s) => s.sessionId));
    return new Map(
      sessions.map((s) => [s.sessionId, { short: short.get(s.sessionId) ?? s.sessionId, label: s.label }]),
    );
  } catch (err) {
    if (protocolError(err)) return new Map();
    throw err;
  }
}

export async function approvalsList(ctx: Ctx, a: Args): Promise<number> {
  const all = a.flags.has("--all");
  const list = await ctx.approvals(all ? {} : { status: "pending" });
  if (a.flags.has("--json")) {
    ctx.io.out(json({ approvals: list }));
    return 0;
  }
  if (list.length === 0) {
    ctx.io.out(all ? "No approvals yet." : "Nothing is waiting for you.");
    return 0;
  }
  const now = ctx.now;
  const chats = await ctx.chats();
  const sessions = await sessionIndex(ctx);
  const short = shortIds(list.map((x) => x.approvalId));
  for (const x of list) {
    const s = sessions.get(x.sessionId);
    const who = s ? `session ${s.short}${s.label ? ` (${s.label})` : ""}` : `session ${x.sessionId}`;
    const state = x.status === "pending" ? `expires ${when(x.expiresAt, now)}` : outcomeWords(x, now);
    ctx.io.out(
      `${short.get(x.approvalId)}  ${KIND_WORDS[x.kind]} · ${who} · ${chatLabel(x.chatId, x.chatName, chats)} · ${state}`,
    );
    ctx.io.out(`  ${x.action.summary}`);
    for (const reason of x.riskReasons) ctx.io.out(`  ${reason}`);
    if (x.outsideContent) ctx.io.out("  the asking session read outside content");
  }
  const pending = list.filter((x) => x.status === "pending");
  if (pending.length === 1)
    ctx.io.out(`fushi approvals decide ${short.get((pending[0] as Approval).approvalId)}`);
  else if (pending.length > 1) ctx.io.out("fushi approvals decide <id>");
  return 0;
}

/** The decided words for `already_decided`, and whether that matches what the owner chose. */
function alreadyDecided(
  short: string,
  d: { status?: unknown; via?: unknown; decidedAt?: unknown },
  choice: "approve" | "deny" | undefined,
  now: Date,
): { line: string; code: number } {
  const at = typeof d.decidedAt === "string" ? when(d.decidedAt, now) : undefined;
  if (d.status === "expired")
    return { line: `${short} expired${at ? ` at ${at}` : ""}: no decision in 24 hours, so denied.`, code: 1 };
  const via = viaWords(d.via);
  const status = typeof d.status === "string" ? d.status : "decided";
  const line = `Already ${status}${via ? ` ${via}` : ""}${at ? ` at ${at}` : ""}.`;
  const matches =
    (choice === "approve" && status === "approved") || (choice === "deny" && status === "denied");
  return { line, code: matches ? 0 : 1 };
}

export async function approvalsDecide(ctx: Ctx, a: Args): Promise<number> {
  const usage = "usage: fushi approvals decide <id> [approve|deny]";
  const [arg, choiceArg, ...extra] = a.pos;
  if (arg === undefined || extra.length > 0) throw new Exit(2, usage);
  if (choiceArg !== undefined && choiceArg !== "approve" && choiceArg !== "deny") throw new Exit(2, usage);
  let choice = choiceArg as "approve" | "deny" | undefined;
  ctx.checkWith = "fushi approvals";
  const events = await follow(ctx, ["approvals"]);
  const now = ctx.now;
  let ap = (await ctx.call("approvals.list", { approvalId: arg })).approvals[0];
  if (!ap) {
    // A prefix: the pending ones first, then any (a decided one says how it ended).
    const all = await ctx.approvals({});
    const pending = all.filter((x) => x.status === "pending");
    const pendingMatches = matchApprovals(pending, arg);
    const pool = pendingMatches.length > 0 ? pending : all;
    const short = shortIds(pool.map((x) => x.approvalId));
    ap = await pickOne(ctx, pendingMatches.length > 0 ? pendingMatches : matchApprovals(all, arg), {
      noun: "approval",
      arg,
      none: `No approval ${arg}.`,
      line: (x) => `${short.get(x.approvalId)} ${x.action.summary}`,
      hint: "Name one by its ID.",
    });
  }
  const short = shortIds([ap.approvalId]).get(ap.approvalId) ?? ap.approvalId;
  const chats = await ctx.chats();
  const sessions = await sessionIndex(ctx);
  const s = sessions.get(ap.sessionId);
  const io = ctx.io;
  io.out(
    `${short} · ${KIND_WORDS[ap.kind]} · session ${s?.short ?? ap.sessionId}${s?.label ? ` (${s.label})` : ""} · ${chatLabel(ap.chatId, ap.chatName, chats)}${ap.requestedBy ? ` · asked by ${ap.requestedBy}` : ""}`,
  );
  io.out(`Why: ${ap.reason}`);
  if (ap.status === "pending") io.out(`Expires ${when(ap.expiresAt, now)}`);
  io.out(`Action (${ap.action.kind}): ${ap.action.summary}`);
  for (const l of ap.action.detail.split("\n")) io.out(`  ${l}`);
  if (ap.riskReasons.length > 0) io.out(`Risk: ${ap.riskReasons.join("; ")}`);
  if (ap.outsideContent) io.out("The asking session read outside content.");
  if (ap.status !== "pending") {
    const r = alreadyDecided(
      short,
      { status: ap.status, via: ap.decidedVia, decidedAt: ap.decidedAt },
      choice,
      now,
    );
    io.out(r.line);
    return r.code;
  }
  if (choice === undefined) {
    if (!io.interactive)
      throw new Exit(2, "Refusing to decide without approve or deny when there's no terminal to ask.");
    const answer = (await io.ask("Approve, deny or cancel? [a/d/C] "))?.trim().toLowerCase();
    if (answer === "a" || answer === "approve") choice = "approve";
    else if (answer === "d" || answer === "deny") choice = "deny";
    else {
      io.out("Nothing decided.");
      return 1;
    }
  }
  try {
    await ctx.call("approvals.decide", {
      approvalId: ap.approvalId,
      actionHash: ap.actionHash,
      decision: choice,
    });
  } catch (err) {
    const pe = protocolError(err);
    if (pe?.code === "conflict" && pe.details?.reason === "already_decided") {
      const r = alreadyDecided(short, pe.details, choice, now);
      io.out(r.line);
      return r.code;
    }
    if (pe?.code === "conflict" && pe.details?.reason === "action_hash_mismatch")
      throw new Exit(1, `The hash doesn't match ${short}'s recorded action; nothing decided.`);
    if (pe?.code === "not_found") throw new Exit(1, `No approval ${arg}.`);
    throw err;
  }
  if (choice === "deny") {
    io.out(`Denied ${short}.`);
    return 0;
  }
  io.out(`Approved ${short}; running…`);
  const ran = await waitFor(
    ctx,
    events,
    (e) => {
      if (e.event !== "approval.ran") return undefined;
      const d = e.data as { approvalId: string; outcome: string; error?: string };
      return d.approvalId === ap.approvalId ? d : undefined;
    },
    ctx.env.waitMs ?? WAIT_MS,
  );
  if (!ran) {
    io.out(`Still running: fushi sessions show ${bare(s?.short ?? ap.sessionId)}`);
    return 0;
  }
  if (ran.outcome === "succeeded") {
    io.out("Done.");
    return 0;
  }
  io.out(`Failed${ran.error ? `: ${ran.error}` : ""}.`);
  return 1;
}

// ---- Memory ----

const SCOPE = /^(?:persona|repo:[A-Za-z0-9._-]{1,100})$/;

/** `[persona|repo:<id>] <fact>`: the scope first when given, `persona` otherwise. */
function scopeAndFact(pos: readonly string[], usage: string): { scope: string; factId: string } {
  const [first, second, ...rest] = pos;
  if (rest.length > 0 || first === undefined) throw new Exit(2, usage);
  if (second === undefined) return { scope: "persona", factId: first };
  if (!SCOPE.test(first)) throw new Exit(2, usage);
  return { scope: first, factId: second };
}

function factMissing(err: unknown, scope: string, factId: string): never {
  if (protocolError(err)?.code === "not_found") throw new Exit(1, `No fact ${factId} in ${scope}.`);
  if (protocolError(err)?.code === "bad_request") throw new Exit(2, `"${factId}" isn't a fact ID.`);
  throw err;
}

export async function memoryList(ctx: Ctx, a: Args): Promise<number> {
  const [scope, ...rest] = a.pos;
  if (rest.length > 0 || (scope !== undefined && !SCOPE.test(scope)))
    throw new Exit(2, "usage: fushi memory [list] [persona|repo:<id>]");
  const facts: Array<{ scope: string; factId: string; title: string }> = [];
  let cursor: string | undefined;
  try {
    for (let page = 0; page < 50; page++) {
      const r = await ctx.call("memory.list", {
        ...(scope ? { scope } : {}),
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      facts.push(...r.facts);
      cursor = r.nextCursor;
      if (!cursor || facts.length >= 500) break;
    }
  } catch (err) {
    if (protocolError(err)?.code === "not_found")
      throw new Exit(1, `No memory ${scope}: that repo isn't registered.`);
    throw err;
  }
  if (a.flags.has("--json")) {
    ctx.io.out(json({ facts }));
    return 0;
  }
  if (facts.length === 0) {
    ctx.io.out("Nothing remembered.");
    return 0;
  }
  const byScope = new Map<string, string[]>();
  for (const f of facts) byScope.set(f.scope, [...(byScope.get(f.scope) ?? []), f.factId]);
  for (const [s, ids] of byScope) ctx.io.out(`${s} (${ids.length}): ${ids.join(" · ")}`);
  return 0;
}

export async function memoryShow(ctx: Ctx, a: Args): Promise<number> {
  const { scope, factId } = scopeAndFact(a.pos, "usage: fushi memory show [persona|repo:<id>] <fact>");
  let fact: { title: string; text: string };
  try {
    fact = (await ctx.call("memory.show", { scope, factId })).fact;
  } catch (err) {
    factMissing(err, scope, factId);
  }
  if (a.flags.has("--json")) {
    ctx.io.out(json(fact));
    return 0;
  }
  ctx.io.out(`${scope} · ${factId}: ${fact.title}`);
  ctx.io.out("");
  for (const l of fact.text.split("\n")) ctx.io.out(l);
  return 0;
}

export async function memoryForget(ctx: Ctx, a: Args): Promise<number> {
  const { scope, factId } = scopeAndFact(
    a.pos,
    "usage: fushi memory forget [persona|repo:<id>] <fact> [--yes]",
  );
  let fact: { text: string };
  try {
    fact = (await ctx.call("memory.show", { scope, factId })).fact;
  } catch (err) {
    factMissing(err, scope, factId);
  }
  await confirm(
    ctx,
    `Forget "${factId}"?`,
    a.flags.has("--yes"),
    "Refusing to forget without --yes when there's no terminal to ask.",
  );
  ctx.checkWith = "fushi memory";
  try {
    await ctx.call("memory.forget", { scope, factId });
  } catch (err) {
    factMissing(err, scope, factId);
  }
  ctx.io.out(`Forgotten: ${factId} ("${excerpt(fact.text, 40)}"). It can be undone from the registry diff.`);
  return 0;
}

// ---- Jobs ----

export const NO_SCHEDULER_LINE = "Jobs arrive with the scheduler (T13).";

async function jobCall<M extends "jobs.list" | "jobs.pause" | "jobs.resume" | "jobs.delete">(
  ctx: Ctx,
  method: M,
  params: Parameters<typeof ctx.call<M>>[1],
) {
  try {
    return await ctx.call(method, params, { retryUnavailable: false });
  } catch (err) {
    const pe = protocolError(err);
    if (pe?.code === "unavailable") throw new Exit(1, NO_SCHEDULER_LINE);
    if (pe?.code === "not_found") throw new Exit(1, `No job ${(params as { jobId?: string }).jobId ?? ""}.`);
    throw err;
  }
}

export async function jobsList(ctx: Ctx, a: Args): Promise<number> {
  const r = await jobCall(ctx, "jobs.list", { limit: 500 });
  if (a.flags.has("--json")) {
    ctx.io.out(json(r));
    return 0;
  }
  if (r.jobs.length === 0) {
    ctx.io.out("No jobs.");
    return 0;
  }
  const now = ctx.now;
  for (const j of r.jobs) {
    const next = j.nextRunAt ? ` · next ${when(j.nextRunAt, now)}` : "";
    const lastRun = j.lastRunAt ? ` · last ${j.lastOutcome ?? "ran"} ${when(j.lastRunAt, now)}` : "";
    ctx.io.out(`${j.jobId}  ${j.label} · ${j.schedule} (${j.timeZone}) · ${j.status}${next}${lastRun}`);
  }
  return 0;
}

export async function jobsChange(ctx: Ctx, a: Args, verb: "pause" | "resume" | "delete"): Promise<number> {
  const [jobId, ...rest] = a.pos;
  if (jobId === undefined || rest.length > 0) throw new Exit(2, `usage: fushi jobs ${verb} <id>`);
  ctx.checkWith = "fushi jobs";
  if (verb === "delete") {
    // Ask only once fushid offers jobs: until T13, the answer is the same either way.
    await jobCall(ctx, "jobs.list", { limit: 1 });
    await confirm(
      ctx,
      `Delete job ${jobId}?`,
      a.flags.has("--yes"),
      "Refusing to delete without --yes when there's no terminal to ask.",
    );
    await jobCall(ctx, "jobs.delete", { jobId });
    ctx.io.out(`Deleted: ${jobId}.`);
    return 0;
  }
  const r = await jobCall(ctx, verb === "pause" ? "jobs.pause" : "jobs.resume", { jobId });
  ctx.io.out(`${verb === "pause" ? "Paused" : "Resumed"}: ${r.job.label || jobId}.`);
  return 0;
}

// ---- Secrets ----

const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
export const SECRET_AS_ARGUMENT =
  "The value is read from the terminal, never an argument: it would stay in your shell history. Nothing was stored.";

export async function secretSet(ctx: Ctx, a: Args): Promise<number> {
  if (a.pos.length > 1) throw new Exit(2, SECRET_AS_ARGUMENT);
  const [name] = a.pos;
  if (name === undefined) {
    const lines = ["usage: fushi secret set <NAME>"];
    try {
      const st = await ctx.call("daemon.status", {});
      const missing = st.adapters.flatMap((x) => x.missingSecrets);
      if (missing.length > 0) lines.push(`Missing now: ${missing.join(", ")}`);
    } catch {}
    throw new Exit(2, ...lines);
  }
  if (!SECRET_NAME.test(name))
    throw new Exit(
      2,
      "usage: fushi secret set <NAME> (UPPER_SNAKE_CASE; `fushi secret set` alone lists the ones fushid waits for)",
    );
  ctx.checkWith = "fushi status";
  const events = await follow(ctx, ["daemon"]);
  const before = await ctx.call("daemon.status", {});
  const raw = await ctx.io.secret(`Value for ${name} (typing is hidden):`);
  const value = raw?.trim();
  if (value === undefined || value === "") throw new Exit(1, "Nothing was stored.");
  if (!methods["secrets.set"].params.shape.value.safeParse(value).success)
    throw new Exit(1, "The value must be one line, at most 64 KiB. Nothing was stored.");
  let stored: { updatedAt: string };
  try {
    stored = await ctx.call("secrets.set", { name, value });
  } catch (err) {
    const pe = protocolError(err);
    // fushid's message never holds the value.
    if (pe) throw new Exit(1, `${pe.message}. Nothing was stored.`);
    throw err;
  }
  const at = when(stored.updatedAt, ctx.now);
  const waiting = before.adapters.filter((x) => x.missingSecrets.includes(name)).map((x) => x.name);
  if (waiting.length === 0) {
    ctx.io.out(`Stored ${name} at ${at}.`);
    return 0;
  }
  ctx.io.out(`Stored ${name} at ${at}. Starting ${waiting.join(", ")}…`);
  let code = 0;
  for (const adapter of waiting) {
    const outcome = await waitFor(
      ctx,
      events,
      (e) => {
        if (e.event !== "daemon.status") return undefined;
        const st = (e.data as { status: DaemonStatus }).status;
        const ad = st.adapters.find((x) => x.name === adapter);
        if (!ad || ad.missingSecrets.includes(name)) return undefined;
        if (ad.connected) return { kind: "connected" as const };
        if (ad.missingSecrets.length > 0) return { kind: "needs" as const, more: ad.missingSecrets };
        if (ad.error) return { kind: "failed" as const, error: ad.error };
        return undefined;
      },
      ctx.env.waitMs ?? WAIT_MS,
    );
    if (!outcome) ctx.io.out(`${adapter} is still starting: see fushi status.`);
    else if (outcome.kind === "connected") ctx.io.out(`${adapter} connected.`);
    else if (outcome.kind === "needs")
      ctx.io.out(`${adapter} still needs ${outcome.more.join(", ")}: fushi secret set ${outcome.more[0]}`);
    else {
      ctx.io.out(`${adapter} failed: ${outcome.error}. Run fushi secret set ${name} again.`);
      code = 1;
    }
  }
  return code;
}
