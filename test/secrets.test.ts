import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import { secretsCheck } from "../src/cli/doctor.ts";
import { resolvePaths } from "../src/core/config/load.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";
import {
  checkSecretsPermissions,
  childEnv,
  loadSecrets,
  readSecrets,
  SecretsError,
} from "../src/core/secrets/file.ts";
import { LARK_NEVER } from "./support/modules.ts";

function secretsHome(dirMode: number, fileMode: number, body = "LARK_APP_SECRET=s3cret\n# comment\n") {
  const home = mkdtempSync(join(tmpdir(), "fushi-test-"));
  const paths = resolvePaths(home, "fushi");
  mkdirSync(paths.secretsDir);
  writeFileSync(paths.secretsFile, body);
  chmodSync(paths.secretsFile, fileMode);
  chmodSync(paths.secretsDir, dirMode);
  return paths;
}

describe("secrets file", () => {
  it("accepts owner-only permissions and parses KEY=VALUE", () => {
    const p = secretsHome(0o700, 0o600);
    assert.deepEqual(checkSecretsPermissions(p.secretsDir, p.secretsFile), []);
    assert.equal(readSecrets(p.secretsDir, p.secretsFile).get("LARK_APP_SECRET"), "s3cret");
  });

  for (const mode of [0o644, 0o640, 0o604, 0o660, 0o666]) {
    it(`refuses a file at ${mode.toString(8)}`, () => {
      const p = secretsHome(0o700, mode);
      assert.throws(() => readSecrets(p.secretsDir, p.secretsFile), SecretsError);
      assert.throws(() => loadSecrets(p.secretsDir, p.secretsFile), SecretsError);
    });
  }

  it("refuses a loose folder", () => {
    const p = secretsHome(0o755, 0o600);
    assert.match(checkSecretsPermissions(p.secretsDir, p.secretsFile)[0] ?? "", /want 700/);
    assert.throws(() => loadSecrets(p.secretsDir, p.secretsFile), SecretsError);
  });

  it("refuses a symlinked secrets file", () => {
    const p = secretsHome(0o700, 0o600);
    const real = join(p.home, "elsewhere.env");
    writeFileSync(real, "LARK_APP_SECRET=x\n", { mode: 0o600 });
    const link = join(p.secretsDir, "link.env");
    symlinkSync(real, link);
    assert.match(checkSecretsPermissions(p.secretsDir, link).join(), /symlink/);
    assert.throws(() => readSecrets(p.secretsDir, link), SecretsError);
  });

  it("reports a malformed line by number, never by content", () => {
    const p = secretsHome(0o700, 0o600, "LARK_APP_SECRET=ok\nhunter2-not-a-line\n");
    assert.throws(
      () => readSecrets(p.secretsDir, p.secretsFile),
      (err: Error) =>
        err instanceof SecretsError && /line 2/.test(err.message) && !err.message.includes("hunter2"),
    );
  });

  it("reports a missing folder and file", () => {
    const p = resolvePaths(mkdtempSync(join(tmpdir(), "fushi-test-")), "fushi");
    assert.equal(checkSecretsPermissions(p.secretsDir, p.secretsFile).length, 2);
  });
});

describe("loadSecrets (startup)", () => {
  it("returns undefined while there is no folder or no file yet (limited start)", () => {
    const p = resolvePaths(mkdtempSync(join(tmpdir(), "fushi-test-")), "fushi");
    assert.equal(loadSecrets(p.secretsDir, p.secretsFile), undefined);
    mkdirSync(p.secretsDir, { mode: 0o700 });
    assert.equal(loadSecrets(p.secretsDir, p.secretsFile), undefined);
  });

  it("reads an owner-only file", () => {
    const p = secretsHome(0o700, 0o600);
    assert.equal(loadSecrets(p.secretsDir, p.secretsFile)?.get("LARK_APP_SECRET"), "s3cret");
  });
});

describe("childEnv", () => {
  it("drops secrets by name, by value and by prefix, and keeps the rest", () => {
    const env = childEnv(
      {
        PATH: "/usr/bin",
        LARK_APP_SECRET: "s3cret",
        lark_app_secret: "other",
        SOMETHING_ELSE: "s3cret",
        URL_WITH_IT: "https://u:s3cret@host/",
        FUSHI_SECRET_TOKEN: "x",
        HOME: "/home/u",
        UNSET: undefined,
      },
      new Map([["LARK_APP_SECRET", "s3cret"]]),
    );
    assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/home/u" });
  });

  it("never passes a secret name or value (property)", () => {
    const name = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,12}$/);
    fc.assert(
      fc.property(
        fc.dictionary(name, fc.string({ minLength: 1, maxLength: 12 }), { maxKeys: 4 }),
        fc.dictionary(name, fc.string({ maxLength: 20 }), { maxKeys: 12 }),
        (secretObj, base) => {
          const secrets = new Map(Object.entries(secretObj));
          const env = childEnv({ ...base, ...secretObj }, secrets);
          const names = new Set([...secrets.keys()].map((k) => k.toUpperCase()));
          return Object.entries(env).every(
            ([k, v]) =>
              !names.has(k.toUpperCase()) && ![...secrets.values()].some((s) => s !== "" && v.includes(s)),
          );
        },
      ),
    );
  });

  it("a real child process sees no secret name or value", async () => {
    const secrets = new Map([
      ["LARK_APP_SECRET", "s3cret-value-123"],
      ["OTHER_TOKEN", "tok-456"],
    ]);
    const base = { ...process.env, LARK_APP_SECRET: "s3cret-value-123", COPY: "tok-456", KEEP: "yes" };
    const run = await spawnProcess(
      [process.execPath, "-e", "process.stdout.write(JSON.stringify(process.env))"],
      {
        env: { kind: "ownerMinusSecrets", never: LARK_NEVER },
        secrets,
        baseEnv: base,
        timeoutMs: 10_000,
      },
    );
    const out = run.stdout.text;
    assert.ok(!out.includes("LARK_APP_SECRET") && !out.includes("OTHER_TOKEN"));
    assert.ok(!out.includes("s3cret-value-123") && !out.includes("tok-456"));
    assert.equal((JSON.parse(out) as Record<string, string>).KEEP, "yes");
  });
});

describe("doctor", () => {
  it("passes on an owner-only secrets file", () => {
    assert.equal(secretsCheck(secretsHome(0o700, 0o600)).level, "ok");
  });

  it("fails on a loose secrets file", () => {
    const result = secretsCheck(secretsHome(0o700, 0o640));
    assert.equal(result.level, "FAIL");
    assert.match(result.detail, /want 600/);
  });
});
