// `pack_request` (2026-12-03): `show` the installed packs and the registered sources, `diagnose` a tool,
// `install` one pack from its source, or `change` a folder source's files (2026-12-11), each change on the
// owner's own message and tap (the guard holds the call). `schema` and `help` (2026-12-14): the tool format,
// and a program's own help, for a session that proposes a tool; `show` with `pack` and `tool` (2026-12-14):
// one tool's definition, secret values hidden, for a session that changes it.
import { z } from "zod";
import { defineTool } from "./define.ts";
import { textOrRefused } from "./shared.ts";

export const packRequest = defineTool({
  name: "pack_request",
  uses: (o) => o.packRequest,
  description:
    'FUSHI\'s packs: `show` lists each installed pack (its version, folder, whether it loads, and where FUSHI installed it from), each source config.yaml registers (`packSources`) with what its folder holds now against the installed files, for a pack with no source the exact `config_request` change that registers one, each loaded tool\'s health (FUSHI\'s own look), and each tool a `change` can edit, with its program, the fixed words its command starts with, the identity it acts as and the fields it declares; `show` with `pack` and `tool` gives that tool\'s full definition as FUSHI loaded it, in YAML (its description, arguments, command, hosts and every other field), with each environment value the owner didn\'t classify `visible` or `editable`, and anything that holds or looks like a secret, written <hidden>, for a bundled pack or one FUSHI installed from its registered source: read it before proposing a `change` to the tool (a list is set whole: copy it and change only what the owner asked; never write <hidden> back), and never ask the owner to paste a tool\'s command; `diagnose` with `tool` has FUSHI re-run that tool under watch (its check, or this conversation\'s last failed call of it when it may run again on its own; for a tool it never runs again, what its watched calls showed) and say, in its own words, whether its sandbox is what stops it, once a minute per tool; `install` asks the owner, on their own request in this turn only, to install or update one pack from its registered source (the owner\'s card lists every tool it adds, changes or removes, field by field, and what it widens; nothing changes before their tap; FUSHI then restarts to load it and puts the old version back on its own if it doesn\'t come back healthy); `change` asks the owner, on their own request in this turn only, to change a pack whose source is a folder and install the result, by typed operations on its files: `set` a key path to a value, `unset` it, `add` an item to a list or `drop` one, each in a tool\'s entry named by `tool` (e.g. {"op": "set", "tool": "acme_stats", "path": ["keychain"], "value": true}) or in `file` pack.yaml or policy.yaml (in pack.yaml\'s `programs`, only an environment value the owner classified `editable`, set whole as a string); or `add_tool`, a new tool the owner asked for, `like` an existing tool of the same pack that `show` marks: it runs that tool\'s program and takes only the sandbox fields `copy` names (hosts, keychain, credentials, writable, env), and `value` holds its description, args, argv (the command after the program), timeoutMs, cap, okExitCodes, output and errorTokens (e.g. {"op": "add_tool", "tool": "doc_note", "like": "doc_read", "copy": ["hosts"], "value": {"description": "…", "args": {…}, "argv": ["docs", "+note", "--doc={doc}"]}}); free text goes only after a literal option ending in = and declares noFileRef: true; fushid makes it risky, owner only and user-level. `remove_tool` takes one away. Before an `add_tool`, read the tool format with `schema` (every value key, argument type and key, the argv forms, the rules, an example) and the `like` tool\'s program\'s own help with `help` (`tool` the like tool, `words` its subcommand words, e.g. [] then ["docs"] then ["docs", "+create"]; run with no network, credentials or writes); never ask the owner for a command. A draft whose own values break the format or the rules is answered with each problem, by its key: fix them and send it again. fushid makes the edit itself on the owner\'s tap (one card shows the diff of the source\'s files and the install\'s changes), bumps the version and installs it. A pack comes only from its registered source: register one with `config_request` first. fushid checks a source folder itself (its pack.yaml, naming the pack, and its version), so never look into a pack\'s folder or repo with Bash, git or file reads, and never edit its files.',
  shape: {
    action: z.enum(["show", "schema", "help", "install", "change", "diagnose"]).describe("What to do."),
    pack: z
      .string()
      .max(64)
      .optional()
      .describe("For `install` and `change`: the pack's name; for `show` with `tool`, the tool's pack."),
    tool: z
      .string()
      .max(64)
      .optional()
      .describe(
        "For `show` with `pack`: the tool whose definition to read; for `diagnose`: the loaded tool's name; for `help`, the tool whose program's help to read.",
      ),
    words: z
      .array(z.string().max(40))
      .max(6)
      .optional()
      .describe(
        "For `help`: the subcommand words before --help, plain words only (none: the program's own help).",
      ),
    ops: z
      .array(
        z.object({
          op: z.enum(["set", "unset", "add", "drop", "add_tool", "remove_tool"]),
          tool: z
            .string()
            .max(64)
            .optional()
            .describe(
              "The tool whose entry the path is in (by its name), in the tools.yaml that declares it; for add_tool the new tool's name, for remove_tool the tool to remove.",
            ),
          file: z.enum(["pack.yaml", "policy.yaml"]).optional().describe("Or the file the path is in."),
          path: z
            .array(z.string().max(64))
            .min(1)
            .max(6)
            .optional()
            .describe("The key path, one key per item (not for add_tool or remove_tool)."),
          like: z
            .string()
            .max(64)
            .optional()
            .describe("For add_tool: the existing tool of the same pack whose program the new tool runs."),
          copy: z
            .array(z.enum(["hosts", "keychain", "credentials", "writable", "env"]))
            .max(5)
            .optional()
            .describe("For add_tool: the `like` tool's sandbox fields the new tool takes, each whole."),
          value: z
            .unknown()
            .optional()
            .describe("For set, add and drop: plain JSON. For add_tool: the new tool's fields."),
        }),
      )
      .min(1)
      .max(10)
      .optional()
      .describe("For `change`: the operations, at most 10, applied in order."),
    pinned: z
      .object({
        candidate: z.string().max(64),
        installed: z.string().max(64),
        source: z.string().max(64).optional(),
      })
      .optional()
      .describe("fushid's own: set on the card the owner approved. Leave it out."),
  },
  handler: async (args, request) => textOrRefused(await request(args as Record<string, unknown>), "done"),
});
