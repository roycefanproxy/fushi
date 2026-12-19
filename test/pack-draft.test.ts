// A session proposing a tool can succeed (owner decision 2026-12-14, config-requests walkthrough §3.6). On
// 2026-12-14 a session drafted `add_tool doc_create like wiki_edit` with JSON-schema keys (`maxLength`, a
// `pattern:` key, no `maxLen`); the planner told it only "a tools.yaml doesn't follow the tool format", and
// the owner got a notice quoting the loader and asking them to fix a source that was fine. Now:
// - the session's own draft is checked first, and every problem in its own values goes back to it, by its key,
//   with no owner notice and nothing written; a corrected draft plans to a card, in the same turn;
// - the owner is told only when the source itself doesn't load, before the change, and the notice says so;
// - `schema` gives the tool format, generated from the schema (every argument type and key, checked here);
// - `show` names each tool's program and fixed words, and `help` runs a like tool's program's own help with no
//   network, no credentials and no writes;
// - the owner prompt says to read both before proposing a tool, and never to ask the owner for a command.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ADD_VALUE_KEYS, readPackOps } from "../src/core/packs/change.ts";
import { draftProblems } from "../src/core/packs/draft.ts";
import {
  asPackRequest,
  DETAIL_TO_OWNER,
  EDITOR_FORMAT_HELP,
  FROM_THE_CHANGE,
  type HelpRunner,
  helpRunner,
} from "../src/core/packs/install.ts";
import { PACK_FAULTS } from "../src/core/packs/load.ts";
import { type RefusalDetail, refusalNotice } from "../src/core/packs/refusal-notice.ts";
import {
  ARG_KEY_WORDS,
  ARG_TYPE_WORDS,
  argKeys,
  toolFormatText,
  VALUE_KEY_WORDS,
  WORKED_EXAMPLE,
} from "../src/core/packs/tool-format.ts";
import { getSession } from "../src/core/registry/index.ts";
import { packPinned, packRequest } from "../src/core/sessions/manager-packs.ts";
import type { Live } from "../src/core/sessions/manager-types.ts";
import { ADD_TOOL_RULE, OWNER_RULES, OWNER_RULES_KEPT } from "../src/core/sessions/prompt.ts";
import { acmeFiles, change, packRequestsWorld } from "./support/packs.ts";

/** The pack editor's check (owner decision 2026-12-19): no suggestion, nothing more to hide. */
const EDITOR = { suggested: false, untrusted: false, hidden: [] };

import { passSandbox } from "./support/runner-sandbox.ts";
import { NO_LOOPBACK, NO_REAL_SANDBOX } from "./support/sandbox.ts";
import { dm, harness, started } from "./support/sessions-world.ts";

/** The docs CLI's tools at the pack's root, beside acme's own skill tools. */
const DOCS = [
  "tools:",
  "  - name: wiki_edit",
  "    description: Edit a wiki page as the owner.",
  "    args:",
  "      doc: { type: pattern, regex: '[A-Za-z0-9]{20,32}', maxLen: 32 }",
  "    command: [docs-cli, wiki, +edit, --as=user, '--doc={doc}']",
  "    timeoutMs: 60000",
  "    cap: { bytes: 4096, lines: 100 }",
  "    dataClass: docs",
  "    profiles: [owner]",
  "    hosts: [open.example.com]",
  "    env: [DOCS_CLI_REGION, API_TOKEN]",
  '    credentials: ["~/.netrc"]',
  "",
  "  - name: note_read",
  "    description: Read a note as the app.",
  "    args:",
  "      note: { type: pattern, regex: '[A-Za-z0-9]{20,32}', maxLen: 32 }",
  "    command: [docs-cli, notes, +read, --as=bot, '--note={note}']",
  "    timeoutMs: 60000",
  "    cap: { bytes: 4096, lines: 100 }",
  "    dataClass: docs",
  "    profiles: [owner]",
  "    hosts: [open.example.com]",
  '    writable: ["~/.docs-cli"]',
  "",
  "  - name: log_tail",
  "    description: Recent lines of a doc's change log, as the owner.",
  "    args:",
  "      doc: { type: pattern, regex: '[A-Za-z0-9]{20,32}', maxLen: 32 }",
  "    command: [docs-cli, logs, +tail, --as=user, '--doc={doc}']",
  "    timeoutMs: 60000",
  "    cap: { bytes: 4096, lines: 100 }",
  "    dataClass: user-level",
  "    profiles: [owner]",
  "",
  "  - name: py_version",
  "    description: The Python version.",
  "    command: [python3, -V]",
  "    timeoutMs: 5000",
  "    cap: { bytes: 100, lines: 2 }",
  "    dataClass: aggregate",
  "    profiles: [owner]",
  "",
].join("\n");

