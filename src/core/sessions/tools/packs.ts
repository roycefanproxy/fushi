// `pack_request` (2026-12-03): `show` the installed packs and the registered sources, `diagnose` a tool,
// `install` one pack from its source, or `change` a folder source's files (2026-12-11; written by FUSHI's pack
// editor since 2026-12-19, src/core/packs/editor.ts), each change on the owner's own message and tap (the
// guard holds the call). `schema` and `help` (2026-12-14): the tool format,
// and a program's own help, for a session that proposes a tool; `show` with `pack` and `tool` (2026-12-14):
// one tool's definition, secret values hidden, for a session that changes it.
import { z } from "zod";
import { defineTool } from "./define.ts";
import { textOrRefused } from "./shared.ts";

export const packRequest = defineTool({
  name: "pack_request",
  uses: (o) => o.packRequest,
  description:
    "FUSHI's packs: `show` lists each installed pack (its version, folder, whether it loads, and where FUSHI installed it from), each source config.yaml registers (`packSources`) with what its folder holds now against the installed files, for a pack with no source the exact `config_request` change that registers one, each loaded tool's health (FUSHI's own look), and each tool a `change` can edit, with its program, the fixed words its command starts with, the identity it acts as and the fields it declares; `show` with `pack` and `tool` gives that tool's full definition as FUSHI loaded it, in YAML, with each environment value the owner didn't classify `visible` or `editable`, and anything that holds or looks like a secret, written <hidden>, for a bundled pack or one FUSHI installed from its registered source; `diagnose` with `tool` has FUSHI re-run that tool under watch (its check, or this conversation's last failed call of it when it may run again on its own; for a tool it never runs again, what its watched calls showed) and say, in its own words, whether its sandbox is what stops it, once a minute per tool; `install` asks the owner, on their own request in this turn only, to install or update one pack from its registered source (the owner's card lists every tool it adds, changes or removes, field by field, and what it widens; nothing changes before their tap; FUSHI then restarts to load it and puts the old version back on its own if it doesn't come back healthy); `change` asks FUSHI's pack editor, on the owner's own request in this turn only, to change a pack whose source is a folder (its tools.yaml, pack.yaml, policy.yaml or a knowledge doc; a new tool too): a fresh session that reads only the owner's own typed words in this turn, the pack's files and the tool format writes the change, fushid checks it (the loader, the rules for a tool a session writes, the pack's self-check, the card's limits), and the owner's card shows the edit and what it widens; nothing changes before their tap, then fushid writes it into the source folder, bumps the version and installs it. Send only `pack` and, if you worked out what the owner wants (a fix `show` named, a command from a program's `help`, an exact value), `suggestion`: the editor reads it as your suggestion, never as the owner's words, and from a conversation that read outside content the card says the change is based on it. You never write the change's operations, and you hear only the outcome: the call waits on the owner's card, or is refused with the reason (the editor's own words go to the owner, never here). `schema` is the tool format, and `help` (`tool` a tool of the pack, `words` its subcommand words, e.g. [] then [\"docs\"] then [\"docs\", \"+create\"]; run with no network, credentials or writes) a program's own help, for what you suggest; never ask the owner for a command. A pack comes only from its registered source: register one with `config_request` first. fushid reads a source folder itself, so never look into a pack's folder or repo with Bash, git or file reads, and never edit its files.",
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
    suggestion: z
      .string()
      .max(4000)
      .optional()
      .describe(
        "For `change`: what you worked out the owner wants, for FUSHI's pack editor to read as your suggestion (never as the owner's words). Optional.",
      ),
    ops: z
      .array(
        z.object({
          op: z.enum(["set", "unset", "add", "drop", "add_tool", "remove_tool", "edit_doc"]),
          tool: z
            .string()
            .max(64)
            .optional()
            .describe(
              "The tool whose entry the path is in (by its name), in the tools.yaml that declares it; for add_tool the new tool's name, for remove_tool the tool to remove.",
            ),
          file: z.enum(["pack.yaml", "policy.yaml"]).optional().describe("Or the file the path is in."),
          doc: z.string().max(300).optional().describe("For edit_doc: the knowledge doc's path in the pack."),
          find: z.string().max(4000).optional().describe("For edit_doc: the exact text it replaces."),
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
      .describe("fushid's own: the pack editor's operations, on the card the owner approved. Leave it out."),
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
