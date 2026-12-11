// Knowledge (T14; knowledge.md §2.8; owner and group sessions): `knowledge_search` and `knowledge_read`, the
// curated docs this session may see (filtered by fushid), and `service_lookup`, where a service lives and
// its docs, from the registered repos' service indexes (names and paths only).
import { z } from "zod";
import { defineTool } from "./define.ts";
import { text } from "./shared.ts";

export const knowledgeSearch = defineTool({
  name: "knowledge_search",
  uses: (o) => o.knowledgeSearch,
  description:
    "Search FUSHI's curated docs (architecture, runbooks, past incidents, glossary) by keywords: every word must match; titles count most. Returns each doc's id, title, updated date and matching lines. Read a doc with `mcp__fushi__knowledge_read` before you rely on it.",
  shape: {
    query: z.string().min(1).max(200).describe("Keywords, one line."),
    limit: z.int().min(1).max(10).optional().describe("At most this many docs (default 5)."),
  },
  handler: async (args, search) => {
    const r = await search({
      query: args.query,
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
    });
    return text(r.text, r.isError);
  },
});

export const knowledgeRead = defineTool({
  name: "knowledge_read",
  uses: (o) => o.knowledgeRead,
  description:
    'Read one of FUSHI\'s curated docs by its id (from knowledge_search or the index), or "index" for the list of docs. Lines are numbered; give startLine and endLine for a part of a long doc.',
  shape: {
    doc: z.string().min(1).max(200).describe('A doc id such as "pack/runbooks/name", or "index".'),
    startLine: z.int().min(1).optional().describe("First line (1-based)."),
    endLine: z.int().min(1).optional().describe("Last line (inclusive)."),
  },
  handler: async (args, read) => {
    const r = await read({
      doc: args.doc,
      ...(args.startLine !== undefined ? { startLine: args.startLine } : {}),
      ...(args.endLine !== undefined ? { endLine: args.endLine } : {}),
    });
    return text(r.text, r.isError);
  },
});

export const serviceLookup = defineTool({
  name: "service_lookup",
  uses: (o) => o.serviceLookup,
  description:
    "Find where a service lives: its repo and folder (`repo:folder`), from the registered repos' service metadata at the commit FUSHI reads them at, and its docs (the folder's AGENTS.md, the repo's knowledge docs). An exact name, or the start of one for the names beginning with it. Names and paths only.",
  shape: { name: z.string().min(2).max(200).describe("A service name, or the start of one.") },
  handler: async (args, lookup) => {
    const r = await lookup({ name: args.name });
    return text(r.text, r.isError);
  },
});
