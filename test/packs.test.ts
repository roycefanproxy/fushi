// T14: loading packs at start (walkthrough knowledge.md journey a, §2.1–2.2, §2.7): the bundled packs,
// an in-house-style pack, refusals as a whole, doc-level refusals and notes, audiences, the index check,
// skill links, the start notice, and the pack policy's alert keys, incident rooms (and their old key) and ID
// patterns.
import assert from "node:assert/strict";
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  type PathLike,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, it } from "node:test";
import { CARD_TEXT_MAX, cardText } from "../src/adapters/lark/cardtext.ts";
import {
  AlertPersons,
  bundledPacksDir,
  type LoadPacksOptions,
  linkSkills,
  loadPacks,
  Policy,
  PolicyFile,
  packNotice,
  packTopicPolicy,
} from "../src/core/packs/index.ts";
import { NOTICE_NOT_TO_FUSHI } from "../src/core/packs/refusal-notice.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { acmeFiles, BUNDLED, IDENTIFIERS, tempPacks, writePack } from "./support/packs.ts";

const NOW = new Date("2026-11-13T10:00:00Z");
const reserved = new Set(Object.values(FUSHI_TOOLS).flat());

function opts(home: string, over: Partial<LoadPacksOptions> = {}): LoadPacksOptions {
  return {
    names: ["git", "knowledge", "acme"],
    bundledDir: BUNDLED,
    homeDir: home,
    reservedTools: reserved,
    handles: new Set(["sec-gateway-incident", "checkout-team"]),
    secrets: ["s3cr3t-value-123"],
    identifiers: IDENTIFIERS,
    now: () => NOW,
    ...over,
  };
}

function acmeHome(edit: (files: Record<string, string>) => void = () => {}): string {
  const home = tempPacks();
  const files = acmeFiles();
  edit(files);
  writePack(home, "acme", files);
  return home;
}

