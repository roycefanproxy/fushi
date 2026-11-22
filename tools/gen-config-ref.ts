// Generates the config reference (genericity plan §5.3, PR 16), docs/reference/config.md, from the zod
// schemas of the persona's config.yaml and acl.yaml and the install's repos.yaml (src/core/config/schema.ts).
// Run `pnpm gen:config-ref`; test/reference-docs.test.ts fails when the file is stale or a field has no
// `.describe()`. Every row's text is the field's `.describe()`; types, limits and defaults come from the
// schema itself (its JSON Schema, input side). The prose around the tables lives here.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { isInternalId } from "../src/core/config/ids.ts";
import { aclSchema, PersonaConfig, RepoRegistry } from "../src/core/config/schema.ts";
import { HostPattern } from "../src/core/network/hosts.ts";
import { UPSTREAM } from "../src/core/upgrade/upstream.ts";

export const ROOT = join(import.meta.dirname, "..");
export const OUTPUT = "docs/reference/config.md";

interface Node {
  type?: string;
  description?: string;
  properties?: Record<string, Node>;
  required?: string[];
  items?: Node;
  enum?: unknown[];
  const?: unknown;
  format?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minItems?: number;
  maxItems?: number;
  additionalProperties?: Node | boolean;
  propertyNames?: Node;
  default?: unknown;
  oneOf?: Node[];
  anyOf?: Node[];
  not?: Node;
  /** FUSHI's own value types, which a JSON Schema can't name: host patterns and internal IDs. */
  "x-type"?: "host" | "id";
}

const HOST_LINK = "[host patterns](#host-patterns)";
const ID_LINK = "[internal ID](#internal-ids)";

function jsonSchema(schema: z.ZodType): Node {
  return z.toJSONSchema(schema, {
    io: "input",
    target: "draft-2020-12",
    unrepresentable: "any",
    override: (ctx) => {
      if (ctx.zodSchema === HostPattern) (ctx.jsonSchema as Node)["x-type"] = "host";
      else if (isInternalId(ctx.zodSchema)) (ctx.jsonSchema as Node)["x-type"] = "id";
    },
  }) as unknown as Node;
}

const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const code = (v: unknown) => `\`${typeof v === "string" ? v : JSON.stringify(v)}\``;
const cell = (s: string) => s.replace(/\|/g, "\\|");
const isNever = (n: Node) => n.not !== undefined && Object.keys(n.not).length === 0;
const variants = (n: Node): Node[] | undefined => n.oneOf ?? n.anyOf;

/** The object variants of a node: itself, or the objects of its union. */
function objects(n: Node): Node[] {
  if (n.type === "object" && n.properties) return [n];
  return (variants(n) ?? []).filter((v) => v.type === "object" && v.properties);
}

/** A map's value schema (a `record`), or undefined. */
function mapValue(n: Node): Node | undefined {
  return n.type === "object" && !n.properties && typeof n.additionalProperties === "object"
    ? n.additionalProperties
    : undefined;
}

function range(lo: number | undefined, hi: number | undefined, exclusiveLo?: number): string {
  if (exclusiveLo !== undefined)
    return hi !== undefined ? `above ${exclusiveLo}, up to ${hi}` : `above ${exclusiveLo}`;
  if (lo !== undefined && hi !== undefined) return `${lo} to ${hi}`;
  if (lo !== undefined) return `at least ${lo}`;
  if (hi !== undefined) return `up to ${hi}`;
  return "";
}

function typeOf(n: Node, plural = false): string {
  const alts = variants(n);
  if (alts) {
    const labels = [...new Set(alts.filter((a) => !isNever(a)).map((a) => typeOf(a, plural)))];
    return labels.join(", or ");
  }
  if (n.const !== undefined) return code(n.const);
  if (n.enum) {
    const vs = n.enum.map(code);
    return vs.length === 2 ? `${vs[0]} or ${vs[1]}` : `one of ${vs.join(", ")}`;
  }
  const s = plural ? "s" : "";
  switch (n.type) {
    case "string":
      if (n["x-type"] === "host") return plural ? HOST_LINK : HOST_LINK.replace("patterns]", "pattern]");
      if (n["x-type"] === "id") return plural ? ID_LINK.replace("ID]", "IDs]") : ID_LINK;
      if (n.format === "email") return `email address${plural ? "es" : ""}`;
      if (plural) return "texts";
      return n.maxLength !== undefined && n.maxLength < 1000
        ? `text (up to ${n.maxLength} characters)`
        : "text";
    case "integer": {
      const r = range(n.minimum, n.maximum, n.exclusiveMinimum);
      return `integer${s}${r ? `, ${r}` : ""}`;
    }
    case "number": {
      const r = range(n.minimum, n.maximum, n.exclusiveMinimum);
      return `number${s}${r ? `, ${r}` : ""}`;
    }
    case "boolean":
      return plural ? "`true` or `false` each" : "`true` or `false`";
    case "array": {
      const item = n.items ? typeOf(n.items, true) : "items";
      const r = range(n.minItems, n.maxItems);
      return `list of ${item}${r ? ` (${r})` : ""}`;
    }
    case "object": {
      const value = mapValue(n);
      if (value)
        return `map of names to ${objects(value).length > 0 && !variants(value) ? "objects" : typeOf(value, true)}`;
      return plural ? "objects" : "object";
    }
    default:
      return "any";
  }
}

