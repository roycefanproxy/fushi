// The owner's classification of a pack program's fixed environment (owner decision 2026-12-19, "clean writers
// step 1"): pack.yaml's `programs.<p>` lists each `env` name as `editable`, `visible` or `secret`. An owner
// session reading a tool's definition sees editable and visible values (unless one holds or looks like a
// secret: then hidden, with a warning that the classification looks wrong), and never a secret or unlisted
// one; a session's pack change may set an editable value whole, as a string, and the card shows the edit by
// its changed part; every other value, a new or removed name, and the lists themselves stay the owner's. A
// failed self-check's output reaches the session that asked, hidden the same way.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import { ManifestError, parsePackFile } from "../src/core/manifests/schema.ts";
import { toolDefinition } from "../src/core/packs/definition.ts";
import { asPackRequest, PACK_DETAIL_MAX_CHARS, type SelfCheckRunner } from "../src/core/packs/install.ts";
import { loadPacks } from "../src/core/packs/load.ts";
import {
  acmeFiles,
  BUNDLED,
  change,
  IDENTIFIERS,
  packRequestsWorld,
  RESERVED,
  tempPacks,
  writePack,
} from "./support/packs.ts";

/** One of FUSHI's loaded secrets. */
const SECRET = "s3cr3t-Value-42";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlLXZhbHVl";
const rule = (i: number) => `{"id":"r${i}","command":"logs search${i}","action":"allow"}`;
const RULES = Array.from({ length: 30 }, (_, i) => rule(i));
const NEW_RULE = '{"id":"r-new","command":"logs tail","action":"allow"}';
/** The policy as the loader reads it: the folded lines joined by one space. */
const POLICY = `[${RULES.join(", ")}]`;
const CLASSES = [
  "    editable: [ACME_CLI_POLICY]",
  "    visible: [ACME_CLI_ENABLED]",
  "    secret: [ACME_CLI_PROFILE]",
];
const POLICY_PATH = ["programs", "acme-cli", "env", "ACME_CLI_POLICY"];

/**
 * acme with a tool that runs acme-cli, and its fixed environment: a long policy folded over lines (editable),
 * a switch (visible), a profile (secret) and a mode no list names.
 */
function files(
  classes: readonly string[] = CLASSES,
  o: { mode?: string; selfCheck?: boolean; rules?: readonly string[] } = {},
) {
  const rules = o.rules ?? RULES;
  const f = acmeFiles();
  f["pack.yaml"] = [
    "schemaVersion: 1",
    "name: acme",
    "version: 2.3.0",
    "description: An in-house pack (test fixture).",
    "programs:",
    "  acme-cli:",
    "    env:",
    '      ACME_CLI_ENABLED: "true"',
    "      ACME_CLI_POLICY:",
    `        '[${rules[0]},`,
    ...rules.slice(1, -1).map((r) => `          ${r},`),
    `          ${rules.at(-1)}]'`,
    "      ACME_CLI_PROFILE: team-alpha",
    `      ACME_CLI_MODE: ${o.mode ?? "strict-reads"}`,
    ...classes,
    ...(o.selfCheck ? ["selfCheck: { command: [node, checks/lists.mjs] }"] : []),
    "",
  ].join("\n");
  f["tools.yaml"] = [
    "tools:",
    "  - name: acme_cli_status",
    "    description: The acme CLI's status.",
    "    command: [acme-cli, status]",
    "    timeoutMs: 15000",
    "    cap: { bytes: 4096, lines: 50 }",
    "    dataClass: aggregate",
    "    profiles: [owner]",
    "",
  ].join("\n");
  if (o.selfCheck) f["checks/lists.mjs"] = "process.exit(0);\n";
  return f;
}

function world(
  o: {
    source?: Record<string, string>;
    installed?: Record<string, string> | null;
    secrets?: string[];
    selfCheck?: SelfCheckRunner;
  } = {},
) {
  return packRequestsWorld({
    prefix: "fushi-envc-",
    source: o.source ?? files(),
    installed: o.installed,
    options: {
      secrets: () => o.secrets ?? [SECRET],
      ...(o.selfCheck ? { selfCheck: o.selfCheck } : {}),
      now: () => new Date("2026-12-19T10:00:00Z"),
    },
  });
}

/** The program environment block of a definition: its second fenced YAML block. */
function envOf(text: string): Record<string, unknown> {
  const blocks = [...text.matchAll(/```yaml\n([\s\S]*?)\n```/g)];
  assert.ok(blocks[1], text);
  return parseYaml(blocks[1][1] as string) as Record<string, unknown>;
}

