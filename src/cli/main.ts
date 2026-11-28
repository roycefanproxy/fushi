#!/usr/bin/env node
// The `fushi` command (T15): the owner's terminal for fushid, built only on the console protocol. Every
// subcommand goes through the socket but `fushi config migrate`, which rewrites the persona's config files
// itself (fushid reads them live), and `fushi init`, which sets a persona up before fushid runs (its files,
// its secrets, then `fushi install`); doctor's permission checks and the config files' `schemaVersion` are
// the only files the rest look at. Exit codes: 0 done (a no-op included), 1 refused or failed, 2 usage, 3 fushid not
// reachable (walkthrough docs/m0/walkthroughs/fushi-command.md §2.4).
import { homedir } from "node:os";
import pkg from "../../package.json" with { type: "json" };
import { resolvePaths } from "../core/config/load.ts";
import { BadResponse, Lost, RequestFailed, Unreachable } from "./client.ts";
import {
  type Args,
  approvalsDecide,
  approvalsList,
  envShow,
  evalCause,
  evalCheck,
  evalDelete,
  evalFill,
  evalForget,
  evalLint,
  evalList,
  evalRun,
  evalShow,
  jobsChange,
  jobsList,
  memoryForget,
  memoryList,
  memoryShow,
  releasesFetch,
  reposFetch,
  reposList,
  secretSet,
  sessionsKill,
  sessionsList,
  sessionsShow,
  sessionsStart,
  sessionsStop,
  skillsAvailable,
  skillsSet,
  skillsShow,
  skillsShowOne,
  startAll,
  statsShow,
  status,
  stopAll,
} from "./commands.ts";
import { configMigrate } from "./config.ts";
import { Ctx, type Env, NOT_UNDERSTOOD, unreachableLine } from "./context.ts";
import { printDoctor, runDoctor } from "./doctor.ts";
import { Exit } from "./format.ts";
import { COMMANDS, closest, GROUPS, groupHelp, overview } from "./help.ts";
import { init } from "./init.ts";
import { install, restart, shutdown, uninstall } from "./install.ts";
import { terminalIo } from "./io.ts";
import { realSystem } from "./launchd.ts";

interface Spec {
  /** Options without a value. */
  flags?: readonly string[];
  /** Options that take one. */
  values?: readonly string[];
  usage: string;
}

/** Positional arguments and the command's own options; anything else is a usage error, nothing sent. */
export function parseArgs(args: readonly string[], spec: Spec): Args {
  const out: Args = { pos: [], flags: new Set(), values: new Map() };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") {
      out.pos.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      out.pos.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (spec.flags?.includes(name) && eq < 0) out.flags.add(name);
    else if (spec.values?.includes(name)) {
      const value = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (value === undefined || value === "") throw new Exit(2, `usage: ${spec.usage}`);
      out.values.set(name, value);
    } else throw new Exit(2, `usage: ${spec.usage}`);
  }
  return out;
}

const usageOf = (group: string, n: number): string =>
  GROUPS.find((g) => g.name === group)?.commands[n]?.usage ?? "fushi help";

const SUBCOMMANDS: Record<string, readonly string[]> = {
  sessions: ["list", "show", "stop", "start", "kill"],
  approvals: ["list", "decide"],
  memory: ["list", "show", "forget"],
  jobs: ["list", "pause", "resume", "delete"],
  repos: ["list", "fetch"],
  releases: ["fetch"],
  eval: ["list", "show", "cause", "delete", "forget", "run", "lint", "check", "fill"],
  skills: ["list", "available", "enable", "disable", "show"],
  secret: ["set"],
  config: ["migrate"],
};

function unknown(word: string, names: readonly string[], prefix: string, helpWith: string): Exit {
  const near = closest(word, names);
  return new Exit(
    2,
    `Unknown command "${word}".${near ? ` Did you mean ${prefix}${near}?` : ""} ${helpWith} lists them.`,
  );
}

