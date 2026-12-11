// `config_request` (2026-12-03): `show` config.yaml or repos.yaml, or a change of one on the owner's own
// message and tap (the guard holds the call).
import { z } from "zod";
import { defineTool } from "./define.ts";
import { textOrRefused } from "./shared.ts";

export const configRequest = defineTool({
  name: "config_request",
  uses: (o) => o.configRequest,
  description:
    'FUSHI\'s own config: `show` reads config.yaml or repos.yaml and lists the places a change may touch; `change` asks the owner, on their own request in this turn only, to apply typed operations to one of them (the owner\'s card shows the exact change and what it widens, and nothing changes before their tap; FUSHI then restarts to load it, and puts the old file back on its own if it doesn\'t come back healthy). Operations: `set` a key path to a value, `unset` it, `add` an item to a list or `drop` one. A path is a list of keys, e.g. ["sessions", "hostKinds", "credentialed"], or in repos.yaml ["repos", "<id>", "allow"]; a new repo is `set` ["repos", "<id>"] to its fields. A pack source is `set` ["packSources", "<pack>"] to {"dir": "<folder>"}: fushid checks that the folder\'s pack.yaml names that pack, and refuses one that doesn\'t, saying why (`pack_request` `show` gives the exact change; don\'t open the folder yourself). Secrets, logins, the sandbox, taint and safety settings aren\'t changeable here.',
  shape: {
    action: z.enum(["show", "change"]).describe("What to do."),
    file: z.enum(["config", "repos"]).describe("config.yaml (the persona's settings) or repos.yaml."),
    ops: z
      .array(
        z.object({
          op: z.enum(["set", "unset", "add", "drop"]),
          path: z.array(z.string().max(64)).min(1).max(6).describe("The key path, one key per item."),
          value: z.unknown().optional().describe("For set, add and drop: plain JSON."),
        }),
      )
      .min(1)
      .max(10)
      .optional()
      .describe("For `change`: the operations, at most 10, applied in order."),
    pinned: z
      .object({ base: z.string().max(64), after: z.string().max(64) })
      .optional()
      .describe("fushid's own: set on the card the owner approved. Leave it out."),
  },
  handler: async (args, request) => textOrRefused(await request(args as Record<string, unknown>), "done"),
});