const setPolicy = (value: unknown) => change([{ op: "set", file: "pack.yaml", path: POLICY_PATH, value }]);

describe("pack.yaml programs: the owner's classification of each env name", () => {
  it("a name goes in one list at most, and only a name env sets: else the pack's load is refused", () => {
    const bad: Array<[string[], RegExp]> = [
      [
        ["    editable: [ACME_CLI_POLICY]", "    visible: [ACME_CLI_POLICY]"],
        /ACME_CLI_POLICY: classified twice \(in editable and visible\): each name goes in one list/,
      ],
      [["    visible: [ACME_CLI_ENABLED, ACME_CLI_ENABLED]"], /ACME_CLI_ENABLED: listed twice in visible/],
      [
        ["    secret: [ACME_CLI_NOPE]"],
        /ACME_CLI_NOPE: in secret, but env sets no ACME_CLI_NOPE: a list names env's own names only/,
      ],
    ];
    const load = (home: string) =>
      loadPacks({
        names: ["git", "knowledge", "acme"],
        bundledDir: BUNDLED,
        homeDir: home,
        reservedTools: RESERVED,
        handles: new Set(),
        secrets: [],
        identifiers: IDENTIFIERS,
      });
    for (const [classes, why] of bad) {
      const f = files(classes);
      assert.throws(
        () => parsePackFile(f["pack.yaml"] as string),
        (e: unknown) => e instanceof ManifestError && why.test(e.message),
        classes.join(" "),
      );
      const home = tempPacks();
      writePack(home, "acme", f);
      const refused = load(home).refused.find((r) => r.name === "acme");
      assert.equal(refused?.fault, "pack-format", classes.join(" "));
      assert.match(refused?.reason ?? "", why);
    }
    // Classified once each, every name env's own: the pack loads, with its lists.
    const home = tempPacks();
    writePack(home, "acme", files());
    const ok = load(home);
    assert.deepEqual(ok.refused, []);
    const spec = ok.packs.find((x) => x.name === "acme")?.programs["acme-cli"];
    assert.deepEqual(
      [spec?.editable, spec?.visible, spec?.secret],
      [["ACME_CLI_POLICY"], ["ACME_CLI_ENABLED"], ["ACME_CLI_PROFILE"]],
    );
  });
});

