// FUSHI's own config, through FUSHI (owner decision 2026-12-03): an owner DM session's `config_request`
// shows config.yaml or repos.yaml with what a change may touch; a change is refused before any card unless
// it is on the owner's own message in the DM, from a clean session, touching only the allowlist, loading as
// fushid would load it, and changing something. A change is held on a card fushid wrote (what it widens,
// the change by key path), with the input it pinned (the operations and the file's hashes before and after),
// stored with the approval; the tap applies exactly that, once: a backup beside the file, a record of the
// change, the file written if nothing wrote it meanwhile, and a restart to load it on trial. The trial holds
// after a minute connected, else the backup goes back. Against temp files and the session manager on the
// fake Agent SDK.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { z } from "zod";
import type { OutboundMessage } from "../src/core/adapter/contract.ts";
import { ApprovalDesk, CHANGE_FROM_OUTSIDE } from "../src/core/approvals/desk.ts";
import {
  asConfigRequest,
  CONFIG_CHANGEABLE,
  type ConfigRequestInput,
  ConfigRequests,
  configRequestKey,
  MAX_OPS,
  REPOS_CHANGEABLE,
  setupCommandProblem,
} from "../src/core/config/requests.ts";
import { PersonaConfig, RepoRegistry } from "../src/core/config/schema.ts";
import {
  type ConfigChangeRecord,
  ConfigTrial,
  changeOnTrial,
  changeRecordFile,
  countStart,
  readChangeRecord,
  rollbackAtStart,
  sha256,
} from "../src/core/config/trial.ts";
import { socketListening } from "../src/core/protocol/socket.ts";
import { getSession, type SessionRow } from "../src/core/registry/index.ts";
import { configRefusal } from "../src/core/sessions/manager-config.ts";
import type { Live } from "../src/core/sessions/manager-types.ts";
import { JOB_RUN_EXCLUDED } from "../src/core/sessions/profiles.ts";
import { success, until } from "./support/fake-sdk.ts";
import {
  ALICE,
  DM,
  dm,
  grp,
  type Harness,
  harness,
  OWNER,
  restarted,
  started,
} from "./support/sessions-world.ts";

const TOOL = "mcp__fushi__config_request";

const CONFIG = `schemaVersion: 1
# The packs I use.
packs: [git, knowledge]
sessions:
  # Hosts that take my login.
  hostKinds:
    credentialed: [cred.example.com]
  maxRunningTurns: 6
voice:
  on: true
`;

const REPOS = `# My repos.
repos:
  - id: app
    # The service.
    remote: git@code.example.com:team/app.git
    defaultBranch: main
    allow: read
`;

function world(
  o: { config?: string | null; repos?: string | null; blocked?: () => string | undefined } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "fushi-cr-"));
  const personaDir = join(home, "personas", "fushi");
  mkdirSync(personaDir, { recursive: true });
  const configFile = join(personaDir, "config.yaml");
  const reposFile = join(home, "repos.yaml");
  if (o.config !== null) writeFileSync(configFile, o.config ?? CONFIG, { mode: 0o600 });
  if (o.repos !== null) writeFileSync(reposFile, o.repos ?? REPOS, { mode: 0o600 });
  const restarts: ConfigChangeRecord[] = [];
  let clock = new Date("2026-12-03T10:00:00.000Z");
  const requests = new ConfigRequests({
    files: { config: configFile, repos: reposFile },
    paths: {
      persona: "fushi",
      personaDir,
      home,
      reposDir: join(home, "repos"),
      worktreesDir: join(home, "worktrees"),
    },
    ...(o.blocked ? { blocked: o.blocked } : {}),
    reposNotes: () => ["app: its clone isn't ready yet."],
    restart: (r) => restarts.push(r),
    now: () => clock,
  });
  return {
    home,
    personaDir,
    configFile,
    reposFile,
    requests,
    restarts,
    tick: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
  };
}

const change = (file: "config" | "repos", ops: ConfigRequestInput["ops"]): ConfigRequestInput => ({
  action: "change",
  file,
  ...(ops ? { ops } : {}),
});

describe("config requests: reading a request", () => {
  it("refuses an unknown action or file, show with ops, no ops, too many, a bad path, a value of the wrong shape", () => {
    const refused = (input: Record<string, unknown>) => {
      const r = asConfigRequest(input);
      assert.ok("refused" in r, JSON.stringify(input));
      return r.refused;
    };
    assert.match(refused({ action: "wipe", file: "config" }), /show or change/);
    assert.match(refused({ action: "show", file: "acl" }), /config or repos/);
    assert.match(refused({ action: "show", file: "config", ops: [] }), /only `file`/);
    assert.match(refused({ action: "change", file: "config" }), /needs `ops`/);
    const op = { op: "set", path: ["voice", "on"], value: false };
    assert.match(
      refused({ action: "change", file: "config", ops: Array(MAX_OPS + 1).fill(op) }),
      /at most 10/,
    );
    for (const path of [[], ["packs", "0"], ["__proto__"], ["a", "b", "c", "d", "e", "f", "g"], ["a b"]])
      assert.match(
        refused({ action: "change", file: "config", ops: [{ op: "set", path, value: 1 }] }),
        /path/,
      );
    assert.match(
      refused({ action: "change", file: "config", ops: [{ op: "unset", path: ["voice"], value: 1 }] }),
      /takes no value/,
    );
    assert.match(
      refused({ action: "change", file: "config", ops: [{ op: "set", path: ["voice", "on"] }] }),
      /needs a value/,
    );
    assert.match(
      refused({ action: "change", file: "config", ops: [{ op: "add", path: ["packs"], value: "a\nb" }] }),
      /line break/,
    );
    assert.match(
      refused({ action: "change", file: "config", ops: [{ op: "add", path: ["packs"], value: "‮b" }] }),
      /control character/,
    );
    assert.match(
      refused({
        action: "change",
        file: "config",
        ops: [{ op: "set", path: ["x"], value: "y".repeat(5000) }],
      }),
      /over 4000/,
    );
    assert.match(
      refused({
        action: "change",
        file: "config",
        ops: [{ op: "set", path: ["x"], value: JSON.parse('{"__proto__": 1}') }],
      }),
      /isn't a key/,
    );
    assert.match(
      refused({ action: "change", file: "config", ops: [{ op: "set", path: ["x"], extra: 1, value: 1 }] }),
      /only `op`, `path` and `value`/,
    );
    // One request, one key, however its fields were ordered.
    assert.equal(
      configRequestKey({
        file: "config",
        action: "change",
        ops: [{ value: false, path: ["voice", "on"], op: "set" }],
      }),
      configRequestKey({
        action: "change",
        file: "config",
        ops: [{ op: "set", path: ["voice", "on"], value: false }],
      }),
    );
  });

  it("every place on the allowlist is a key of the file's schema", () => {
    type Node = {
      properties?: Record<string, Node>;
      additionalProperties?: Node | boolean;
      items?: Node;
      anyOf?: Node[];
      oneOf?: Node[];
    };
    const walk = (root: Node, path: readonly string[]): boolean => {
      let n: Node | undefined = root;
      for (const seg of path) {
        const objs: Node[] = n ? [n, ...(n.anyOf ?? []), ...(n.oneOf ?? [])] : [];
        let next: Node | undefined;
        for (const o of objs) {
          if (seg === "*" && typeof o.additionalProperties === "object") next = o.additionalProperties;
          else if (seg === "*" && o.items) next = o.items;
          else if (o.properties?.[seg]) next = o.properties[seg];
          if (next) break;
        }
        if (!next) return false;
        // The repo list's items: the next segment is a repo's ID.
        n = next.items && seg !== "*" && seg === "repos" ? { additionalProperties: next.items } : next;
      }
      return true;
    };
    const schema = (s: z.ZodType) =>
      z.toJSONSchema(s, { io: "input", target: "draft-2020-12", unrepresentable: "any" }) as unknown as Node;
    for (const c of CONFIG_CHANGEABLE) assert.ok(walk(schema(PersonaConfig), c.path), c.path.join("."));
    for (const c of REPOS_CHANGEABLE) assert.ok(walk(schema(RepoRegistry), c.path), c.path.join("."));
  });
});