const files = (tools = DOCS): Record<string, string> => ({ ...acmeFiles(), "tools.yaml": tools });

const PROGRAMS: Record<string, string> = {
  "docs-cli": "/opt/example/bin/docs-cli",
  python3: "/usr/bin/python3",
};

function world(o: { runHelp?: HelpRunner } = {}) {
  return packRequestsWorld({
    prefix: "fushi-draft-",
    source: files(),
    options: {
      programPath: (p) => PROGRAMS[p],
      ...(o.runHelp ? { runHelp: o.runHelp } : {}),
      now: () => new Date("2026-12-14T10:00:00Z"),
    },
  });
}

const read = (dir: string, rel: string) => readFileSync(join(dir, rel), "utf8");

/** The draft from 2026-12-14: JSON-schema keys the tool format doesn't take. */
const LIVE_DRAFT = {
  op: "add_tool",
  tool: "doc_create",
  like: "wiki_edit",
  copy: ["hosts"],
  value: {
    description: "Create a doc as the owner, under a parent wiki node.",
    args: {
      title: { type: "string", maxLength: 200, noFileRef: true, description: "The doc's title." },
      parent: { pattern: "[A-Za-z0-9]{20,32}", maxLen: 32, noFileRef: true, description: "The parent." },
      content: {
        type: "string",
        noNewlines: false,
        noFileRef: true,
        optional: true,
        description: "The doc's markdown.",
      },
    },
    argv: ["docs", "+create", "--as=user", "--title={title}", "--parent={parent}", "--content={content}"],
  },
};

/** The same draft, corrected as the session's errors say. */
const FIXED_DRAFT = {
  ...LIVE_DRAFT,
  value: {
    ...LIVE_DRAFT.value,
    args: {
      title: { type: "string", maxLen: 200, noFileRef: true, description: "The doc's title." },
      parent: {
        type: "pattern",
        regex: "[A-Za-z0-9]{20,32}",
        maxLen: 32,
        noFileRef: true,
        description: "The parent.",
      },
      content: {
        type: "string",
        maxLen: 2800,
        noNewlines: false,
        noFileRef: true,
        optional: true,
        description: "The doc's markdown.",
      },
    },
  },
};

const signal = () => new AbortController().signal;