describe("a tool's definition shows the program's environment as the owner classified it", () => {
  it("an editable value and a visible one are shown whole; the editable one with how to change it", () => {
    const w = world();
    const r = w.requests.definition("acme", "acme_cli_status");
    assert.equal(r.ok, true, r.text);
    const env = envOf(r.text);
    assert.equal(env.ACME_CLI_POLICY, POLICY);
    assert.equal(env.ACME_CLI_ENABLED, "true");
    assert.match(
      r.text,
      /FUSHI also sets this for it from pack\.yaml's `programs\.acme-cli\.env`, each value as the owner classified it/,
    );
    assert.ok(
      r.text.includes(
        'Editable from a chat: `ACME_CLI_POLICY`. A `change` sets one whole, as a string: `{"op":"set","file":"pack.yaml","path":["programs","acme-cli","env","ACME_CLI_POLICY"],"value":"<the whole new value>"}`',
      ),
      r.text,
    );
    assert.match(r.text, /^Shown, never changed from a chat: `ACME_CLI_ENABLED`\.$/m);
    // `show` names the editable setting and where to read its value.
    assert.match(
      w.requests.show().text,
      /^- `programs\.acme-cli\.env\.ACME_CLI_POLICY` \(pack acme\): its value is in `acme_cli_status`'s definition$/m,
    );
  });

  it("a secret value and an unclassified one stay hidden; a pack with no lists hides every value, as before", () => {
    const w = world();
    const r = w.requests.definition("acme", "acme_cli_status");
    const env = envOf(r.text);
    assert.equal(env.ACME_CLI_PROFILE, "<hidden>");
    assert.equal(env.ACME_CLI_MODE, "<hidden>");
    for (const v of ["team-alpha", "strict-reads"]) assert.ok(!r.text.includes(v), v);
    assert.match(r.text, /^Hidden \(`secret`, or not classified\): `ACME_CLI_PROFILE`, `ACME_CLI_MODE`\.$/m);
    const none = world({ source: files([]) }).requests.definition("acme", "acme_cli_status");
    assert.equal(none.ok, true, none.text);
    assert.match(none.text, /from pack\.yaml's `programs\.acme-cli\.env` \(names only\):/);
    assert.deepEqual(Object.values(envOf(none.text)), ["<hidden>", "<hidden>", "<hidden>", "<hidden>"]);
    assert.ok(!none.text.includes("logs search") && !none.text.includes("Editable"));
  });

  it("a visible value that holds a FUSHI secret or looks like a credential stays hidden, with a warning", () => {
    // A secret FUSHI loaded after the pack: the loader couldn't refuse it.
    const source = files(["    visible: [ACME_CLI_ENABLED, ACME_CLI_MODE]"], { mode: `strict-${SECRET}` });
    const r = world({ source }).requests.definition("acme", "acme_cli_status");
    assert.equal(r.ok, true, r.text);
    assert.equal(envOf(r.text).ACME_CLI_MODE, "<hidden>");
    assert.equal(envOf(r.text).ACME_CLI_ENABLED, "true");
    assert.ok(!r.text.includes(SECRET));
    assert.match(
      r.text,
      /^⚠ pack\.yaml classifies `ACME_CLI_MODE` as visible, but its value holds one of FUSHI's secrets or looks like a credential, so FUSHI hides it: the classification looks wrong \(the owner fixes it at the terminal\)\.$/m,
    );
    // A credential's shape, classified editable: hidden too, with the warning.
    const t = world()
      .load()
      .tools.find((x) => x.name === "acme_cli_status");
    assert.ok(t);
    const d = toolDefinition({ ...t, programEnv: { ACME_CLI_SIG: JWT } }, [], { ACME_CLI_SIG: "editable" });
    assert.ok(!("refused" in d));
    assert.deepEqual(parseYaml(d.programEnv ?? ""), { ACME_CLI_SIG: "<hidden>" });
    assert.deepEqual(d.programEnvNames, { editable: [], visible: [], hidden: ["ACME_CLI_SIG"] });
    assert.match(d.warnings[0] ?? "", /classifies `ACME_CLI_SIG` as editable, but its value .* looks wrong/);
  });
});

describe("a session's change to the program's environment: editable values only", () => {
  it("an editable value set whole: one card, the edit as the lines it changes and the value by its changed part", async () => {
    const w = world();
    const value = POLICY.replace(`${RULES[10]}, `, `${RULES[10]}, ${NEW_RULE}, `);
    const p = await w.requests.plan(setPolicy(value));
    assert.ok(p.ok, !p.ok ? p.reason : "");
    const d = p.plan.shown.detail;
    // The source's edit keeps the value's folds: the version line and the one line the rule went into.
    assert.match(d, /^`pack\.yaml` \(\+2 −2\):$/m);
    assert.ok(d.includes(`\n-          ${RULES[11]},\n+          ${NEW_RULE}, ${RULES[11]},\n`), d);
    // The install's part: one warning for the program, the value by its changed part.
    assert.match(
      d,
      /⚠ Program `acme-cli`'s fixed environment changes for the 1 tool of this pack that runs it: `ACME_CLI_POLICY` changed/,
    );
    assert.match(
      d,
      /^~ pack\.yaml\.programs\.acme-cli\.env\.ACME_CLI_POLICY: 1690 → 1745 characters, changed only from character \d+; the unchanged text around it:$/m,
    );
    assert.ok(d.length <= PACK_DETAIL_MAX_CHARS, `${d.length}`);
    assert.ok(!d.includes("logs search25"), "unchanged rules stay off the card");
    assert.deepEqual(w.told, []);
    // The tap writes exactly that into the source.
    const run = await w.requests.run(p.plan.input, { approvalId: "a1", sessionId: "s1" });
    assert.equal(run.ok, true, run.text);
    const written = parseYaml(readFileSync(join(w.sourceDir, "pack.yaml"), "utf8"));
    assert.equal(written.programs["acme-cli"].env.ACME_CLI_POLICY, value);
    assert.deepEqual(written.programs["acme-cli"].editable, ["ACME_CLI_POLICY"]);
  });

  it("a policy past an operation's usual 4,000 characters: set whole up to the env value's own limit, 8,192", async () => {
    // The real case (2026-12-19): a CLI's command policy of 4,753 characters, 5,427 as JSON, couldn't be set
    // at all: an operation's value was capped at 4,000 characters as JSON.
    const many = Array.from({ length: 90 }, (_, i) => rule(i));
    const policy = `[${many.join(", ")}]`;
    assert.ok(JSON.stringify(policy).length > 6_000 && policy.length < 8_192, `${policy.length}`);
    const w = world({ source: files(CLASSES, { rules: many }) });
    const value = policy.replace(`${many[40]}, `, `${many[40]}, ${NEW_RULE}, `);
    const p = await w.requests.plan(setPolicy(value));
    assert.ok(p.ok, !p.ok ? p.reason : "");
    const d = p.plan.shown.detail;
    assert.match(d, /^`pack\.yaml` \(\+2 −2\):$/m);
    assert.ok(d.length <= PACK_DETAIL_MAX_CHARS, `${d.length}`);
    const run = await w.requests.run(p.plan.input, { approvalId: "a1", sessionId: "s1" });
    assert.equal(run.ok, true, run.text);
    const written = parseYaml(readFileSync(join(w.sourceDir, "pack.yaml"), "utf8"));
    assert.equal(written.programs["acme-cli"].env.ACME_CLI_POLICY, value);
    // Past the env value's own limit: refused before the source is read, naming that limit.
    const over = asPackRequest({
      action: "change",
      pack: "acme",
      ops: [{ op: "set", file: "pack.yaml", path: POLICY_PATH, value: "x".repeat(8_193) }],
    });
    assert.ok("refused" in over);
    assert.match(over.refused, /operation 1: a program's environment value is at most 8192 characters/);
    // Anywhere else the operation's limit stands.
    const other = asPackRequest({
      action: "change",
      pack: "acme",
      ops: [{ op: "set", file: "pack.yaml", path: ["description"], value: "x".repeat(4_001) }],
    });
    assert.ok("refused" in other);
    assert.match(other.refused, /the value is over 4000 characters/);
  });

  it("refused, in FUSHI's words and to the session only: a visible, secret or unclassified value, a new or removed name, a non-string, the lists", async () => {
    const env = (name: string) => ["programs", "acme-cli", "env", name];
    const cases: Array<[unknown[], RegExp]> = [
      [
        [{ op: "set", file: "pack.yaml", path: env("ACME_CLI_ENABLED"), value: "false" }],
        /`programs\.acme-cli\.env\.ACME_CLI_ENABLED` is `visible`: a session changes only a value the owner classified `editable`; this one, and the classification, are the owner's to change, at the terminal/,
      ],
      [
        [{ op: "set", file: "pack.yaml", path: env("ACME_CLI_PROFILE"), value: "team-beta" }],
        /`programs\.acme-cli\.env\.ACME_CLI_PROFILE` is `secret`: a session changes only/,
      ],
      [
        [{ op: "set", file: "pack.yaml", path: env("ACME_CLI_MODE"), value: "loose" }],
        /`programs\.acme-cli\.env\.ACME_CLI_MODE` is not classified \(so `secret`\): a session changes only/,
      ],
      [
        [{ op: "set", file: "pack.yaml", path: env("ACME_CLI_EXTRA"), value: "x" }],
        /`programs\.acme-cli\.env\.ACME_CLI_EXTRA` would be a new setting: only the owner adds one \(and classifies it\), at the terminal/,
      ],
      [
        [{ op: "unset", file: "pack.yaml", path: env("ACME_CLI_POLICY") }],
        /`programs\.acme-cli\.env\.ACME_CLI_POLICY` would go: only the owner removes a setting/,
      ],
      [
        [{ op: "set", file: "pack.yaml", path: env("ACME_CLI_POLICY"), value: 30 }],
        /`programs\.acme-cli\.env\.ACME_CLI_POLICY` is set whole, as a string/,
      ],
      // The effect counts, not the path: the whole env map set with the visible value changed.
      [
        [
          {
            op: "set",
            file: "pack.yaml",
            path: ["programs", "acme-cli", "env"],
            value: {
              ACME_CLI_ENABLED: "false",
              ACME_CLI_POLICY: POLICY,
              ACME_CLI_PROFILE: "team-alpha",
              ACME_CLI_MODE: "strict-reads",
            },
          },
        ],
        /`programs\.acme-cli\.env\.ACME_CLI_ENABLED` is `visible`/,
      ],
      // The whole program set with a list changed.
      [
        [
          {
            op: "set",
            file: "pack.yaml",
            path: ["programs", "acme-cli"],
            value: { env: { ACME_CLI_ENABLED: "true" }, editable: ["ACME_CLI_ENABLED"] },
          },
        ],
        /pack\.yaml's `programs\.acme-cli\.editable` is the owner's classification of the program's settings: only the owner changes it, at the terminal/,
      ],
    ];
    for (const [ops, why] of cases) {
      const w = world();
      const p = await w.requests.plan(change(ops));
      assert.ok(!p.ok, JSON.stringify(ops));
      assert.match(p.reason, why, JSON.stringify(ops));
      assert.deepEqual(w.told, [], "nothing goes to the owner");
    }
    // A list named by the operation's path is refused before the source is read.
    for (const list of ["editable", "visible", "secret"]) {
      const r = asPackRequest({
        action: "change",
        pack: "acme",
        ops: [{ op: "add", file: "pack.yaml", path: ["programs", "acme-cli", list], value: "ACME_CLI_MODE" }],
      });
      assert.ok("refused" in r, list);
      assert.match(
        r.refused,
        new RegExp(
          `operation 1: pack\\.yaml's \`programs\\.acme-cli\\.${list}\` is the owner's classification of the program's settings`,
        ),
      );
    }
  });
});

describe("a failed self-check's output reaches the session that asked, hidden", () => {
  const printed = [
    "missing rule: logs tail",
    `profile team-alpha has no rule for logs tail`,
    `mode strict-reads`,
    `loaded key ${SECRET}`,
    `signed ${JWT}`,
    "call acme-cli --token abc12345 status",
    "password: hunter2",
  ];
  const runner: SelfCheckRunner = async () => ({
    exitCode: 1,
    timedOut: false,
    stdout: "",
    stderr: `${printed.join("\n")}\n`,
  });

  it("a change's: what it printed, with FUSHI's secrets, the pack's hidden values and credential shapes written <hidden>", async () => {
    const source = files(CLASSES, { selfCheck: true });
    const w = world({ source, selfCheck: runner });
    const p = await w.requests.plan(
      setPolicy(POLICY.replace(`${RULES[10]}, `, `${RULES[10]}, ${NEW_RULE}, `)),
    );
    assert.ok(!p.ok);
    assert.match(
      p.reason,
      /^the pack's own self-check \(pack\.yaml `selfCheck`\) fails on the pack with this change: it exited 1\. FUSHI has sent the owner the details/,
    );
    const block = /```\n([\s\S]*?)\n```/.exec(p.reason)?.[1];
    assert.ok(block, p.reason);
    assert.deepEqual(block.split("\n"), [
      "missing rule: logs tail",
      "profile <hidden> has no rule for logs tail",
      "mode <hidden>",
      "loaded key <hidden>",
      "signed <hidden>",
      "call acme-cli --token <hidden> status",
      "password: <hidden>",
    ]);
    assert.match(p.reason, /If your change is what it refuses, fix the change and send it again\.$/);
    for (const s of ["team-alpha", "strict-reads", SECRET, JWT, "abc12345", "hunter2"])
      assert.ok(!p.reason.includes(s), s);
    // The owner's notice is as it was: the command and the start of the output, redacted for the owner.
    assert.equal(w.told.length, 1);
    const d = w.told[0]?.detail ?? "";
    assert.match(
      d,
      /^the pack's self-check `node checks\/lists\.mjs` exited 1 on the pack with this change;/,
    );
    assert.match(d, /^profile team-alpha has no rule for logs tail$/m);
    assert.ok(!d.includes(SECRET));
  });

  it("an install's too, from a session; the owner's own /fushi fix gets the detail in its answer, as before", async () => {
    const source = files(CLASSES, { selfCheck: true });
    const w = world({ source, installed: null, selfCheck: runner });
    const p = await w.requests.plan({ action: "install", pack: "acme" });
    assert.ok(!p.ok);
    assert.match(p.reason, /fails on this version: it exited 1\./);
    assert.match(p.reason, /\nmissing rule: logs tail\nprofile <hidden> has no rule for logs tail\n/);
    assert.match(p.reason, /If the pack's files are what it refuses, the owner fixes them in its source\.$/);
    const owner = await world({ source, installed: null, selfCheck: runner }).requests.plan(
      { action: "install", pack: "acme" },
      { owner: true },
    );
    assert.ok(!owner.ok);
    assert.doesNotMatch(owner.reason, /What the self-check printed/);
    assert.match(owner.reason, /\(details: the pack's self-check `node checks\/lists\.mjs` exited 1/);
  });
});
