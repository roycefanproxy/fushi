// `workspace_request` (owner decision 2026-11-18, walkthrough write-scope.md): an action fushid takes
// for an owner DM session outside its sandbox. The guard refuses a call that isn't on the owner's own message
// in the DM, or whose command the action doesn't take, before any card (`workspaceRefusal`), so injected
// content can't spam the owner; otherwise it holds the call as risky (`workspaceHold`) and the owner's card
// shows the exact command. Only a call the owner approved runs (`workspaceRequest`), once.

import { resolvedProgram } from "../process/programs.ts";
import type { SessionRow } from "../registry/index.ts";
import { brewPath, type InstallPlan, parseInstall, projectRefusal, runInstall } from "./install.ts";
import type { ToolOptions } from "./manager-tools.ts";
import { ownerTurn } from "./manager-tools.ts";
import type { Live } from "./manager-types.ts";
import { mcpName } from "./profiles.ts";

export const WORKSPACE_REQUEST = mcpName("workspace_request");

/** The key an approved request is remembered by: its whole input, canonical. */
export function requestKey(input: Record<string, unknown>): string {
  return JSON.stringify(
    Object.keys(input)
      .sort()
      .map((k) => [k, input[k]]),
  );
}

type RequestOptions = Pick<ToolOptions, "workspace">;

/** What a project install is checked against: the session's granted folders and the owner's home. */
export interface InstallContext {
  grants: () => readonly string[];
  home: string;
}

/** The install's plan and, for a project install, the lockfile it installs from; or why not. */
function installPlan(
  input: Record<string, unknown>,
  ctx: InstallContext,
): { ok: true; plan: InstallPlan; lockfile?: string } | { ok: false; reason: string } {
  const p = parseInstall(input.command, input.path);
  if (!p.ok || p.plan.kind !== "project") return p;
  const c = projectRefusal(p.plan, { grants: ctx.grants(), home: ctx.home });
  return c.ok ? { ok: true, plan: p.plan, lockfile: c.lockfile } : c;
}

/** Why the guard refuses this `workspace_request` before any card, or undefined. */
export async function workspaceRefusal(
  o: RequestOptions,
  live: Live,
  row: SessionRow,
  input: Record<string, unknown>,
  ctx: InstallContext,
): Promise<string | undefined> {
  if (live.job) return "job runs don't ask for workspace actions";
  if (!ownerTurn(live, row).ownerInDm)
    return "only on the owner's own message in this turn, in the DM: ask the owner to say it themselves";
  if (input.action === "install") {
    const p = installPlan(input, ctx);
    return p.ok ? undefined : `not a command the install action takes: ${p.reason}`;
  }
  if (!o.workspace) return "the only action here is `install`";
  const p = input.action === "close" ? await o.workspace.planClose(input) : o.workspace.plan(input);
  return p.ok ? undefined : `not asked: ${p.reason}`;
}

/**
 * Why the owner must tap: the exact command or change. An install's first line names the command; a global
 * npm or pnpm install says its packages' scripts run, a project install names its folder and lockfile.
 */
export function workspaceHold(
  o: RequestOptions,
  input: Record<string, unknown>,
  ctx: InstallContext,
): string[] | undefined {
  if (input.action !== "install") {
    const plan = o.workspace?.card(input);
    return plan ? [plan.hold] : undefined;
  }
  const p = installPlan(input, ctx);
  if (!p.ok) return undefined;
  return [
    `system: runs \`${p.plan.shown}\` on this machine, outside the sandbox`,
    ...(p.plan.scripts
      ? ["The packages' own install scripts run too, on this machine, outside the sandbox."]
      : []),
    ...(p.plan.kind === "project"
      ? [`In ${p.plan.folder}, from its ${p.lockfile}, with install scripts off (\`--ignore-scripts\`).`]
      : []),
  ];
}

/** The tool: runs an approved install, its output to the progress card as it comes, then to the session. */
export async function workspaceRequest(
  o: ToolOptions,
  live: Live,
  args: Record<string, unknown> & { action: string; command?: string | undefined },
  ctx: InstallContext,
  brew: (() => string | undefined) | undefined = brewPath,
  // Resolved once on the owner's PATH (src/core/process/programs.ts), not looked up at each install.
  packageTool: (name: "npm" | "pnpm") => string | undefined = (name) =>
    resolvedProgram(name, (o.baseEnv ?? process.env).PATH),
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  const key = requestKey(args);
  const approval = live.approvedRequests?.get(key);
  if (args.action !== "install") {
    if (!o.workspace) return { ok: false, reason: "the only action here is `install`" };
    if (approval === undefined) return { ok: false, reason: "this needs the owner's tap on its card" };
    live.approvedRequests?.delete(key);
    const r = await o.workspace.run(args, `owner (${approval})`);
    o.audit.write({
      actor: live.sessionId,
      kind: "workspace.request",
      decision: r.ok ? "done" : "failed",
      reason: r.text.slice(0, 300),
      refs: { action: String(args.action), approvalId: approval },
    });
    return r.ok ? { ok: true, text: r.text } : { ok: false, reason: r.text };
  }
  if (approval === undefined) return { ok: false, reason: "this needs the owner's tap on its card" };
  // Checked again at the run: a project's folder may have changed since the card.
  const p = installPlan(args, ctx);
  if (!p.ok) return { ok: false, reason: p.reason };
  live.approvedRequests?.delete(key);
  const bin = p.plan.tool === "brew" ? brew() : packageTool(p.plan.tool);
  if (!bin)
    return {
      ok: false,
      reason:
        p.plan.tool === "brew"
          ? "Homebrew isn't installed on this machine"
          : `${p.plan.tool} isn't on the owner's PATH`,
    };
  const refs = {
    argv: p.plan.argv,
    ...(p.plan.folder ? { folder: p.plan.folder, lockfile: p.lockfile } : {}),
  };
  o.audit.write({ actor: live.sessionId, kind: "workspace.install", decision: "started", refs });
  const t = live.turn;
  const r = await runInstall(p.plan, {
    bin,
    secrets: o.secrets(),
    ...(o.baseEnv ? { baseEnv: o.baseEnv } : {}),
    signal: t?.tools.signal ?? AbortSignal.abort(),
    onLine: (line) => {
      const now = `${p.plan.argv.slice(0, 2).join(" ")}: ${line}`;
      if (t && live.turn === t && t.out.checkNow(now).ok) t.progress?.headline(now);
    },
  });
  const outcome = r.timedOut
    ? "timed out"
    : r.aborted
      ? "stopped"
      : r.error
        ? `failed: ${r.error}`
        : `exit ${r.exitCode}`;
  o.audit.write({
    actor: live.sessionId,
    kind: "workspace.install",
    decision: r.exitCode === 0 ? "succeeded" : "failed",
    reason: outcome,
    refs: { ...refs, exitCode: r.exitCode, durationMs: r.durationMs, output: r.output.slice(-2000) },
  });
  const head = `\`${p.plan.shown}\` ran outside the sandbox: ${outcome}, ${Math.round(r.durationMs / 1000)} s.`;
  const text = `${head}\n${r.output.slice(-8000)}`;
  return r.exitCode === 0 ? { ok: true, text } : { ok: false, reason: text };
}
