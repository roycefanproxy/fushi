// One definition per chat tool (../tools.ts serves them): its name, what it uses from the session's options,
// its description, its argument shape and its handler.
import type { z } from "zod";
import type { ToolDef, ToolOutput } from "../../runtime/port.ts";
import type { FushiToolsOptions } from "./types.ts";

/** One tool definition, its handler's arguments typed by its zod shape (the runtime serves it). */
export function tool<S extends z.ZodRawShape>(
  name: string,
  description: string,
  inputSchema: S,
  handler: (args: z.infer<z.ZodObject<S>>, extra: unknown) => Promise<ToolOutput>,
  extras?: { alwaysLoad?: boolean },
): ToolDef {
  return { name, description, inputSchema, handler, ...(extras?.alwaysLoad ? { alwaysLoad: true } : {}) };
}

/** One of fushid's chat tools, offered when the session's profile lists it and `available` holds. */
export interface ChatTool {
  readonly name: string;
  /** Whether the session's options wire what the tool uses (without it the tool isn't offered). */
  available(o: FushiToolsOptions): boolean;
  /** Its definition for one session, made when the session's tools are. */
  build(o: FushiToolsOptions, extras?: { alwaysLoad?: boolean }): ToolDef;
}

/**
 * A chat tool. `uses` picks what the handler needs from the session's options when the definition is made
 * (the implementation it calls; `undefined`: the tool isn't offered; no `uses`: always offered), and the
 * handler gets it; anything else the handler reads from the options when it runs. A description or shape
 * that depends on the session (its profile) is a function of the options, made at the same time.
 */
export function defineTool<S extends z.ZodRawShape, D = undefined>(spec: {
  name: string;
  uses?: (o: FushiToolsOptions) => D | undefined;
  description: string | ((o: FushiToolsOptions) => string);
  shape: S | ((o: FushiToolsOptions) => S);
  handler: (args: z.infer<z.ZodObject<S>>, uses: D, o: FushiToolsOptions) => Promise<ToolOutput>;
}): ChatTool {
  const { name, uses, description, shape, handler } = spec;
  return {
    name,
    available: (o) => uses === undefined || uses(o) !== undefined,
    build(o, extras) {
      const used = uses?.(o);
      if (uses !== undefined && used === undefined) throw new Error(`${name}: what it uses isn't wired`);
      return tool(
        name,
        typeof description === "string" ? description : description(o),
        typeof shape === "function" ? (shape as (o: FushiToolsOptions) => S)(o) : shape,
        (args) => handler(args, used as D, o),
        extras,
      );
    },
  };
}
