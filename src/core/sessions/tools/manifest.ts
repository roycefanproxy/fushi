// The manifest tools a session gets (../tools.ts): a pack's tools whose `profiles` include the session's
// profile, run through the manifest runner outside the session's sandbox.
import { z } from "zod";
import { aliasSource } from "../../manifests/aliases.ts";
import { expressionSummary } from "../../manifests/expression.ts";
import { globalsOf } from "../../manifests/passthrough.ts";
import type { ArgSpec, ToolSpec } from "../../manifests/schema.ts";
import type { ManifestToolRule } from "../../risk/outside.ts";
import type { ToolDef } from "../../runtime/port.ts";
import { mcpName } from "../profiles.ts";
import { tool } from "./define.ts";
import { text } from "./shared.ts";
import type { FushiServer, FushiToolsOptions } from "./types.ts";

/**
 * The manifest tools whose `profiles` hold `key` (the session's profile's manifest key), less any named like
 * one of `own` (fushid's tools) and the code-host role tools; with their names and their rules.
 */
export function manifestTools(
  o: FushiToolsOptions,
  key: ToolSpec["profiles"][number],
  own: ReadonlySet<string>,
  extras: { alwaysLoad?: boolean },
): FushiServer {
  const tools: ToolDef[] = [];
  const names: string[] = [];
  const codeTools: string[] = [];
  const riskyTools = new Set<string>();
  const riskySpecs = new Map<string, ToolSpec>();
  const manifestTools = new Map<string, ManifestToolRule>();
  for (const spec of o.manifest) {
    // A code-host role tool (T12) is fushid's to run, never a session's.
    if (!spec.profiles.includes(key) || own.has(spec.name) || spec.role) continue;
    tools.push(
      tool(
        spec.name,
        descriptionOf(spec),
        shapeOf(spec),
        async (args) => {
          const r = await o.runManifest(spec, args);
          // fushid's own line after a failure (none of the tool's hosts answered), marked as fushid's.
          const hint = r.hint ? `\n[fushid] ${r.hint}` : "";
          if (r.outcome === "refused" || r.outcome === "failed")
            return text(`${r.outcome}: ${r.reason ?? ""}${hint}`, true);
          if (r.outcome === "timedOut") return text(`timed out${hint}`, true);
          return text(`[${r.dataClass}]${r.note ? ` ${r.note}` : ""}\n${r.text}`);
        },
        extras,
      ),
    );
    const name = mcpName(spec.name);
    names.push(name);
    const taint = o.taintOf?.(spec);
    const pack = o.packOf?.(spec.name);
    manifestTools.set(name, {
      dataClass: spec.dataClass,
      ...(spec.passthrough ? { passthrough: true } : {}),
      ...(pack !== undefined ? { pack } : {}),
      ...(taint ? { taint } : {}),
    });
    if (spec.risky) {
      riskyTools.add(name);
      riskySpecs.set(name, spec);
    }
    if (spec.dataClass === "code") codeTools.push(name);
  }
  return { tools, names, codeTools, riskyTools, riskySpecs, manifestTools };
}

/** A manifest tool's arguments as a zod shape for the model; the runner validates them again. */
function shapeOf(spec: ToolSpec): Record<string, z.ZodType> {
  const pass = spec.passthrough;
  if (pass) {
    const limits = [...globalsOf(pass).limited.values()].map(
      (l) =>
        ` ${l.flag} is one of ${l.values.join(", ")}${l.default ? ` (${l.default} when not given)` : ""}.`,
    );
    return {
      argv: z
        .array(z.string().max(pass.maxArgLen))
        .max(pass.maxArgs)
        .describe(
          `The CLI's arguments after its name, one string each (no shell). Read subcommands only: ${pass.allow
            .map((p) => p.join(" "))
            .join("; ")}.${limits.join("")}`,
        ),
    };
  }
  const shape: Record<string, z.ZodType> = {};
  for (const [name, arg] of Object.entries(spec.args)) {
    let t: z.ZodType = argType(arg);
    if (arg.description && !(arg.type === "enum" && arg.aliases) && arg.type !== "expression")
      t = t.describe(arg.description);
    shape[name] = arg.optional || ("default" in arg && arg.default !== undefined) ? t.optional() : t;
  }
  return shape;
}

/** A manifest tool's description, saying which of its arguments also take an alias (skills §4c). */
function descriptionOf(spec: ToolSpec): string {
  const lines = Object.entries(spec.args).flatMap(([name, a]) =>
    a.type === "enum" && a.aliases
      ? [`\`${name}\` also takes a known alias of one of its values, from ${aliasSource(a.aliases)}.`]
      : [],
  );
  return lines.length > 0 ? `${spec.description}\n\n${lines.join(" ")}` : spec.description;
}

function argType(arg: ArgSpec): z.ZodType {
  switch (arg.type) {
    case "enum":
      // An alias isn't one of the values: the runner resolves it, and refuses anything else.
      if (arg.aliases)
        return z
          .string()
          .min(1)
          .max(200)
          .describe(
            `${arg.description ? `${arg.description} ` : ""}One of: ${arg.values.join(", ")}, or a known alias of one from ${aliasSource(arg.aliases)}.`,
          );
      return z.enum(arg.values as [string, ...string[]]);
    case "int":
      return z.int().min(arg.min).max(arg.max);
    case "expression":
      // What the runner's parser takes, so the session writes it right the first time.
      return z
        .string()
        .min(1)
        .max(arg.maxLength)
        .describe(`${arg.description ? `${arg.description} ` : ""}${expressionSummary(arg)}`);
    default:
      return z.string();
  }
}
