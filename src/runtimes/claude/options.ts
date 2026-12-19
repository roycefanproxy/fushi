// The Agent SDK options of a session (T7, design §10, walkthrough §2; behind the runtime port since T20):
// one builder that maps a profile's definition (src/core/sessions/profile-registry.ts) to the options. Every option that has an unsafe default is passed
// explicitly: `settingSources` (omitted, the owner's own `~/.claude` settings, hooks, CLAUDE.md and skills
// load), `permissionMode` (omitted, it can be `auto`: a model approves), auto memory (omitted, it is on and
// writes under the config folder), the built-in tool list (the preset grows with CLI upgrades). The guard
// (src/core/sessions/guard.ts) and the sandbox enforce the rest; the profile itself is never in the model's
// context. The runtime-neutral half (tools, subagents, cwd, filesystem lists) is
// src/core/sessions/profiles.ts.

import { dirname, resolve } from "node:path";
import type {
  AgentDefinition,
  CanUseTool,
  McpServerConfig,
  Options,
  SpawnedProcess,
  SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { sandboxDomains } from "../../core/network/hosts.ts";
import { expandPaths, fileToolRules, fsRealPath, type RealPath } from "../../core/sessions/fspaths.ts";
import { type ProfileDef, profileDef } from "../../core/sessions/profile-registry.ts";
import {
  bashTmpdir,
  type CodingPlace,
  checkoutEditDenies,
  MCP_SERVER,
  markOfInput,
  memoryPlace,
  ownAgents,
  type ProfileInput,
  profileCwd,
  profileModel,
  sandboxFilesystem,
} from "../../core/sessions/profiles.ts";

/** A session's options input: the profile's, plus what the SDK takes. */
export interface ClaudeProfileInput extends ProfileInput {
  /** The session's `mcp__fushi__*` tool names: fushid's own and the profile's manifest tools. */
  fushiTools: readonly string[];
  /** T17 G6: the built-in tools offered; the profile's (`tools.builtin`) when absent. */
  builtinTools?: readonly string[];
  /** Typed code tools (`mcp__fushi__code_*`) the owner's code-search subagent may use. */
  codeTools: readonly string[];
  mcpServer: McpServerConfig;
  hooks: NonNullable<Options["hooks"]>;
  canUseTool: CanUseTool;
  systemPrompt: NonNullable<Options["systemPrompt"]>;
  env: Record<string, string>;
  spawn: (options: SpawnOptions) => SpawnedProcess;
  abortController: AbortController;
  resume?: string;
  /** The hosts the session's sandbox may reach: its private ones only (the network floor, safeguards §3). */
  internalHosts: readonly string[];
  /** Hosts its sandbox denies even where an allowed pattern covers them: the multi-tenant ones. */
  deniedHosts?: readonly string[];
  stderr?: (data: string) => void;
  /**
   * Skills and packs: the session's skill set from the lock (src/core/packs/skillsets.ts): the explicit
   * `skills` list and the snapshots it loads as local plugins. None: no skills. Group sessions get none.
   */
  skillSet?: { skills: readonly string[]; plugins: readonly string[] };
}

/**
 * Settings every session gets (flag tier): no skills synced from claude.ai (FUSHI signs in with the owner's
 * account), and no inline shell in a skill's text (a skill is instructions, never a command).
 */
export const SKILL_SETTINGS = { syncClaudeAiSkills: false, disableSkillShellExecution: true } as const;

/**
 * The memory files in the folders above an owner session's cwd (the persona folder), as `claudeMdExcludes`
 * globs. With `settingSources: ["project"]` the CLI reads CLAUDE.md files from every folder up to `/`, so the
 * owner's personal `~/.claude/CLAUDE.md` loaded as project instructions (probed 2026-11-16, Agent SDK
 * 0.3.318). Excluding them by path keeps the persona's own CLAUDE.md and `.claude/skills`. For the cwd as
 * given and its real path.
 */
export function ancestorMemoryExcludes(cwd: string, realpath: RealPath = fsRealPath): string[] {
  const out = new Set<string>();
  for (const start of new Set([resolve(cwd), realpath(cwd) ?? resolve(cwd)])) {
    for (let dir = dirname(start); ; dir = dirname(dir)) {
      const base = dir === "/" ? "" : dir.replace(/[\\*?()[\]{}!+@]/g, "\\$&");
      for (const f of ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", ".claude/rules/**"])
        out.add(`${base}/${f}`);
      if (dir === "/" || dir === dirname(dir)) break;
    }
  }
  return [...out];
}

/** Host patterns as the sandbox takes them: `example.com` also as `*.example.com`; wildcards and IPs as is. */
const networkDomains = sandboxDomains;

/**
 * The Agent SDK options of one session. Pure: everything comes from `i` and the profile's definition
 * (src/core/sessions/profile-registry.ts), which this maps; no option branches on a profile's name.
 */
export function sessionOptions(i: ClaudeProfileInput, home: string): Options {
  // The session's definition for its mark as the process opens: the tainted owner's once it read outside
  // content (safeguards §4), whose built-ins, network, grants and environment are narrower, or the kept
  // owner's under the owner's `sessions.ownerDm.whenMarked: keep` (credentials locked unless opened).
  const d = profileDef(i.profile, markOfInput(i));
  const m = profileModel(i.profile);
  const cwd = profileCwd(i);
  // The session's repo tree (a coding session), when the profile works in one.
  const c = d.sandbox.cwd === "tree" ? (i.coding as CodingPlace) : undefined;
  // Skills and its own folders only for the values that have them (an unknown value: none).
  const skills = d.skills === "packs" || d.skills === "repo";
  const writes = d.sandbox.writes === "own" || d.sandbox.writes === "tree";
  const common = {
    abortController: i.abortController,
    cwd,
    tools: [...(i.builtinTools ?? d.tools.builtin)],
    disallowedTools: [],
    mcpServers: { [MCP_SERVER]: i.mcpServer },
    strictMcpConfig: true,
    permissionPrompts: "host" as const,
    hooks: i.hooks,
    systemPrompt: i.systemPrompt,
    model: m.model,
    ...(m.fallbackModel ? { fallbackModel: m.fallbackModel } : {}),
    effort: m.effort,
    thinking: { type: "adaptive" as const },
    maxTurns: m.maxTurns,
    includePartialMessages: true,
    includeHookEvents: false,
    forwardSubagentText: false,
    persistSession: true,
    perTaskStopAffordance: false,
    verbatimPrompts: false,
    enableFileCheckpointing: false,
    promptSuggestions: false,
    plugins: !skills ? [] : (i.skillSet?.plugins ?? []).map((path) => ({ type: "local" as const, path })),
    env: i.env,
    spawnClaudeCodeProcess: i.spawn,
    ...(i.resume ? { resume: i.resume } : {}),
    ...(i.stderr ? { stderr: i.stderr } : {}),
  } satisfies Options;
  const fs = sandboxFilesystem(i, home);
  const { denyWrite, denyRead } = fs;
  const sandboxBase = {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: false,
  };

  // The PreToolUse guard decides every call, FUSHI's own tools included. Where the permission mode can
  // still ask (`approvals: "ask"`: owner, coding), `canUseTool` is its backstop, and no tool is pre-allowed:
  // a bare `allowedTools` entry would skip the backstop for that tool. `dontAsk` (`never`: group) never
  // asks, so there the session's own tools are pre-allowed and no `canUseTool` is passed: it could never be
  // called.
  const asks = d.approvals === "ask";
  const gated = asks
    ? { allowedTools: [] as string[], canUseTool: i.canUseTool }
    : { allowedTools: [...i.fushiTools] };
  // The runtime's own rules: the profile's denied tools, or the file tools held to the sandbox's lists (and,
  // for a tree, never an edit in the owner's own checkout outside the tree: `checkoutEditDenies`).
  const deny =
    d.permissionRules === "fileScope"
      ? [
          ...new Set([
            ...fileToolRules(fs, expandPaths([i.paths.claudeConfigDir], i.realpath)),
            ...(c
              ? fileToolRules({
                  denyWrite: expandPaths(checkoutEditDenies(c, i.realpath), i.realpath),
                  denyRead: [],
                })
              : []),
          ]),
        ]
      : [...d.permissionRules.denyTools];
  // Clean writers step 4: a marked coding session's repo memory is its own held copy (`memoryPlace`).
  const repoMemory = d.memory === "repo" && c ? memoryPlace(c, d.sandbox) : undefined;

  return {
    ...common,
    ...gated,
    // Safeguards §2.3: never the owner's own Claude Code memory for the repo (`ownerMemoryDir`, retired).
    additionalDirectories: !writes ? [] : [i.scratch, ...(repoMemory !== undefined ? [repoMemory] : [])],
    // Skills and packs: only the persona folder's settings (its CLAUDE.md and `.claude/skills`). A coding
    // session gets nothing from the repo's `.claude/` (no hooks, settings, commands or agents) and no
    // CLAUDE.md read by the CLI: fushid adds the base commit's CLAUDE.md / AGENTS.md to the instructions and
    // the lock's skills from the base commit's snapshot.
    settingSources: d.instructions === "persona" ? ["project"] : [],
    permissionMode: asks ? "default" : "dontAsk",
    skills: skills ? [...(i.skillSet?.skills ?? [])] : [],
    agents: ownAgents(i.profile, i.codeTools) as Record<string, AgentDefinition>,
    settings: {
      ...SKILL_SETTINGS,
      autoMemoryEnabled: repoMemory !== undefined,
      ...(repoMemory !== undefined ? { autoMemoryDirectory: repoMemory } : {}),
      autoDreamEnabled: false,
      // The owner's own Claude Code instructions are theirs, not the persona's.
      ...(d.instructions === "persona" ? { claudeMdExcludes: ancestorMemoryExcludes(cwd, i.realpath) } : {}),
      permissions: { deny },
    },
    sandbox: {
      ...sandboxBase,
      // Safeguards §2.3: a restricted session reads only its own places (`allowRead` inside the home's deny).
      filesystem: {
        allowWrite: fs.allowWrite,
        denyWrite,
        denyRead,
        ...(fs.allowRead?.length ? { allowRead: fs.allowRead } : {}),
      },
      network: sandboxNetwork(i, d.sandbox),
    },
  };
}

/** The sandbox's network: the floor's hosts for `floor`; nothing for `none` and for a value this doesn't know. */
function sandboxNetwork(i: ClaudeProfileInput, sb: ProfileDef["sandbox"]) {
  const none = { allowedDomains: [] as string[], strictAllowlist: true };
  const net = sb.network;
  switch (net) {
    case "none":
      return none;
    case "floor":
      return {
        allowedDomains: networkDomains(i.internalHosts),
        ...(i.deniedHosts?.length ? { deniedDomains: networkDomains(i.deniedHosts) } : {}),
        strictAllowlist: true,
        // Unix sockets only in the session's own $TMPDIR: its tests' local servers, never another program's
        // socket (fushid's console, an SSH agent). Localhost ports stay closed: they would reach every local
        // service (probe 2026-11-17).
        ...(sb.unixSockets
          ? { allowUnixSockets: expandPaths([bashTmpdir(i.paths, i.scratch)], i.realpath) }
          : {}),
      };
    default: {
      const _unknown: never = net;
      return none;
    }
  }
}
