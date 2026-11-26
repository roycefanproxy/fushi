import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { approvedLine, gateLine, gateToken } from "../src/core/process/tree.ts";
import { withoutTmpdir, withTmpdir } from "../src/core/sessions/guard.ts";
import { bashTmpdir } from "../src/core/sessions/profiles.ts";

// The CLI's sandbox gives every Bash call the shared `/tmp/claude-<uid>` as $TMPDIR (probe 2026-11-17),
// so the guard sets the session's own folder at the start of each command it lets run.
describe("a session's shell $TMPDIR", () => {
  const paths = { shellTmpDir: "/tmp/fushi-501" };
  it("is short, under the shell temp root, named by the session ID", () => {
    assert.equal(bashTmpdir(paths, "/s/sessions/s1/tmp"), "/tmp/fushi-501/s1");
    assert.equal(
      bashTmpdir(paths, "/Users/o/.fushi/personas/fushi/sessions/s-beeaebd9-c3ea-4286-995f-9fe506da84e1/tmp"),
      "/tmp/fushi-501/sbeeaebd9c3ea428",
    );
  });
  it("leaves room under macOS's socket limit for a test harness's socket", () => {
    const deepest = `${bashTmpdir(paths, "/x/sessions/s-beeaebd9-c3ea-4286-995f-9fe506da84e1/tmp")}/fushi-test.XXXXXX/fushi-con-XXXXXX/run/fushid.sock`;
    assert.ok(deepest.length <= 103, `${deepest.length} bytes`);
  });
  it("is set on the first line, quoted, and taken off again for display", () => {
    const run = withTmpdir("cd x && echo $TMPDIR", "/a b/it's");
    assert.equal(run, "export TMPDIR='/a b/it'\\''s'\ncd x && echo $TMPDIR");
    assert.equal(withoutTmpdir(run, "/a b/it's"), "cd x && echo $TMPDIR");
    assert.equal(withoutTmpdir("ls", "/a b/it's"), "ls");
    assert.equal(withoutTmpdir(run, undefined), run);
  });
  it("is followed by the gate line, which display takes off too, and only fushid's own", () => {
    // The shell stops itself until fushid records its process group (src/core/process/tree.ts).
    const token = gateToken("toolu_01ABC");
    assert.match(token, /^[0-9a-f]{16}$/);
    assert.equal(gateLine(token), `: fushi-gate ${token}; kill -STOP $$\n`);
    const run = withTmpdir(`${gateLine(token)}ls -la`, "/t/s1");
    assert.equal(run, `export TMPDIR='/t/s1'\n: fushi-gate ${token}; kill -STOP $$\nls -la`);
    assert.equal(withoutTmpdir(run, "/t/s1"), "ls -la");
    assert.equal(withoutTmpdir(`${gateLine(token)}ls`, undefined), "ls");
    // An approved outlive-the-session command's line (owner decision 10) comes off the same way.
    const approved = approvedLine("a".repeat(32));
    assert.equal(approved, `unset FUSHI_RUN; : fushi-approved ${"a".repeat(32)}; kill -STOP $$\n`);
    assert.equal(withoutTmpdir(withTmpdir(`${approved}nohup ./w &`, "/t/s1"), "/t/s1"), "nohup ./w &");
    // A gate line the model wrote itself, later in its command, is its own text: left as written.
    const own = `ls\n${gateLine(token)}`;
    assert.equal(withoutTmpdir(withTmpdir(own, "/t/s1"), "/t/s1"), own);
  });
});
