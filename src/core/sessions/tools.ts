// fushid's tools (T7), served as the in-process MCP server `fushi` by the Claude runtime (T20): the tools a session calls as `mcp__fushi__<name>`. `reply`
// is the only way to post (through T9's reply path and outbox), `post_to_group` the owner's DM→group post; `remember` and `recall` exist only in
// owner sessions, and so do `forget`, `undo`, `tidy` and `sticker_update`, which run only on the owner's own
// instruction in the owner's DM (persona memory checks the turn, not the model's word); `chat_history` reads the session's
// own chat (owner and group sessions; never in a post_only chat), and `view_image` opens one image of it by
// the reference a placeholder shows (same scope); manifest tools run through the manifest runner outside the session's sandbox, with the
// session's abort signal. Every tool is `alwaysLoad`, never deferred behind ToolSearch (group sessions have
// no ToolSearch).
// Each chat tool is defined once, by area, in ./tools/ (in the one order a session is served them:
// ./tools/index.ts); this module serves a session the ones its profile lists and its options wire.
import type { ToolDef } from "../runtime/port.ts";
import { profileDef } from "./profile-registry.ts";
import { JOB_RUN_EXCLUDED, mcpName } from "./profiles.ts";
import { CHAT_TOOL_BY_NAME, CHAT_TOOLS } from "./tools/index.ts";
import { manifestTools } from "./tools/manifest.ts";
import { text } from "./tools/shared.ts";
import type { FushiServer, FushiToolsOptions } from "./tools/types.ts";

export type { FushiServer, FushiToolsOptions, SchedulingResult, SessionTopicTools } from "./tools/types.ts";

const extras = { alwaysLoad: true } as const;

export function buildFushiServer(o: FushiToolsOptions): FushiServer {
  const def = profileDef(o.profile);
  const own = new Set(def.tools.fushi);
  if (o.jobRun) {
    for (const n of JOB_RUN_EXCLUDED) own.delete(n);
    own.add("job_result");
  }
  const chat = CHAT_TOOLS.filter((t) => own.has(t.name) && t.available(o)).map((t) => t.build(o, extras));
  // The profile's names, less a chat tool whose implementation isn't wired.
  const names = [...own].filter((n) => CHAT_TOOL_BY_NAME.get(n)?.available(o) ?? true).map(mcpName);
  const m = manifestTools(o, def.keys.manifest, own, extras);
  // Anything a tool didn't expect answers in fixed words: an error's message can quote outside text (git's
  // words, a file's name, a platform's answer), and a `local` tool's answer keeps a session clean.
  const tools = [...chat, ...m.tools].map((t) => guardedTool(t, o.toolFailed));
  return {
    tools,
    names: [...names, ...m.names],
    codeTools: m.codeTools,
    riskyTools: m.riskyTools,
    riskySpecs: m.riskySpecs,
    manifestTools: m.manifestTools,
  };
}

/** What a session hears when one of fushid's tools throws: the error goes to fushid's log, never here. */
export const TOOL_FAILED =
  "FUSHI hit an unexpected error in this tool. Its message stays out of this conversation (it can quote outside text): the owner can read it in fushid's log at the terminal";

/** `t`, answering `TOOL_FAILED` instead of throwing; `failed` gets the error. */
function guardedTool(t: ToolDef, failed?: (tool: string, err: unknown) => void): ToolDef {
  const handler = t.handler.bind(t);
  return {
    ...t,
    handler: async (args, extra) => {
      try {
        return await handler(args, extra);
      } catch (err) {
        try {
          failed?.(t.name, err);
        } catch {}
        return text(`not done: ${TOOL_FAILED}`, true);
      }
    },
  };
}
