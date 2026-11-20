// Repo memory (T12): what fushid keeps for a repo's coding sessions, and what `forget` removes.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Approvals } from "../src/core/approvals/index.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import type { ResolvedRepo } from "../src/core/config/schema.ts";
import { EventHub } from "../src/core/protocol/hub.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { PersonaMemory } from "../src/core/sessions/index.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";

const AT = new Date("2026-11-17T14:00:00.000Z");

function setup() {
  const root = mkdtempSync(join(tmpdir(), "fushi-repomem-"));
  const db = openRegistry(join(root, "registry.sqlite"));
  const hub = new EventHub(db, { now: () => AT });
  const audit = new AuditLog(db, {});
  const approvals = new Approvals({ db, hub, audit, newId: () => "a1" });
  const memoryDir = join(root, "repos", "shop", "memory");
  mkdirSync(memoryDir, { recursive: true });
  const repo = { id: "shop", memoryDir } as unknown as ResolvedRepo;
  const memory = new PersonaMemory({
    adapters: LARK_ADAPTERS,
    db,
    dir: join(root, "memory"),
    approvals,
    secrets: () => new Map(),
    knownNames: () => [],
    repos: () => [repo],
    onApprovalOutcome: () => {},
    now: () => AT,
  });
  const note = (id: string, title: string) =>
    writeFileSync(join(memoryDir, `${id}.md`), `---\nname: ${id}\ndescription: ${title}\n---\n\n${title}.\n`);
  return { db, memory, memoryDir, note };
}

describe("repo memory: forget", () => {
  it("removes the note and its line in MEMORY.md, leaving the others (live: a forgotten workaround stayed indexed)", () => {
    const s = setup();
    s.note("sandbox-test-run", "Full test suite in the sandbox");
    s.note("build-cache", "The build cache folder");
    const index = join(s.memoryDir, "MEMORY.md");
    writeFileSync(
      index,
      "- [Full test suite in the sandbox](sandbox-test-run.md) — a workaround\n- [Build cache](build-cache.md) — where it lives\n",
    );
    s.memory.forget("repo:shop", "sandbox-test-run", "owner");
    assert.equal(existsSync(join(s.memoryDir, "sandbox-test-run.md")), false);
    assert.equal(readFileSync(index, "utf8"), "- [Build cache](build-cache.md) — where it lives\n");
    const writes = s.db.prepare("SELECT fact_id AS id, op FROM memory_writes ORDER BY rowid").all() as Array<{
      id: string;
      op: string;
    }>;
    assert.deepEqual(
      writes.map((w) => `${w.id}:${w.op}`),
      ["sandbox-test-run:forget", "MEMORY:update"],
    );
  });

  it("an index with no line for the note is left untouched", () => {
    const s = setup();
    s.note("lonely", "Not in the index");
    const index = join(s.memoryDir, "MEMORY.md");
    writeFileSync(index, "- [Other](other.md) — x\n");
    s.memory.forget("repo:shop", "lonely", "owner");
    assert.equal(readFileSync(index, "utf8"), "- [Other](other.md) — x\n");
  });
});
