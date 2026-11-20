# Runtime port research: OpenAI Codex

Research note for the runtime port. It asks whether Codex can host a FUSHI session in place of the Claude Agent SDK
without weakening the guard (`src/core/sessions/guard.ts`): a blocking, fail-closed `beforeTool` on every tool call,
subagents included, that can allow with the exact input, deny with a reason, or hold the call for hours.

**Versions read (2026-11-13).** npm `@openai/codex-sdk` 0.168.0 (`latest`) and `@openai/codex` 0.169.0. Source is
`openai/codex` at `69231e1` (committed 2026-11-13). I read the type definitions and the source only. Nothing was run
and nothing was logged in. Source references below are `path:line` at that commit. Docs live on
`developers.openai.com/codex/*`, which now redirects (308) to `learn.chatgpt.com/docs/*`.

## Which surface to use

| Surface | What it is | Fit for FUSHI |
|---|---|---|
| `@openai/codex-sdk` (TypeScript) | Spawns `codex exec --experimental-json` **once per turn**, writes the prompt to stdin, then reads JSONL (`sdk/typescript/src/exec.ts:95`, resume at `:174`). Its whole API is `startThread` / `resumeThread` / `run` / `runStreamed` with an `AbortSignal` (`dist/index.d.ts:206-289`). | **No.** It has no host callbacks at all. `exec` defaults to `approval_policy=never` (`codex-rs/exec/src/lib.rs:630-632`) and rejects every approval, dynamic-tool and user-input request (`exec/src/lib.rs:2252-2298`). It cannot keep a process warm or take streaming input. |
| `codex exec` | The same thing, driven from the CLI. | No, for the same reasons. |
| **`codex app-server`** | A long-lived JSON-RPC 2.0 process over stdio (newline-delimited JSON). Unix socket and WebSocket transports also exist; WebSocket is "experimental and unsupported". It powers the IDE extension and Desktop app ([app-server docs](https://learn.chatgpt.com/docs/app-server)). | **Yes. This is the surface to port onto.** It has server-to-client requests for approvals and for host-served tools, `turn/steer`, `turn/interrupt` and `thread/resume`. |
| Python SDK `openai-codex` | A wrapper over app-server (`sdk/python`). Its `approval_handler` defaults to auto-review or deny-all (`sdk/python/src/openai_codex/_approval_mode.py:13-35`, `client.py:220,833`). | Shows the protocol is meant for embedding. Not useful from Node. |
| `codex mcp-server` | Not in this tree: there is no `mcp-server` crate and no subcommand (`codex-rs/cli/src/main.rs:150-200`). | Gone, or at least not current. |

Two separate mechanisms can intercept a tool call, and they behave differently:

- **Lifecycle hooks** (`PreToolUse` and the rest), implemented in `codex-rs/hooks`.
- **App-server approval requests** (`item/*/requestApproval`), implemented in `codex-rs/app-server`.

## 1. Tool-call interception

### 1a. The `PreToolUse` hook

| Question | Answer | Evidence | Confidence |
|---|---|---|---|
| Fires before every tool call? | It fires for every *local function tool*: shell / unified exec (as `Bash`), `apply_patch` (also matchable as `Edit` or `Write`), MCP tools, dynamic (host) tools and `spawn_agent` (also matchable as `Agent`). It is wired into the one dispatch path in `core/src/tools/registry.rs:883-905` and `:1114-1155`. Exceptions: `write_stdin` returns no payload, because continuing a running command does not re-hook (`handlers/unified_exec/write_stdin.rs:141`). Code-mode `wait` is also skipped (`code_mode/wait_handler.rs:233`). **Hosted tools such as web search are not covered**: "These don't use the local function-tool hook path" ([hooks docs](https://learn.chatgpt.com/docs/hooks)). | source and docs | high |
| Subagents? | Yes. A subagent is a thread of its own in the same process with the same hooks. The input carries `agent_id` and `agent_type` (`core/src/hook_runtime.rs:1086-1105`, `hooks/src/schema.rs` `PreToolUseCommandInput`). `SubagentStart` and `SubagentStop` events also exist. | source | high |
| Parallel calls? | Each call is hooked separately. The handlers for one event run concurrently (`hooks/src/engine/dispatcher.rs:133`, `FuturesUnordered`). When several hooks rewrite the input, the one that completes last wins (`events/pre_tool_use.rs:153-171`). | source | high |
| Allow with the exact input | Supported. Output `hookSpecificOutput.permissionDecision:"allow"` with an `updatedInput`, which the tool re-parses (`registry.rs:1139-1153`; test `pre_tool_use.rs:409`). For shell and `apply_patch`, `updatedInput.command` must be a string. Sandboxing and approval still apply afterwards, because the hook runs before the orchestrator. | source | high |
| Deny with a reason | Supported. Output `permissionDecision:"deny"` with a `permissionDecisionReason`, or `decision:"block"`, or exit code 2 with the reason on stderr. The model sees "Tool call blocked by PreToolUse hook: <reason>" (`hook_runtime.rs:239-260`). | source | high |
| `ask` | Parsed but unsupported. The hook run is marked failed **and the call proceeds** (test `pre_tool_use.rs:577`). | source and docs | high |
| Hold for minutes to hours | Yes, up to the hook's `timeout`. The default is 600 s and there is no upper clamp for `PreToolUse`, only `.max(1)` (`hooks/src/engine/discovery.rs:968`). An interrupt cancels a pending hook and the tool does not run (`registry.rs:1135`, `or_cancel_tool`). | source | high |
| **On error or timeout** | **Fails open.** A hook timeout ("hook timed out after Ns", `engine/command_runner.rs:333-377`), a non-zero exit other than 2, invalid JSON, a serialization failure, or an error from an MCP-tool hook all leave `should_block=false`, so the tool runs (`events/pre_tool_use.rs:211-300`, `:319-327`). The docs say so too: MCP-tool hook "errors, missing servers, and unavailable tools don't block the operation", and "Treat tool hooks as a useful guardrail, not a complete enforcement boundary." No `onFailure: "block"` option exists. | source and docs | high |
| Silently skipped? | Yes, in three cases. (1) A user, project or session-flag hook that is **not trusted** (no `trusted_hash` matching its definition) is not registered at all (`discovery.rs:917-925`, `:999-1027`). (2) `[features] hooks=false` turns hooks off (`features/src/lib.rs:1520`, stable and on by default). (3) `allow_managed_hooks_only` in `requirements.toml` drops non-managed hooks (`docs/config.md`). Trust can be satisfied in three ways: `bypass_hook_trust: true` in the `thread/start` `config` map (`app-server/src/config_manager.rs:671`), `--dangerously-bypass-hook-trust`, or a managed or system config layer (`discovery.rs:1029-1045`). | source | high |
| Handler kinds | `command` (stdin JSON, stdout JSON or exit code) and `mcp_tool` (calls a tool on an already-connected MCP server, with argument templates). `prompt` and `agent` are declared but empty (`protocol/src/hooks.rs:150-185`). | source | high |
| Configured where | `[hooks]` in `$CODEX_HOME/config.toml` or `hooks.json`, project `.codex/`, `requirements.toml`, or plugins. The host can watch hooks run through the `hook/started` and `hook/completed` notifications and list them with `hooks/list`. | source | high |

### 1b. App-server approval requests

| Request | Carries | Host answer | Evidence |
|---|---|---|---|
| `item/commandExecution/requestApproval` | `threadId`, `turnId`, `itemId`, `approvalId`, `command`, `cwd`, parsed `commandActions`, `reason`, network context, proposed exec-policy and network amendments, `availableDecisions` | `accept` / `acceptForSession` / `acceptWithExecpolicyAmendment` / `applyNetworkPolicyAmendment` / `decline` (the turn continues) / `cancel` (also interrupts the turn). **There is no way to modify the input.** | `app-server-protocol/src/protocol/v2/item.rs:70-89`, `:1691-1771` |
| `item/fileChange/requestApproval` | ids, `reason`, `grantRoot`. The diff itself comes on the item (`item/fileChange/patchUpdated`), not in the request. | `accept` / `acceptForSession` / `decline` / `cancel` | `item.rs:119-129`, `:1774-1797` |
| `item/permissions/requestApproval`, `mcpServer/elicitation/request` | Sandbox-permission escalation and MCP tool approval (the latter only when the tool's `approval_mode` is `prompt` / `writes` / `approve`) | grant or decline | `common.rs:1895-1965`, `config/src/mcp_types.rs:29-35` |

- **Binding and fail-closed.** The decision is binding. The server awaits the reply with **no timeout** (`receiver.await`). A client error, a bad payload or a dropped channel maps to `denied("approval request failed")` (`app-server/src/bespoke_event_handling.rs:2018-2160`). Confidence: high.
- **Not every call.** A request is sent only when the approval policy plus the sandbox call for one (`untrusted` / `on-request` / `granular` / `never`; `protocol/src/protocol.rs:1187-1228`). Commands known to be safe, writes inside the workspace, and MCP tools with `approval_mode=auto` run without asking. So approvals are an escalation channel, not a `beforeTool`. Confidence: high.

## 2. Session lifecycle (app-server)

| Need | Codex | Evidence |
|---|---|---|
| Start | `initialize`, then `initialized`, then `thread/start` (model, cwd, `approvalPolicy`, `sandbox` or a `permissions` profile, `config` overrides, `baseInstructions`, `developerInstructions`, `ephemeral`, `dynamicTools`) | `v2/thread.rs:64-168` |
| Turn | `turn/start` takes `input: UserInput[]` plus per-turn overrides (cwd, approval, sandbox, environments, `outputSchema`) | `v2/turn.rs:182-257` |
| Streaming input | `turn/steer` adds input to the running turn (it needs `expectedTurnId`). `thread/queue/*` also exists. | `v2/turn.rs:329-348` |
| Resume after restart | `thread/resume {threadId}` restores from the rollout file in `$CODEX_HOME/sessions`. `history` or `path` variants and `thread/fork` also exist. | `v2/thread.rs:368-430` |
| Interrupt / stop | `turn/interrupt` ends the turn as `interrupted` and settles pending server requests (`serverRequest/resolved`) | docs, `common.rs` |
| Kill | Kill the app-server child process. FUSHI spawns that process itself. | n/a |
| Warm process | Yes. One app-server process holds many threads across turns. `thread/unsubscribe` unloads a thread. | docs |

Confidence: high for the methods, medium for how a resume behaves after an interrupted turn (not tested).

## 3. Host-defined tools and the built-in set

- **Dynamic tools, in-process.** `thread/start.dynamicTools` registers functions or namespaces (`name`, `description`, `inputSchema`). This is experimental and needs `capabilities.experimentalApi`. The tools persist in the rollout and come back on resume. Each call arrives as an `item/tool/call` request and the host replies with `contentItems` (text, image or audio) and `success`. Codex **waits with no timeout** and cancels on interrupt (`core/src/tools/handlers/dynamic.rs:190-270`). Dynamic calls go through `PreToolUse` as well. Confidence: high.
- **MCP servers.** `[mcp_servers.<name>]` over stdio or streamable HTTP. Each server has `enabled_tools` (allowlist), `disabled_tools`, `tool_timeout_sec`, `default_tools_approval_mode` and `required` (`config/src/mcp_types.rs:280-297`). An in-process MCP server would have to be exposed over stdio or localhost HTTP.
- **Removing built-ins.** There is no single `tools: []` switch. Each built-in is removed piece by piece:

| Built-in | How to remove it | Evidence |
|---|---|---|
| shell / unified exec | `features.shell_tool=false` | `core/src/tools/spec_plan.rs:1289-1296` |
| `view_image` | `features.view_image=false` | `spec_plan.rs:1491` |
| web search | `web_search="disabled"` | n/a |
| subagents | `features.multi_agent` / `multi_agent_v2` | n/a |
| `update_plan` | `tools.update_plan` | `config_toml.rs:703-727` |
| image generation | its feature flag | n/a |
| `apply_patch` | **Model-catalog driven** (`model_info.apply_patch_tool_type`, `spec_plan.rs:1477`). Removing it needs a `model_catalog_json` override that sets it to null; that override applies at startup only (`config_toml.rs:406-409`). | — |

  Confidence for this list: medium. Each flag is visible in source, but no live tool list was taken, and new built-ins keep arriving: there are about 30 tool-related feature flags (`features/src/lib.rs`).

## 4. Event stream (app-server notifications)

| Kind | What Codex emits |
|---|---|
| Text | `item/agentMessage/delta`, then the item completes |
| Reasoning | `item/reasoning/*` |
| Tool calls | `item/started` and `item/completed` with item types `commandExecution` (plus `outputDelta`), `fileChange`, `mcpToolCall` (plus `progress`), `dynamicToolCall`, `collabAgentToolCall`, `subAgentActivity`, `webSearch`, `imageView` |
| Compaction | A `contextCompaction` item and `thread/compacted` |
| Usage | `thread/tokenUsage/updated` and `account/rateLimits/updated` |
| End of turn | `turn/completed` (also covers failed and interrupted turns) |
| Hooks | `hook/started` and `hook/completed` |
| Other | `turn/diff/updated`, `turn/plan/updated`, `serverRequest/resolved`, `error`, `warning` |

Source: `common.rs:2050+`, `v2/item.rs:322-520`. The TypeScript SDK exposes only `thread.started`, `turn.*` and `item.*` with eight item types (`dist/index.d.ts:104-167`). Confidence: high.

## 5. Context

- **Compaction.** Automatic compaction is set by `model_auto_compact_token_limit` (and its scope). Manual compaction is `thread/compact/start`. `compact_prompt` can be overridden. `PreCompact` and `PostCompact` hooks exist, but they return only the universal output and cannot rewrite the summary (`hooks/src/schema.rs:173-188`). FUSHI's re-injection after compaction would go through `PostCompact` or `SessionStart` with `additionalContext`, or through `developerInstructions`. Medium.
- **System prompt.** `baseInstructions` replaces the base prompt. `developerInstructions` adds a developer message. `model_instructions_file` is the file form. High.
- **Model.** `model` and `model_provider` can be set per thread or per turn: OpenAI, Bedrock, or a custom OpenAI-compatible provider (`model/list`, `modelProvider/*`). High.
- **Images.** `UserInput` accepts `image` (a URL; base64 `data:` URLs are preferred), `localImage`, audio, skill and mention (`v2/turn.rs:481-515`). High.
- **Cheap no-tool call** (for `routing/model.ts`). Use an `ephemeral` thread with every tool off, or call the Responses API directly. The direct call is simpler and does not touch Codex.

## 6. Sandbox and environment

- **Own sandbox.** Seatbelt on macOS and Landlock / bubblewrap on Linux, chosen by `sandbox` (`read-only`, `workspace-write` or `danger-full-access`) or a named `permissions` profile. It is also usable on its own as `codex sandbox …` (`cli/src/main.rs:197,476-492`). High.
- **Network.** `sandbox_workspace_write.network_access`, plus a managed network policy with per-host allow and deny rules. Hosts can be amended through command approvals (`applyNetworkPolicyAmendment`). "A failed policy load blocks network traffic" (`app-server/README.md:169-179`). Medium: the host-list semantics were not tested.
- **Env passthrough.** `shell_environment_policy` (`inherit = core|all|none`, plus include / exclude / set; `protocol/src/config_types.rs:207`). The process environment is whatever FUSHI gives the spawned app-server. High.
- **Custom spawn.** FUSHI launches the `codex app-server` binary itself, so it controls argv, env, `CODEX_HOME`, cwd and any wrapper. The TypeScript SDK only offers `codexPathOverride` and `env`. Remote "environments" (exec-server) exist but are experimental. High.

## 7. Auth and billing

- **API key.** Billed "at standard API rates" through the Platform account. The docs recommend it: "API keys are still the recommended default for automation". In app-server it is `account/login/start` with an API key, or a key in env or `auth.json`.
- **Sign in with ChatGPT** (subscription credits). Browser or device-code login. Access tokens are meant "for trusted scripts, schedulers, and private CI runners", and only on Enterprise workspaces.
- **Storage.** Credentials live in `$CODEX_HOME/auth.json` (plaintext) or the OS keyring (`cli_auth_credentials_store`).
- **Recommendation.** A self-hosted daemon should use an API key, or a ChatGPT login cached in a dedicated `CODEX_HOME`. Source: [auth docs](https://learn.chatgpt.com/docs/auth). Medium: plan terms change.

## 8. Verdict

**Partially, and FUSHI can close the gap.** Codex has the right *shape*: `PreToolUse` covers shell, `apply_patch`, MCP, dynamic tools and subagents (with `agent_id` and `agent_type`), and it supports allow with `updatedInput`, deny with a reason, and long holds. App-server approvals and dynamic-tool calls wait indefinitely and fail closed. The trouble is that the one hook that sees *every* call **fails open**: on a hook timeout, an error, an `ask`, or a missing or untrusted registration, the call runs. Hosted web search also bypasses it. So the guard cannot rest on Codex hooks alone.

Two ways to get to fail-closed. Option B is the one to choose.

| | A. Hook-based guard (fewer changes) | B. Execution-point guard (fail closed by construction) |
|---|---|---|
| How | A `PreToolUse` `command` hook: a tiny client that connects to `fushid` over a Unix socket and blocks until the guard decides. It returns `allow` + `updatedInput` (the recorded input) or `deny`. | Turn off every built-in: `shell_tool`, `view_image`, `web_search`, multi-agent, image generation, plus `apply_patch` through `model_catalog_json`. Serve every tool (Bash, Read, Write, Edit, the `mcp__fushi__*` tools) as **app-server dynamic tools**. FUSHI then *is* the executor: the guard runs inside the tool handler, and FUSHI runs the approved input itself. |
| Fail-closed measures | The hook exits 2 on any failure, including fushid being unreachable. Set the hook `timeout` far beyond the longest approval (for example 7 days), and let fushid expire approvals itself with a deny. At session start, check `hooks/list` (enabled and trusted) or pass `bypass_hook_trust`, and refuse to start otherwise. Set `web_search=disabled`. Add a detective check: any `item/started` tool item with no guard decision for its call ID triggers `turn/interrupt` and a kill. | A call that never reaches FUSHI never runs. `item/tool/call` has no timeout and is cancelled on interrupt. Keep `PreToolUse` and `approval_policy=untrusted` with a `read-only` sandbox as a second layer for anything a future Codex release might add. At session start, check the tool list and refuse any unexpected built-in. |
| Remaining risk | A Codex-side timeout, or a kill of the hook process, still runs the call. A new built-in appearing in an update could also be missed. | FUSHI must provide the Bash sandbox itself, which Claude Code does today. Options: wrap commands in `codex sandbox` (seatbelt / landlock) or FUSHI's own runner. Dynamic tools are `experimental` and their API may change. The `apply_patch` removal depends on the model catalog. |

**Bottom line.** Port onto `codex app-server` (not `@openai/codex-sdk`). Disable the built-ins, serve every tool as a dynamic tool, and keep the guard in FUSHI's own handler. Keep `PreToolUse` as a backstop that fails open, and pin the Codex version, because the safety argument depends on the built-in list it ships. Overall confidence: medium-high. All of this comes from reading the source; none of it was exercised against a live account.
