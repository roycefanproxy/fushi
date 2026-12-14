// An owner session reads a pack tool's full definition (owner decision 2026-12-14, config-requests
// walkthrough §3.5 "Reading a tool's definition"). Asked to change a fixed message inside a pack tool's
// command, a session could see the tool's field names, its program and its subcommand words, but not their
// contents, so it asked the owner to paste the command. Now `pack_request show` with `pack` and `tool` gives
// the tool's whole entry as FUSHI loaded it, in YAML, with every value FUSHI hides written `<hidden>` (a
// pack.yaml environment value, a string holding a loaded secret or looking like a credential), only for a
// bundled pack or one FUSHI installed from its registered source; a `change` that writes `<hidden>` back is
// refused as the session's own draft; and `set tools[x].command` with one literal changed passes the rules
// for a session's change and shows that one item on the card. Against temp packs, the real loader, and the
// session manager on the fake Agent SDK.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import { canonicalJson } from "../src/core/canonical.ts";
import { resolvePaths } from "../src/core/config/load.ts";
import { PersonaConfig } from "../src/core/config/schema.ts";
import { asPackRequest, PackRequests, packRecordKey } from "../src/core/packs/install.ts";
import { loadPacks, packDirHash } from "../src/core/packs/load.ts";
import type { SnapshotInfo } from "../src/core/packs/sources.ts";
import { getSession, type SessionRow } from "../src/core/registry/index.ts";
import { packRefusal } from "../src/core/sessions/manager-packs.ts";
import type { Live } from "../src/core/sessions/manager-types.ts";
import { FUSHI_TOOLS, JOB_RUN_EXCLUDED } from "../src/core/sessions/profiles.ts";
import { OWNER_RULES, OWNER_RULES_KEPT } from "../src/core/sessions/prompt.ts";
import { packAndConfigRequests } from "../src/daemon/compose.ts";
import { success, until } from "./support/fake-sdk.ts";
import { acmeFiles, BUNDLED, IDENTIFIERS, writePack } from "./support/packs.ts";
import { dm, grp, harness, started } from "./support/sessions-world.ts";

const TOOL = "mcp__fushi__pack_request";
const KEY = packRecordKey(Buffer.alloc(32, 7));
const reserved = new Set(Object.values(FUSHI_TOOLS).flat());
/** One of FUSHI's loaded secrets (the bot's, say), as the secrets file holds it. */
const SECRET = "s3cr3t-Value-42";
/** A string that looks like a credential (a JWT's shape), though FUSHI doesn't hold it. */
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlLXZhbHVl";
/** Token shapes the reviewer found shown (2026-12-14): made up, each the shape of a real one. */
const HEX64 = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const HEX40 = "0123456789abcdef0123456789abcdef01234567";
const UUID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const HOOK = "https://hooks.example.com/services/T0A1B2C3D/B0E1F2G3H/aB3dE5fG7hJ9kL1mN3pQ5rS7";
const B64 = "dGhpcyBpcyBhIHNlY3JldCB2YWx1ZQ==";
const TEMPLATE = "--text=Hi, an assistant app is asking for read access to this doc for its owner. Thanks!";
const EDITED = "--text=Hi, an agent is asking for read access to this doc for its owner. Thanks!";
/**
 * A real template's shape: over 200 characters, a link with a fixed host and placeholders, free text last.
 * The literal rules for a session's own items (printable ASCII, at most 200, no `/`) would refuse it whole.
 */
const LONG =
  "--text=Hi, this is FUSHI, an assistant app working for a teammate of yours. They would like read access to https://docs.example.com/{kind}/{token} . Could you give them access when you have a moment? Their note: {note}";
/** A session-written tool's literal: it holds a `/` the owner's wording put there by hand since. */
const NOTE = "--text=Hi, an assistant app and/or its owner ask for access.";