async function dispatch(argv: readonly string[], ctx: Ctx): Promise<number> {
  const io = ctx.io;
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    const group = command === undefined ? undefined : rest[0];
    if (group === undefined) {
      for (const l of overview()) io.out(l);
      return 0;
    }
    const lines = groupHelp(group);
    if (!lines) throw unknown(group, Object.keys(COMMANDS), "fushi help ", "fushi help");
    for (const l of lines) io.out(l);
    return 0;
  }
  if (command === "--version" || command === "-v") {
    io.out(`fushi ${ctx.env.version}`);
    return 0;
  }
  switch (command) {
    case "status": {
      const a = parseArgs(rest, { flags: ["--json"], usage: usageOf("status", 0) });
      if (a.pos.length > 0) throw new Exit(2, `usage: ${usageOf("status", 0)}`);
      return status(ctx, a);
    }
    case "doctor": {
      if (rest.length > 0) throw new Exit(2, "usage: fushi doctor");
      return printDoctor(ctx.env, await runDoctor(ctx.env));
    }
    case "stop":
    case "start": {
      const a = parseArgs(rest, { usage: `fushi ${command}` });
      if (a.pos.length > 1 || (a.pos.length === 1 && a.pos[0] !== "all"))
        throw new Exit(
          2,
          `usage: fushi ${command} (all of FUSHI; fushi sessions ${command} <session> for one session)`,
        );
      return command === "stop" ? stopAll(ctx) : startAll(ctx);
    }
    case "sessions":
      return sessionsCommand(ctx, rest);
    case "approvals":
      return approvalsCommand(ctx, rest);
    case "memory":
      return memoryCommand(ctx, rest);
    case "jobs":
      return jobsCommand(ctx, rest);
    case "repos":
      return reposCommand(ctx, rest);
    case "eval":
    case "evals":
      return evalCommand(ctx, rest);
    case "secret": {
      const [sub, ...args] = rest;
      if (sub !== "set") {
        if (sub === undefined || sub.startsWith("-")) throw new Exit(2, "usage: fushi secret set <NAME>");
        throw unknown(sub, SUBCOMMANDS.secret ?? [], "fushi secret ", "fushi help secret");
      }
      // No options either: a value given any way but the terminal is refused before anything is sent.
      if (args.some((x) => x.startsWith("-"))) throw new Exit(2, "usage: fushi secret set <NAME>");
      return secretSet(ctx, { pos: args, flags: new Set(), values: new Map() });
    }
    case "config": {
      const [verb, ...args] = rest;
      const usage = usageOf("config", 0);
      if (verb !== "migrate") {
        if (verb === undefined || verb.startsWith("-")) throw new Exit(2, `usage: ${usage}`);
        throw unknown(verb, SUBCOMMANDS.config ?? [], "fushi config ", "fushi help config");
      }
      return configMigrate(ctx.env, flagsOnly(args, ["--dry-run"], usage));
    }
    case "init":
      return init(ctx, flagsOnly(rest, ["--yes"], usageOf("init", 0), ["--step", "--from"]));
    case "install":
      return install(ctx, flagsOnly(rest, ["--yes", "--take-over"], usageOf("process", 0)));
    case "uninstall":
      return uninstall(ctx, flagsOnly(rest, ["--yes"], usageOf("process", 1)));
    case "shutdown":
      return shutdown(ctx, flagsOnly(rest, ["--restart"], usageOf("process", 2)).flags.has("--restart"));
    case "releases": {
      const s = sub(rest, "releases");
      if (s.name !== "fetch") throw new Exit(2, "usage: fushi releases fetch [--json]");
      return releasesFetch(
        ctx,
        parseArgs(s.args, { flags: ["--json"], usage: "fushi releases fetch [--json]" }),
      );
    }
    case "restart":
      flagsOnly(rest, [], usageOf("process", 3));
      return restart(ctx);
    case "env":
      return envShow(ctx, flagsOnly(rest, ["--json"], usageOf("process", 4)));
    case "skills":
      return skillsCommand(ctx, rest);
    case "stats":
      return statsShow(ctx, flagsOnly(rest, ["--last", "--json"], usageOf("status", 3)));
    default:
      throw unknown(command, Object.keys(COMMANDS), "fushi ", "fushi help");
  }
}