function defaultOf(n: Node, required: boolean): string {
  if (n.default === undefined) return required ? "required" : "";
  const d = n.default;
  if (d === UPSTREAM)
    return "the upstream: `UPSTREAM` in [`upstream.ts`](../../src/core/upgrade/upstream.ts)";
  if (typeof d === "object" && d !== null && !Array.isArray(d) && Object.keys(d).length === 0) return "";
  if (Array.isArray(d)) return d.length === 0 ? "`[]`" : `\`[${d.join(", ")}]\``;
  return code(d);
}

interface Row {
  key: string;
  type: string;
  def: string;
  text: string;
}

/** A key's own rows: itself, then (for an object, a list of objects or a map of them) its fields'. */
function rows(key: string, n: Node, required: boolean, out: Row[], missing: string[]): void {
  if (!n.description) missing.push(key);
  out.push({ key, type: typeOf(n), def: defaultOf(n, required), text: n.description ?? "" });
  const value = mapValue(n);
  const inner = n.type === "array" && n.items ? n.items : value;
  const below = inner ? `${key}${n.type === "array" ? "[]" : ".<name>"}` : key;
  fields(below, inner ?? n, out, missing);
}

/** The fields of an object node (all its union variants' together, `never` ones left out). */
function fields(prefix: string, n: Node, out: Row[], missing: string[]): void {
  const merged = new Map<string, { node: Node; required: boolean }>();
  for (const o of objects(n))
    for (const [k, child] of Object.entries(o.properties ?? {})) {
      if (isNever(child)) continue;
      const was = merged.get(k);
      const required = (o.required ?? []).includes(k);
      if (!was) merged.set(k, { node: child, required });
      else if (!isDeepEqualType(was.node, child))
        merged.set(k, {
          node: {
            ...was.node,
            ...(was.node.description ? {} : { description: child.description }),
            anyOf: [strip(was.node), strip(child)],
          },
          required: was.required && required,
        });
    }
  for (const [k, { node, required }] of merged) rows(`${prefix}.${k}`, node, required, out, missing);
}

const strip = ({ description: _, default: __, ...rest }: Node): Node => rest;
const isDeepEqualType = (a: Node, b: Node) => JSON.stringify(strip(a)) === JSON.stringify(strip(b));

function table(rs: Row[]): string {
  const head = "| Key | Type | Default | What it does |\n|---|---|---|---|";
  const body = rs.map((r) => `| \`${r.key}\` | ${cell(r.type)} | ${cell(r.def)} | ${cell(r.text)} |`);
  return [head, ...body].join("\n");
}

interface FileDoc {
  name: string;
  intro: string;
  schema: z.ZodType;
}

const FILES: FileDoc[] = [
  {
    name: "config.yaml",
    intro:
      "`~/.fushi/personas/<persona>/config.yaml`: how this persona runs. Optional, and every key has a default; `fushi init` writes a short one. fushid reads it live, except the keys that say they're read at start, which take a restart (`fushi restart`). Unknown keys are refused.",
    schema: PersonaConfig,
  },
  {
    name: "acl.yaml",
    intro:
      "`~/.fushi/personas/<persona>/acl.yaml`: who FUSHI serves, and where. Required: fushid doesn't start without it; `fushi init` writes it with you as the owner and no groups. Read live; an edit that doesn't load keeps the last good ACL, and FUSHI tells you why. Unknown keys are refused. Allowing a group from its setup card, and the `/fushi` commands that change a chat, write it for you.",
    schema: aclSchema(["example"]),
  },
  {
    name: "repos.yaml",
    intro:
      "`~/.fushi/repos.yaml`: the repos FUSHI reads (its code tools, knowledge from repos) and codes in. Optional. Read live. FUSHI keeps its own clone of each repo with a `remote` in `~/.fushi/repos/<id>`. Asking FUSHI in your DM to clone or import a repo adds an entry, read only and owner-only; `fushi init` can add some too. Unknown keys are refused.",
    schema: RepoRegistry,
  },
];

