import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseTerms, scanDiff, scanFile, scanText } from "../tools/vocab-scan.ts";

const terms = parseTerms("# a comment\n\nsecretword\nhidden[a-z]+ allow=docs/,src/adapters/\n");

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,3 @@",
  " context SECRETWORD kept",
  "-removed secretword",
  "+clean line",
  "+a SecretWord here",
  "@@ -10 +12 @@",
  "+hiddenthing",
  "diff --git a/docs/b.md b/docs/b.md",
  "--- a/docs/b.md",
  "+++ b/docs/b.md",
  "@@ -0,0 +1 @@",
  "+hiddenthing is allowed here, secretword is not",
].join("\n");

describe("vocab-scan", () => {
  it("parses terms, ignoring comments and blanks, and reads allow=", () => {
    assert.equal(terms.length, 2);
    assert.deepEqual(terms[1]?.allow, ["docs/", "src/adapters/"]);
  });

  it("reports the file and line of an added line, case-insensitively, never the text", () => {
    const found = scanDiff(DIFF, terms).map((f) => f.where);
    assert.deepEqual(found, [
      "src/a.ts:3 matches private vocabulary",
      "src/a.ts:12 matches private vocabulary",
      "docs/b.md:1 matches private vocabulary",
    ]);
    for (const w of found) assert.ok(!/secretword|hidden/i.test(w));
  });

  it("ignores context and removed lines", () => {
    const d = "+++ b/x.ts\n@@ -1,2 +1,1 @@\n context secretword\n-secretword\n+fine";
    assert.deepEqual(scanDiff(d, terms), []);
  });

  it("honours allow= per path, for a term only", () => {
    assert.deepEqual(scanFile("docs/x.md", "hiddenthing", terms), []);
    assert.equal(scanFile("lib/x.ts", "hiddenthing", terms).length, 1);
    assert.equal(scanFile("docs/x.md", "secretword", terms).length, 1);
  });

  it("flags a path that matches", () => {
    assert.deepEqual(
      scanDiff("+++ b/secretword.ts\n@@ -0,0 +1 @@\n+ok", terms).map((f) => f.where),
      ["secretword.ts: the path matches private vocabulary"],
    );
  });

  it("scans commit messages, PR title and body by label", () => {
    assert.deepEqual(scanText("commit message of abc", "fix\n\nSECRETWORD", terms), [
      { where: "commit message of abc matches private vocabulary" },
    ]);
    assert.equal(scanText("PR title", "ok", terms).length, 0);
    assert.equal(
      scanText("PR body", "has secretword", terms)[0]?.where,
      "PR body matches private vocabulary",
    );
  });

  it("an empty list has no terms (the CLI fails closed on it)", () => {
    assert.deepEqual(parseTerms("\n# nothing\n"), []);
  });
});