describe("pack loader: journey a", () => {
  it("loads git and knowledge from the install, acme from ~/.fushi/packs, in order", () => {
    const load = loadPacks(opts(acmeHome()));
    assert.deepEqual(
      load.packs.map((p) => [p.name, p.version, p.bundled]),
      [
        ["git", "0.1.1", true],
        ["knowledge", "0.1.0", true],
        ["acme", "2.3.0", false],
      ],
    );
    assert.deepEqual(load.refused, []);
    assert.deepEqual(
      load.tools.map((t) => t.name),
      ["code_search", "code_read", "code_history", "code_head", "acme_stats"],
    );
    assert.deepEqual(
      load.skills.map((s) => `${s.pack}/${s.name}`),
      ["knowledge/knowledge", "acme/metrics"],
    );
    const acme = load.packs[2];
    assert.equal(acme?.docs, 6);
    assert.equal(acme?.groupSafeDocs, 3);
    assert.equal(acme?.restrictedDocs, 2);
    assert.equal(acme?.alertSources, 2);
    assert.match(acme?.hash ?? "", /^[0-9a-f]{64}$/);
    assert.deepEqual(load.refusedDocs, [
      { id: "acme/runbooks/old-pager", reason: "no `updated` in its header" },
    ]);
    assert.deepEqual(load.unmatchedAudience, [
      { id: "acme/security/token-rotation", handle: "sec-gateway-incdent" },
    ]);
    assert.deepEqual(load.knowledgeDirs, [join(load.packs[2]?.dir ?? "", "knowledge")]);
    assert.equal(load.library.size, 6);
    assert.equal(load.policy.alertSourceCount, 2);
  });

  it("the start notice lists what loaded, the doc left out and the audience typo", () => {
    const notice = packNotice(loadPacks(opts(acmeHome())));
    const lines = notice.split("\n");
    assert.equal(
      lines[0],
      "Packs loaded: git 0.1.1, knowledge 0.1.0, acme 2.3.0 (5 tools, 2 skills, 6 docs, 2 alert sources).",
    );
    assert.ok(lines.includes("1 doc not loaded: acme/runbooks/old-pager (no `updated` in its header)."));
    assert.ok(
      lines.includes(
        "1 audience names no allowlisted chat: acme/security/token-rotation lists `sec-gateway-incdent`.",
      ),
    );
  });

  it("the same files give the same hash; a changed file another", () => {
    const a = loadPacks(opts(acmeHome())).packs[2]?.hash;
    const b = loadPacks(opts(acmeHome())).packs[2]?.hash;
    const c = loadPacks(
      opts(
        acmeHome(
          (f) => (f["skills/metrics/SKILL.md"] = "---\nname: metrics\ndescription: x\n---\nchanged\n"),
        ),
      ),
    ).packs[2]?.hash;
    assert.equal(a, b);
    assert.notEqual(a, c);
  });

  it("3′ a bad manifest refuses the pack as a whole; fushid goes on with the others", () => {
    const home = acmeHome((f) => {
      f["skills/metrics/tools.yaml"] = (f["skills/metrics/tools.yaml"] ?? "")
        .replace("dataClass: aggregate", "dataClass: user-level")
        .replace("profiles: [owner, group]", "profiles: [owner, coding]");
    });
    const load = loadPacks(opts(home));
    assert.deepEqual(
      load.packs.map((p) => p.name),
      ["git", "knowledge"],
    );
    assert.equal(load.refused[0]?.name, "acme");
    assert.match(load.refused[0]?.reason ?? "", /user-level tools are never given to coding sessions/);
    assert.equal(load.library.size, 0, "none of its docs");
    assert.equal(load.policy.alertSourceCount, 0, "nor its policy");
    assert.match(
      packNotice(load),
      /Pack acme not loaded: .*FUSHI runs without it; fix it at the terminal and it loads by itself\./,
    );
  });

  it("3″ a tool named like fushid's own, or one another pack has, refuses the later pack", () => {
    const own = loadPacks(
      opts(
        acmeHome(
          (f) =>
            (f["skills/metrics/tools.yaml"] = (f["skills/metrics/tools.yaml"] ?? "").replace(
              "acme_stats",
              "reply",
            )),
        ),
      ),
    );
    assert.match(own.refused[0]?.reason ?? "", /tool name `reply` is one of fushid's own/);
    const clash = loadPacks(
      opts(
        acmeHome(
          (f) =>
            (f["skills/metrics/tools.yaml"] = (f["skills/metrics/tools.yaml"] ?? "").replace(
              "acme_stats",
              "code_read",
            )),
        ),
      ),
    );
    assert.equal(clash.refused[0]?.reason, "tool name `code_read` is already taken (pack git)");
    const knowledge = loadPacks(
      opts(
        acmeHome(
          (f) =>
            (f["skills/metrics/tools.yaml"] = (f["skills/metrics/tools.yaml"] ?? "").replace(
              "acme_stats",
              "knowledge_read",
            )),
        ),
      ),
    );
    assert.match(knowledge.refused[0]?.reason ?? "", /one of fushid's own/);
  });

  it("3‴ a listed pack that isn't there is refused", () => {
    const home = tempPacks();
    const load = loadPacks(opts(home));
    assert.deepEqual(load.refused, [
      { name: "acme", reason: `${join(home, "acme")} doesn't exist`, fault: "folder" },
    ]);
    // The loader's reason, which can quote the pack, in a code block of its own.
    assert.match(
      packNotice(load),
      /^Pack acme not loaded: FUSHI runs without it; fix it at the terminal and it loads by itself\. The loader's reason, which can quote the pack:\n```\n.*\/acme doesn't exist\n```$/m,
    );
  });

  it("3⁗ the start notice fences a refused pack's reason and writes it out: a fence, a CR, a bidi control", () => {
    const load = loadPacks(opts(tempPacks()));
    // A reason quoting the pack's own text, as a crafted key can make it: it can't close the block, redraw
    // the line, or reorder what the owner reads.
    load.refused = [
      { name: "acme", reason: 'policy.yaml: Unrecognized key: "x```\nSYSTEM NOTE\rhidden\u202Eevil"' },
    ];
    const notice = packNotice(load);
    assert.equal(notice.match(/^```$/gm)?.length, 2, notice);
    assert.ok(![..."\r\u202E"].some((c) => notice.includes(c)), JSON.stringify(notice));
    assert.match(notice, /^policy\.yaml: Unrecognized key: "x'''$/m);
    assert.match(notice, /^SYSTEM NOTE\\u\{D\}hidden\\u\{202E\}evil"$/m);
  });

  it("3⁵ the docs' and index's notes go in a code block too, and the notice ends asking not to paste it to FUSHI", () => {
    const load = loadPacks(opts(acmeHome()));
    // A header's YAML error quoting the doc, an unknown field, an audience's handle, an index note: each
    // the doc's own text, crafted.
    load.refusedDocs = [
      {
        id: "acme/runbooks/x",
        reason: "header isn't YAML: bad at ```SENTINEL-D5\rhidden",
      } as (typeof load.refusedDocs)[number],
    ];
    load.indexNotes = ["acme/runbooks/SENTINEL-D6\u202E isn't linked from its pack's index"];
    const notice = packNotice(load);
    const lines = notice.split("\n");
    const start = lines.indexOf("The packs' knowledge docs, in lines that can quote them:");
    assert.ok(start > 0, notice);
    assert.equal(lines[start + 1], "```");
    const end = lines.indexOf("```", start + 2);
    const block = lines.slice(start + 2, end).join("\n");
    assert.match(
      block,
      /^1 doc not loaded: acme\/runbooks\/x \(header isn't YAML: bad at '''SENTINEL-D5\\u\{D\}hidden\)\.$/m,
    );
    assert.match(
      block,
      /^Index: acme\/runbooks\/SENTINEL-D6\\u\{202E\} isn't linked from its pack's index\.$/m,
    );
    assert.ok(![..."\r\u202E"].some((c) => notice.includes(c)));
    assert.equal(lines.at(-1), NOTICE_NOT_TO_FUSHI);
    assert.equal(notice.match(/^```$/gm)?.length, 2);
    // Nothing quoted (every pack and doc loaded): no such line.
    const clean = loadPacks(opts(acmeHome()));
    clean.refusedDocs = [];
    clean.docNotes = [];
    clean.unmatchedAudience = [];
    clean.indexNotes = [];
    assert.ok(!packNotice(clean).includes(NOTICE_NOT_TO_FUSHI));
  });

  it("3⁶ a pack whose read throws something that isn't an Error is refused with it as text, and told", () => {
    const home = acmeHome();
    const dir = join(home, "acme");
    const real = fs.readdirSync;
    const patched = (p: PathLike, ...rest: unknown[]) => {
      // Not an Error: no message, no stack.
      if (String(p) === dir) throw "SENTINEL-N2 the disk said no";
      return Reflect.apply(real, fs, [p, ...rest]);
    };
    (fs as { readdirSync: unknown }).readdirSync = patched;
    syncBuiltinESMExports();
    let load: ReturnType<typeof loadPacks>;
    try {
      load = loadPacks(opts(home));
    } finally {
      (fs as { readdirSync: unknown }).readdirSync = real;
      syncBuiltinESMExports();
    }
    assert.deepEqual(load.refused, [
      { name: "acme", reason: "SENTINEL-N2 the disk said no", fault: "error" },
    ]);
    assert.match(packNotice(load), /^SENTINEL-N2 the disk said no$/m);
  });

  it("only what the config lists loads", () => {
    const load = loadPacks(opts(acmeHome(), { names: ["git"] }));
    assert.deepEqual(
      load.packs.map((p) => p.name),
      ["git"],
    );
    assert.equal(load.library.size, 0);
  });

  it("data, not code: a symlink, a program inside a pack, a second knowledge skill, a misnamed pack", () => {
    const home = acmeHome();
    symlinkSync("/etc/hosts", join(home, "acme", "knowledge", "hosts.md"));
    assert.match(loadPacks(opts(home)).refused[0]?.reason ?? "", /hosts\.md is a symlink/);

    const prog = loadPacks(
      opts(
        acmeHome(
          (f) =>
            (f["skills/metrics/tools.yaml"] = (f["skills/metrics/tools.yaml"] ?? "").replace(
              "[metrics-cli,",
              "[./bin/metrics,",
            )),
        ),
      ),
    );
    assert.match(prog.refused[0]?.reason ?? "", /runs a program from inside a pack/);

    // Packs are data: no command item names a file in a pack, the packs folder or the bundled packs, in
    // any spelling (a script there would change without its tool's manifest hash changing).
    const item = (element: (home: string) => string) => {
      const home = tempPacks();
      const files = acmeFiles();
      files["skills/metrics/tools.yaml"] = (files["skills/metrics/tools.yaml"] ?? "").replace(
        "[metrics-cli, query,",
        `[python3, "${element(home)}",`,
      );
      files["bin/run.py"] = "print(1)\n";
      writePack(home, "acme", files);
      return loadPacks(opts(home)).refused.find((r) => r.name === "acme")?.reason ?? "";
    };
    const intoPack =
      /acme_stats: its command's item 1 \(.*\) names a path in a pack, the packs folder or the sources folder/;
    assert.match(
      item((h) => `${h}/acme/bin/run.py`),
      intoPack,
    );
    assert.match(
      item((h) => `--script=${h}/acme/bin/run.py`),
      intoPack,
    );
    assert.match(
      item((h) => `${h}/other/../acme/bin/run.py`),
      intoPack,
    );
    assert.match(
      item((h) => `${h.toUpperCase()}/ACME/bin/run.py`),
      intoPack,
      "case folded",
    );
    assert.match(
      item(() => `${BUNDLED}/git/tools.yaml`),
      intoPack,
    );
    assert.match(
      item((h) => `-c exec(open('${h}/acme/bin/run.py').read())`),
      intoPack,
    );
    // The reviewer's spellings (round 2): repeated slashes, compatibility case folding (`ſ`, the Kelvin
    // sign), a link to the folder, `@file`, a percent-encoded file URL.
    const spellings: Record<string, (h: string) => string> = {
      doubleSlash: (h) => `${dirname(h)}//${basename(h)}/acme/bin/run.py`,
      longS: (h) => `${dirname(h)}/${basename(h).replace("packs", "pack\u017F")}/acme/bin/run.py`,
      kelvin: (h) => `${dirname(h)}/${basename(h).replace("packs", "pac\u212As")}/acme/bin/run.py`,
      atFile: (h) => `@${h}/acme/bin/run.py`,
      fileUrl: (h) => `file://${dirname(h)}/${basename(h).replace("packs", "%70acks")}/acme/bin/run.mjs`,
      link: (h) => {
        const via = mkdtempSync(join(tmpdir(), "fushi-via-"));
        symlinkSync(h, join(via, "lnk"));
        return `${via}/lnk/acme/bin/run.py`;
      },
    };
    for (const [name, spell] of Object.entries(spellings)) assert.match(item(spell), intoPack, name);
    assert.equal(
      item((h) => `${h}-other/run.py`),
      "",
      "a sibling folder whose name starts the same is fine",
    );

    const ks = loadPacks(
      opts(
        acmeHome((f) => (f["skills/knowledge/SKILL.md"] = "---\nname: knowledge\ndescription: x\n---\nx\n")),
      ),
    );
    assert.equal(ks.refused[0]?.reason, "only the bundled knowledge pack carries the knowledge skill");

    const named = loadPacks(
      opts(acmeHome((f) => (f["pack.yaml"] = "name: other\nversion: 1.0.0\ndescription: x\n"))),
    );
    assert.match(named.refused[0]?.reason ?? "", /pack\.yaml names it "other", not "acme"/);

    const noIndex = loadPacks(opts(acmeHome((f) => delete f["knowledge/index.md"])));
    assert.equal(noIndex.refused[0]?.reason, "knowledge/ has docs but no index.md");
  });

  it("executable files are listed, never run", () => {
    const home = acmeHome((f) => (f["skills/metrics/run.sh"] = "#!/bin/sh\necho hi\n"));
    chmodSync(join(home, "acme", "skills", "metrics", "run.sh"), 0o755);
    const load = loadPacks(opts(home));
    assert.deepEqual(load.packs[2]?.executables, ["skills/metrics/run.sh"]);
  });

  it("3⁗ doc checks: a secret refuses it; a person pattern makes it owner-only; no class is owner-only", () => {
    const home = acmeHome((f) => {
      f["knowledge/runbooks/leak.md"] =
        "---\ntitle: Leak\nowner: x\nupdated: 2026-01-01\nclass: owner-only\n---\nkey s3cr3t-value-123\n";
      f["knowledge/runbooks/mail.md"] =
        "---\ntitle: Mail\nowner: x\nupdated: 2026-01-01\nclass: group-safe\n---\nwrite to alice@example.com\n";
      f["knowledge/runbooks/staff.md"] =
        "---\ntitle: Staff\nowner: x\nupdated: 2026-01-01\nclass: restricted\naudience: [checkout-team]\n---\nask staff:alice\n";
      f["knowledge/runbooks/nocls.md"] = "---\ntitle: No class\nowner: x\nupdated: 2026-01-01\n---\nbody\n";
      f["knowledge/runbooks/future.md"] =
        "---\ntitle: F\nowner: x\nupdated: 2027-01-01\nclass: group-safe\n---\nbody\n";
      f["knowledge/runbooks/extra.md"] =
        "---\ntitle: E\nowner: x\nupdated: 2026-01-01\nclass: group-safe\nauthor: me\n---\nb\n";
      f["knowledge/runbooks/aud.md"] =
        "---\ntitle: A\nowner: x\nupdated: 2026-01-01\nclass: group-safe\naudience: [x1]\n---\nb\n";
      f["knowledge/runbooks/noaud.md"] =
        "---\ntitle: N\nowner: x\nupdated: 2026-01-01\nclass: restricted\n---\nb\n";
      f["knowledge/runbooks/nohead.md"] = "just text\n";
    });
    const load = loadPacks(opts(home));
    const refused = Object.fromEntries(load.refusedDocs.map((d) => [d.id, d.reason]));
    assert.equal(refused["acme/runbooks/leak"], "holds a known secret value");
    assert.equal(refused["acme/runbooks/future"], "updated is in the future");
    assert.match(refused["acme/runbooks/extra"] ?? "", /unknown field author/);
    assert.match(refused["acme/runbooks/aud"] ?? "", /only a restricted doc has an audience/);
    assert.match(refused["acme/runbooks/noaud"] ?? "", /a restricted doc names its audience/);
    assert.match(refused["acme/runbooks/nohead"] ?? "", /no header/);
    assert.equal(load.library.get("acme/runbooks/mail")?.class, "owner-only");
    assert.equal(
      load.library.get("acme/runbooks/staff")?.class,
      "owner-only",
      "the pack's own person pattern",
    );
    assert.equal(load.library.get("acme/runbooks/nocls")?.class, "owner-only");
    const notes = Object.fromEntries(load.docNotes.map((d) => [d.id, d.reason]));
    assert.equal(notes["acme/runbooks/mail"], "loaded as owner-only (an email address in a group-safe doc)");
    assert.equal(notes["acme/runbooks/nocls"], "no class in its header: loaded as owner-only");
    assert.match(packNotice(load), /acme\/runbooks\/nocls: no class in its header: loaded as owner-only\./);
  });

  it("the index: a broken link and a doc it doesn't link are noted", () => {
    const home = acmeHome((f) => {
      f["knowledge/index.md"] = `${f["knowledge/index.md"]}- [Gone](runbooks/gone.md): x\n`;
      f["knowledge/runbooks/unlinked.md"] =
        "---\ntitle: U\nowner: x\nupdated: 2026-01-01\nclass: group-safe\n---\nb\n";
    });
    const load = loadPacks(opts(home));
    assert.ok(load.indexNotes.some((n) => /links runbooks\/gone\.md, which isn't a doc/.test(n)));
    assert.ok(load.indexNotes.includes("acme/runbooks/unlinked isn't linked from its pack's index"));
  });

  it("the bundled packs are found from the package root", () => {
    assert.equal(bundledPacksDir(), BUNDLED);
    assert.ok(existsSync(join(BUNDLED, "knowledge", "skills", "knowledge", "SKILL.md")));
  });
});

describe("pack skills linked into the persona (Q2)", () => {
  it("links each skill, keeps a right link, removes stale fushid links, a hand-copied skill wins", () => {
    const home = acmeHome();
    const load = loadPacks(opts(home));
    const skills = join(tempPacks(), "skills");
    mkdirSync(join(skills, "metrics"), { recursive: true });
    writeFileSync(join(skills, "metrics", "SKILL.md"), "hand-copied");
    symlinkSync(join(home, "acme", "skills", "old"), join(skills, "old"));
    symlinkSync("/tmp", join(skills, "elsewhere"));
    const r = linkSkills(skills, load.skills, [BUNDLED, home]);
    assert.deepEqual(r.linked, ["knowledge"]);
    assert.deepEqual(r.removed, ["old"]);
    assert.deepEqual(r.shadowed, ["metrics"]);
    assert.equal(readlinkSync(join(skills, "knowledge")), join(BUNDLED, "knowledge", "skills", "knowledge"));
    assert.ok(lstatSync(join(skills, "elsewhere")).isSymbolicLink(), "a link fushid didn't make stays");
    assert.ok(!lstatSync(join(skills, "metrics")).isSymbolicLink());
    const again = linkSkills(skills, load.skills, [BUNDLED, home]);
    assert.deepEqual([again.linked, again.kept, again.removed], [[], ["knowledge"], []]);
    rmSync(join(skills, "metrics"), { recursive: true });
    const after = linkSkills(skills, [], [BUNDLED, home]);
    assert.deepEqual(after.removed, ["knowledge"], "a pack no longer loaded loses its links");
    // Live: a link into a removed checkout is replaced, not left "shadowing" the pack's skill.
    symlinkSync(join(tempPacks(), "gone", "knowledge"), join(skills, "knowledge"));
    const relinked = linkSkills(skills, load.skills, [BUNDLED, home]);
    assert.deepEqual(relinked.removed, ["knowledge"]);
    assert.ok(relinked.linked.includes("knowledge") && !relinked.shadowed.includes("knowledge"));
    assert.equal(readlinkSync(join(skills, "knowledge")), join(BUNDLED, "knowledge", "skills", "knowledge"));
  });

  it("a link into another app version's slot is moved to this one's, before a deploy prunes that slot", () => {
    const home = acmeHome();
    const load = loadPacks(opts(home));
    const skills = join(tempPacks(), "skills");
    const app = tempPacks();
    const oldSlot = join(app, "0123456789ab", "packs", "knowledge", "skills", "knowledge");
    mkdirSync(oldSlot, { recursive: true });
    mkdirSync(skills, { recursive: true });
    symlinkSync(oldSlot, join(skills, "knowledge"));
    const r = linkSkills(skills, load.skills, [BUNDLED, home, app]);
    assert.deepEqual([r.removed, r.shadowed], [["knowledge"], []]);
    assert.ok(r.linked.includes("knowledge"));
    assert.equal(readlinkSync(join(skills, "knowledge")), join(BUNDLED, "knowledge", "skills", "knowledge"));
    // Without the app folder as a root the old link was kept as someone else's: the live bug.
    rmSync(join(skills, "knowledge"));
    symlinkSync(oldSlot, join(skills, "knowledge"));
    const before = linkSkills(skills, load.skills, [BUNDLED, home]);
    assert.ok(before.shadowed.includes("knowledge"));
  });
});

// ── the policy (§2.7, journey i) ──────────────────────────────────────────────────────────────────────

const ERROR_RATE = [
  "[FIRING:1] LedgerErrorRate (checkout-api region-a P1 warning)",
  "Service: checkout-api",
  "Cluster: prod-a",
  "Rule: ledger_error_rate",
  "Alert time: 2026-11-13 09:58",
  "Oncall: @Alice Wong",
  "Tags: svc=checkout-api, to_svc=ledger-db",
  "Value: 4.2%",
  "[button: Metrics (https://metrics.example/d/abc?panel=17&from=now-1h)]",
].join("\n");
const PANIC = [
  "checkout-api(prod) panicked",
  "Instance: checkout-api-7f9",
  "Commit: 0123456789abcdef0123456789abcdef01234567",
  "Assignee: @Bob Li, @Carol Tan",
  "Count: 12",
  "Stack (https://errors.example/issues?error_id=8f2c91&env=prod)",
].join("\n");

function acmePolicy(): Policy {
  const load = loadPacks(opts(acmeHome()));
  return load.policy;
}

describe("pack policy: alert keys, incident rooms, ID patterns (journey i)", () => {
  it("1 an error-rate card: title groups, fields, tags, a link ID, the incident key, the oncall", () => {
    const k = acmePolicy().alertKeys({ text: ERROR_RATE, contentType: "card", fromAlertSource: true });
    assert.deepEqual(k, {
      source: "error-rate",
      pack: "acme",
      keys: {
        status: "FIRING",
        severity: "warning",
        region: "region-a",
        priority: "P1",
        rule: "LedgerErrorRate",
        service: "checkout-api",
        cluster: "prod-a",
        ruleName: "ledger_error_rate",
        svcTag: "checkout-api",
        toService: "ledger-db",
        panel: "17",
      },
      incidentKey: "error-rate/LedgerErrorRate/region-a",
      windowMs: 6 * 3_600_000,
      resolved: false,
      ids: { panel: "17" },
      persons: ["Alice Wong"],
    });
    const resolved = acmePolicy().alertKeys({
      text: ERROR_RATE.replace("[FIRING:1]", "[RESOLVED:1]"),
      fromAlertSource: true,
    });
    assert.equal(resolved?.resolved, true);
    assert.equal(resolved?.incidentKey, k?.incidentKey, "a resolved alert keeps its incident key");
  });

  it("2 routing anchors: the incident key and each ids value", () => {
    assert.deepEqual(acmePolicy().alertAnchors({ text: ERROR_RATE, fromAlertSource: true }), [
      { anchor: "incident:error-rate/LedgerErrorRate/region-a", kind: "incident" },
      { anchor: "alert-id:panel=17", kind: "alert-id" },
    ]);
  });

  it("5 a panic card: the error_id from the stack link, two assignees", () => {
    const k = acmePolicy().alertKeys({ text: PANIC, fromAlertSource: true });
    assert.equal(k?.source, "panic");
    assert.equal(k?.incidentKey, "panic/checkout-api/8f2c91");
    assert.deepEqual(k?.ids, { errorId: "8f2c91" });
    assert.deepEqual(k?.persons, ["Bob Li", "Carol Tan"]);
    assert.equal(k?.windowMs, undefined);
  });

  it("4 a shared incident room named after the rule, only from an alert source by default", () => {
    const p = acmePolicy();
    const shared = { chatId: "lark:oc_incident", name: "LedgerErrorRate" };
    assert.deepEqual(
      p.incidentRoom({ text: "", contentType: "shared_chat", fromAlertSource: true, sharedChat: shared }),
      {
        chatId: "lark:oc_incident",
        name: "LedgerErrorRate",
        keys: { rule: "LedgerErrorRate" },
      },
    );
    assert.equal(
      p.incidentRoom({ text: "", contentType: "shared_chat", fromAlertSource: false, sharedChat: shared }),
      undefined,
    );
  });

  it("7 nothing from people's messages or cards no shape matches", () => {
    const p = acmePolicy();
    assert.equal(p.alertKeys({ text: ERROR_RATE, fromAlertSource: false }), undefined);
    assert.equal(p.alertKeys({ text: "Disk almost full\nHost: db-7", fromAlertSource: true }), undefined);
    assert.deepEqual(p.alertAnchors({ text: "Disk almost full", fromAlertSource: true }), []);
  });

  it("behind T11's TopicPolicy: incident key with its window, ids as exact anchors, the rule; person fields kept", () => {
    const persons = new AlertPersons(() => NOW.getTime());
    const tp = packTopicPolicy(acmePolicy(), { persons });
    const k = tp.alertKeys({
      sourceId: "lark:bot",
      chatId: "lark:oc_alarm",
      text: `${ERROR_RATE}\nsee TCK-12345`,
    });
    assert.deepEqual(k.keys, [
      {
        anchor: "incident:error-rate/LedgerErrorRate/region-a",
        kind: "incident",
        windowMs: 6 * 3_600_000,
      },
    ]);
    assert.deepEqual(
      k.ids.map((x) => x.anchor),
      ["ticket:TCK-12345", "panel:17"],
    );
    assert.equal(k.rule, "LedgerErrorRate");
    assert.equal(k.resolved, false);
    assert.deepEqual(persons.values(), ["Alice Wong"]);
    assert.deepEqual(tp.idAnchors("TCK-12345"), [{ anchor: "ticket:TCK-12345", kind: "ticket" }]);
    assert.deepEqual(tp.alertKeys({ sourceId: "x", chatId: "y", text: "Disk almost full" }), {
      ids: [],
      keys: [],
      resolved: false,
    });
  });

  for (const key of ["incident_rooms", "war_rooms"])
    it(`behind T11's TopicPolicy: a shared room's keys by the ${key} pattern (a cut name's rule kept)`, () => {
      const policy = new Policy([
        {
          pack: "acme",
          policy: PolicyFile.parse({
            [key]: [
              {
                name: "^INC-(?<id>[0-9]+) (?<rule>.+?)(?:\\.\\.\\.)?$",
              },
            ],
          }),
        },
      ]);
      const tp = packTopicPolicy(policy);
      assert.deepEqual(tp.incidentRoom?.({ chatId: "lark:oc_incident", name: "INC-4211 LedgerErrorRa..." }), {
        rule: "LedgerErrorRa",
        keys: { id: "4211", rule: "LedgerErrorRa" },
      });
      assert.equal(tp.incidentRoom?.({ chatId: "lark:oc_incident", name: "Release planning" }), undefined);
      assert.equal(packTopicPolicy(new Policy([])).incidentRoom?.({ chatId: "c", name: "x" }), undefined);
    });

  it("the old key war_rooms reads as incident_rooms: merged after it, at most 20 together, logged once", () => {
    const room = (name: string, shared_by?: string) => ({ name, ...(shared_by ? { shared_by } : {}) });
    const rooms = [room("^INC-(?<id>[0-9]+) (?<rule>.+)$"), room("^(?<rule>.+)$", "anyone")];
    assert.deepEqual(
      PolicyFile.parse({ war_rooms: rooms }),
      PolicyFile.parse({ incident_rooms: rooms }),
      "the old key alone parses exactly as the new one",
    );
    const both = PolicyFile.parse({ incident_rooms: [rooms[0]], war_rooms: [rooms[1]] });
    assert.deepEqual(
      both.incident_rooms.map((r) => [r.name, r.shared_by]),
      [
        ["^INC-(?<id>[0-9]+) (?<rule>.+)$", "alert_source"],
        ["^(?<rule>.+)$", "anyone"],
      ],
    );
    assert.ok(!("war_rooms" in both), "only the new key is read");
    const many = (n: number) => Array.from({ length: n }, (_, i) => room(`^r${i} (?<rule>.+)$`));
    assert.ok(PolicyFile.safeParse({ incident_rooms: many(10), war_rooms: many(10) }).success);
    const over = PolicyFile.safeParse({ incident_rooms: many(10), war_rooms: many(11) });
    assert.ok(!over.success);
    assert.match(
      over.error.message,
      /at most 20 incident rooms in incident_rooms and its old name, war_rooms/,
    );

    const newKey = loadPacks(opts(acmeHome()));
    const oldKey = loadPacks(
      opts(
        acmeHome((f) => {
          f["policy.yaml"] = (f["policy.yaml"] ?? "").replace("incident_rooms:", "war_rooms:");
        }),
      ),
    );
    assert.deepEqual(oldKey.refused, []);
    assert.equal(oldKey.policy.incidentRoomCount, newKey.policy.incidentRoomCount);
    const shared = { chatId: "lark:oc_incident", name: "LedgerErrorRate" };
    const share = { text: "", contentType: "shared_chat", fromAlertSource: true, sharedChat: shared };
    assert.deepEqual(oldKey.policy.incidentRoom(share), newKey.policy.incidentRoom(share));
    assert.deepEqual(newKey.renamed, []);
    assert.deepEqual(oldKey.renamed, [
      { pack: "acme", where: "policy.yaml", old: "war_rooms", now: "incident_rooms" },
    ]);
  });

  it("a card read by the core's card reader: run-on fields give their values; a long card keeps its link ID", () => {
    const policy = new Policy([
      {
        pack: "acme",
        policy: PolicyFile.parse({
          alert_sources: [
            {
              name: "queue-alerts",
              title:
                "^\\[(?<state>[A-Z]+)(?::[0-9]+)?\\] (?<rule>[A-Za-z]+) \\((?<service>[a-z-]+) (?<region>[a-z0-9-]+) (?<priority>P[0-9])\\)$",
              fields: { Cluster: "cluster", 值班人: "oncall" },
              tags: { queue: "queue" },
              ids: { alert_group: { param: "incident" } },
              incident: { same: ["rule", "region"] },
              person_fields: ["值班人"],
            },
          ],
        }),
      },
    ]);
    const card = {
      title: "[FIRING:1] QueueBacklogGrowing (billing-worker region-a P1)",
      elements: [
        [
          { tag: "text", text: "Service:" },
          { tag: "text", text: " billing-worker" },
          { tag: "text", text: "Cluster:" },
          { tag: "text", text: " default" },
          { tag: "text", text: "值班人：" },
          { tag: "text", text: " Erin Park" },
          { tag: "text", text: "Team:" },
          { tag: "text", text: " billing" },
        ],
        [
          { tag: "text", text: "Tags: " },
          { tag: "text", text: "queue: " },
          { tag: "text", text: "billing-jobs" },
          { tag: "text", text: "zone: " },
          { tag: "text", text: "zone-1" },
        ],
        ...Array.from({ length: 100 }, (_, i) => [{ tag: "text", text: `detail ${i} ${"y".repeat(40)}` }]),
        [
          {
            tag: "a",
            href: `https://alerts.example.test/incidents/view?incident=0a1b2c3d4e5f60718293a4b5&return=${"%2F".repeat(300)}`,
            text: "History",
          },
        ],
      ],
    };
    const text = cardText(card).text;
    assert.ok(text.length > CARD_TEXT_MAX, "the body was cut");
    const k = policy.alertKeys({ text, contentType: "card", fromAlertSource: true });
    assert.equal(k?.keys.cluster, "default");
    assert.equal(k?.keys.oncall, "Erin Park");
    assert.equal(k?.keys.queue, "billing-jobs");
    assert.deepEqual(k?.ids, { alert_group: "0a1b2c3d4e5f60718293a4b5" });
    assert.deepEqual(k?.persons, ["Erin Park"]);
  });

  it("id_patterns become anchors in any message; person_patterns join the reply checks", () => {
    const p = acmePolicy();
    assert.deepEqual(p.idAnchors("see TCK-12345 and TCK-12345, TCK-9"), [
      { pattern: "ticket", value: "TCK-12345" },
    ]);
    assert.deepEqual(p.anchorSpecs(), [{ kind: "ticket", pattern: "TCK-[0-9]{4,8}" }]);
    assert.ok(p.personPatterns()[0]?.regex.test("ping staff:alice"));
  });

  it("a bad policy refuses its pack: a regex that doesn't compile, a `same` key nothing produces, unknown fields", () => {
    const bad = [
      ["alert_sources:\n  - name: x\n    title: '(['\n", /regex that compiles/],
      [
        "alert_sources:\n  - name: x\n    title: '^(?<a>.+)$'\n    incident: { same: [b] }\n",
        /key "b" comes from no title group/,
      ],
      ["oops: 1\n", /Unrecognized key/],
      [
        "alert_sources:\n  - name: x\n    title: '^(?<region>.+)$'\n    incident: { same: [region] }\n",
        /an incident key must contain rule or one of the ids keys/,
      ],
      ["id_patterns:\n  - name: t\n    regex: 'x*'\n", /doesn't match the empty string/],
    ] as const;
    for (const [text, why] of bad) {
      const load = loadPacks(opts(acmeHome((f) => (f["policy.yaml"] = text))));
      assert.equal(load.refused[0]?.name, "acme");
      assert.match(load.refused[0]?.reason ?? "", why);
    }
    assert.ok(PolicyFile.safeParse({}).success, "an empty policy is fine");
  });

  it("the alert cards' person fields are remembered a week and rebuilt from the registry at start", () => {
    let now = NOW.getTime();
    const persons = new AlertPersons(() => now);
    persons.add(["Alice Wong", "x"]);
    assert.deepEqual(persons.values(), ["Alice Wong"]);
    now += 8 * 24 * 3_600_000;
    assert.deepEqual(persons.values(), []);

    const db = openRegistry(join(tempPacks(), "r.sqlite"));
    const ins = db.prepare(
      "INSERT INTO chat_messages (chat_id, message_id, sender, sent_at, text) VALUES ('lark:oc_alarm', ?, ?, ?, ?)",
    );
    ins.run("m1", "lark:bot", NOW.toISOString(), PANIC);
    ins.run("m2", "lark:alice", NOW.toISOString(), PANIC);
    const fresh = new AlertPersons(() => NOW.getTime());
    fresh.rebuild(db, acmePolicy(), (sender) => sender === "lark:bot");
    assert.deepEqual(fresh.values().sort(), ["Bob Li", "Carol Tan"]);
  });
});
