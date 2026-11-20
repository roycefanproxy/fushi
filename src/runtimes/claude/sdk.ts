// The Agent SDK's types that the test fakes of it need (test/support/fake-sdk.ts, the router model's fake):
// re-exported here so the SDK's own module is named only under src/runtimes/claude/ (T20's lint rule).
export type {
  HookCallback,
  HookCallbackMatcher,
  HookInput,
  HookJSONOutput,
  Options,
  PermissionResult,
  Query,
  SDKMessage,
  SDKUserMessage,
  SpareProcess,
} from "@anthropic-ai/claude-agent-sdk";