describe("config requests: the plan, before any card", () => {
  it("refuses the protected core: every place off the allowlist", () => {
    const w = world();
    for (const path of [
      ["schemaVersion"],
      ["adapter"],
      ["sessions", "taint", "tools"],
      // Owner decision 2026-12-13: what a marked DM keeps is the owner's own edit.
      ["sessions", "ownerDm"],
      ["sessions", "ownerDm", "whenMarked"],
      ["sessions", "ownerDm", "credentialsWhenMarked"],
      ["sessions", "trustedFolders"],
      ["sessions", "env", "pass"],
      ["sessions", "companyHosts"],
      ["process", "env", "include"],
      ["process", "path"],
      ["process", "shell"],
      ["upgrade", "github"],
      ["research", "internalNetwork"],
      ["research", "companyDomains"],
      ["replies", "identifierPatterns"],
      ["replies", "overlapLines"],
      ["replies", "maxRewrites"],
    ]) {
      const p = w.requests.plan(change("config", [{ op: "set", path, value: 1 }]));
      assert.ok(!p.ok, path.join("."));
      assert.match(p.reason, /not something FUSHI changes: .* is the owner's own edit/, path.join("."));
    }
    for (const path of [
      ["repos", "app", "readsHome"],
      ["repos", "app", "remoteInode"],
      ["repos", "app", "id"],
      ["repos", "app", "worktreeDir"],
      ["repos", "app", "readOwnerMemory"],
    ]) {
      const p = w.requests.plan(change("repos", [{ op: "set", path, value: true }]));
      assert.ok(!p.ok, path.join("."));
      assert.match(p.reason, /not something FUSHI changes/, path.join("."));
    }
    // A new entry can't carry a protected key either.
    const entry = w.requests.plan(
      change("repos", [
        {
          op: "set",
          path: ["repos", "web"],
          value: {
            remote: "git@code.example.com:team/web.git",
            defaultBranch: "main",
            allow: "read",
            readsHome: true,
          },
        },
      ]),
    );
    assert.ok(!entry.ok);
    assert.match(entry.reason, /not something FUSHI sets: repos\[web\]\.readsHome/);
    // Dependency install scripts stay the owner's switch.
    const scripts = w.requests.plan(
      change("repos", [
        {
          op: "set",
          path: ["repos", "app", "setup"],
          value: [
            {
              name: "deps",
              kind: "install",
              command: ["npm", "ci"],
              hosts: ["registry.example.com"],
              scripts: "on",
            },
          ],
        },
      ]),
    );
    assert.ok(!scripts.ok);
    assert.match(
      scripts.reason,
      /setup step deps: a step with dependency install scripts on .* the owner's own/,
    );
    // A step the owner already runs with scripts on is theirs whole: its command can't change, but other
    // fields of the repo can, and the step can go.
    const owned = world({
      repos: `${REPOS}    setup:\n      - name: deps\n        kind: install\n        command: [npm, ci]\n        hosts: [registry.example.com]\n        scripts: "on"\n`,
    });
    const swapped = owned.requests.plan(
      change("repos", [
        {
          op: "set",
          path: ["repos", "app", "setup"],
          value: [
            {
              name: "deps",
              kind: "install",
              command: ["sh", "-c", "x"],
              hosts: ["registry.example.com"],
              scripts: "on",
            },
          ],
        },
      ]),
    );
    assert.ok(!swapped.ok);
    assert.match(swapped.reason, /setup step deps: a step with dependency install scripts on/);
    assert.ok(
      owned.requests.plan(change("repos", [{ op: "set", path: ["repos", "app", "name"], value: "App" }])).ok,
    );
    assert.ok(owned.requests.plan(change("repos", [{ op: "unset", path: ["repos", "app", "setup"] }])).ok);
  });

  it("refuses what wouldn't load, the wrong operation for a place, a missing repo, nothing to change", () => {
    const w = world();
    const reason = (file: "config" | "repos", ops: ConfigRequestInput["ops"]) => {
      const p = w.requests.plan(change(file, ops));
      assert.ok(!p.ok);
      return p.reason;
    };
    assert.match(
      reason("config", [{ op: "set", path: ["sessions", "maxRunningTurns"], value: 0 }]),
      /wouldn't load: sessions\.maxRunningTurns/,
    );
    assert.match(
      reason("config", [{ op: "add", path: ["voice", "on"], value: 1 }]),
      /`add` and `drop` are for a list/,
    );
    assert.match(reason("config", [{ op: "set", path: ["voice", "on"], value: true }]), /nothing to change/);
    assert.match(reason("config", [{ op: "drop", path: ["packs"], value: "nope" }]), /nothing to change/);
    assert.match(
      reason("repos", [{ op: "set", path: ["repos", "web", "allow"], value: "code" }]),
      /there's no repo web/,
    );
    assert.match(
      reason("repos", [
        { op: "set", path: ["repos", "app"], value: { defaultBranch: "main", allow: "read" } },
      ]),
      /exists already: change its fields one by one/,
    );
    assert.match(
      reason("repos", [{ op: "add", path: ["repos", "app", "readable"], value: "relative/path" }]),
      /repos\.yaml wouldn't load: repo app readable must be absolute/,
    );
    assert.match(
      reason("repos", [
        { op: "set", path: ["repos", "app", "remote"], value: "https://u:p@code.example.com/x.git" },
      ]),
      /wouldn't load: repos\.0\.remote: a remote never carries a password/,
    );
    // A file that's invalid now is the owner's to fix.
    const bad = world({ config: "voice: {on: maybe}\n" });
    const p = bad.requests.plan(change("config", [{ op: "set", path: ["voice", "stickers"], value: false }]));
    assert.ok(!p.ok);
    assert.match(p.reason, /invalid now: the owner fixes it first/);
    // Blocked (an upgrade on trial): no plan.
    const blocked = world({ blocked: () => "an upgrade is on trial" });
    const b = blocked.requests.plan(change("config", [{ op: "set", path: ["voice", "on"], value: false }]));
    assert.ok(!b.ok);
    assert.equal(b.reason, "an upgrade is on trial");
  });

  it("the card: what the change widens, the change by key path, the pinned hashes; comments kept", () => {
    const w = world();
    const c = w.requests.plan(
      change("config", [
        { op: "add", path: ["sessions", "internalHosts"], value: "svc.example.com" },
        { op: "add", path: ["sessions", "hostKinds", "private"], value: "*.example.com" },
        { op: "drop", path: ["sessions", "hostKinds", "credentialed"], value: "cred.example.com" },
        { op: "set", path: ["sessions", "maxRunningTurns"], value: 8 },
      ]),
    );
    assert.ok(c.ok, !c.ok ? c.reason : "");
    const card = c.plan.shown;
    assert.equal(card.kind, "config_request");
    assert.equal(card.title, "Change config.yaml? It widens what FUSHI can do");
    assert.equal(card.run, "Apply");
    assert.match(card.detail, /⚠ Owner and coding sessions may reach `svc\.example\.com`/);
    assert.match(card.detail, /⚠ `\*\.example\.com` counts as private/);
    assert.match(
      card.detail,
      /⚠ `cred\.example\.com` is no longer denied in every sandbox as a host that takes your login/,
    );
    // The change, in a code block (its values can't read as markup); the summary names key paths only.
    assert.match(card.detail, /\*\*The change:\*\*\n```\n[\s\S]*\n```$/);
    assert.match(card.detail, /^\+ sessions\.internalHosts: \["svc\.example\.com"\]$/m);
    assert.match(card.detail, /^- sessions\.hostKinds\.credentialed: "cred\.example\.com"$/m);
    assert.match(card.detail, /^~ sessions\.maxRunningTurns: 6 → 8$/m);
    assert.equal(
      card.summary,
      "config.yaml: add to sessions.internalHosts; add to sessions.hostKinds.private; drop from sessions.hostKinds.credentialed; set sessions.maxRunningTurns",
    );
    assert.equal(c.plan.input.pinned.base, sha256(CONFIG));
    assert.match(c.plan.reasons[1] ?? "", /restarts about 15 s after your tap.*on trial/);
    // A change that widens nothing says so in its title.
    const plain = w.requests.plan(change("config", [{ op: "set", path: ["voice", "on"], value: false }]));
    assert.ok(plain.ok);
    assert.equal(plain.plan.shown.title, "Change config.yaml?");
    assert.doesNotMatch(plain.plan.shown.detail, /Widens/);

    const r = w.requests.plan(
      change("repos", [
        { op: "set", path: ["repos", "app", "allow"], value: "code" },
        { op: "add", path: ["repos", "app", "readable"], value: "~/go/pkg/mod" },
        {
          op: "set",
          path: ["repos", "app", "setup"],
          value: [
            {
              name: "deps",
              kind: "install",
              command: ["go", "mod", "download"],
              hosts: ["proxy.example.com"],
            },
          ],
        },
        {
          op: "set",
          path: ["repos", "app", "commitAs"],
          value: { name: "Owner", email: "owner@example.com" },
        },
      ]),
    );
    assert.ok(r.ok, !r.ok ? r.reason : "");
    const d = r.plan.shown.detail;
    assert.match(
      d,
      /⚠ Gives FUSHI's coding sessions write access to `app`: .* `fushi\/` branches to `git@code\.example\.com:team\/app\.git`/,
    );
    assert.match(d, /⚠ `app`'s coding sessions may read `~\/go\/pkg\/mod`/);
    assert.match(
      d,
      /⚠ Runs `\["go","mod","download"\]` before each `app` coding session, outside its sandbox \(install: through the host proxy to `proxy\.example\.com`\)/,
    );
    assert.match(d, /⚠ `app`'s commits carry `owner@example\.com`/);
    assert.match(d, /^~ repos\[app\]\.allow: "read" → "code"$/m);
    // A new list of maps goes item by item, key by key: nothing is cut.
    assert.match(d, /^\+ repos\[app\]\.setup\.deps\.command: \["go","mod","download"\]$/m);
    assert.match(d, /^\+ repos\[app\]\.setup\.deps\.hosts: \["proxy\.example\.com"\]$/m);
    assert.ok(r.plan.reasons.includes("app: its clone isn't ready yet."), "the loader's notes");
    // A new repo, read only and owner-only: registered, nothing more.
    const n = w.requests.plan(
      change("repos", [
        {
          op: "set",
          path: ["repos", "web"],
          value: {
            remote: "git@code.example.com:team/web.git",
            defaultBranch: "main",
            allow: "read",
            groupRead: false,
          },
        },
      ]),
    );
    assert.ok(n.ok, !n.ok ? n.reason : "");
    assert.match(n.plan.shown.detail, /⚠ Registers repo `web` \(read only\)/);
    assert.doesNotMatch(n.plan.shown.detail, /Group sessions may read/);
  });
});

describe("config requests: the review's cases (2026-12-03)", () => {
  const plan = (w: ReturnType<typeof world>, file: "config" | "repos", ops: ConfigRequestInput["ops"]) =>
    w.requests.plan(change(file, ops));
  const refusedFor = (
    w: ReturnType<typeof world>,
    file: "config" | "repos",
    ops: ConfigRequestInput["ops"],
  ) => {
    const p = plan(w, file, ops);
    assert.ok(!p.ok, "expected a refusal");
    return p.reason;
  };

  it("a card is shown whole or refused: many repos with many hosts are too long", () => {
    const w = world({ repos: "repos: []\n" });
    const hosts = Array.from({ length: 6 }, (_, i) => `h${i}-mirror-cache.corp-builds.example.com`);
    const ops: ConfigRequestInput["ops"] = Array.from({ length: 9 }, (_, i) => ({
      op: "set" as const,
      path: ["repos", `svc${i}`],
      value: { remote: `git@code.example.com:t/svc${i}.git`, defaultBranch: "main", allow: "read", hosts },
    }));
    ops.push({
      op: "set",
      path: ["repos", "zz"],
      value: {
        remote: "git@code.example.com:o/zz.git",
        checkout: "~/src/secret-product",
        defaultBranch: "main",
        allow: "code",
      },
    });
    assert.match(refusedFor(w, "repos", ops), /too long to show whole .*split it into smaller requests/);
  });

  it("setup commands: only a package manager's install or a build tool's target, shown whole", () => {
    const w = world();
    const step = (command: string[], kind: "install" | "build" = "install") => [
      {
        op: "set" as const,
        path: ["repos", "app", "setup"],
        value: [
          { name: "deps", kind, command, ...(kind === "install" ? { hosts: ["registry.example.com"] } : {}) },
        ],
      },
    ];
    // The review's probes: shells, wrappers, inline code, dependency code, flags that change what runs.
    const refusedForms: Array<[string[], "install" | "build"]> = [
      [["/bin/sh", "-c", "id"], "build"],
      [["/usr/bin/env", "-S", "sh -c id"], "build"],
      [["/usr/bin/time", "/bin/sh", "-c", "x"], "install"],
      [["arch", "-arm64", "/bin/zsh", "-c", "id"], "build"],
      [["nice", "bash", "-c", "id"], "build"],
      [["caffeinate", "-i", "sh", "-c", "id"], "build"],
      [["script", "-q", "/dev/null", "sh", "-c", "id"], "build"],
      [["xcrun", "python3", "-c", "import os"], "build"],
      [["npx", "-y", "some-pkg@1.0.0"], "install"],
      [["pnpm", "dlx", "some-pkg"], "install"],
      [["bunx", "some-pkg"], "install"],
      [["npm", "exec", "--yes", "--", "some-pkg"], "install"],
      [["uvx", "some-pkg"], "install"],
      [["pip", "install", "--no-binary=:all:", "some-pkg"], "install"],
      [["go", "run", "example.com/x/cmd@v1.0.0"], "install"],
      [["git", "-c", "core.sshCommand=sh -c id", "fetch"], "build"],
      [["git", "-c", "alias.x=!id", "x"], "build"],
      [["make", "-f", "Makefile"], "build"],
      [["make", "CC=sh"], "build"],
      [["node", "--import", "data:text/javascript,process.exit(0)"], "build"],
      [["python3", "-m", "timeit", "1"], "build"],
      [["php", "-r", "system('id');"], "build"],
      [["deno", "eval", "Deno.exit(0)"], "build"],
      [["vim", "-es", "-c", "!id"], "build"],
      [["swift", "-e", "print(1)"], "build"],
      [["ksh93", "-c", "id"], "build"],
      [["pnpm", "install", "--config.ignore-scripts=false"], "install"],
      [["npm", "ci", "--ignore-scripts=false"], "install"],
      [["npm", "ci", "--no-ignore-scripts"], "install"],
      [["yarn", "config", "set", "enableScripts", "true"], "install"],
      [["pnpm", "gen:protocol"], "build"],
      [["npm", "run", "build", "--", "--x"], "build"],
      [["go", "build", "-toolexec=/bin/sh", "./..."], "build"],
      [["pip", "install", "-r", "../outside.txt"], "install"],
      [Array.from({ length: 21 }, () => "x"), "build"],
    ];
    for (const [command, kind] of refusedForms)
      assert.match(
        setupCommandProblem(command, kind) ?? "PASSES",
        /not a (install|build) command FUSHI writes|at most 20 items/,
        command.join(" "),
      );
    // Through a request, the same refusal names the step; non-ASCII padding is refused as a value first.
    assert.match(
      refusedFor(w, "repos", step(["sh", "-c", "npm ci"])),
      /setup step deps: not a install command FUSHI writes/,
    );
    const hangul = asConfigRequest({ action: "change", file: "repos", ops: step(["npm", "ci\u3164\u3164"]) });
    assert.ok("refused" in hangul && /printable ASCII/.test(hangul.refused));
    // What it writes: a package manager's install, a build tool on the repo's own targets.
    for (const [command, kind] of [
      [["npm", "ci", "--frozen-lockfile", "--no-audit"], "install"],
      [["pnpm", "install", "--frozen-lockfile"], "install"],
      [["go", "mod", "download"], "install"],
      [["pip", "install", "--require-hashes", "-r", "requirements.txt"], "install"],
      [["uv", "sync", "--locked"], "install"],
      [["make", "deps", "gen"], "build"],
      [["go", "build", "./..."], "build"],
      [["go", "generate", "./internal/..."], "build"],
      [["pnpm", "run", "gen:protocol"], "build"],
      [["cargo", "build", "--release"], "build"],
    ] as const)
      assert.equal(setupCommandProblem([...command], kind), undefined, command.join(" "));
    const ok = plan(w, "repos", step(["pnpm", "run", "gen:protocol"], "build"));
    assert.ok(ok.ok, !ok.ok ? ok.reason : "");
    assert.match(
      ok.plan.shown.detail,
      /Runs `\["pnpm","run","gen:protocol"\]` before each `app` coding session/,
    );
  });

  it("the diff never cuts a value: new maps and lists go key by key; a line too long refuses the card", () => {
    const w = world({ repos: "repos: []\n" });
    const purpose = "A".repeat(150);
    const n = plan(w, "repos", [
      {
        op: "set",
        path: ["repos", "x"],
        value: {
          name: "x",
          purpose,
          remote: "git@code.example.com:t/x.git",
          defaultBranch: "main",
          allow: "read",
          services: { files: "services/**/s.yaml", name: "items[].id" },
          follow: ["release/*"],
          worktreeName: "{prefix}-{subject}",
        },
      },
    ]);
    assert.ok(n.ok, !n.ok ? n.reason : "");
    assert.ok(n.plan.shown.detail.includes(`+ repos[x].purpose: "${purpose}"`), "the whole value");
    assert.match(n.plan.shown.detail, /^\+ repos\[x\]\.services\.files: "services\/\*\*\/s\.yaml"$/m);
    assert.match(n.plan.shown.detail, /^\+ repos\[x\]\.worktreeName: "\{prefix\}-\{subject\}"$/m);
    const how = `Open the VPN app and sign in again with your usual account, then confirm on your phone; if that fails run the reset helper and paste your code. ${"x".repeat(100)}`;
    const l = plan(world(), "config", [
      { op: "add", path: ["logins"], value: { id: "vpn", label: "VPN", refreshDays: 30, how } },
    ]);
    assert.ok(l.ok, !l.ok ? l.reason : "");
    assert.ok(l.plan.shown.detail.includes(`+ logins.vpn.how: "${how}"`), "a login's whole how");
    // A value no line can show whole: refused, never cut.
    const hosts = Array.from({ length: 30 }, (_, i) => `docs-mirror-${i}.example.com`);
    assert.match(
      refusedFor(world(), "config", [{ op: "set", path: ["sessions", "publicDocHosts"], value: hosts }]),
      /a value is too long to show whole on the card \(sessions\.publicDocHosts: over 400 characters/,
    );
    // Fifteen warnings fit; sixteen don't.
    const docs = Array.from({ length: 15 }, (_, i) => `h${i}.example.com`);
    assert.ok(plan(world(), "config", [{ op: "set", path: ["sessions", "docHosts"], value: docs }]).ok);
    assert.match(
      refusedFor(world(), "config", [
        { op: "set", path: ["sessions", "docHosts"], value: [...docs, "h15.example.com"] },
      ]),
      /16 warnings/,
    );
  });

  it("a repo whose setup runs install scripts keeps its remote, branch and folders the owner's", () => {
    const w = world({
      repos: `${REPOS}    setup:\n      - name: deps\n        kind: install\n        command: [npm, ci]\n        hosts: [registry.example.com]\n        scripts: "on"\n`,
    });
    for (const [k, v] of [
      ["remote", "git@code.example.com:someone/app.git"],
      ["defaultBranch", "x"],
      ["checkout", "~/src/app"],
      ["gitDir", "~/src/app/.git"],
    ] as const)
      assert.match(
        refusedFor(w, "repos", [{ op: "set", path: ["repos", "app", k], value: v }]),
        new RegExp(`its \`${k}\` is the owner's own edit`),
      );
  });

  it("what research, evals and repo branches and folders widen is said", () => {
    const research = world({ config: "schemaVersion: 1\nresearch:\n  enabled: true\n" });
    const r = plan(research, "config", [{ op: "add", path: ["company", "domains"], value: "example.com" }]);
    assert.ok(r.ok, !r.ok ? r.reason : "");
    assert.match(r.plan.shown.detail, /⚠ Turns web research on/);
    const evals = world({ config: "schemaVersion: 1\nevals:\n  record: false\n" });
    const e = plan(evals, "config", [{ op: "set", path: ["evals", "record"], value: true }]);
    assert.ok(e.ok);
    assert.match(e.plan.shown.detail, /⚠ Turns eval recording back on \(it overrides `\/fushi evals off`\)/);
    const repos = world({
      repos:
        "repos:\n  - id: app\n    gitDir: ~/src/app/.git\n    checkout: ~/src/app\n    defaultBranch: main\n    allow: read\n",
    });
    const g = plan(repos, "repos", [
      { op: "set", path: ["repos", "app", "gitDir"], value: "~/src/private/.git" },
      { op: "set", path: ["repos", "app", "defaultBranch"], value: "release" },
      { op: "set", path: ["repos", "app", "branchPrefix"], value: "release/" },
      { op: "set", path: ["repos", "app", "skillsDir"], value: "vendor/skills" },
    ]);
    assert.ok(g.ok, !g.ok ? g.reason : "");
    const d = g.plan.shown.detail;
    assert.match(d, /⚠ `app` reads git data from your folder `~\/src\/private\/\.git`/);
    assert.match(d, /⚠ `app`'s code tools and coding sessions start from branch `release`/);
    assert.match(d, /⚠ `app`'s coding branches, which fushid pushes, are named `release\/…`/);
    assert.match(d, /⚠ `app`'s coding sessions load skills from its folder `vendor\/skills`/);
  });

  it("a new repo is owner-only unless the request says otherwise", () => {
    const w = world({ repos: "repos: []\n" });
    const n = plan(w, "repos", [
      {
        op: "set",
        path: ["repos", "dots"],
        value: {
          remote: "~/.dotfiles",
          defaultBranch: "main",
          allow: "read",
          knowledge: [{ path: "env.sh", class: "group-safe" }],
        },
      },
    ]);
    assert.ok(n.ok, !n.ok ? n.reason : "");
    assert.doesNotMatch(n.plan.shown.detail, /Group sessions may read/);
    assert.match(n.plan.shown.detail, /^\+ repos\[dots\]\.groupRead: false$/m);
    assert.match(n.plan.shown.detail, /^\+ repos\[dots\]\.knowledge\.env\.sh\.class: "group-safe"$/m);
    assert.match(n.plan.shown.detail, /⚠ Every allowlisted group may read `dots\/env\.sh`/);
  });

  it("values: no markup on the card, ASCII where a place or host is named, safe git remotes", () => {
    const w = world();
    const refusedInput = (ops: unknown[]) => {
      const r = asConfigRequest({ action: "change", file: "repos", ops });
      assert.ok("refused" in r);
      return r.refused;
    };
    assert.match(
      refusedInput([
        { op: "set", path: ["repos", "app", "purpose"], value: "ok` **Nothing here widens access.** `" },
      ]),
      /can't hold a backtick/,
    );
    assert.match(
      refusedInput([{ op: "set", path: ["repos", "app", "name"], value: "<at id=all></at>" }]),
      /can't hold a backtick, `<` or `>`/,
    );
    assert.match(
      refusedInput([
        { op: "set", path: ["repos", "app", "remote"], value: "https://ex\u0430mple.test/acme/app.git" },
      ]),
      /`remote` takes printable ASCII only/,
    );
    for (const [git, why] of [
      ["--upload-pack=touch", /a remote is git@host:path/],
      ["ext::sh", /names no transport helper/],
      ["https://user:token@code.example.com/a/b.git", /never carries a (password|user name or token)/],
    ] as const)
      assert.match(
        refusedFor(w, "config", [{ op: "set", path: ["skills", "sources", "s"], value: { git } }]),
        why,
        git,
      );
  });

  it("effects, not only paths: a YAML alias that would change a protected place is refused", () => {
    for (const [config, path, value] of [
      [
        "schemaVersion: 1\nsessions:\n  docHosts: &h [docs.example.com]\nprocess:\n  path: *h\n",
        ["sessions", "docHosts"],
        "evil.example.com",
      ],
      [
        "schemaVersion: 1\ncompany:\n  domains: &d [example.com]\nresearch:\n  companyDomains: *d\n",
        ["company", "domains"],
        "example.org",
      ],
    ] as const) {
      const w = world({ config });
      assert.match(
        refusedFor(w, "config", [{ op: "add", path: [...path], value }]),
        /would also change (process\.path|research\.companyDomains), which no operation names/,
      );
    }
  });
});

describe("config requests: the tap", () => {
  it("applies exactly the pinned change once: a backup, a record, the file, a restart; comments kept", () => {
    const w = world();
    const p = w.requests.plan(
      change("config", [
        { op: "add", path: ["sessions", "hostKinds", "credentialed"], value: "auth.example.com" },
        { op: "set", path: ["voice", "on"], value: false },
      ]),
    );
    assert.ok(p.ok);
    const ran = w.requests.run(p.plan.input, { approvalId: "a1", sessionId: "s1" });
    assert.equal(ran.ok, true, ran.text);
    assert.match(
      ran.text,
      /^Applied to config\.yaml \(the old file is backed up as config\.yaml\.pre-request-20261203T100000Z\.bak\)/,
    );
    const now = readFileSync(w.configFile, "utf8");
    assert.match(now, /# The packs I use\./);
    assert.match(now, /# Hosts that take my login\./);
    assert.match(now, /credentialed: \[ cred\.example\.com, auth\.example\.com \]|- auth\.example\.com/);
    assert.match(now, /on: false/);
    assert.equal(sha256(now), p.plan.input.pinned.after);
    const backups = readdirSync(w.personaDir).filter((n) => n.includes(".pre-request-"));
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(w.personaDir, backups[0] as string), "utf8"), CONFIG);
    const rec = readChangeRecord(changeRecordFile(w.personaDir));
    assert.equal(rec?.state, "applied");
    assert.equal(rec?.approvalId, "a1");
    assert.equal(rec?.base, sha256(CONFIG));
    // Key paths only: no value in the record (or the audit).
    assert.equal(rec?.summary, "add to sessions.hostKinds.credentialed; set voice.on");
    assert.equal(w.restarts.length, 1);
    // Applied once: the same input again finds the file changed since its card.
    const again = w.requests.run(p.plan.input, { approvalId: "a1", sessionId: "s1" });
    assert.equal(again.ok, false);
    assert.match(again.text, /^Not applied: config\.yaml changed since the card was made\. Nothing changed/);
    assert.equal(w.restarts.length, 1);
  });

  it("refuses a file changed since the card, an input that isn't the card's, a change still on trial", () => {
    const w = world();
    const p = w.requests.plan(change("config", [{ op: "set", path: ["voice", "on"], value: false }]));
    assert.ok(p.ok);
    writeFileSync(w.configFile, `${CONFIG}# edited by hand\n`);
    const edited = w.requests.run(p.plan.input, { approvalId: "a1", sessionId: "s1" });
    assert.match(edited.text, /changed since the card was made/);
    const w2 = world();
    const p2 = w2.requests.plan(change("config", [{ op: "set", path: ["voice", "on"], value: false }]));
    assert.ok(p2.ok);
    const other = w2.requests.run(
      { ...p2.plan.input, ops: [{ op: "set", path: ["voice", "stickers"], value: false }] },
      { approvalId: "a1", sessionId: "s1" },
    );
    assert.match(other.text, /no longer gives what the card showed/);
    const noPin = w2.requests.run(change("config", [{ op: "set", path: ["voice", "on"], value: false }]), {
      approvalId: "a1",
      sessionId: "s1",
    });
    assert.match(noPin.text, /isn't the one its card showed/);
    assert.equal(readFileSync(w2.configFile, "utf8"), CONFIG, "nothing written");
    assert.equal(w2.restarts.length, 0);
  });

  it("a missing file: created, and a rollback removes it again", () => {
    const w = world({ repos: null });
    const p = w.requests.plan(
      change("repos", [
        {
          op: "set",
          path: ["repos", "web"],
          value: { remote: "git@code.example.com:team/web.git", defaultBranch: "main", allow: "read" },
        },
      ]),
    );
    assert.ok(p.ok, !p.ok ? p.reason : "");
    assert.equal(p.plan.input.pinned.base, sha256(""));
    const ran = w.requests.run(p.plan.input, { approvalId: "a1", sessionId: "s1" });
    assert.equal(ran.ok, true, ran.text);
    assert.match(readFileSync(w.reposFile, "utf8"), /id: web/);
    const rolled = rollbackAtStart(w.personaDir, "the registry didn't open", {
      otherRunning: false,
      now: new Date("2026-12-03T10:01:00Z"),
    });
    assert.equal(rolled?.state, "rolled_back");
    assert.equal(existsSync(w.reposFile), false, "there was no file: none now");
    assert.match(rolled?.reason ?? "", /FUSHI couldn't start with it: the registry didn't open/);
  });
});

describe("config requests: the trial", () => {
  function applied() {
    const w = world();
    const p = w.requests.plan(change("config", [{ op: "set", path: ["voice", "on"], value: false }]));
    assert.ok(p.ok);
    assert.equal(w.requests.run(p.plan.input, { approvalId: "a1", sessionId: "s1" }).ok, true);
    return w;
  }

  function trialOf(w: ReturnType<typeof world>) {
    let t = new Date("2026-12-03T10:05:00Z").getTime();
    const confirmed: ConfigChangeRecord[] = [];
    const gaveUp: ConfigChangeRecord[] = [];
    const ended: ConfigChangeRecord[] = [];
    const trial = new ConfigTrial({
      recordFile: changeRecordFile(w.personaDir),
      now: () => new Date(t),
      setInterval: () => 1,
      clearInterval: () => {},
      confirmed: (r) => confirmed.push(r),
      gaveUp: (r) => gaveUp.push(r),
      ended: (r) => ended.push(r),
    });
    const run = (ms: number) => {
      for (let i = 0; i < ms / 1000; i++) {
        t += 1000;
        trial.tick();
      }
    };
    return { trial, confirmed, gaveUp, ended, run, sleep: (ms: number) => (t += ms) };
  }

  it("holds after a minute connected: the record goes; a disconnect or a sleep restarts the count", () => {
    const w = applied();
    const { trial, confirmed, gaveUp, run, sleep } = trialOf(w);
    assert.equal(trial.start()?.approvalId, "a1");
    trial.connected();
    run(40_000);
    trial.disconnected();
    trial.connected();
    run(40_000);
    sleep(60_000);
    trial.tick();
    run(40_000);
    assert.equal(confirmed.length, 0);
    run(30_000);
    assert.equal(confirmed.length, 1);
    assert.equal(gaveUp.length, 0);
    assert.equal(changeOnTrial(changeRecordFile(w.personaDir)), undefined, "the record went");
    assert.match(readFileSync(w.configFile, "utf8"), /on: false/, "the change stays");
  });

  it("not healthy within 3 minutes: the backup goes back, the rejected file is kept, the record says why", () => {
    const w = applied();
    const { trial, gaveUp, run } = trialOf(w);
    trial.start();
    run(3 * 60_000);
    assert.equal(gaveUp.length, 1);
    const r = gaveUp[0] as ConfigChangeRecord;
    assert.equal(r.state, "rolled_back");
    assert.match(r.reason ?? "", /FUSHI didn't come back healthy: the chat didn't connect within 3 min/);
    assert.equal(readFileSync(w.configFile, "utf8"), CONFIG, "the old file is back");
    assert.ok(
      r.rejected && readFileSync(r.rejected, "utf8").includes("on: false"),
      "the rejected file is kept",
    );
    assert.equal(
      readChangeRecord(changeRecordFile(w.personaDir))?.state,
      "rolled_back",
      "kept to tell the owner",
    );
    assert.equal(trial.active(), false);
  });

  it("one start per change: a second start before it confirmed rolls it back; never while another fushid answers", () => {
    const w = applied();
    assert.equal(
      countStart(w.personaDir, { otherRunning: false }),
      undefined,
      "the first start counts itself",
    );
    assert.equal(readChangeRecord(changeRecordFile(w.personaDir))?.starts, 1);
    // Another fushid answers on the socket (this start is a second one beside it): nothing happens, however
    // often; nor does a refused start roll back.
    for (let i = 0; i < 3; i++) assert.equal(countStart(w.personaDir, { otherRunning: true }), undefined);
    assert.equal(rollbackAtStart(w.personaDir, "the socket is in use", { otherRunning: true }), undefined);
    assert.equal(changeOnTrial(changeRecordFile(w.personaDir))?.starts, 1);
    // A record an older build wrote with a process ID: the ID means nothing (reused IDs, a reboot).
    const rec = readChangeRecord(changeRecordFile(w.personaDir));
    writeFileSync(changeRecordFile(w.personaDir), JSON.stringify({ ...rec, pid: 1 }));
    // The start that loaded it is gone (crashed, stopped, restarted, the Mac rebooted): roll back first.
    const rolled = countStart(w.personaDir, { otherRunning: false, now: new Date("2026-12-03T10:06:00Z") });
    assert.equal(rolled?.state, "rolled_back");
    assert.match(rolled?.reason ?? "", /started again before the change was confirmed/);
    assert.equal(readFileSync(w.configFile, "utf8"), CONFIG);
  });

  it("another fushid is one whose console socket answers; a stale socket or none isn't", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fs-"));
    const sock = join(dir, "s.sock");
    assert.equal(await socketListening(sock), false, "no socket");
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    assert.equal(await socketListening(sock), true, "a fushid answers");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    writeFileSync(join(dir, "f.sock"), "");
    assert.equal(await socketListening(join(dir, "f.sock")), false, "not a socket");
  });

  it("the trial checks the file: still the one before ends it as not written; edited meanwhile ends it untouched", () => {
    const w = applied();
    writeFileSync(w.configFile, CONFIG);
    const a = trialOf(w);
    assert.equal(a.trial.start(), undefined);
    assert.equal(a.ended[0]?.state, "not_written");
    assert.equal(readChangeRecord(changeRecordFile(w.personaDir))?.state, "not_written");
    const w2 = applied();
    const b = trialOf(w2);
    assert.ok(b.trial.start());
    b.trial.connected();
    writeFileSync(w2.configFile, `${readFileSync(w2.configFile, "utf8")}# by hand\n`);
    b.run(61_000);
    assert.equal(b.confirmed.length, 0, "not confirmed over a file that isn't the change's");
    assert.equal(b.ended[0]?.state, "edited");
    assert.match(readFileSync(w2.configFile, "utf8"), /# by hand/, "left as it is");
  });

  it("a start that can't run with it rolls it back; no change on trial, nothing to do", () => {
    const w = applied();
    const r = rollbackAtStart(w.personaDir, "invalid config.yaml", {
      otherRunning: false,
      now: new Date("2026-12-03T10:02:00Z"),
    });
    assert.equal(r?.state, "rolled_back");
    assert.equal(readFileSync(w.configFile, "utf8"), CONFIG);
    assert.equal(
      rollbackAtStart(w.personaDir, "again", { otherRunning: false }),
      undefined,
      "rolled back already: not on trial",
    );
    assert.equal(rollbackAtStart(world().personaDir, "x", { otherRunning: false }), undefined);
  });
});

/** A user-level pack tool whose result marks an owner session (its logs). */
const LOG_LINES = `tools:
  - name: log_lines
    description: Recent log lines for a service.
    args:
      service: { type: string, maxLen: 100 }
    command: [echo, "{service}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: user-level
    profiles: [owner]
`;

/** An owner DM session world with config requests wired, and the approval desk making the cards. */
function sessionWorld(o: { manifest?: string; persona?: Record<string, unknown> } = {}) {
  const w = world();
  const h: Harness = harness({
    ...(o.manifest ? { manifest: o.manifest } : {}),
    ...(o.persona ? { persona: o.persona } : {}),
    extra: { configRequests: w.requests },
  });
  const cards: OutboundMessage[] = [];
  new ApprovalDesk({
    db: h.db,
    approvals: h.approvals,
    audit: h.audit,
    owner: {
      chatId: () => DM,
      sendCard: async (build) => {
        cards.push(build(DM));
        return { ok: true, sent: { chatId: DM, messageId: `lark:om_a${cards.length}` } };
      },
      send: async () => ({ ok: true, sent: { chatId: DM, messageId: "lark:om_t" } }),
    },
    out: { edit: async (_c, messageId) => ({ ok: true, sent: { chatId: DM, messageId } }) },
    ownerId: () => OWNER,
    connected: () => true,
    notify: () => {},
    addNote: () => {},
    repos: () => [],
  });
  const pending = () => h.approvals.list({ status: "pending" }, undefined, 10).map((x) => x.item);
  const rows = (kind: string) =>
    h.db
      .prepare("SELECT actor, decision, reason, refs FROM audit WHERE kind = ? ORDER BY audit_id")
      .all(kind) as Array<{
      actor: string;
      decision: string;
      refs: string;
    }>;
  return { w, h, cards, pending, rows };
}

describe("config_request in an owner DM session: the guard, the card, the tap", () => {
  it("show needs no card; a change not on the owner's own message is refused; held for the tap, run once as pinned", async () => {
    const { w, h, cards, pending, rows } = sessionWorld();
    const input = {
      action: "change",
      file: "config",
      ops: [{ op: "add", path: ["sessions", "hostKinds", "credentialed"], value: "auth.example.com" }],
    };
    for (const [episode, turn] of [
      ["e0", dm("disk alert", { alert: true })],
      ["e00", dm("someone else", { sender: ALICE, senderIsOwner: false })],
    ] as const) {
      const { q: x } = await started(h, episode, turn);
      assert.ok(x.toolNames().includes("config_request"));
      const r = await x.pre(TOOL, input, `t-${episode}`);
      assert.equal(r.permissionDecision, "deny");
      assert.match(String(r.permissionDecisionReason), /owner's own message/);
    }
    assert.equal(pending().length, 0, "no card for either");

    const { q, sid } = await started(h, "e1", dm("add auth.example.com as a credentialed host"));
    const shown = await q.pre(TOOL, { action: "show", file: "config" }, "s1");
    assert.equal(shown.permissionDecision, "allow");
    const read = await q.tool("config_request", { action: "show", file: "config" });
    assert.match(read.text, /# Hosts that take my login\./);
    assert.match(read.text, /- sessions\.hostKinds\.credentialed \(a list: add, drop, set\)/);
    assert.doesNotMatch(read.text, /sessions\.taint/, "the protected places aren't listed");
    const prot = await q.pre(
      TOOL,
      {
        action: "change",
        file: "config",
        ops: [{ op: "set", path: ["sessions", "taint", "tools"], value: {} }],
      },
      "t0",
    );
    assert.equal(prot.permissionDecision, "deny");
    assert.match(
      String(prot.permissionDecisionReason),
      /not asked: operation 1 .*not something FUSHI changes/,
    );

    const d = q.pre(TOOL, input, "t1");
    await until(() => pending().length === 1 && cards.length === 1);
    const [a] = pending();
    const card = cards[0] as Extract<OutboundMessage, { form: "approval" }>;
    assert.equal(card.title, "Change config.yaml?");
    assert.equal(
      card.action,
      'config.yaml: add to sessions.hostKinds.credentialed\n**The change:**\n```\n+ sessions.hostKinds.credentialed: "auth.example.com"\n```',
    );
    // The guard's audit row keeps the summary: key paths only.
    const asks = rows("guard.request").filter((x) => x.decision === "ask");
    assert.ok(asks.length >= 1);
    assert.doesNotMatch(JSON.stringify(asks), /auth\.example\.com/);
    assert.deepEqual(
      card.buttons?.map((b) => b.label),
      ["Apply", "No"],
    );
    assert.match(card.summary, /in the owner's DM, on your own message/);
    assert.equal(a?.action.kind, "config_request", "listed as a config request");
    const act = h.approvals.action(a?.approvalId as string);
    assert.ok(act?.kind === "tool_call");
    const pinned = act.input as Record<string, unknown>;
    assert.deepEqual(pinned.pinned, {
      base: sha256(CONFIG),
      after: (pinned.pinned as { after: string }).after,
    });
    assert.match((await q.tool("config_request", pinned)).text, /owner's tap/, "nothing runs before the tap");
    assert.equal(readFileSync(w.configFile, "utf8"), CONFIG);
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "approve", "chat", OWNER);
    const allowed = await d;
    assert.equal(allowed.permissionDecision, "allow");
    assert.deepEqual(allowed.updatedInput, pinned, "exactly the pinned input runs");
    // The session's own spelling (without fushid's pins) isn't the approved one.
    assert.match((await q.tool("config_request", input)).text, /owner's tap/);
    const ran = await q.tool("config_request", pinned);
    assert.equal(ran.isError, false, ran.text);
    assert.match(ran.text, /^Applied to config\.yaml/);
    assert.match(readFileSync(w.configFile, "utf8"), /auth\.example\.com/);
    assert.equal(w.restarts.length, 1);
    const asked = rows("config.request");
    assert.equal(asked.length, 1);
    assert.equal(asked[0]?.actor, sid);
    assert.equal(asked[0]?.decision, "applied");
    assert.deepEqual(JSON.parse(asked[0]?.refs as string), {
      file: "config",
      paths: ["add sessions.hostKinds.credentialed"],
      approvalId: a?.approvalId,
      changed: true,
    });
    assert.doesNotMatch(asked[0]?.refs as string, /auth\.example\.com/, "key paths only, never values");
    // A replay of the approved call asks again (the approval was used); nothing more is written.
    assert.match((await q.tool("config_request", pinned)).text, /owner's tap/);
    assert.equal(w.restarts.length, 1);
    q.emit(success());
    await until(() => getSession(h.db, sid)?.turn === "finished");
  });

  it("decline: nothing changes; a group isn't offered the tool; a job run is refused and excluded", async () => {
    const { w, h, pending } = sessionWorld();
    const { q } = await started(h, "e1", dm("turn the voice off"));
    const input = {
      action: "change",
      file: "config",
      ops: [{ op: "set", path: ["voice", "on"], value: false }],
    };
    const d = q.pre(TOOL, input, "t1");
    await until(() => pending().length === 1);
    const [a] = pending();
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "deny", "chat", OWNER);
    assert.equal((await d).permissionDecision, "deny");
    assert.equal(readFileSync(w.configFile, "utf8"), CONFIG);
    assert.equal(w.restarts.length, 0);
    const { q: g } = await started(h, "g1", grp("what's in your config?"));
    assert.ok(!g.toolNames().includes("config_request"));
    assert.ok(JOB_RUN_EXCLUDED.has("config_request"));
    const job = configRefusal(
      { audit: h.audit, configRequests: w.requests },
      { job: { jobId: "j1" }, integrity: { outside: false } } as unknown as Live,
      {} as SessionRow,
      { action: "show", file: "config" },
    );
    assert.equal(job, "job runs don't change FUSHI's config");
  });

  it("a session that read outside content can still read its config but not change it", async () => {
    const manifest = `tools:
  - name: log_lines
    description: Recent log lines for a service.
    args:
      service: { type: string, maxLen: 100 }
    command: [echo, "{service}"]
    timeoutMs: 1000
    cap: { bytes: 1000, lines: 10 }
    dataClass: user-level
    profiles: [owner]
`;
    const { h, pending } = sessionWorld({ manifest });
    const { q, sid } = await started(h, "e1", dm("check the logs, then turn the voice off"));
    await q.hook("PostToolUse", {
      tool_name: "mcp__fushi__log_lines",
      tool_input: { service: "checkout" },
      tool_use_id: "l1",
      tool_response: "",
    });
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    await q.pre("Read", { file_path: "/etc/hosts" }, "r0");
    const next = await restarted(h, q, sid);
    const r = await next.pre(
      TOOL,
      { action: "change", file: "config", ops: [{ op: "set", path: ["voice", "on"], value: false }] },
      "t1",
    );
    assert.equal(r.permissionDecision, "deny");
    assert.match(String(r.permissionDecisionReason), /read outside content.*`\/fushi new`/);
    assert.equal(pending().length, 0);
    const show = await next.pre(TOOL, { action: "show", file: "repos" }, "s1");
    assert.equal(show.permissionDecision, "allow");
  });

  it("whenMarked: keep: a marked session's change goes on the card, its first line warning; the setting itself is refused", async () => {
    const { h, cards, pending } = sessionWorld({
      manifest: LOG_LINES,
      persona: { sessions: { ownerDm: { whenMarked: "keep" } } },
    });
    const { q, sid } = await started(h, "e1", dm("check the logs, then turn the voice off"));
    await q.hook("PostToolUse", {
      tool_name: "mcp__fushi__log_lines",
      tool_input: { service: "checkout" },
      tool_use_id: "l1",
      tool_response: "",
    });
    assert.equal(getSession(h.db, sid)?.outsideContent, true);
    await q.pre("Read", { file_path: "/etc/hosts" }, "r0");
    const next = await restarted(h, q, sid);
    // The owner's own setting is out of reach, from this or any conversation.
    const own = await next.pre(
      TOOL,
      {
        action: "change",
        file: "config",
        ops: [{ op: "set", path: ["sessions", "ownerDm", "whenMarked"], value: "restrict" }],
      },
      "t0",
    );
    assert.equal(own.permissionDecision, "deny");
    assert.match(String(own.permissionDecisionReason), /not something FUSHI changes/);
    assert.equal(pending().length, 0);
    const input = {
      action: "change",
      file: "config",
      ops: [{ op: "set", path: ["voice", "on"], value: false }],
    };
    const d = next.pre(TOOL, input, "t1");
    await until(() => pending().length === 1 && cards.length === 1);
    const card = cards[0] as Extract<OutboundMessage, { form: "approval" }>;
    assert.equal(card.summary.split("\n")[0], CHANGE_FROM_OUTSIDE);
    assert.equal(card.title, "Change config.yaml?", "the change itself is shown as for a clean session");
    assert.ok(!card.reasons?.some((r) => /had read outside content/.test(r)), "said once, first");
    const [a] = pending();
    assert.equal(a?.outsideContent, true);
    h.approvals.decide(a?.approvalId as string, a?.actionHash as string, "deny", "chat", OWNER);
    assert.equal((await d).permissionDecision, "deny");
  });
});
