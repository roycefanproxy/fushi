// FUSHI's workspace (2026-11-18): `workspace_request`, a change fushid makes outside the sandbox on the
// owner's own message and tap (the guard holds the call; ../install.ts); `workspace`, the live facts about
// its repos and trees, scoped by profile; `workspace_fetch`, a fetch of FUSHI's clone of a repo now.
import { z } from "zod";
import { defineTool } from "./define.ts";
import { ok, text, textOrRefused } from "./shared.ts";

export const workspaceRequest = defineTool({
  name: "workspace_request",
  uses: (o) => o.workspaceRequest,
  description:
    "Ask fushid to change your workspace or this machine, on the owner's own request in this turn only; the owner gets a card showing the exact change and nothing happens before their tap. Actions: `install` (exactly `brew install|reinstall|upgrade|uninstall <formula…>`, `pnpm add -g <package…>` or `npm install -g <package…>` with names only, or a project's dependencies with `pnpm install --frozen-lockfile` or `npm ci` and `path`, a folder granted to you, run with install scripts off; never run a package manager with Bash), `clone` (`remote`: a repo on an internal or known code host; optional `defaultBranch`, `name`, `purpose`), `convert` (`repo`: one that reads the owner's checkout gets FUSHI's own clone from its origin), `import` (`path`: a git repo folder on this machine becomes a FUSHI clone of it), `remove` (`repo`: off FUSHI's repo list; the owner's checkout is never touched), `close` (`tree`: a coding tree's id or branch), `rename` (`repo` and its new `name`). `repo` is the repo's id (from `workspace`); never use Bash for these.",
  shape: {
    action: z
      .enum(["install", "clone", "convert", "import", "remove", "close", "rename"])
      .describe("What to do."),
    command: z
      .string()
      .max(400)
      .optional()
      .describe("For `install`: the command, e.g. `brew install jq` or `pnpm add -g tsx`."),
    remote: z.string().max(500).optional().describe("For `clone`: the repo's URL."),
    defaultBranch: z.string().max(200).optional().describe("For `clone`: its default branch (default main)."),
    path: z
      .string()
      .max(1000)
      .optional()
      .describe("For `import`: the repo's folder. For a project install: the project's folder."),
    repo: z.string().max(100).optional().describe("For `convert`, `remove`, `rename`: the repo's id."),
    tree: z.string().max(200).optional().describe("For `close`: the tree's id or branch."),
    name: z.string().max(100).optional().describe("For `rename`, `clone`, `import`: the display name."),
    purpose: z.string().max(300).optional().describe("For `clone`: what the repo is for, one line."),
  },
  handler: async (args, request) => textOrRefused(await request(args), "done"),
});

export const workspace = defineTool({
  name: "workspace",
  uses: (o) => o.workspaceView,
  description:
    "The live facts about your workspace, from fushid: each repo (id, name, purpose; for the owner and coding sessions also whether it is FUSHI's own clone or reads the owner's checkout, its path, default branch and tip, last fetch and freshness, allow level and state) and each coding tree (repo, branch, clean or dirty, kept, setup). Read it before saying anything about your repos, paths, branches or trees.",
  shape: {},
  handler: async (_args, view) => ok(await view()),
});

export const workspaceFetch = defineTool({
  name: "workspace_fetch",
  uses: (o) => o.workspaceFetch,
  description:
    "Fetch FUSHI's own clone of a repo now (at most once a minute per repo) and get its default branch's new tip. A repo that reads the owner's checkout is never fetched.",
  shape: { repo: z.string().max(100).describe("The repo's id (from `workspace`).") },
  handler: async (args, fetch) => {
    const r = await fetch(args);
    return text(r.text, !r.ok);
  },
});
