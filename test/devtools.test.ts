// A restricted coding session's tools (safeguards §2.3): the real developer tools before `/usr/bin` on its
// PATH, so no xcrun shim reads the user temp folder (src/core/process/devtools.ts), and the CLI's
// per-command files in the session's own short shell `$TMPDIR` (`codingCliTmp`). The real sandbox is the
// `[mac]` test in test/coding-sandbox.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolvePaths } from "../src/core/config/load.ts";
import { type DevToolsFs, developerToolDirs, withDeveloperTools } from "../src/core/process/devtools.ts";
import { CLI_TMP_MAX_BYTES, codingCliTmp } from "../src/core/sessions/profiles.ts";

const XCODE = "/Applications/Xcode.app/Contents/Developer";
const CLT = "/Library/Developer/CommandLineTools";

function fakeFs(files: readonly string[], links: Record<string, string> = {}): DevToolsFs {
  const all = new Set(files);
  return {
    exists: (p) => all.has(p) || [...all].some((f) => f.startsWith(`${p}/`)),
    realpath: (p) => links[p] ?? (all.has(p) || [...all].some((f) => f.startsWith(`${p}/`)) ? p : undefined),
  };
}

describe("developer tools without the /usr/bin shims", () => {
  it("finds the folder as xcode-select does: DEVELOPER_DIR, the selection link, then Xcode, then the CLT", () => {
    const xcode = [`${XCODE}/usr/bin/git`, `${XCODE}/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang`];
    const clt = [`${CLT}/usr/bin/git`, `${CLT}/usr/bin/clang`];
    assert.deepEqual(developerToolDirs({}, fakeFs(xcode), "darwin"), [
      `${XCODE}/usr/bin`,
      `${XCODE}/Toolchains/XcodeDefault.xctoolchain/usr/bin`,
    ]);
    assert.deepEqual(developerToolDirs({}, fakeFs(clt), "darwin"), [`${CLT}/usr/bin`]);
    assert.deepEqual(
      developerToolDirs({}, fakeFs([...xcode, ...clt], { "/var/db/xcode_select_link": CLT }), "darwin"),
      [`${CLT}/usr/bin`],
      "the owner's selection wins",
    );
    assert.deepEqual(developerToolDirs({ DEVELOPER_DIR: CLT }, fakeFs([...xcode, ...clt]), "darwin"), [
      `${CLT}/usr/bin`,
    ]);
    assert.deepEqual(developerToolDirs({}, fakeFs([]), "darwin"), [], "no tools: nothing");
    assert.deepEqual(developerToolDirs({}, fakeFs(xcode), "linux"), [], "macOS only");
  });

  it("puts them just before /usr/bin, so an earlier git (Homebrew's) still wins; nothing without /usr/bin", () => {
    const dirs = [`${XCODE}/usr/bin`];
    assert.equal(
      withDeveloperTools("/opt/homebrew/bin:/usr/bin:/bin", dirs),
      `/opt/homebrew/bin:${XCODE}/usr/bin:/usr/bin:/bin`,
    );
    assert.equal(withDeveloperTools("/opt/homebrew/bin:/bin", dirs), "/opt/homebrew/bin:/bin");
    assert.equal(
      withDeveloperTools(`${XCODE}/usr/bin:/usr/bin`, dirs),
      `${XCODE}/usr/bin:/usr/bin`,
      "never twice",
    );
  });
});

describe("the CLI's per-command files in the session's own folder (codingCliTmp)", () => {
  it("a live install's /tmp/fushi-<uid>/<id>: fits for a short uid; a long uid or a long runtime home doesn't", () => {
    const live = { ...resolvePaths("/Users/o/.fushi"), shellTmpDir: "/tmp/fushi-501" };
    const scratch = "/Users/o/.fushi/personas/fushi/sessions/s-0123456789abcdef0123456789abcdef/tmp";
    assert.equal(codingCliTmp({ paths: live, scratch }, 501), "/tmp/fushi-501/s0123456789abcde");
    assert.ok(Buffer.byteLength("/tmp/fushi-501/s0123456789abcde/claude-501") <= CLI_TMP_MAX_BYTES);
    assert.equal(
      codingCliTmp({ paths: { ...live, shellTmpDir: "/tmp/fushi-1234567" }, scratch }, 1234567),
      undefined,
    );
    const other = resolvePaths("/Users/o/elsewhere/fushi");
    assert.equal(
      codingCliTmp({ paths: other, scratch }, 501),
      undefined,
      "join(home, shell-tmp) is too long",
    );
  });
});