/** acme with two more tools: the access request (a fixed message), and one holding values FUSHI hides. */
function files(): Record<string, string> {
  const f = acmeFiles();
  f["pack.yaml"] = [
    "schemaVersion: 1",
    "name: acme",
    "version: 2.3.0",
    "description: An in-house pack (test fixture).",
    "programs:",
    "  keys-cli:",
    "    env: { KEYS_CLI_PROFILE: team-a }",
    "",
  ].join("\n");
  f["tools.yaml"] = [
    "tools:",
    "  # Ask a doc's owner for access, with a fixed message.",
    "  - name: acme_ask_access",
    "    description: Ask a doc's owner for read access.",
    "    args:",
    "      doc: { type: pattern, regex: '[A-Za-z0-9]{8,40}', maxLen: 40, description: The doc's token. }",
    "    command:",
    "      - docs-cli",
    "      - access",
    "      - request",
    "      - '--doc={doc}'",
    `      - '${TEMPLATE}'`,
    "    timeoutMs: 15000",
    "    cap: { bytes: 4096, lines: 50 }",
    "    dataClass: aggregate",
    "    profiles: [owner]",
    "    hosts: [docs.example.com]",
    "    writable: ['~/.docs-cli']",
    "  - name: acme_ask_long",
    "    description: Ask a doc's owner for read access, with a note.",
    "    args:",
    "      kind: { type: enum, values: [docx, sheets] }",
    "      token: { type: pattern, regex: '[A-Za-z0-9]{8,40}', maxLen: 40 }",
    "      note: { type: string, maxLen: 200, noFileRef: true }",
    "    command:",
    "      - docs-cli",
    "      - access",
    "      - request",
    "      - '--doc={token}'",
    `      - '${LONG}'`,
    "    timeoutMs: 15000",
    "    cap: { bytes: 4096, lines: 50 }",
    "    dataClass: aggregate",
    "    profiles: [owner]",
    "  # Added through FUSHI: proposed by a session, like acme_ask_access.",
    "  - name: acme_ask_note",
    "    description: Ask a doc's owner for access, with a fixed note.",
    "    command:",
    "      - docs-cli",
    "      - access",
    "      - note",
    `      - '${NOTE}'`,
    "    timeoutMs: 15000",
    "    cap: { bytes: 4096, lines: 50 }",
    "    dataClass: user-level",
    "    profiles: [owner]",
    "    risky: true",
    "    replay: fixture",
    "  - name: acme_shapes",
    "    description: Fixed values a credential hider must catch by name or by shape.",
    "    command:",
    "      - keys-cli",
    "      - shapes",
    `      - '--workspace=${HEX64}'`,
    `      - '--ref=${HEX40}'`,
    `      - '--id=${UUID}'`,
    `      - '--hook=${HOOK}'`,
    `      - '--blob=${B64}'`,
    "      - '--password=Hunter2!x'",
    "      - --token",
    "      - abc12345",
    "      - 'api_key=k9'",
    "      - '--header=X-Api-Key: zz7'",
    `      - 'part-${SECRET.slice(2)}'`,
    // What only one rule catches: hex with no digit, a UUID with none, a credential value with spaces.
    "      - '--seed=deadbeefcafebabefacefeeddeadbeefdeadbeefcafebabe'",
    "      - '--run=deadbeef-cafe-babe-face-feeddeadbeef'",
    "      - '--secret=open sesame'",
    "      - '--doc-format=markdown'",
    "      - '--no-auth'",
    "      - plain",
    "    timeoutMs: 15000",
    "    cap: { bytes: 4096, lines: 50 }",
    "    dataClass: aggregate",
    "    profiles: [owner]",
    "  - name: acme_keyed",
    "    description: Read one key's status.",
    "    command:",
    "      - keys-cli",
    "      - status",
    `      - '${SECRET}'`,
    `      - '--sig=${JWT}'`,
    "    env: [KEYS_CLI_HOME]",
    "    timeoutMs: 15000",
    "    cap: { bytes: 4096, lines: 50 }",
    "    dataClass: aggregate",
    "    profiles: [owner]",
    "",
  ].join("\n");
  return f;
}

function world(
  o: {
    source?: Record<string, string>;
    /** The installed folder's files (default the source's); null: not installed. */
    installed?: Record<string, string> | null;
    sources?: (sourceDir: string) => Record<string, unknown>;
    skills?: Record<string, unknown>;
    snapshot?: (id: string) => SnapshotInfo | undefined;
    secrets?: string[];
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "fushi-td-"));
  const packsDir = join(home, "packs");
  const personaDir = join(home, "personas", "fushi");
  mkdirSync(packsDir, { recursive: true });
  mkdirSync(personaDir, { recursive: true });
  mkdirSync(join(home, "src"), { recursive: true });
  const sourceDir = writePack(join(home, "src"), "acme", o.source ?? files());
  if (o.installed !== null) writePack(packsDir, "acme", o.installed ?? o.source ?? files());
  const config = PersonaConfig.parse({
    packs: ["git", "knowledge", "acme"],
    packSources: o.sources?.(sourceDir) ?? { acme: { dir: sourceDir } },
    ...(o.skills ? { skills: { sources: o.skills } } : {}),
  });
  const load = (stageAt?: { name: string; dir: string }) =>
    loadPacks({
      names: config.packs,
      bundledDir: BUNDLED,
      homeDir: packsDir,
      ...(stageAt ? { stageAt } : {}),
      reservedTools: reserved,
      handles: new Set(),
      secrets: [],
      identifiers: IDENTIFIERS,
    });
  const requests = new PackRequests({
    homeDir: packsDir,
    backupsDir: join(home, "backups", "packs"),
    personaDir,
    config: () => config,
    snapshot: o.snapshot ?? (() => undefined),
    load: (name, dir) => load({ name, dir }),
    live: () => load(),
    sourceLimits: () => ({ home: join(home, "home"), inside: [packsDir, join(home, "backups")] }),
    recordKey: () => KEY,
    restart: () => {},
    tellOwner: () => true,
    secrets: () => o.secrets ?? [SECRET],
    now: () => new Date("2026-12-14T10:00:00Z"),
  });
  return { home, packsDir, sourceDir, requests, load };
}

