// T14 wired into fushid (walkthrough knowledge.md journey a.4–5): compose loads the persona config's packs,
// links their skills into the persona, reports them in `daemon.status`, tells the owner what loaded, and
// refuses a bad pack without stopping. Nothing starts: compose only builds.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfig, resolvePaths } from "../src/core/config/load.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { compose } from "../src/daemon/compose.ts";
import { BUILT_IN } from "../src/daemon/modules.ts";
import { daemonNotices } from "../src/daemon/notices.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";
import { acmeFiles, writePack } from "./support/packs.ts";

const ACL = [
  "owner: { id: 'lark:owner', tenantId: 'lark:t1' }",
  "chats:",
  "  - { id: 'lark:oc_sec', kind: oncall, answer: everyone, mode: active, handle: sec-gateway-incident }",
].join("\n");

function build(packs: string, edit: (f: Record<string, string>) => void = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "fushi-pd-"));
  const paths = resolvePaths(root, "fushi");
  mkdirSync(paths.personaDir, { recursive: true });
  writeFileSync(paths.aclFile, ACL);
  writeFileSync(paths.personaConfigFile, `packs: ${packs}\n`);
  const files = acmeFiles();
  edit(files);
  writePack(join(root, "packs"), "acme", files);
  const db = openRegistry(paths.registryFile);
  const fushid = compose({
    modules: BUILT_IN,
    paths,
    config: loadConfig(paths, { adapters: LARK_ADAPTERS }),
    db,
    notices: daemonNotices(),
    startedAt: new Date(),
    log: () => {},
  });
  const notices = () =>
    (
      db.prepare("SELECT payload FROM outbox WHERE origin = 'owner_notice'").all() as Array<{
        payload: string;
      }>
    ).map((r) => {
      const p = JSON.parse(r.payload) as { text?: string; message?: { text?: string } };
      return p.text ?? p.message?.text ?? "";
    });
  return { paths, db, fushid, notices };
}

describe("fushid loads its packs at start", () => {
  it("status reports them, skills are linked, the owner is told, the audit has the hash", async () => {
    const b = build("[git, knowledge, acme]");
    await new Promise((r) => setTimeout(r, 50));
    const st = b.fushid.console.status();
    assert.deepEqual(
      st.packs?.map((p) => [p.name, p.tools, p.skills, p.docs, p.alertSources]),
      [
        ["git", 4, 0, 0, 0],
        ["knowledge", 0, 1, 0, 0],
        ["acme", 1, 1, 6, 2],
      ],
    );
    assert.deepEqual(st.packsRefused, []);
    const skills = join(b.paths.personaClaudeDir, "skills");
    assert.ok(lstatSync(join(skills, "knowledge")).isSymbolicLink());
    assert.ok(lstatSync(join(skills, "metrics")).isSymbolicLink());
    const notice = b.notices().find((t) => t.startsWith("Packs loaded:"));
    assert.match(
      notice ?? "",
      /^Packs loaded: git 0\.1\.1, knowledge 0\.1\.0, acme 2\.3\.0 \(5 tools, 2 skills, 6 docs, 2 alert sources\)\./,
    );
    assert.match(notice ?? "", /acme\/runbooks\/old-pager \(no `updated` in its header\)/);
    const rows = b.db.prepare("SELECT refs FROM audit WHERE kind = 'packs.loaded'").all() as Array<{
      refs: string;
    }>;
    assert.equal(rows.length, 3);
    assert.match(rows[2]?.refs ?? "", /"hash":"[0-9a-f]{64}"/);
    await b.fushid.shutdown();
  });

  it("a bad pack is refused as a whole and fushid builds without it", async () => {
    const b = build("[git, knowledge, acme]", (f) => {
      f["pack.yaml"] = "name: acme\nversion: nope\ndescription: x\n";
    });
    await new Promise((r) => setTimeout(r, 50));
    const st = b.fushid.console.status();
    assert.deepEqual(
      st.packs?.map((p) => p.name),
      ["git", "knowledge"],
    );
    assert.equal(st.packsRefused?.[0]?.name, "acme");
    assert.ok(b.notices().some((t) => /^Pack acme not loaded: pack\.yaml: .*FUSHI runs without it/m.test(t)));
    assert.equal(b.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'packs.refused'").get()?.n, 1);
    await b.fushid.shutdown();
  });

  it("the default packs alone, nothing wrong: no notice", async () => {
    const b = build("[git, knowledge]");
    assert.deepEqual(
      b.fushid.console.status().packs?.map((p) => p.name),
      ["git", "knowledge"],
    );
    assert.ok(!b.notices().some((t) => t.startsWith("Packs loaded:")));
    await b.fushid.shutdown();
  });

  it("11: packs reload live: a broken pack is refused, fixed it loads again, the list is read again; no restart", async () => {
    const b = build("[git, knowledge, acme]");
    await new Promise((r) => setTimeout(r, 50));
    const dir = join(b.paths.home, "packs", "acme");
    const good = readFileSync(join(dir, "pack.yaml"), "utf8");
    writeFileSync(join(dir, "pack.yaml"), "name: acme\nversion: nope\ndescription: x\n");
    b.fushid.watchPacks();
    assert.deepEqual(
      b.fushid.console.status().packs?.map((p) => p.name),
      ["git", "knowledge"],
    );
    await new Promise((r) => setTimeout(r, 50));
    const refused = b.notices().find((t) => t.startsWith("Packs reloaded."));
    assert.match(refused ?? "", /Pack acme not loaded: .*it loads by itself\./);
    assert.doesNotMatch(b.notices().join("\n"), /restart/);
    writeFileSync(join(dir, "pack.yaml"), good);
    b.fushid.watchPacks();
    assert.deepEqual(
      b.fushid.console.status().packs?.map((p) => p.name),
      ["git", "knowledge", "acme"],
    );
    writeFileSync(b.paths.personaConfigFile, "packs: [git, knowledge]\n");
    b.fushid.watchPacks();
    assert.deepEqual(
      b.fushid.console.status().packs?.map((p) => p.name),
      ["git", "knowledge"],
    );
    assert.ok(
      !lstatOrUndefined(join(b.paths.personaClaudeDir, "skills", "metrics")),
      "its skill link is gone",
    );
    await b.fushid.shutdown();
  });
});

function lstatOrUndefined(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}
