# Agent-runtime boundary (T20)

Status: **built offline (2026-11-15)**, per the owner's decisions of 2026-11-13/14. Research: [Codex](../../notes/runtime-codex.md), [Cursor](../../notes/runtime-cursor.md). A behaviour-preserving refactor: the suite passes unchanged in behaviour.

Code: `src/core/runtime/` (the port and the profile gate), `src/runtimes/claude/` (the Claude Agent SDK behind it), `test/support/fake-runtime.ts` and `test/support/runtime-conformance.ts`, `test/runtime.test.ts`.

## 1. The port (`src/core/runtime/port.ts`)

Contract: **every tool call passes through FUSHI before it runs, and fails closed.** No file in `src/core` imports an agent SDK.

| Type | What |
|---|---|
| `AgentRuntime` | `id`, `approvalMode: "hold" \| "deny_and_resend"`, `start(spec) → RuntimeSession`, `failure(apiError, text) → FailureReport` (the chat line, the owner's notice, whether it's a usage limit) |
| `RuntimeSessionSpec` | the session (ID, profile, paths, home, scratch, cwd inputs, coding place, pack dirs), FUSHI's tools (`ToolDef[]` and their names), the system prompt, the skill set, the environment inputs (secrets, base env, Bash limit, `$TMPDIR`), company hosts, `resume`, a cost cap, the streaming input (`AsyncIterable<TurnInput>`), the hooks, `onSpawn(child)`, `stderr` |
| `RuntimeSession` | `AsyncIterable<RuntimeEvent>`, `interrupt()`, `close()`, `stopTask(id)`, optional `loaded()` (the skills, commands and agents the started process loaded, for the post-start check) |
| `ToolHooks.beforeTool(call)` | **required.** `call = {id, name, input, agentType?, agentId?, signal}` → `allow {input, replace, reason}` (the exact input that runs; `replace` when it differs from the model's) \| `deny {reason}` \| `wait {approvalId, outcome}` (the outcome is a later allow or deny). A `hold` runtime awaits `outcome` inside the same call; a throw or rejection is a deny |
| `ToolHooks.afterTool(ran)`, `backstop(call)` | the result of a call that ran (the outside mark, approvals' `ran`, blocked hosts, the owed card as extra context); the permission backstop (allow only a call `beforeTool` passed, with that input) |
| `SessionHooks` | `sessionStarted(source) → context` (the session card), `compacting(trigger)`, `compacted(summary)`, `subagentStarted()`, `subagentStopped()` |
| `RuntimeEvent` | `started {ref}` (the resumable session ID) · `text_delta`, `tool_call_start {index,id,name}`, `tool_input_delta {index,partial}`, `message_start` (streaming) · `assistant {apiError?, parts: text \| tool_call}` · `tool_results` · `compaction {tokensBefore}` · `turn_end {outcome: ok \| api_error \| error, text, costUsd?, usage?}` · `task_started`, `task_updated`, `task_ended`, `background_tasks`, `state` · `other` (anything else, a subagent's messages included: proof of life only) |
| `TurnInput` | `{content: string \| text and image blocks, clientComposed?}` |

Tool names stay canonical as today: built-ins by their Claude Code names (`Bash`, `Read`, …), FUSHI's as `mcp__fushi__<name>`. Another runtime maps its names onto these, so the guard, the classifier and the activity labels don't change.

**The profile gate** (`src/core/runtime/gate.ts`): `runtimeRefusal(runtime, profile)`. A runtime that declares `deny_and_resend` is refused for owner and group profiles (only coding); `SessionManager.start` throws on a refusal. Claude declares `hold`.

## 2. What moves where

| From `src/core` | To `src/runtimes/claude/` |
|---|---|
| `sessions/manager.ts`: `query()`, `SDKUserMessage`, the stream reading, `interrupt`/`close`/`stopTask`, the hook matchers (SessionStart, PreCompact, PostCompact, SubagentStart/Stop), the skills check's `getContextUsage`/`supportedCommands`/`supportedAgents`, `USAGE_LIMIT_ERROR_PREFIXES`, `classifyFailure` | `session.ts` (`claudeRuntime`, the session over one `query()`), `events.ts` (SDK message → `RuntimeEvent`), `failure.ts` |
| `sessions/guard.ts`: the PreToolUse/PostToolUse/`canUseTool` shapes, `onFailure: "block"`, the timeouts | `hooks.ts` (`claudeToolHooks(hooks)`: the hook callbacks around any `ToolHooks`, `GUARD_TIMEOUT_S`, `HOOK_TIMEOUT_S`). The guard's decisions stay in core |
| `sessions/profiles.ts`: `sessionOptions` (sandbox, settings, permission mode, skills and plugins, env and spawn), `SKILL_SETTINGS` | `options.ts`. Tool lists, subagent declarations, cwd, the sandbox's filesystem lists and models stay in core |
| `sessions/env.ts` (`CLAUDE_CONFIG_DIR`, `claudeCodeSpawner`) | `env.ts` |
| `sessions/tools.ts`: SDK `tool()` and `createSdkMcpServer` | core builds `ToolDef`s; `session.ts` makes the in-process MCP server from them (one per tool set, reused across processes as before) |
| `routing/model.ts`, `routing/refresh.ts`: `routerOptions`, `summaryModelOptions`, `SdkRouteModel` (prewarm, spare, query) | `route-model.ts`. `RouteModel`, the prompt, the schema and the validation stay in core |
| `stickers/describe.ts`: `stickerModelOptions`, `describeMessage`, `SdkStickerModel` | `sticker-model.ts`. `StickerModel`, the instructions, schema and validation stay in core |

`SessionManager` takes `runtime: AgentRuntime` (required) instead of `sdk`; `src/daemon/compose.ts` passes `claudeRuntime()`, tests `claudeRuntime({ sdk: fakeSdk })`. The model names (`opus`, `sonnet`, `haiku`) stay where they were: the router's and sticker model's move with their options, the profiles' (a tier per profile in `src/core/sessions/profile-registry.ts`, mapped by `MODEL_TIERS` in `profiles.ts`, recorded on the session row) stay in core for now.

## 3. Conformance tests (`test/support/runtime-conformance.ts`)

Every runtime must pass them before it can run a session. A harness gives the suite a started session and a way to make the engine issue a tool call (the fake SDK: the CLI's PreToolUse hook; the fake runtime: its own dispatch).

1. **Canary.** Right after start, a canary call (`mcp__fushi__canary`, a known input) is issued; fushid's `beforeTool` must see it with that exact name, ID and input, and the runtime reports the exact allowed input back.
2. **Fail closed.** A `beforeTool` that throws (and one that rejects later, from `wait`) must block the call: the runtime reports a deny, never an allow.
3. **Held call.** A `beforeTool` that answers `wait` and is never settled: after a simulated 10 minutes the call is still pending (neither allowed nor denied), and settling it then releases exactly the recorded input. For Claude the suite also checks the registered PreToolUse matcher: `onFailure: "block"` and a timeout beyond the approval's 24 hours.

Run against `claudeRuntime({ sdk: FakeSdk })`, `FakeRuntime` (`test/support/fake-runtime.ts`, a port-level fake with no SDK; before T20 the only fake was the fake SDK) and a `deny_and_resend` `FakeRuntime` (test 3 then checks the call is denied at once). `test/runtime.test.ts` also checks the gate (the session manager refuses owner and group sessions on a `deny_and_resend` runtime) and runs one owner turn through the session manager on `FakeRuntime`: the input arrives, the real guard decides the engine's calls, the turn ends on `turn_end`.

## 4. The lint rule

`biome.json` `noRestrictedImports` names `@anthropic-ai/claude-agent-sdk` next to `child_process`, with the same mechanism: an override for `src/runtimes/claude/**` keeps only the `child_process` entries. Tests that fake the SDK (`test/support/fake-sdk.ts`, the router model's fake) take its types from `src/runtimes/claude/sdk.ts`, so the SDK's module is named nowhere else. `test/imports.test.ts` also checks that no file in `src/core` imports from `src/runtimes` or any agent SDK (the direction: runtimes depend on core, never the reverse).

## 5. Risks

- **Ordering.** The stream is now one more async hop (a mapping generator over `query()`, and one over the input queue). Turn logic is unchanged and keyed on the same events; the suite covers the timing-sensitive paths (held turns, the quiet timer, interrupts, resume retry).
- **One event per SDK message.** The quiet timer is re-armed once per SDK message, as before; an assistant message is one `assistant` event with its parts.
- **Canonical tool names are Claude Code's.** A second runtime must map its built-ins onto them, or the guard's tables need a runtime-neutral name. Decided later, with Codex or Cursor.
- **`systemPrompt` and turn content keep the Anthropic shapes** (`preset: claude_code`, base64 image blocks). Neutral enough as data; another runtime converts them.
- **Codex and Cursor stay External.** Their notes name how each would meet `beforeTool` (Codex: app-server dynamic tools as the execution-point guard; Cursor: fail-closed hooks plus a canary, the 10-minute hold unproven), and neither is built.
