import assert from "node:assert/strict";
import fs, {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { lstatOf, writeFileAtomic } from "../src/core/util/files.ts";

const dir = () => mkdtempSync(join(tmpdir(), "fushi-test-"));

/** Runs `body` counting the fsyncSync calls made through node:fs. */
function countingFsyncs(body: () => void): number {
  const real = fs.fsyncSync;
  let n = 0;
  (fs as { fsyncSync: unknown }).fsyncSync = (fd: number) => {
    n++;
    real(fd);
  };
  syncBuiltinESMExports();
  try {
    body();
  } finally {
    (fs as { fsyncSync: unknown }).fsyncSync = real;
    syncBuiltinESMExports();
  }
  return n;
}

/** Runs `body` under `mask` as the process umask. */
function withUmask(mask: number, body: () => void): void {
  const was = process.umask(mask);
  try {
    body();
  } finally {
    process.umask(was);
  }
}

describe("writeFileAtomic", () => {
  it("replaces the file's content and leaves no temp file", () => {
    const d = dir();
    const f = join(d, "config.yaml");
    writeFileSync(f, "old\n");
    writeFileAtomic(f, "new\n", 0o644);
    assert.equal(readFileSync(f, "utf8"), "new\n");
    writeFileAtomic(f, Buffer.from("bytes\n"), 0o644);
    assert.equal(readFileSync(f, "utf8"), "bytes\n");
    assert.deepEqual(readdirSync(d), ["config.yaml"]);
  });

  it("creates the file when there is none", () => {
    const d = dir();
    writeFileAtomic(join(d, "new.json"), "{}\n", 0o600);
    assert.equal(readFileSync(join(d, "new.json"), "utf8"), "{}\n");
  });

  for (const mode of [0o600, 0o640, 0o644]) {
    it(`gives the file mode ${mode.toString(8)} exactly, whatever the umask (077 here)`, () => {
      const d = dir();
      const f = join(d, "f");
      writeFileSync(f, "x", { mode: 0o666 });
      withUmask(0o077, () => writeFileAtomic(f, "y", mode));
      assert.equal(statSync(f).mode & 0o777, mode);
    });
  }

  it("fsyncs the temp file by default, and not with fsync: false", () => {
    const d = dir();
    assert.equal(
      countingFsyncs(() => writeFileAtomic(join(d, "a"), "1", 0o600)),
      1,
    );
    assert.equal(
      countingFsyncs(() => writeFileAtomic(join(d, "b"), "2", 0o600, { fsync: false })),
      0,
    );
    assert.equal(readFileSync(join(d, "b"), "utf8"), "2");
  });

  it("runs beforeRename after the temp file is written; a throw there keeps the old file and no temp file", () => {
    const d = dir();
    const f = join(d, "repos.yaml");
    writeFileSync(f, "old\n");
    let seen: string[] = [];
    assert.throws(
      () =>
        writeFileAtomic(f, "new\n", 0o600, {
          beforeRename: () => {
            seen = readdirSync(d).filter((n) => n.endsWith(".tmp"));
            throw new Error("changed meanwhile");
          },
        }),
      /changed meanwhile/,
    );
    assert.equal(seen.length, 1, "the temp file existed when beforeRename ran");
    assert.match(seen[0] as string, new RegExp(`^\\.repos\\.yaml\\.${process.pid}\\.[0-9a-f]{8}\\.tmp$`));
    assert.equal(readFileSync(f, "utf8"), "old\n");
    assert.deepEqual(readdirSync(d), ["repos.yaml"]);
  });

  it("a failed rename leaves what was there and no temp file", () => {
    const d = dir();
    const target = join(d, "taken");
    mkdirSync(target);
    writeFileSync(join(target, "inside"), "keep");
    assert.throws(() => writeFileAtomic(target, "x", 0o600));
    assert.equal(readFileSync(join(target, "inside"), "utf8"), "keep");
    assert.deepEqual(readdirSync(d), ["taken"]);
  });

  it("a missing folder fails before anything is written", () => {
    const d = dir();
    assert.throws(() => writeFileAtomic(join(d, "no", "f"), "x", 0o600), /ENOENT/);
    assert.deepEqual(readdirSync(d), []);
  });
});

describe("lstatOf", () => {
  it("returns the link's own stats, or undefined when nothing is there", () => {
    const d = dir();
    writeFileSync(join(d, "f"), "x");
    symlinkSync(join(d, "f"), join(d, "l"));
    assert.equal(lstatOf(join(d, "l"))?.isSymbolicLink(), true);
    assert.equal(lstatOf(join(d, "f"))?.isFile(), true);
    assert.equal(lstatOf(join(d, "missing")), undefined);
  });
});
