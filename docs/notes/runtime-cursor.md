# Runtime port research: Cursor

Researched 2026-11-13. Question: can a Cursor agent offering host FUSHI sessions in place of the Claude Agent SDK, with the guard (`src/core/sessions/guard.ts`) keeping its guarantees? The guarantees are a blocking `beforeTool` on every call, subagents included, that can allow with exact input, deny with a reason, or hold the call for hours, and that fails closed.

Sources: official docs at cursor.com/docs (no dates on the pages) and the published package `@cursor/sdk@1.3.1` (npm `latest`, modified 2026-11-03). The package was installed with `--ignore-scripts` into a scratch directory and read. Nothing was logged in, and nothing ran against an account. Bundle references below are `dist/esm/<file>:<char offset>` in that package. The code is minified, so offsets stand in for line numbers.

## Offerings

| Offering | What it is | Relevance |
|---|---|---|
| **TypeScript SDK** `@cursor/sdk` (public beta since about 2026-04, now 1.3.1) | `Agent.create/send/resume`, `local` runtime (tools run in your Node process) or `cloud` (Cursor VM). [docs](https://cursor.com/docs/sdk/typescript), [launch](https://cursor.com/blog/typescript-sdk) | **The only viable candidate.** The rest of this note is about it unless stated otherwise |
| `cursor-agent` / `agent` CLI | `-p` print mode, `--output-format stream-json`, `--resume <chatId>`, `--force`, `--sandbox`, `--trust`, `--approve-mcps`. [headless](https://cursor.com/docs/cli/headless), [params](https://cursor.com/docs/cli/reference/parameters) | Same agent core and the same hooks. It is a weaker host than the SDK: one process per turn, no in-process tools, and an approval model of static `permissions.allow/deny`. [permissions](https://cursor.com/docs/cli/reference/permissions) |
| Cloud Agents API v1 (beta) | REST: `POST /v1/agents`, `POST /v1/agents/{id}/runs` (follow-up or `delivery:"steer"`), SSE `.../runs/{runId}/stream`, `.../cancel`. [endpoints](https://cursor.com/docs/cloud-agent/api/endpoints) | It has no approval endpoint or callback. Hooks committed to the repo run in the VM, without MCP or session hooks. Not usable for owner or group sessions |
| Hooks (`hooks.json`) | Command scripts (or LLM "prompt" hooks) on agent events. [hooks](https://cursor.com/docs/agent/hooks) | The only interception point. File-based only: "Hooks are file-based only. There is no programmatic hook callback." ([SDK docs](https://cursor.com/docs/sdk/typescript)) |

**Architecture note** (bundle, medium confidence): a "local" agent keeps a bidirectional `agent.v1.AgentService/Run` stream to Cursor's backend (`index.js:619435`). The backend sends `ExecServerMessage`s (shell, read, write, mcp, `execute_hook_args`, …) and the SDK runs them locally (`index.js:625878`). The docs say the loop runs "inline in your Node process". Either way, inference and turn orchestration depend on Cursor's servers. Tools, and the hooks around them, run in the host process.

## 1. Tool-call interception

| Question | Answer | Evidence | Conf. |
|---|---|---|---|
| Hook before each tool call? | Yes: `preToolUse` (all tools; matcher `Shell`, `Read`, `Write`, `Grep`, `Delete`, `Task`, `MCP:<tool>`), plus the older per-kind hooks `beforeShellExecution`, `beforeMCPExecution`, `beforeReadFile`, and `subagentStart` | [hooks](https://cursor.com/docs/agent/hooks). In the local SDK, `preToolUse` runs inside the local executor wrapper before the tool (`305.js:997371`, MCP at `305.js:1011241`) | High |
| Allow / deny | Yes. `{"permission":"allow"\|"deny","user_message","agent_message"}`, or exit code 2 for deny. Several sources merge as deny > ask > allow (`305.js:982459`) | docs; bundle | High |
| Ask the human | No. `ask` "is accepted by the schema but not enforced" for `preToolUse`. For `beforeShellExecution` it becomes FORCE_PROMPT, and headless runs cannot prompt. The SDK's approval provider always answers "Local SDK runs cannot request interactive approval" (`305.js` class `xN`) | docs; bundle | High |
| Modify input | **Partly.** `updated_input` exists, but each tool applies only some fields: Shell `command`, `cwd`; Delete, ReadLints and file tools `file_path`; Grep `pattern`, `file_path`; MCP args (`305.js:1003485`…`1006857`, `1011241`). There is no way to rewrite, for example, a write's content or a shell timeout. In the cloud, HTTP-MCP `updated_input` is ignored | bundle; docs | High (fields), Medium (completeness) |
| Wait a long time | Probably yes on the host side. `timeout` is any positive number of seconds (default 60). Values over 3600 only log a warning (`305.js:35227`). The executor holds the call until the hook exits, and sends an exec heartbeat every 3 s (`305.js:8928`). **Unverified:** whether Cursor's backend keeps the run open for hours while an exec is pending. This needs a probe with an account | bundle | Medium / Low (backend side) |
| Error / timeout | **Fail-open by default.** "Hook failed, action proceeds." With `"failClosed": true`, a crash, timeout, non-zero exit or empty output blocks the call (`305.js:983398`, `981670`). For permission hooks, invalid JSON or a schema mismatch always blocks | docs; bundle | High |
| Missing or broken config | **Fail-open.** A hooks file that is missing, unparsable or behind a symlink only appends to `errors`, and the run goes on with no hook (`305.js:965305`). The `fs` option disables hooks entirely ("No hooks run", `options.d.ts:264`) | bundle | High |
| Subagents / parallel | `preToolUse` input carries `parent_tool_call_id` for `Task` children (`305.js:42792`; proto `PreToolUseRequestQuery` field 10). `subagentStart` (allow/deny; `ask` = deny) carries `subagent_type` and `is_parallel_worker`. Each exec is handled independently, so parallel calls each get a hook | docs; bundle | Medium (subagent coverage not run-tested) |
| Web tools | In local SDK runs, `webSearch` and `webFetch` approval queries are **auto-approved** (`305.js:1114726`, `Yr`/`tn`). Web search runs on Cursor's side. Whether `preToolUse` sees them was not confirmed. Treat them as uncovered | bundle | Medium |
| In-process or spawned? | Spawned command script, a child of the host Node process: JSON goes in on stdin or argv-heredoc, JSON comes out on stdout. A long-lived daemon can answer it if the script is a thin client that connects to fushid's Unix socket and blocks. The hook gets `conversation_id`, `tool_use_id`, `tool_input`, `cwd`, and `CURSOR_*` env | docs; bundle `305.js:990126` | High |
| Hook sources loaded | Enterprise `/Library/Application Support/Cursor/hooks.json`, team, user `~/.cursor/hooks.json`, project `.cursor/hooks.json` (gated), **and Claude Code `settings.json` hooks** (user, project, project-local) (`305.js:965925`). Paths come from `os.homedir()` | bundle | High |

## 2. Session lifecycle (SDK, local)

| Need (FUSHI today) | Cursor SDK | Conf. |
|---|---|---|
| Start | `Agent.create({ model, local:{cwd}, … })` → `agent-<uuid>` | High |
| Send a turn | `agent.send(text \| {text, images})` → `Run`. Mid-turn input: `run.steer(text)` (local only) resolves `complete_delivered` or `revert_to_followup`. That covers pushing into a warm turn | High |
| Resume by ID after restart | `Agent.resume(agentId)` from the local store (SQLite, JSONL, or custom `LocalAgentStore`). `tools`, `disallowedTools`, `systemPrompt`, inline `mcpServers`, `model` and `fs` are **not persisted**, so pass them again. `send({local:{force:true}})` recovers a run wedged by a crash | High |
| Interrupt | `run.cancel()` → `status:"cancelled"`, partial output kept | High |
| Kill / close | `agent.close()`, or `await using`. There is no separate process to SIGKILL, because the agent lives in the host process. Shell children are the SDK's | High |
| Warm process | In-process. The agent handle stays live between sends, and each send reloads the latest checkpoint. Module import is a one-time cost | High |
| One-shot cheap call (`routing/model.ts`) | `Agent.prompt(msg, { model, tools: [] })`. Cheap models via `Cursor.models.list()`, e.g. `composer-2.5` with `fast` | Medium |

## 3. Host-defined tools

- **In-process tools:** `local.customTools: Record<name, {description, inputSchema, outputSchema?, annotations?, execute(args, {toolCallId, sessionId})}>`, exposed as the MCP server `custom-user-tools`. This is the equivalent of `createSdkMcpServer`. They "never require interactive approval", and FUSHI gates them inside `execute` anyway (`options.d.ts:194`). Local only. High.
- **External MCP:** inline `mcpServers` (stdio or http/sse). `.cursor/mcp.json` and `~/.cursor/mcp.json` load only through `local.settingSources`, which defaults to none (`305.js` `DO([])`). High.
- **Built-in restriction:** `tools` (allowlist; `[]` means none) and `disallowedTools` (deny wins). Both are sent as headers and **enforced by the backend** (`tools-option.d.ts:8`). Caveat: they apply to the main loop only. `Task` subagents keep their curated toolsets unless `local.subagentInherit` is set, and `disallowedTools:["task"]` removes subagents. Omitting `mcp` also removes custom tools. Local only. High.
- **Executor overrides:** `local.resourceProviderOptions` (`overrideShellExecutor`, `overrideRead`, `overrideWrite`, `overrideGrep`, `overrideLs`, `overrideDelete`, `suppressDefaultShellExecutor`), and the same for children through `subagentInherit`. These are in-process replacements for the host tool executors (`options.d.ts:326`). The executor interfaces are unpublished ("typed by its shape alone"). This is the only **in-process** hook point. Medium (fragile API).

## 4. Events (`run.stream()`)

`SDKMessage` = `system` (init: `agent_id`, `run_id`, `model`, `tools`), `user`, `assistant` (text + `tool_use` blocks), `thinking` (text, duration), `tool_call` (`call_id`, `name`, `status` running/completed/error, `args`, `result`, `truncated`), `status` (CREATING…FINISHED/ERROR/CANCELLED/EXPIRED), `task`, `request`, **`summary`** (compaction: running/completed/error, `fallback`), and `usage` (`TokenUsage`). The final value is `run.wait()` → `RunResult {status, result, error, durationMs, usage}`. Finer deltas come through `send({onDelta, onStep})`. Source: `messages.d.ts`, `run.d.ts`. The docs warn that tool `args` and `result` are unstable. High.

The CLI's `stream-json` is poorer: `system/init` (`session_id`, `model`, `permissionMode`), `user`, `assistant`, `tool_call` started/completed, and `result`. It has no thinking, no usage on `result`, no compaction event, and on failure it may end with no terminal event. [output format](https://cursor.com/docs/cli/reference/output-format)

## 5. Context

| Item | Cursor | Conf. |
|---|---|---|
| Compaction | Automatic. Visible as `summary` events and the `preCompact` hook, which is observational and cannot block or steer. No threshold control found | Medium |
| System prompt | `systemPrompt` replaces the harness prompt for the main loop (subagents keep theirs). Local only, and **"enabled per account"**: without it, the first send fails with `InvalidArgument` (`options.d.ts:576`). Rules (`AGENTS.md`, `.cursor/rules`) and skills still load when `settingSources` includes them | High |
| Model | `model:{id, params}`, required for local. `send({model})` is sticky. `auto-smart` router on Teams/Enterprise | High |
| Images | `send({ text, images:[{data, mimeType} \| {url}] })` | High |

## 6. Sandbox and environment

- **Sandbox:** `local.sandboxOptions.enabled` (default **off**). macOS uses Seatbelt; Linux uses Landlock + seccomp with a bubblewrap fallback. Policy comes from `.cursor/sandbox.json` / `~/.cursor/sandbox.json`: `type`, `additionalReadwritePaths`, `readBoundary`, and `networkPolicy {default: deny, allow[], deny[]}`. Some paths are always write-protected (`.cursor/*.json`, `.git/hooks/**`). It covers shell subprocesses. File tools and MCP are not clearly covered. With the sandbox on, out-of-policy calls are denied, never escalated. [sandbox.json](https://cursor.com/docs/reference/sandbox). Forum reports describe proxy and Unix-socket breakage. Medium.
- **Network:** there is no equivalent of the `<sandbox_violations>` report that feeds `hostBlocked`. The page does not say how a blocked host is reported. Medium.
- **Env:** a local agent **inherits the host process env**. There is no per-session `env` and no spawn override (`spawnClaudeCodeProcess` has no counterpart). Per-run `envVars` exist only for cloud. To get `ownerMinusSecrets` / `allowlist` per profile, and a per-session `HOME` that decides which `hooks.json` and `~/.claude/settings.json` load, FUSHI would have to run each session's SDK in its own child Node process with a built environment. High.

## 7. Auth and billing

- `CURSOR_API_KEY` or `apiKey`: a **user API key or a service-account key**. "Team Admin API keys are not yet supported." `Cursor.auth.login()` stores a 90-day key in `~/.cursor/sdk/auth.json` ([SDK docs](https://cursor.com/docs/sdk/typescript)). High.
- Billing: "same pricing and request pools as IDE and Cloud Agent runs". A user key bills the user's plan, and a service-account key bills the team. Paid plans share one pool across editor, CLI and Cloud Agents ([pricing](https://cursor.com/docs/account/pricing)). There is no bring-your-own Anthropic key, so every session draws on a Cursor subscription. High.
- Automated use: the SDK exists for headless use. A team admin can "Disable CLI headless mode", but that check is client-side and does not cover the SDK. I found no SDK-specific terms. A forum thread reports that staff called embedding "as a backend AI service" intended use, with reselling ruled out ([forum](https://forum.cursor.com/t/sdk-in-a-saas-product-can-customers-pick-the-model-and-pay-per-usage/176778)). Low: check the ToS before relying on it.

## 8. Verdict

**Partially.** The local SDK runtime can reach a blocking, fail-closed `beforeTool` for owner and group sessions, but only with FUSHI-built scaffolding, and one property still needs a live probe. The cloud API and the CLI are not suitable.

What works: a user-level `~/.cursor/hooks.json` with `preToolUse` (matcher `*`), `subagentStart`, `beforeShellExecution` and `beforeMCPExecution`, each `"failClosed": true` with `"timeout": 86400`. Each entry points at a tiny `fushi-hook` client that forwards the payload over fushid's Unix socket and blocks until the guard answers. From there:

- allow and deny with a reason map directly;
- deny covers floor calls, calls outside the profile, file-scope violations and expiry;
- an approved call is allowed only when its `tool_input` hash equals the recorded one;
- a crashed, hung or unreachable daemon blocks the call.

Gaps, and how FUSHI could close them:

| Gap | Close it by |
|---|---|
| Hooks are a file, and a missing or broken file means **no hook and silent fail-open** | Run each session in a child Node process whose `HOME` is a FUSHI-owned directory that the agent can neither read nor write, holding a validated `hooks.json` (the child also gets the per-profile env, see §6). Add a canary at session start: a probe call the daemon must see before the session goes live. Add the `resourceProviderOptions` / `subagentInherit` executor overrides as a backstop like `canUseTool`, refusing any shell, file or delete call the daemon did not just allow for that exact input. The backstop uses an unpublished API |
| `updated_input` covers only some fields (no shell timeout cap, no content rewrite) | Bind approvals to the unmodified input (allow or deny only). Enforce the Bash time limit in a shell executor override or by watchdog-killing the process group |
| `webSearch` / `webFetch` are auto-approved and possibly outside `preToolUse` | Remove them with `disallowedTools` (enforced by the backend). Serve FUSHI's own fetch tool as a `customTool` gated in `execute`. Also remove `computerUse`, `recordScreen`, `generateImage` and `applyAgentDiff` |
| Subagents keep their own toolsets | Set `subagentInherit` so children get the allowlist headers, or `disallowedTools:["task"]` for group sessions. Hooks still fire for children (`parent_tool_call_id`), to be confirmed by a probe |
| **Hours-long hold not proven**: the backend may time out a pending exec or a long-idle run | Probe with a service-account key: hold one `preToolUse` for 10 min, 1 h and 4 h. If it fails, fall back to "deny with *awaiting approval*, then re-send the approved action as a new turn". That is a semantic downgrade from FUSHI's current same-call hold |
| `systemPrompt` needs per-account enablement; env and hooks are process-global | Ask Cursor support for enablement, or use rules and `AGENTS.md`. Per-session child process (above) |
| No sandbox-violation feed for `hostBlocked` | Keep FUSHI's own network layer, or parse shell output heuristically |

Net: enforcement would rest on a config file plus a subprocess protocol, and on executor interfaces Cursor does not publish. With the Claude Agent SDK it rests on an in-process callback with `onFailure: "block"`. It is workable for owner sessions after the long-hold probe passes. For group sessions it needs the child-process isolation and the executor backstop before it is as strong as today.