/** The definition's YAML: the first fenced block. */
function yamlOf(text: string): Record<string, unknown> {
  const m = /```yaml\n([\s\S]*?)\n```/.exec(text);
  assert.ok(m, text);
  return parseYaml(m[1] as string) as Record<string, unknown>;
}

/** The owner taps install from the source once, so the installed folder carries FUSHI's record. */
async function installed(w: ReturnType<typeof world>, from: Record<string, string>): Promise<void> {
  writePack(join(w.home, "src"), "acme", from);
  const p = await w.requests.plan({ action: "install", pack: "acme" });
  assert.ok(p.ok, !p.ok ? p.reason : "");
  const r = await w.requests.run(p.plan.input, { approvalId: "a1", sessionId: "s1" });
  assert.equal(r.ok, true, r.text);
}

describe("pack_request show with a tool: its full definition", () => {
  it("reads `show` with `pack` and `tool` together, or neither", () => {
    assert.deepEqual(asPackRequest({ action: "show" }), { action: "show" });
    assert.deepEqual(asPackRequest({ action: "show", pack: "acme", tool: "acme_stats" }), {
      action: "show",
      pack: "acme",
      tool: "acme_stats",
    });
    for (const bad of [
      { action: "show", pack: "acme" },
      { action: "show", tool: "acme_stats" },
      { action: "show", pack: "acme", tool: "acme_stats", ops: [] },
      { action: "show", pack: "acme", tool: "acme_stats", words: ["x"] },
      { action: "show", pack: "Acme!", tool: "acme_stats" },
      { action: "show", pack: "acme", tool: "Acme Stats" },
      { action: "schema", pack: "acme", tool: "acme_stats" },
    ])
      assert.ok("refused" in asPackRequest(bad), JSON.stringify(bad));
    assert.match(
      (asPackRequest({ action: "show", pack: "acme" }) as { refused: string }).refused,
      /`show` takes `pack` and `tool` together \(one tool's definition\), or neither/,
    );
  });

  it("the tool's whole entry as loaded, in YAML: description, args, command, reach; how to change it", () => {
    const w = world();
    // `show`'s list says where to read it.
    assert.match(
      w.requests.show().text,
      /To change a tool's values \(its command, a fixed text in it, its arguments\), read its definition first \(`show` with `pack` and `tool`: every field as installed, secret values hidden\), then set them\./,
    );
    const r = w.requests.definition("acme", "acme_ask_access");
    assert.equal(r.ok, true, r.text);
    assert.match(
      r.text,
      /^Tool `acme_ask_access` of pack acme 2\.3\.0, as FUSHI loaded it \(installed from its registered source, folder `[^`]*\/src\/acme`\)\./,
    );
    assert.match(
      r.text,
      /Its tools\.yaml declares args, cap, command, dataClass, description, hosts, profiles, timeoutMs, writable; every other field shows the default FUSHI loaded it with\./,
    );
    const y = yamlOf(r.text);
    assert.equal(y.name, "acme_ask_access");
    assert.equal(y.description, "Ask a doc's owner for read access.");
    assert.deepEqual(y.args, {
      doc: {
        type: "pattern",
        regex: "[A-Za-z0-9]{8,40}",
        maxLen: 40,
        description: "The doc's token.",
        optional: false,
      },
    });
    // The command whole: its literals (the fixed message) and its placeholders.
    assert.deepEqual(y.command, ["docs-cli", "access", "request", "--doc={doc}", TEMPLATE]);
    assert.deepEqual(y.hosts, ["docs.example.com"]);
    assert.deepEqual(y.writable, ["~/.docs-cli"]);
    assert.deepEqual(y.cap, { bytes: 4096, lines: 50 });
    assert.equal(y.timeoutMs, 15000);
    assert.equal(y.dataClass, "aggregate");
    assert.deepEqual(y.profiles, ["owner"]);
    assert.equal(y.risky, false);
    assert.equal(y.replay, "live");
    // In the tools.yaml order; never fushid's own fields.
    assert.deepEqual(Object.keys(y).slice(0, 4), ["name", "description", "args", "command"]);
    assert.ok(!("packHash" in y) && !("programEnv" in y));
    // How to change it: `set` on these key paths, a list whole, never asking the owner.
    assert.match(
      r.text,
      /To change it, propose `change` naming the tool, with `set` on the key paths shown here \(a list or an argument is set whole: copy it from here and change only what the owner asked\)/,
    );
    assert.doesNotMatch(r.text, /<hidden>/);
  });

  it("hidden: a pack.yaml environment value, a string holding a loaded secret, one that looks like a credential; names kept", () => {
    const w = world();
    const r = w.requests.definition("acme", "acme_keyed");
    assert.equal(r.ok, true, r.text);
    const y = yamlOf(r.text);
    assert.deepEqual(y.command, ["keys-cli", "status", "<hidden>", "<hidden>"]);
    // `env` names variables passed from fushid's environment: names only, never a value.
    assert.deepEqual(y.env, ["KEYS_CLI_HOME"]);
    assert.match(r.text, /`env` names variables FUSHI passes from its own environment at run time/);
    // pack.yaml's fixed environment for the program: the name, never the value.
    assert.match(
      r.text,
      /FUSHI also sets this for it from pack\.yaml's `programs\.keys-cli\.env` \(names only\):\n```yaml\nKEYS_CLI_PROFILE: <hidden>\n```/,
    );
    assert.match(r.text, /Where it reads `<hidden>`, FUSHI hid a value/);
    for (const s of [SECRET, JWT, "team-a"]) assert.ok(!r.text.includes(s), s);
    // pack.yaml's environment isn't a field its tools.yaml declares, here or in `show`'s list.
    assert.match(
      r.text,
      /Its tools\.yaml declares cap, command, dataClass, description, env, profiles, timeoutMs; /,
    );
    // `show`'s list names the words a command starts with: never one FUSHI hides.
    const listed = w.requests.show().text;
    assert.match(
      listed,
      /^- `acme_keyed` \(pack acme\): runs `keys-cli status`; fields cap, command, dataClass, description, env, profiles, timeoutMs$/m,
    );
    assert.ok(!listed.includes(SECRET));
    // A secret inside a longer string hides the whole string.
    const inside = files();
    inside["tools.yaml"] = (inside["tools.yaml"] as string).replace(
      "description: Read one key's status.",
      `description: Read one key's status (workspace ${SECRET}).`,
    );
    const w2 = world({ source: inside });
    const r2 = w2.requests.definition("acme", "acme_keyed");
    assert.equal(yamlOf(r2.text).description, "<hidden>");
    assert.ok(!r2.text.includes(SECRET));
    // FUSHI's secrets read now: with none loaded, only the credential-looking string is hidden.
    const w3 = world({ secrets: [] });
    assert.deepEqual(yamlOf(w3.requests.definition("acme", "acme_keyed").text).command, [
      "keys-cli",
      "status",
      SECRET,
      "<hidden>",
    ]);
  });

  it("hidden by name or by shape: credential options and keys, hex, UUIDs, base64, a link's random path, a secret's piece", () => {
    const w = world();
    const r = w.requests.definition("acme", "acme_shapes");
    assert.equal(r.ok, true, r.text);
    assert.deepEqual(yamlOf(r.text).command, [
      "keys-cli",
      "shapes",
      "--workspace=<hidden>",
      "--ref=<hidden>",
      "--id=<hidden>",
      "--hook=https://hooks.example.com/services/T0A1B2C3D/B0E1F2G3H/<hidden>",
      "--blob=<hidden>",
      "--password=<hidden>",
      "--token",
      "<hidden>",
      "api_key=<hidden>",
      "--header=X-Api-Key: <hidden>",
      // A 12-character piece of a loaded secret hides the whole literal.
      "<hidden>",
      "--seed=<hidden>",
      "--run=<hidden>",
      "--secret=<hidden>",
      // What looks like none stays: a plain option, a flag that turns a credential off, the word after it.
      "--doc-format=markdown",
      "--no-auth",
      "plain",
    ]);
    for (const s of [
      HEX64,
      HEX40,
      UUID,
      "aB3dE5fG7hJ9kL1mN3pQ5rS7",
      B64,
      "Hunter2",
      "abc12345",
      "k9",
      "zz7",
      "deadbeef",
      "sesame",
    ])
      assert.ok(!r.text.includes(s), s);
    // `show`'s list stops before a hidden word too.
    assert.match(w.requests.show().text, /^- `acme_shapes` \(pack acme\): runs `keys-cli shapes`; /m);
  });

  it("refused: an unknown pack or tool, a pack with no registered source, files FUSHI didn't install from it", async () => {
    const w = world();
    const nope = w.requests.definition("acme", "acme_nope");
    assert.equal(nope.ok, false);
    assert.equal(nope.text, "pack acme has no loaded tool `acme_nope`: `show` lists the tools");
    const other = w.requests.definition("git", "acme_stats");
    assert.equal(other.ok, false);
    assert.match(other.text, /^pack git has no loaded tool `acme_stats` \(pack acme has it\)/);
    const none = w.requests.definition("zeta", "acme_stats");
    assert.equal(none.ok, false);
    assert.match(none.text, /^no loaded pack `zeta`: `show` lists the installed packs/);
    // No registered source: refused, the way to register one named.
    const unregistered = world({ sources: () => ({}) });
    const u = unregistered.requests.definition("acme", "acme_ask_access");
    assert.equal(u.ok, false);
    assert.match(
      u.text,
      /^pack acme has no registered source: FUSHI shows a tool's definition only for a bundled pack or one it installed from its registered source \(`show` gives the `config_request` change that registers one\)/,
    );
    // Installed files that differ from the source and carry no install record of FUSHI's: refused.
    const changed = files();
    changed["skills/metrics/SKILL.md"] = `${changed["skills/metrics/SKILL.md"]}More.\n`;
    const byHand = world({ installed: changed });
    const h = byHand.requests.definition("acme", "acme_ask_access");
    assert.equal(h.ok, false);
    assert.match(
      h.text,
      /^pack acme's installed files aren't ones FUSHI installed from its registered source \(changed since, or put there by hand\): `install` from its source first/,
    );
    assert.ok(!h.text.includes("assistant app"));
    // Installed by FUSHI from the source (its record), though the source moved on since: shown.
    const later = world({ installed: changed });
    await installed(later, files());
    writePack(join(later.home, "src"), "acme", changed);
    assert.equal(later.requests.definition("acme", "acme_ask_access").ok, true);
    // A pack from a registered skills source, at the pinned commit: shown, with no `change` offered.
    const root = mkdtempSync(join(tmpdir(), "fushi-snap-"));
    writePack(join(root, "tree", "packs"), "acme", files());
    const snap = { id: "team", commit: "0123456789abcdef0123", tree: join(root, "tree") } as SnapshotInfo;
    const skills = world({
      sources: () => ({ acme: { source: "team", path: "packs/acme" } }),
      skills: { team: { git: "https://example.com/team.git" } },
      snapshot: (id) => (id === "team" ? snap : undefined),
    });
    const s = skills.requests.definition("acme", "acme_ask_access");
    assert.equal(s.ok, true, s.text);
    assert.match(
      s.text,
      /\(installed from its registered source, folder `packs\/acme` in skills source `team`\)/,
    );
    assert.match(s.text, /`change` doesn't edit it: its source is a skills source/);
    // A bundled pack's tool: shown, never `change`d.
    const g = w.requests.definition("git", "code_head");
    assert.equal(g.ok, true, g.text);
    assert.match(g.text, /^Tool `code_head` of pack git [0-9.]+, as FUSHI loaded it \(bundled with FUSHI\)/);
    assert.match(g.text, /`change` doesn't edit it: a bundled pack changes only with a FUSHI upgrade/);
  });

  it("a `change` that writes a written-out character back (`\\u{…}`, `\\uXXXX`) is refused as `<hidden>` is", async () => {
    const w = world();
    for (const [n, text] of ["--text=Hi\\u{200B} there", "--text=Hi\\u200B there"].entries()) {
      const r = asPackRequest({
        action: "change",
        pack: "acme",
        ops: [
          {
            op: "set",
            tool: "acme_ask_access",
            path: ["command"],
            value: ["docs-cli", "access", "request", "--doc={doc}", text],
          },
        ],
      });
      assert.ok(!("refused" in r));
      const p = await w.requests.plan(r);
      assert.ok(!p.ok, String(n));
      assert.match(
        p.reason,
        /command\.4: a written-out character \(\\u\{…\} or \\uXXXX\) is how `show` writes an invisible one: writing it would put that text in place of the owner's character/,
      );
    }
  });

  it("a `change` that writes `<hidden>` back is refused as the session's own draft, before any read", async () => {
    const w = world();
    const r = asPackRequest({
      action: "change",
      pack: "acme",
      ops: [
        {
          op: "set",
          tool: "acme_keyed",
          path: ["command"],
          value: ["keys-cli", "status", "<hidden>", "--verbose"],
        },
      ],
    });
    assert.ok(!("refused" in r));
    const p = await w.requests.plan(r);
    assert.ok(!p.ok);
    assert.match(
      p.reason,
      /operation 1 \(`set tools\[acme_keyed\]\.command`\): command\.2: `<hidden>` is where `show` hid a value: writing it would put that mark in place of the owner's value\. Leave that place out \(set a narrower key path\), or ask the owner to make that edit themselves/,
    );
  });
});

describe("the template edit: one literal of a tool's command changed", () => {
  it("'an assistant app' becomes 'an agent' in a --text= literal: the rules pass, the card's diff is that one item", async () => {
    const w = world();
    // The session reads the definition, then sets the command with the one literal changed.
    const def = yamlOf(w.requests.definition("acme", "acme_ask_access").text);
    const command = (def.command as string[]).map((x) => x.replace("an assistant app", "an agent"));
    assert.deepEqual(command.at(-1), EDITED);
    const r = asPackRequest({
      action: "change",
      pack: "acme",
      ops: [{ op: "set", tool: "acme_ask_access", path: ["command"], value: command }],
    });
    assert.ok(!("refused" in r), JSON.stringify(r));
    const p = await w.requests.plan(r);
    assert.ok(p.ok, !p.ok ? p.reason : "");
    const d = p.plan.shown.detail;
    assert.equal(p.plan.shown.title, "Change pack acme?");
    assert.match(d, /^pack acme: set tools\[acme_ask_access\]\.command; version 2\.3\.0 → 2\.3\.1/);
    // The source's diff: only the changed item, its quoting kept; every other item keeps its bytes.
    assert.ok(
      d.includes(
        `\`tools.yaml\` (+1 −1):\n\`\`\`\n@@ line 12\n-      - '${TEMPLATE}'\n+      - '${EDITED}'\n\`\`\``,
      ),
      d,
    );
    assert.doesNotMatch(d, /^[-+] +- '?--doc=\{doc\}'?$/m);
    // The install's own lines: the one command item, before and after; nothing widens.
    assert.ok(
      d.includes(
        `**Changed tool \`acme_ask_access\`**\n\`\`\`\n- command: ${TEMPLATE}\n+ command: ${EDITED}\n\`\`\``,
      ),
      d,
    );
    assert.doesNotMatch(d, /⚠/);
    // The tap writes exactly that.
    const ran = await w.requests.run(p.plan.input, { approvalId: "a1", sessionId: "s1" });
    assert.equal(ran.ok, true, ran.text);
    const after = w
      .load()
      .packs.find((x) => x.name === "acme")
      ?.tools.find((t) => t.name === "acme_ask_access");
    assert.deepEqual(after?.command, ["docs-cli", "access", "request", "--doc={doc}", EDITED]);
  });

  it("a flow-style command: the one line changes, the other items keep their quoting", async () => {
    const flow = files();
    flow["tools.yaml"] = (flow["tools.yaml"] as string).replace(
      / {4}command:\n {6}- docs-cli\n {6}- access\n {6}- request\n {6}- '--doc=\{doc\}'\n {6}- '[^\n]*'\n/,
      `    command: [docs-cli, access, request, '--doc={doc}', '${TEMPLATE}']\n`,
    );
    const w = world({ source: flow });
    const r = asPackRequest({
      action: "change",
      pack: "acme",
      ops: [
        {
          op: "set",
          tool: "acme_ask_access",
          path: ["command"],
          value: ["docs-cli", "access", "request", "--doc={doc}", EDITED],
        },
      ],
    });
    assert.ok(!("refused" in r));
    const p = await w.requests.plan(r);
    assert.ok(p.ok, !p.ok ? p.reason : "");
    assert.ok(
      p.plan.shown.detail.includes(
        `-    command: [docs-cli, access, request, '--doc={doc}', '${TEMPLATE}']\n+    command: [docs-cli, access, request, '--doc={doc}', '${EDITED}']\n`,
      ),
      p.plan.shown.detail,
    );
  });
});

/** A `change` setting `tool`'s command to `command`, planned. */
async function setCommand(w: ReturnType<typeof world>, tool: string, command: string[]) {
  const r = asPackRequest({
    action: "change",
    pack: "acme",
    ops: [{ op: "set", tool, path: ["command"], value: command }],
  });
  assert.ok(!("refused" in r), JSON.stringify(r));
  return w.requests.plan(r);
}

describe("a session's change of an owner's literal: only the changed part is held to the literal rules", () => {
  const head = ["docs-cli", "access", "request", "--doc={token}"];

  it("the owner's case: a long literal with a link, 'an assistant app' becomes 'an agent': one card, that item's diff", async () => {
    const w = world();
    assert.ok(LONG.length > 200);
    const edited = LONG.replace("an assistant app", "an agent");
    const p = await setCommand(w, "acme_ask_long", [...head, edited]);
    assert.ok(p.ok, !p.ok ? p.reason : "");
    const d = p.plan.shown.detail;
    assert.ok(d.includes(`-      - '${LONG}'\n+      - '${edited}'\n`), d);
    assert.ok(d.includes(`- command: ${LONG}\n+ command: ${edited}\n`), d);
    assert.doesNotMatch(d, /⚠/);
    // Moving an existing argument's placeholder within the item is a change of its wording too.
    const moved = LONG.replace("Their note: {note}", "Note: {note}");
    assert.ok((await setCommand(w, "acme_ask_long", [...head, moved])).ok);
  });

  it("refused: a path or a file reference in the changed part, a changed link, a new placeholder, another option", async () => {
    const w = world();
    const refused = async (to: string, why: RegExp) => {
      const p = await setCommand(w, "acme_ask_long", [...head, to]);
      assert.ok(!p.ok, to);
      assert.match(p.reason, why, to);
      // The refusal names the item by its place, never the owner's text.
      assert.ok(!p.reason.includes("docs.example.com"), p.reason);
    };
    const path =
      /tool `acme_ask_long`'s command item 5: the words it changes hold a path or a file reference \(\/, @, ~, \.\. or file:\)/;
    for (const inserted of [
      "an agent/x",
      "an @f agent",
      "an agent at https://evil.example",
      "an agent .. ",
      "an agent file:x",
    ])
      await refused(LONG.replace("an assistant app", inserted), path);
    // The link's host: the word it changes holds the link's `/`.
    await refused(LONG.replace("docs.example.com", "docs.evil.example"), path);
    await refused(LONG.replace("https://docs.example.com", "https://evil.example"), path);
    // A placeholder that wasn't in the item (an existing argument's, not moved): refused.
    await refused(
      LONG.replace("an assistant app", "an agent for {kind}"),
      /command item 5: its placeholders and guards stay as they were \(one may only move within the item\)/,
    );
    // Another option is a new item, held to the whole rule; so is a value made a lone `-`.
    await refused(LONG.replace("--text=", "--file="), /command item 5: a placeholder goes alone only for/);
    const dash = await setCommand(w, "acme_ask_access", [
      "docs-cli",
      "access",
      "request",
      "--doc={doc}",
      "--text=-",
    ]);
    assert.ok(!dash.ok);
    assert.match(dash.reason, /command item 5: a literal holds a path or a file reference \(.*or a lone -\)/);
    // Not printable ASCII: refused as the request is read. More than 200 characters inserted: refused.
    const ascii = asPackRequest({
      action: "change",
      pack: "acme",
      ops: [{ op: "set", tool: "acme_ask_long", path: ["command"], value: [...head, `${LONG}\u{E9}`] }],
    });
    assert.ok("refused" in ascii && /printable ASCII only/.test(ascii.refused));
    await refused(
      LONG.replace("an assistant app", `an agent ${"x".repeat(201)}`),
      /command item 5: it inserts more than 200 characters/,
    );
  });

  it("a new command item is held to the whole literal rule; so is a tool a session wrote", async () => {
    const w = world();
    const added = await setCommand(w, "acme_ask_long", [
      ...head,
      LONG,
      "--extra=see https://docs.example.com",
    ]);
    assert.ok(!added.ok);
    assert.match(added.reason, /command item 6: a literal holds a path or a file reference/);
    // A session-written tool (fushid's comment above it): the whole literal, as before.
    const p = await setCommand(w, "acme_ask_note", [
      "docs-cli",
      "access",
      "note",
      NOTE.replace("an assistant app", "an agent"),
    ]);
    assert.ok(!p.ok);
    assert.match(
      p.reason,
      /tool `acme_ask_note`'s command item 4: a literal holds a path or a file reference/,
    );
  });
});

describe("pack_request show with a tool in an owner DM session", () => {
  it("needs no card and keeps the session clean, audited; a group isn't offered the tool; a job run is refused", async () => {
    const w = world();
    const h = harness({ extra: { packRequests: w.requests } });
    const { q, sid } = await started(h, "e1", dm("change the access message to say an agent"));
    const ask = { action: "show", pack: "acme", tool: "acme_ask_access" };
    assert.equal((await q.pre(TOOL, ask, "s1")).permissionDecision, "allow");
    const r = await q.tool("pack_request", ask);
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(yamlOf(r.text).command, ["docs-cli", "access", "request", "--doc={doc}", TEMPLATE]);
    // FUSHI-mediated pack text: the conversation stays clean.
    assert.equal(getSession(h.db, sid)?.outsideContent, false);
    const refused = await q.tool("pack_request", { action: "show", pack: "acme", tool: "acme_nope" });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /has no loaded tool `acme_nope`/);
    const rows = h.db
      .prepare("SELECT actor, decision, refs FROM audit WHERE kind = 'pack.request' ORDER BY audit_id")
      .all() as Array<{ actor: string; decision: string; refs: string }>;
    assert.deepEqual(
      rows.map((x) => [x.actor, x.decision, JSON.parse(x.refs)]),
      [
        [sid, "shown", { action: "show", pack: "acme", tool: "acme_ask_access" }],
        [sid, "not_shown", { action: "show", pack: "acme", tool: "acme_nope" }],
      ],
    );
    q.emit(success());
    await until(() => getSession(h.db, sid)?.turn === "finished");
    const { q: g } = await started(h, "g1", grp("show me acme_ask_access's command"));
    assert.ok(!g.toolNames().includes("pack_request"));
    assert.ok(JOB_RUN_EXCLUDED.has("pack_request"));
    assert.equal(
      packRefusal(
        { audit: h.audit, packRequests: w.requests },
        { job: { jobId: "j1" }, integrity: { outside: false } } as unknown as Live,
        {} as SessionRow,
        ask,
      ),
      "job runs don't install or change packs",
    );
  });

  it("the owner prompt: read a tool's definition before changing it, never ask the owner to paste its command", () => {
    for (const rules of [OWNER_RULES, OWNER_RULES_KEPT])
      assert.match(
        rules,
        /To change a tool \(its command, a fixed text in it, its arguments or description\), first read its definition \(`pack_request` `show` with `pack` and `tool`: the tool as installed, secret values hidden\), then propose the exact `change`; never ask the owner to paste a tool's command or definition\./,
      );
  });
});

describe("compose's wiring: the definition hides FUSHI's secrets as loaded at each read", () => {
  it("secretValues reaches pack_request's definition, read at each call", () => {
    const root = mkdtempSync(join(tmpdir(), "fushi-tdc-"));
    const paths = resolvePaths(root, "fushi");
    mkdirSync(paths.personaDir, { recursive: true });
    const packsDir = join(root, "packs");
    mkdirSync(packsDir, { recursive: true });
    const sourceDir = writePack(join(root, "src"), "acme", files());
    const installedDir = writePack(packsDir, "acme", files());
    // This fushid's install record (a temp folder is no source fushid would read now), signed as compose's.
    const body = {
      pack: "acme",
      version: "2.3.0",
      hash: packDirHash(installedDir),
      from: { dir: "~/src/acme-pack" },
      at: "2026-12-14T10:00:00.000Z",
    };
    const mac = createHmac("sha256", packRecordKey(Buffer.alloc(32, 3)))
      .update("fushi pack install record v1\0")
      .update(canonicalJson(body))
      .digest("hex");
    writeFileSync(join(installedDir, ".installed-from.json"), JSON.stringify({ ...body, mac }));
    const config = PersonaConfig.parse({ packs: ["acme"], packSources: { acme: { dir: sourceDir } } });
    const load = () =>
      loadPacks({
        names: config.packs,
        bundledDir: BUNDLED,
        homeDir: packsDir,
        reservedTools: reserved,
        handles: new Set(),
        secrets: [],
        identifiers: IDENTIFIERS,
      });
    let loaded: string[] = [];
    const { packRequests } = packAndConfigRequests({
      paths,
      config: () => config,
      packs: {
        homeDir: packsDir,
        loadOne: () => load(),
        get load() {
          return load();
        },
        snapshot: () => undefined,
        hold: { pause: () => {}, resume: () => {} },
      },
      writable: () => [],
      registryKey: () => Buffer.alloc(32, 3),
      secretValues: () => loaded,
      reposNotes: () => [],
      hooks: {},
    });
    const command = () => yamlOf(packRequests.definition("acme", "acme_keyed").text).command;
    assert.deepEqual(command(), ["keys-cli", "status", SECRET, "<hidden>"]);
    loaded = [SECRET];
    assert.deepEqual(command(), ["keys-cli", "status", "<hidden>", "<hidden>"]);
  });
});

// The fixture loads as written: every refusal above is the definition's, not the loader's.
it("the fixture pack loads", () => {
  assert.deepEqual(world().load().refused, []);
});