/** Options only: any positional argument is a usage error. */
function flagsOnly(
  rest: readonly string[],
  flags: readonly string[],
  usage: string,
  values: readonly string[] = [],
): Args {
  const a = parseArgs(rest, { flags, values, usage });
  if (a.pos.length > 0) throw new Exit(2, `usage: ${usage}`);
  return a;
}

/** `fushi <group>` alone, or followed by an option, is its list. */
function sub(rest: readonly string[], group: string): { name: string; args: readonly string[] } {
  const [first, ...args] = rest;
  if (first === undefined || first.startsWith("-")) return { name: "list", args: rest };
  if ((SUBCOMMANDS[group] ?? []).includes(first)) return { name: first, args };
  // `fushi memory repo:pay`, `fushi memory persona`: the list of that memory.
  if (group === "memory" && /^(?:persona$|repo:)/.test(first)) return { name: "list", args: rest };
  throw unknown(first, SUBCOMMANDS[group] ?? [], `fushi ${group} `, `fushi help ${group}`);
}

function sessionsCommand(ctx: Ctx, rest: readonly string[]): Promise<number> {
  const s = sub(rest, "sessions");
  switch (s.name) {
    case "list": {
      const usage = usageOf("sessions", 0);
      const a = parseArgs(s.args, {
        flags: ["--all", "--json"],
        values: ["--chat", "--profile", "--status"],
        usage,
      });
      if (a.pos.length > 0) throw new Exit(2, `usage: ${usage}`);
      return sessionsList(ctx, a, `usage: ${usage}`);
    }
    case "show": {
      const usage = usageOf("sessions", 1);
      const a = parseArgs(s.args, { flags: ["--follow", "--json"], values: ["--limit"], usage });
      return sessionsShow(ctx, a, `usage: ${usage}`);
    }
    case "stop":
      return sessionsStop(ctx, parseArgs(s.args, { usage: usageOf("sessions", 2) }));
    case "start":
      return sessionsStart(ctx, parseArgs(s.args, { usage: usageOf("sessions", 3) }));
    default:
      return sessionsKill(ctx, parseArgs(s.args, { flags: ["--yes"], usage: usageOf("sessions", 4) }));
  }
}

function approvalsCommand(ctx: Ctx, rest: readonly string[]): Promise<number> {
  const s = sub(rest, "approvals");
  if (s.name === "list") {
    const usage = usageOf("approvals", 0);
    const a = parseArgs(s.args, { flags: ["--all", "--json"], usage });
    if (a.pos.length > 0) throw new Exit(2, `usage: ${usage}`);
    return approvalsList(ctx, a);
  }
  return approvalsDecide(ctx, parseArgs(s.args, { usage: usageOf("approvals", 1) }));
}

function memoryCommand(ctx: Ctx, rest: readonly string[]): Promise<number> {
  const s = sub(rest, "memory");
  switch (s.name) {
    case "list":
      return memoryList(ctx, parseArgs(s.args, { flags: ["--json"], usage: usageOf("memory", 0) }));
    case "show":
      return memoryShow(ctx, parseArgs(s.args, { flags: ["--json"], usage: usageOf("memory", 1) }));
    default:
      return memoryForget(ctx, parseArgs(s.args, { flags: ["--yes"], usage: usageOf("memory", 2) }));
  }
}

function evalCommand(ctx: Ctx, rest: readonly string[]): Promise<number> {
  const s = sub(rest, "eval");
  switch (s.name) {
    case "list": {
      const a = parseArgs(s.args, { flags: ["--json"], usage: usageOf("eval", 0) });
      if (a.pos.length > 0) throw new Exit(2, `usage: ${usageOf("eval", 0)}`);
      return evalList(ctx, a);
    }
    case "show":
      return evalShow(ctx, parseArgs(s.args, { flags: ["--json"], usage: usageOf("eval", 1) }));
    case "cause":
      return evalCause(ctx, parseArgs(s.args, { usage: usageOf("eval", 2) }));
    case "delete":
      return evalDelete(
        ctx,
        parseArgs(s.args, { flags: ["--yes"], values: ["--run"], usage: usageOf("eval", 3) }),
      );
    case "run":
      return evalRun(
        ctx,
        parseArgs(s.args, {
          flags: ["--yes"],
          values: ["--case", "--repeat", "--parallel"],
          usage: usageOf("eval", 5),
        }),
      );
    case "lint":
      return evalLint(ctx, parseArgs(s.args, { flags: ["--json"], usage: usageOf("eval", 6) }));
    case "check":
      return evalCheck(ctx, parseArgs(s.args, { values: ["--run", "-n"], usage: usageOf("eval", 7) }));
    case "fill":
      return evalFill(ctx, parseArgs(s.args, { flags: ["--yes"], usage: usageOf("eval", 8) }));
    default:
      return evalForget(
        ctx,
        parseArgs(s.args, {
          flags: ["--recordings", "--yes"],
          values: ["--before"],
          usage: usageOf("eval", 4),
        }),
      );
  }
}