const PREAMBLE = `# Config reference

<!-- Generated by tools/gen-config-ref.ts from src/core/config/schema.ts. Don't edit: run \`pnpm gen:config-ref\`. -->

Every key of the three files you edit by hand. Each row's text is the field's description in the schema, so this page matches the code it was generated from. For what the files are for and how to change them safely, see the [runbook](../runbook.md); \`fushi config migrate\` brings an older file up to date ([config file versions](../runbook.md#config-file-versions-and-fushi-config-migrate)).

How to read the tables:
- **Key** is the path in the file: \`sessions.hostKinds.private\` is \`private:\` under \`hostKinds:\` under \`sessions:\`. \`[]\` marks the items of a list (\`chats[].mode\`), and \`<name>\` a key you choose in a map (\`skills.sources.<name>.git\`).
- **Default** is what an absent key means. "required" means the key must be there whenever the object around it is; an empty cell means absent is unset, or each key below has its own default.
- Files are YAML. \`schemaVersion: 1\` at the top says which format a file is in.

## Value types

### Host patterns

One syntax for every host list (\`sessions.internalHosts\`, the \`hostKinds\` lists, a repo's \`hosts\`, a pack tool's \`hosts\`):
- \`example.com\`: the host and all its subdomains;
- \`*.example.com\`: its subdomains only;
- \`10.1.2.3\`: exactly that IPv4 address (an IP is reached only when written out like this).

Lower case only. Refused: a bare \`*\`, a \`*\` anywhere but one leading \`*.\` label, a wildcard over a single label (\`*.com\`), IPv6, ports, paths, CIDR ranges. Each pattern at most once in a list.

### Internal IDs

People, chats, bots and tenants are named \`<adapter>:<platform id>\`, such as \`lark:ou_0123abcd\`: the adapter's name, a colon, then the platform's own ID. Only IDs of the adapters in this build are accepted. \`fushi init\` finds yours; \`/fushi\` commands and setup cards write the others.`;

/** The reference, and the keys that have no description (the test wants none). */
export function generate(): { markdown: string; undescribed: string[] } {
  const out: string[] = [PREAMBLE];
  const undescribed: string[] = [];
  for (const f of FILES) {
    const root = jsonSchema(f.schema);
    out.push(`## ${f.name}`, f.intro);
    const top: Row[] = [];
    const sections: Array<{ key: string; rows: Row[]; text: string }> = [];
    for (const [k, child] of Object.entries(root.properties ?? {})) {
      const required = (root.required ?? []).includes(k);
      const nested = objects(child).length > 0 || (child.items && objects(child.items).length > 0);
      const missing: string[] = [];
      if (!nested) {
        rows(k, child, required, top, missing);
      } else {
        const rs: Row[] = [];
        rows(k, child, required, rs, missing);
        sections.push({ key: k, rows: rs, text: child.description ?? "" });
      }
      undescribed.push(...missing.map((m) => `${f.name}: ${m}`));
    }
    if (top.length > 0) out.push(table(top));
    for (const s of sections) {
      const [self, ...below] = s.rows;
      const kind =
        self && self.type !== "object"
          ? `${upper(self.type)}${self.def ? `; default ${self.def}` : ""}. `
          : "";
      const lead = `${kind}${s.text}`;
      out.push(`### \`${s.key}\``, lead.trim(), ...(below.length > 0 ? [table(below)] : []));
    }
  }
  return {
    markdown: `${out
      .join("\n\n")
      .replace(/\n{3,}/g, "\n\n")
      .trimEnd()}\n`,
    undescribed,
  };
}

if (import.meta.main) {
  const { markdown, undescribed } = generate();
  if (undescribed.length > 0) {
    console.error(
      `No description (add a .describe() in src/core/config/schema.ts):\n  ${undescribed.join("\n  ")}`,
    );
    process.exitCode = 1;
  }
  const path = join(ROOT, OUTPUT);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, markdown);
  console.log(`wrote ${OUTPUT}`);
}
