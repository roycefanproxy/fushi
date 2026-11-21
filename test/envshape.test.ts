// Credentials by the shape of their name (safeguards §3, owner decision 2026-11-20, option c;
// src/core/process/envshape.ts): a clean owner session inherits the owner's environment less every
// variable whose name looks like a credential, the shell capture's filter uses the same list, a name the
// owner passes (`sessions.env.pass`) goes through, FUSHI's own and the bot's never do, and a tainted owner
// session gets fushid's basics only.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { larkModule } from "../src/adapters/lark/index.ts";
import { PersonaConfig } from "../src/core/config/schema.ts";
import { credentialName, neverPassedFor, stripCredentials } from "../src/core/process/envshape.ts";
import { filterEnv } from "../src/core/process/shellenv.ts";
import { buildEnv } from "../src/core/process/spawn.ts";
import { sessionEnv } from "../src/runtimes/claude/env.ts";
import { fakeAdapterModule } from "./support/fake-modules.ts";

/** The built-in map's never-passed names and a second chat platform's bot names (`CHAT_APP_*`). */
const NEVER: readonly RegExp[] = neverPassedFor([
  larkModule,
  fakeAdapterModule("chat", { secretEnvPatterns: [/^CHAT_APP_/i] }),
]);

/** Credential-shaped names, each stripped. */
const STRIPPED = [
  "GITHUB_TOKEN",
  "github_token",
  "NPM_TOKEN",
  "CLIENT_SECRET",
  "DB_PASSWORD",
  "MYSQL_PASSWD",
  "SSH_KEY_PASSPHRASE",
  "OPENAI_API_KEY",
  "STRIPE_APIKEY",
  "GIT_PRIVATE_KEY_PATH",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "SITE_COOKIE",
  "SERVICE_JWT",
  "GH_AUTH",
  "AUTH_HEADER",
  "auth_basic",
  "NPM_CONFIG__AUTH",
  "SIGNING_KEY",
  "TERM_SESSION_ID",
  "AWS_PROFILE",
  // The review's additions (#32).
  "GITHUB_PAT",
  "PAT_GITLAB",
  "MYSQL_PWD",
  "SMTP_PASS",
  "AWS_ACCESSKEY",
  "S3_ACCESS_KEY",
  "SSH_PRIVATEKEY",
  "GPG_SIGNING_KEY_ID",
  "DB_ENCRYPTION_KEY",
  "HTTP_AUTHORIZATION",
  "OAUTH_CLIENT",
  "BEARER",
  "SLACK_WEBHOOK_URL",
  "REQUEST_SIGNATURE",
  "MFA_OTP",
  "KEY_FILE",
  "LICENSE_KEY_V2",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "PGPASSFILE",
  "NETRC",
  "KUBECONFIG",
  "GPG_AGENT_INFO",
];

/** Common tool variables the shapes must not catch. */
const KEPT = [
  "PATH",
  "HOME",
  "SSH_AUTH_SOCK",
  "GPG_TTY",
  "KEYCHAIN_PATH",
  "KEYMAP",
  "NODE_VERSION",
  "PYTHON_VERSION",
  "GOPROXY",
  "GOPRIVATE",
  "GONOSUMDB",
  "PNPM_HOME",
  "MISE_SHELL",
  "MISE_DATA_DIR",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "AUTHOR",
  "EDITOR",
  "PWD",
  "OLDPWD",
  "XPC_SERVICE_NAME",
  "HOMEBREW_PREFIX",
  "TERM_PROGRAM_VERSION",
  "LC_ALL",
  "PAGER",
];