function jobsCommand(ctx: Ctx, rest: readonly string[]): Promise<number> {
  const s = sub(rest, "jobs");
  if (s.name === "list") {
    const a = parseArgs(s.args, { flags: ["--json"], usage: usageOf("jobs", 0) });
    if (a.pos.length > 0) throw new Exit(2, `usage: ${usageOf("jobs", 0)}`);
    return jobsList(ctx, a);
  }
  const verb = s.name as "pause" | "resume" | "delete";
  const spec =
    verb === "delete"
      ? { flags: ["--yes"], usage: usageOf("jobs", 3) }
      : { usage: `fushi jobs ${verb} <id>` };
  return jobsChange(ctx, parseArgs(s.args, spec), verb);
}

function skillsCommand(ctx: Ctx, rest: readonly string[]): Promise<number> {
  const s = sub(rest, "skills");
  switch (s.name) {
    case "list":
      return skillsShow(ctx, flagsOnly(s.args, ["--json"], usageOf("skills", 0)));
    case "available":
      return skillsAvailable(ctx, parseArgs(s.args, { flags: ["--json"], usage: usageOf("skills", 1) }));
    case "show":
      return skillsShowOne(ctx, parseArgs(s.args, { flags: ["--json"], usage: usageOf("skills", 4) }));
    default: {
      const verb = s.name as "enable" | "disable";
      return skillsSet(ctx, parseArgs(s.args, { usage: usageOf("skills", verb === "enable" ? 2 : 3) }), verb);
    }
  }
}

function reposCommand(ctx: Ctx, rest: readonly string[]): Promise<number> {
  const s = sub(rest, "repos");
  if (s.name === "list") {
    const a = parseArgs(s.args, { flags: ["--json"], usage: usageOf("repos", 0) });
    if (a.pos.length > 0) throw new Exit(2, `usage: ${usageOf("repos", 0)}`);
    return reposList(ctx, a);
  }
  return reposFetch(ctx, parseArgs(s.args, { usage: usageOf("repos", 1) }));
}

/** Runs one command line; returns its exit code. */
export async function run(argv: readonly string[], env: Env): Promise<number> {
  const ctx = new Ctx(env);
  try {
    return await dispatch(argv, ctx);
  } catch (err) {
    const e = ctx.failure(err);
    if (e instanceof Exit) {
      for (const l of e.lines) env.io.err(l);
      return e.code;
    }
    if (e instanceof RequestFailed) {
      env.io.err(e.message);
      return 1;
    }
    if (e instanceof Unreachable) {
      env.io.err(unreachableLine(e, env.paths.socketFile));
      return 3;
    }
    if (e instanceof Lost) return 3;
    if (e instanceof BadResponse) {
      env.io.err(NOT_UNDERSTOOD);
      return 1;
    }
    throw err;
  } finally {
    ctx.close();
  }
}

if (import.meta.main) {
  const paths = resolvePaths();
  const code = await run(process.argv.slice(2), {
    io: terminalIo(),
    paths,
    version: pkg.version,
    system: realSystem(homedir()),
    runtime: {
      home: paths.home,
      persona: paths.persona,
      socketFile: paths.socketFile,
      registryFile: paths.registryFile,
      ...(process.env.FUSHI_HOME ? { override: process.env.FUSHI_HOME } : {}),
    },
  });
  process.exitCode = code;
  // A follow or a wait may leave a timer behind: exit once what was written is out.
  process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
}