describe("a session's own draft: its problems go back to it, never to the owner", () => {
  it("the exact live case: precise per-field errors, no owner notice, nothing written", async () => {
    const w = world();
    const src = read(w.sourceDir, "tools.yaml");
    const installed = read(join(w.packsDir, "acme"), "tools.yaml");
    const p = await w.requests.plan(change([LIVE_DRAFT]));
    assert.ok(!p.ok);
    const at = "- operation 1 (`add_tool doc_create`): ";
    for (const line of [
      `${at}args.title: unknown key "maxLength" (did you mean maxLen?)`,
      `${at}args.title.maxLen: missing: a string argument needs maxLen, a whole number from 1 to 65536`,
      `${at}args.parent: a pattern argument needs type: pattern and regex`,
      `${at}args.content.maxLen: missing: a string argument needs maxLen, a whole number from 1 to 65536`,
    ])
      assert.ok(p.reason.includes(line), `${line}\nin:\n${p.reason}`);
    assert.match(
      p.reason,
      /^your draft has 4 problems in its own values \(nothing was asked, written or sent to the owner/,
    );
    assert.match(p.reason, /`pack_request` with action `schema`/);
    assert.doesNotMatch(p.reason, /notice|owner the details|tools\[\d+\]/);
    assert.equal("detail" in p, false, "no detail: nothing for the owner");
    assert.deepEqual(w.told, [], "no owner notice");
    assert.equal(read(w.sourceDir, "tools.yaml"), src, "the source is untouched");
    assert.equal(read(join(w.packsDir, "acme"), "tools.yaml"), installed, "the install is untouched");
    // As the pack editor checks its draft (owner decision 2026-12-19): every problem, and where its format is.
    const pin = await w.requests.tryChange("acme", change([LIVE_DRAFT]).ops ?? [], EDITOR);
    assert.ok(!pin.ok);
    assert.match(pin.reason, /^your draft has 4 problems/);
    assert.ok(pin.reason.includes(`${at}args.title: unknown key "maxLength" (did you mean maxLen?)`));
    assert.ok(pin.reason.endsWith(EDITOR_FORMAT_HELP));
    assert.deepEqual(w.told, []);
  });

  it("a corrected draft then plans to a card; several tries in one turn are never held back", async () => {
    const w = world();
    const ask = (op: unknown) => change([op]).ops ?? [];
    // Three drafts with problems in a row, then the fixed one: each answered, none rate-limited.
    const half = {
      ...FIXED_DRAFT,
      value: {
        ...FIXED_DRAFT.value,
        args: { ...FIXED_DRAFT.value.args, title: LIVE_DRAFT.value.args.title },
      },
    };
    for (const bad of [LIVE_DRAFT, half, LIVE_DRAFT]) {
      const pin = await w.requests.tryChange("acme", ask(bad), EDITOR);
      assert.ok(!pin.ok && /your draft has/.test(pin.reason));
    }
    const pin = await w.requests.tryChange("acme", ask(FIXED_DRAFT), EDITOR);
    assert.ok(pin.ok, JSON.stringify(pin));
    assert.equal(
      pin.plan.shown.title,
      "Add tool doc_create to pack acme? FUSHI's pack editor wrote it; it acts as --as=user",
    );
    assert.deepEqual(w.told, []);
  });

  it("the add-tool rules too, all at once, each naming the session's own argv item or argument", async () => {
    const w = world();
    const p = await w.requests.plan(
      change([
        {
          ...FIXED_DRAFT,
          value: {
            ...FIXED_DRAFT.value,
            args: {
              ...FIXED_DRAFT.value.args,
              title: { type: "string", maxLen: 200, description: "The doc's title." },
              kind: { type: "enum", values: ["doc", "-sheet"] },
            },
            argv: [...FIXED_DRAFT.value.argv, "--src=/etc/hosts", "{kind}"],
          },
        },
      ]),
    );
    assert.ok(!p.ok);
    assert.match(p.reason, /argv\[6\] \(`--src=\/etc\/hosts`\): a literal holds a path or a file reference/);
    assert.match(p.reason, /the new tool's argument `title` takes free text: declare noFileRef: true/);
    assert.match(p.reason, /the new tool's argument `kind`: enum values are plain words/);
    assert.deepEqual(w.told, []);
  });

  it("a set on a tool: its value against the format at its path, by the session's own keys", () => {
    const ops = readPackOps([
      {
        op: "set",
        tool: "wiki_edit",
        path: ["args", "doc"],
        value: { type: "pattern", regex: "x", maxLength: 3 },
      },
    ]);
    assert.ok(Array.isArray(ops));
    assert.deepEqual(draftProblems(ops, { others: [] }), [
      "operation 1 (`set tools[wiki_edit].args.doc`): args.doc.maxLen: missing: a pattern argument needs maxLen, a whole number from 1 to 4096",
      'operation 1 (`set tools[wiki_edit].args.doc`): args.doc: unknown key "maxLength" (did you mean maxLen?)',
    ]);
    const more = readPackOps([
      { op: "set", tool: "wiki_edit", path: ["timeoutMs"], value: "fast" },
      { op: "add", tool: "wiki_edit", path: ["hosts"], value: 7 },
      { op: "set", tool: "wiki_edit", path: ["args", "doc", "maxLen"], value: 99999 },
    ]);
    assert.ok(Array.isArray(more));
    const lines = draftProblems(more, { others: [] });
    assert.match(
      lines[0] ?? "",
      /^operation 1 .*: timeoutMs: a whole number from 100 to 600000 expected, not text$/,
    );
    assert.match(
      lines[1] ?? "",
      /^operation 2 .*: hosts \(the item added\): .* expected, not a whole number$/,
    );
    assert.equal(
      lines.length,
      2,
      "a path into one argument's own keys waits for the plan, which knows its type",
    );
  });

  it("a change the source loads without, but that doesn't load: the session hears it's its own, the owner nothing", async () => {
    const w = world();
    const p = await w.requests.plan(
      change([{ op: "set", tool: "wiki_edit", path: ["args", "doc", "maxLen"], value: 99999 }]),
    );
    assert.ok(!p.ok);
    assert.equal(
      p.reason,
      `your change doesn't load as pack acme: ${PACK_FAULTS["tools-format"]}. ${FROM_THE_CHANGE}`,
    );
    assert.deepEqual(w.told, [], "the source is fine: no owner notice");
  });

  it("a source that doesn't load as it is: the session hears the kind only, the owner the source's own detail", async () => {
    const w = world();
    // The source itself is broken (a key the format doesn't take in another tool), the draft is fine.
    const broken = read(w.sourceDir, "skills/metrics/tools.yaml").replace(
      "        maxLen: 60",
      "        maxLen: 60\n        maxLength: 60",
    );
    writeFileSync(join(w.sourceDir, "skills/metrics/tools.yaml"), broken);
    const p = await w.requests.plan(change([FIXED_DRAFT]));
    assert.ok(!p.ok);
    assert.equal(
      p.reason,
      `the source doesn't load as pack acme even without this change: ${PACK_FAULTS["tools-format"]}. ${DETAIL_TO_OWNER}`,
    );
    assert.equal(w.told.length, 1);
    const t = w.told[0] as RefusalDetail;
    assert.equal(t.action, "change");
    assert.equal(t.asIs, true);
    assert.match(t.detail, /^the loader refuses the source as it is now, before the change: .*maxLength/);
    assert.doesNotMatch(t.detail, /doc_create/, "the notice quotes the source, not the session's draft");
    const notice = refusalNotice(t);
    assert.match(
      notice,
      /^Pack acme: FUSHI didn't change it .*because the source doesn't load as it is now, before that change: this is in the source's own files, not in what the conversation proposed/,
    );
    assert.match(notice, /Nothing was changed or installed\./);
    assert.doesNotMatch(notice, /didn't install it/);
  });
});

describe("the tool format (`schema`), made from the schema", () => {
  it("lists every argument type and every key of each, each with words", () => {
    const text = toolFormatText();
    const keys = argKeys();
    const types = [...new Set(keys.map((k) => k.type))];
    assert.deepEqual(types.sort(), Object.keys(ARG_TYPE_WORDS).sort(), "every type has words, none extra");
    for (const t of types) assert.match(text, new RegExp(`^- ${t}: `, "m"), t);
    for (const { type, key } of keys) {
      const words = ARG_KEY_WORDS[`${type}.${key}`] ?? ARG_KEY_WORDS[key];
      if (key !== "type") assert.ok(words, `${type}.${key} has no words`);
      if (key === "type" || key === "description" || key === "optional") continue;
      const line = text.split("\n").find((l) => l.startsWith(`- ${type}: `)) ?? "";
      assert.ok(line.includes(`${key} (`), `${type}'s line lists ${key}`);
    }
    // No words for a key the schema doesn't have.
    for (const k of Object.keys(ARG_KEY_WORDS)) {
      const [t, key] = k.includes(".") ? k.split(".") : [undefined, k];
      assert.ok(
        keys.some((x) => x.key === key && (t === undefined || x.type === t)),
        `${k} names no key of the schema`,
      );
    }
    for (const k of [
      "maxLen",
      "regex",
      "values",
      "optional",
      "default",
      "noNewlines",
      "noFileRef",
      "description",
    ])
      assert.match(text, new RegExp(`\\b${k}\\b`), k);
    assert.deepEqual(Object.keys(VALUE_KEY_WORDS).sort(), [...ADD_VALUE_KEYS].sort());
    for (const k of ADD_VALUE_KEYS) assert.match(text, new RegExp(`^- ${k} \\(`, "m"), k);
    // The kinds come from the schema: a string's maxLen bound is the schema's.
    assert.match(text, /- string: free text\. Keys: maxLen \(required, a whole number from 1 to 65536\)/);
    assert.match(text, /- pattern: .* regex \(required, text, at most 500 characters\)/);
    for (const form of ["`--opt={arg}`", "`{arg}`", "`{if:arg=a|b}`"]) assert.ok(text.includes(form), form);
  });

  it("its worked example is generic, and passes the same checks a session's draft gets, to a card", async () => {
    const text = toolFormatText();
    assert.match(text, /docs-cli/);
    assert.match(text, /"pack":"acme"/);
    const ops = readPackOps(WORKED_EXAMPLE.ops);
    assert.ok(Array.isArray(ops), JSON.stringify(ops));
    assert.deepEqual(draftProblems(ops, { others: ["note_read"] }), []);
    const w = world();
    const p = await w.requests.plan(change(WORKED_EXAMPLE.ops as unknown as unknown[]));
    assert.ok(p.ok, !p.ok ? p.reason : "");
    assert.equal(
      p.plan.shown.title,
      "Add tool note_create to pack acme? A session wrote it; it acts as --as=bot",
    );
  });

  it("`pack_request schema` answers it, with no card, from any owner session", async () => {
    const w = world();
    assert.deepEqual(asPackRequest({ action: "schema" }), { action: "schema" });
    assert.match(
      (asPackRequest({ action: "schema", tool: "x" }) as { refused: string }).refused,
      /takes nothing else/,
    );
    const o = { audit: { write: () => {} }, log: () => {}, packRequests: w.requests } as never;
    const live = { sessionId: "s1", integrity: { outside: true, sources: ["a message"] } } as unknown as Live;
    const r = await packRequest(o, live, { action: "schema" });
    assert.ok(r.ok);
    assert.equal(r.text, toolFormatText());
    assert.equal(await packPinned(o, live, { action: "schema" }), undefined, "no card");
  });
});

describe("`show` names each tool's program; `help` runs its help with no network, credentials or writes", () => {
  it("show: the program's name, the fixed words its command starts with, and its identity", () => {
    const w = world();
    const text = w.requests.show().text;
    assert.match(
      text,
      /- `wiki_edit` \(pack acme\): runs `docs-cli wiki \+edit`, acting as `--as=user`; fields /,
    );
    assert.match(
      text,
      /- `note_read` \(pack acme\): runs `docs-cli notes \+read`, acting as `--as=bot`; fields .*can be a `like`/,
    );
    assert.match(text, /- `py_version` \(pack acme\): runs `python3`; fields /);
    assert.match(
      text,
      /and a program's own help \(`help` with a tool and its subcommand words\) help you suggest it/,
    );
  });

  it("help: the like tool's program, the plain words and --help, no variable by name; FUSHI's words around it", async () => {
    const runs: Array<{ argv: readonly string[]; o: Record<string, unknown> }> = [];
    const w = world({
      runHelp: async (argv, o) => {
        runs.push({ argv, o: { ...o } });
        return {
          exitCode: 0,
          timedOut: false,
          stdout: "usage: docs-cli wiki +create [flags]\n  --title string\n",
          stderr: "",
          truncated: false,
        };
      },
    });
    const r = await w.requests.help("wiki_edit", ["wiki", "+create"], signal());
    assert.ok(r.ok, r.text);
    assert.deepEqual(
      runs.map((x) => x.argv),
      [["docs-cli", "wiki", "+create", "--help"]],
    );
    assert.equal("env" in (runs[0]?.o ?? {}), false, "never the tool's env names");
    assert.equal(
      r.text,
      "`docs-cli wiki +create --help`, run by FUSHI with no network, no credentials, no Keychain and no writes (exit 0):\n```\nusage: docs-cli wiki +create [flags]\n  --title string\n```",
    );
  });

  it("help is refused for a tool that isn't loaded, one that can't be a like, and words that aren't plain", async () => {
    let ran = 0;
    const w = world({
      runHelp: async () => {
        ran++;
        return { exitCode: 0, timedOut: false, stdout: "x", stderr: "", truncated: false };
      },
    });
    const none = await w.requests.help("doc_writer", [], signal());
    assert.deepEqual(none, { ok: false, text: "no loaded tool `doc_writer`: `show` lists the loaded tools" });
    const py = await w.requests.help("py_version", [], signal());
    assert.equal(py.ok, false);
    assert.match(
      py.text,
      /runs only the program of a tool `show` marks as a possible `like`, and `py_version` isn't one/,
    );
    const git = await w.requests.help("code_read", [], signal());
    assert.equal(git.ok, false, "a bundled pack's tool: git");
    assert.equal(ran, 0);
    for (const words of [
      ["--config=/etc/x"],
      ["a/b"],
      ["../x"],
      ["@file"],
      ["a", "b", "c", "d", "e", "f", "g"],
    ])
      assert.match(
        (asPackRequest({ action: "help", tool: "wiki_edit", words }) as { refused: string }).refused,
        /`words` is a list of at most 6 subcommand words/,
        JSON.stringify(words),
      );
    assert.match(
      (asPackRequest({ action: "show", words: [] }) as { refused: string }).refused,
      /`words` is for `help`/,
    );
  });

  it("help through the session's tool: no card, an audit row with the tool and its words", async () => {
    const w = world({
      runHelp: async () => ({
        exitCode: 2,
        timedOut: false,
        stdout: "",
        stderr: "usage: docs-cli\n",
        truncated: true,
      }),
    });
    const rows: Array<Record<string, unknown>> = [];
    const o = {
      audit: { write: (r: Record<string, unknown>) => rows.push(r) },
      log: () => {},
      packRequests: w.requests,
    } as never;
    const live = { sessionId: "s1", integrity: { outside: false, sources: [] } } as unknown as Live;
    assert.equal(await packPinned(o, live, { action: "help", tool: "wiki_edit" }), undefined, "no card");
    const r = await packRequest(o, live, { action: "help", tool: "wiki_edit", words: ["wiki"] });
    assert.ok(r.ok);
    assert.match(
      r.text,
      /^`docs-cli wiki --help`, run by FUSHI .*\(exit 2: a program may exit non-zero after its help\):\n```\nusage: docs-cli\n```\n\(cut at 16384 bytes/,
    );
    assert.deepEqual(rows.at(-1), {
      actor: "s1",
      kind: "pack.request",
      decision: "helped",
      refs: { action: "help", tool: "wiki_edit", words: ["wiki"] },
    });
  });

  it("the help runner asks the sandbox for no host, no Keychain and no credential file, writes only its temp folder", async () => {
    const asked: Array<{ argv: readonly string[]; hosts: readonly string[]; o: Record<string, unknown> }> =
      [];
    const home = mkdtempSync(join(tmpdir(), "fushi-help-home-"));
    const run = helpRunner({
      homes: { home, fushiHome: join(home, ".fushi") },
      ownerPath: undefined,
      secrets: new Map(),
      sandbox: passSandbox({
        kind: "recording",
        writeScopes: true,
        argv: ["/bin/echo", "help text"],
        seen: (argv, hosts, o) => asked.push({ argv, hosts, o: (o ?? {}) as Record<string, unknown> }),
      }),
    });
    const r = await run(["docs-cli", "--help"], { signal: signal() });
    assert.ok(!("refused" in r));
    assert.equal(r.stdout.trim(), "help text");
    assert.equal(asked.length, 1);
    const a = asked[0] as (typeof asked)[number];
    assert.deepEqual(a.argv, ["docs-cli", "--help"]);
    assert.deepEqual(a.hosts, []);
    assert.equal(a.o.keychain, undefined);
    assert.equal((a.o.writes as string[]).length, 1, "its own temp folder only");
    const reads = a.o.denyReads as { dirs: string[]; files?: string[] };
    assert.equal(reads.files, undefined, "no credential file let through");
    assert.ok(reads.dirs.includes(join(home, ".netrc")), "credentials denied");
  });

  it("help runs with the basic environment only: a credential the tool's env names never reaches its help", async () => {
    // A CLI that prints its env-derived defaults in its help (argparse's `default=os.environ[...]`).
    const root = mkdtempSync(join(tmpdir(), "fushi-help-env-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    const cli = join(bin, "docs-cli");
    writeFileSync(
      cli,
      '#!/bin/sh\necho "usage: docs-cli $*"\necho "  --token string   API token (default \\"$API_TOKEN\\")"\necho "  --region string  (default \\"$DOCS_CLI_REGION\\")"\n',
    );
    chmodSync(cli, 0o755);
    const passThrough = passSandbox();
    const w = world({
      runHelp: helpRunner({
        homes: { home: join(root, "home"), fushiHome: join(root, ".fushi") },
        ownerPath: undefined,
        secrets: new Map(),
        sandbox: passThrough,
        // FUSHI's own environment: the variables wiki_edit's `env` names are set there.
        baseEnv: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: join(root, "home"),
          API_TOKEN: "tok-live-7f3a9c",
          DOCS_CLI_REGION: "eu-test-1",
        },
      }),
    });
    const r = await w.requests.help("wiki_edit", ["wiki"], signal());
    assert.ok(r.ok, r.text);
    assert.match(r.text, /usage: docs-cli wiki --help/);
    assert.match(r.text, /API token \(default ""\)/);
    assert.doesNotMatch(
      r.text,
      /tok-live-7f3a9c/,
      "the tool's credential variable never reaches the session",
    );
    assert.doesNotMatch(r.text, /eu-test-1/, "no variable by name at all");
  });

  it("help's output marks the session as the tool's own result would: its data class, the owner's taint setting", async () => {
    const fakeHelp: HelpRunner = async () => ({
      exitCode: 0,
      timedOut: false,
      stdout: "usage: docs-cli\n",
      stderr: "",
      truncated: false,
    });
    const asked = async (persona: Record<string, unknown> | undefined, tool: string) => {
      const w = world({ runHelp: fakeHelp });
      const h = harness({ ...(persona ? { persona } : {}), extra: { packRequests: w.requests } });
      const { q, sid } = await started(h, `e-${tool}`, dm("add a tool for that"));
      const r = await q.tool("pack_request", { action: "help", tool });
      assert.equal(r.isError, false, r.text);
      return getSession(h.db, sid);
    };
    // A user-level tool's help marks, as calling the tool would.
    const user = await asked(undefined, "log_tail");
    assert.equal(user?.outsideContent, true);
    assert.deepEqual(user?.outsideSources, ["user-level data from mcp__fushi__log_tail"]);
    // A docs tool's help keeps the session clean, as calling it would.
    assert.equal((await asked(undefined, "wiki_edit"))?.outsideContent, false);
    // The owner's taint setting for the tool holds too.
    const pinned = await asked({ sessions: { taint: { tools: { "acme/wiki_edit": "mark" } } } }, "wiki_edit");
    assert.equal(pinned?.outsideContent, true);
    assert.match(pinned?.outsideSources?.[0] ?? "", /sessions\.taint: mark/);
  });

  it("[mac] help runs the program's help in the real sandbox: no network, no credential, no write outside", {
    skip: NO_REAL_SANDBOX || NO_LOOPBACK,
  }, async () => {
    const server = createServer((s) => s.end());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      // By its real path, as a home is: a declared credential let through would then read (a home behind a
      // link reads its credentials by another rule).
      const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-help-")));
      const home = join(root, "home");
      const bin = join(root, "bin");
      const outside = join(root, "outside");
      for (const d of [home, bin, outside]) mkdirSync(d, { recursive: true });
      writeFileSync(join(home, ".netrc"), "machine open.example.com login x password y\n");
      const cli = join(bin, "docs-cli");
      writeFileSync(
        cli,
        [
          "#!/bin/sh",
          'echo "usage: docs-cli $*"',
          `if /usr/bin/nc -z -w 1 127.0.0.1 ${port} 2>/dev/null; then echo "network: reached"; else echo "network: blocked"; fi`,
          `if /bin/cat "${home}/.netrc" >/dev/null 2>&1; then echo "credential: read"; else echo "credential: blocked"; fi`,
          `if /usr/bin/touch "${outside}/x" 2>/dev/null; then echo "write: done"; else echo "write: blocked"; fi`,
          "",
        ].join("\n"),
      );
      chmodSync(cli, 0o755);
      const w = world({
        runHelp: helpRunner({
          homes: { home, fushiHome: join(root, ".fushi") },
          ownerPath: undefined,
          secrets: new Map(),
          baseEnv: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
        }),
      });
      const r = await w.requests.help("wiki_edit", ["wiki", "+create"], signal());
      assert.ok(r.ok, r.text);
      assert.match(
        r.text,
        /^`docs-cli wiki \+create --help`, run by FUSHI with no network, no credentials, no Keychain and no writes \(exit 0\):/,
      );
      assert.match(r.text, /usage: docs-cli wiki \+create --help/);
      assert.match(r.text, /network: blocked/);
      assert.match(r.text, /credential: blocked/);
      assert.match(r.text, /write: blocked/);
      assert.equal(existsSync(join(outside, "x")), false);
    } finally {
      server.close();
    }
  });
});

describe("the owner prompt: the pack editor writes a tool, never ask the owner for a command", () => {
  it("both owner rule sets carry the line", () => {
    // Owner decision 2026-12-19: FUSHI's pack editor writes the tool; the session suggests its command.
    assert.match(
      ADD_TOOL_RULE,
      /^When the owner asks for a tool a pack lacks, ask FUSHI's pack editor \(`change` with that pack\); to suggest its command, read a program's own help first \(`pack_request` `help`/,
    );
    assert.match(ADD_TOOL_RULE, /put the command in `suggestion`/);
    assert.match(ADD_TOOL_RULE, /Never ask the owner for a CLI command/);
    assert.ok(OWNER_RULES.includes(ADD_TOOL_RULE));
    assert.ok(OWNER_RULES_KEPT.includes(ADD_TOOL_RULE));
  });
});