describe("credentials by the shape of their name", () => {
  it("strips the credential shapes and keeps common tool variables", () => {
    for (const n of STRIPPED) assert.equal(credentialName(n), true, n);
    for (const n of KEPT) assert.equal(credentialName(n), false, n);
  });

  it("a clean owner session's environment: shapes stripped, a passed name kept, FUSHI's and the bot's never", () => {
    const base = {
      ...Object.fromEntries([...STRIPPED, ...KEPT].map((n) => [n, "v"])),
      CHAT_APP_SECRET: "v",
      LARK_APP_ID: "v",
      FUSHI_SECRET_X: "v",
    };
    const env = buildEnv(
      {
        kind: "ownerMinusSecrets",
        pass: ["NPM_TOKEN", "CHAT_APP_SECRET", "LARK_APP_ID"],
        never: NEVER,
      },
      new Map(),
      base,
    );
    for (const n of KEPT) assert.equal(env[n], "v", n);
    for (const n of STRIPPED.filter((x) => x !== "NPM_TOKEN")) assert.equal(env[n], undefined, n);
    assert.equal(env.NPM_TOKEN, "v", "passed on purpose");
    for (const n of ["CHAT_APP_SECRET", "LARK_APP_ID", "FUSHI_SECRET_X"])
      assert.equal(env[n], undefined, `${n}: never passed, listed or not`);
    assert.deepEqual(stripCredentials({ A_TOKEN: "x", B: undefined }, NEVER), {});
  });

  it("values that look secret are stripped on the spawn path too: credentials in a URL, a JWT, a bearer token", () => {
    const env = buildEnv({ kind: "ownerMinusSecrets", never: NEVER }, new Map(), {
      DATABASE_URL: "postgres://app:hunter2@db.example.internal/app",
      ORDERS_DSN: "mysql://u:p@db/orders",
      HTTPS_PROXY: "http://me:pw@proxy.example.internal:8080",
      NO_PROXY: "localhost,.example.internal",
      OPAQUE: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvd25lciJ9.c2lnbmF0dXJlLXZhbHVlLWhlcmU",
      PATH: "/usr/bin:/bin",
      HTTP_PROXY: "http://proxy.example.internal:8080",
    });
    for (const n of ["DATABASE_URL", "ORDERS_DSN", "HTTPS_PROXY", "OPAQUE"])
      assert.equal(env[n], undefined, n);
    for (const n of ["NO_PROXY", "PATH", "HTTP_PROXY"]) assert.ok(env[n], n);
  });

  it("process.env.include keeps a value that only looks secret, never a credential-shaped name", () => {
    const base = {
      BUILD_ID: "Zq8v3XkP1mN7rT2wY5bC9dF4gH6jL0sA",
      GITHUB_TOKEN: "ghp_x",
      DATABASE_URL: "postgres://app:hunter2@db/app",
    };
    const env = buildEnv(
      { kind: "ownerMinusSecrets", include: ["BUILD_*", "GITHUB_TOKEN"], never: NEVER },
      new Map(),
      base,
    );
    assert.equal(env.BUILD_ID, base.BUILD_ID, "a random-looking value the owner included");
    assert.equal(env.GITHUB_TOKEN, undefined, "a name's shape needs sessions.env.pass");
    assert.equal(env.DATABASE_URL, undefined, "not included: its value looks secret");
    const coding = buildEnv(
      {
        kind: "allowlist",
        extra: ["BUILD_ID"],
        credentials: { pass: [], include: ["BUILD_ID"], never: NEVER },
      },
      new Map(),
      base,
    );
    assert.equal(coding.BUILD_ID, base.BUILD_ID);
  });

  it("the shell capture uses the same list, with the same pass and the same never", () => {
    const raw = {
      GITHUB_TOKEN: "v",
      NPM_TOKEN: "v",
      CHAT_APP_SECRET: "v",
      SSH_AUTH_SOCK: "/tmp/a",
      GOPROXY: "x",
    };
    const f = filterEnv({
      raw,
      secrets: new Map(),
      never: NEVER,
      rules: { include: [], exclude: [], pass: ["NPM_TOKEN", "CHAT_APP_SECRET"] },
    });
    assert.deepEqual(Object.keys(f.passed).sort(), ["GOPROXY", "NPM_TOKEN", "SSH_AUTH_SOCK"]);
    assert.deepEqual(
      f.dropped.map((d) => [d.name, d.reason]),
      [
        ["CHAT_APP_SECRET", "bot or FUSHI credentials"],
        ["GITHUB_TOKEN", "secret-like name"],
      ],
    );
  });

  it("a session's environment: the clean owner's stripped by shape, the tainted owner's fushid's basics", () => {
    const baseEnv = {
      PATH: "/usr/bin",
      HOME: "/h",
      LANG: "C",
      GITHUB_TOKEN: "t",
      EDITOR: "vim",
      NPM_TOKEN: "n",
    };
    const o = {
      profile: "owner" as const,
      secrets: new Map(),
      never: NEVER,
      claudeConfigDir: "/c",
      baseEnv,
    };
    const clean = sessionEnv({ ...o, outside: false, pass: ["NPM_TOKEN"] });
    assert.equal(clean.GITHUB_TOKEN, undefined);
    assert.equal(clean.NPM_TOKEN, "n");
    assert.equal(clean.EDITOR, "vim");
    const tainted = sessionEnv({ ...o, outside: true, pass: ["NPM_TOKEN"] });
    for (const n of ["GITHUB_TOKEN", "NPM_TOKEN", "EDITOR"]) assert.equal(tainted[n], undefined, n);
    assert.equal(tainted.PATH, "/usr/bin");
    assert.equal(tainted.HOME, "/h");
  });

  it("sessions.env.pass takes exact names only, empty by default, and nothing else", () => {
    assert.deepEqual(PersonaConfig.parse({}).sessions.env.pass, []);
    assert.deepEqual(PersonaConfig.parse({ sessions: { env: { pass: ["NPM_TOKEN"] } } }).sessions.env.pass, [
      "NPM_TOKEN",
    ]);
    assert.throws(() => PersonaConfig.parse({ sessions: { env: { pass: ["NPM_*"] } } }));
    assert.throws(() => PersonaConfig.parse({ sessions: { env: { pass: [], other: 1 } } }));
  });
});
