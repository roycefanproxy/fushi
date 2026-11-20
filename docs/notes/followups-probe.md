# Follow-ups probe 2: uuids, interrupts and a push during the final text

Research note for the [follow-ups walkthrough](../m0/walkthroughs/followups.md) (Build list item 1). It checks the
SDK fields the design leans on before any code uses them.

**Setup (2026-11-16).** Agent SDK `@anthropic-ai/claude-agent-sdk` 0.3.318 (the pinned version), model `sonnet`,
streaming input from an async generator, `settingSources: []`, only the `Bash` tool, a `canUseTool` that allows,
`CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` on the last two runs. Every pushed `SDKUserMessage` carried a fresh
`uuid`; follow-ups carried `priority: "next"`. The first message asked for three Bash calls (`sleep 4; echo STEPn`)
one at a time, or, in the final-text run, a 12-item list with no tools. The follow-up said "change of plan: reply
BANANA" (or "end the list with BANANA"). Five runs, about $0.52 in all. The script logged when the SDK pulled each
message from the input, every uuid field on every frame, the interrupt receipt and the session states.

`system/init` advertised `interrupt_receipt_v1`, `interrupt_cancel_queued_v1`, `interrupt_send_now_v1` and
`interrupt_requeue_taken_v1`.

## Runs

| Run | Push point | What happened |
|---|---|---|
| fold | inside the first Bash call's `PostToolUse` hook, the hook waiting for the pull | The SDK pulled it at once (0 ms). The model got it with the tool's result, dropped STEP2 and STEP3 and answered BANANA. One `result`, `num_turns: 2`, `user_message_uuids: [u1, u2]`. No user frame echoed the follow-up. The assistant frames after the fold carried no `user_message_uuid(s)` |
| pre | inside the first Bash call's `PreToolUse` hook | The same: pulled at once, the Bash call ran, the model read the follow-up with its result, one `result` with `[u1, u2]`, then `idle` |
| interrupt | at the first `tool_use` frame, then `interrupt()` 1.5 s later while the Bash call ran | The SDK pulled u2 at once. The receipt was `{"still_queued": [u2]}`. The interrupted turn's `result` was `error_during_execution` with `user_message_uuids: [u1]`. Right after it the CLI ran u2 as a turn of its own (`user_message_uuid: u2`, its own `result`) |
| final (×2) | on the first `text_delta` of the final text (`includePartialMessages`) | The SDK pulled u2 at once, but the model finished its list without it: `result` #1 with `[u1]`. The CLI then ran u2 as its own turn (`result` #2, `[u2]`). With session-state events on, there was one `running` at the start and one `idle` after `result` #2: no `idle` between the two results |

## Findings

1. **A message pushed while a tool call is in progress is folded into the same turn** at that tool's result, whether
   it was pushed in `PreToolUse` or in `PostToolUse`. The pull is immediate, so a hook that waits for it barely waits.
2. **`user_message_uuids` does not mark the moment the model read a follow-up** in a turn the client started with a
   typed prompt: assistant and stream frames are stamped only at the turn's start. Only the `result` lists every
   consumed uuid. So "seen" is the first `message_start` after the pull and a tool result; the `result`'s
   `user_message_uuids` confirms it afterwards.
3. **`interrupt()` returns the receipt**, and `still_queued` names a pulled but not yet folded message by its uuid.
   The CLI runs that message as its next turn right after the interrupted `result` unless the process is closed
   (or the interrupt sets `cancel_queued: true`, not tried here).
4. **A message pushed while the model writes its final text is not folded.** The CLI runs it as its own turn after
   the first `result`, and reports `idle` only after that second `result`. A fushid turn that ends at `idle` therefore
   spans both; one that ended at the first `result` would see CLI activity after its end.
5. **No echo.** The CLI never sends a user frame for a folded or queued message, so fushid can only learn it was
   consumed from the pull, the following `message_start` and the `result`'s list.

## What it changes in the design

- **Seen** keeps the walkthrough's fallback as the rule: the first `message_start` after both the pull and a tool
  result. The `result`'s `user_message_uuids` is recorded on the turn (a follow-up released but not listed by the
  turn's last `result` is counted unseen).
- **Interrupts** read the receipt; any `still_queued` uuid of fushid's is a survivor, and the process is closed after
  the interrupt so it can't run (§2.8 as written).
- **Release only at a hook** is confirmed as the safe point: a push at a hook always folds. The final-text case can
  only arise from a push outside a hook, which fushid never makes.
- **Adoption (G4)** remains a guard only: with state events on, the CLI stays `running` through a queued message's
  own turn, so fushid's turn covers it.
