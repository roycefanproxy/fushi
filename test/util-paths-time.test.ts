import assert from "node:assert/strict";
import { homedir } from "node:os";
import { describe, it } from "node:test";
import { inside, insideAny, tilde } from "../src/core/util/paths.ts";
import { fileStamp, hhmm } from "../src/core/util/time.ts";

describe("path helpers", () => {
  it("tilde: the home as ~, paths under it as ~/…, anything else as it is", () => {
    assert.equal(tilde("/Users/a", "/Users/a"), "~");
    assert.equal(tilde("/Users/a/x/y", "/Users/a"), "~/x/y");
    assert.equal(tilde("/Users/ab/x", "/Users/a"), "/Users/ab/x");
    assert.equal(tilde("/tmp/x", "/Users/a"), "/tmp/x");
    assert.equal(tilde(`${homedir()}/p`), "~/p", "the home defaults to this user's");
  });

  it("inside: the folder itself or below it, as given (a trailing slash on the folder is fine)", () => {
    assert.equal(inside("/a/b", "/a/b"), true);
    assert.equal(inside("/a/b/c", "/a/b"), true);
    assert.equal(inside("/a/b/c", "/a/b/"), true);
    assert.equal(inside("/a/bc", "/a/b"), false);
    assert.equal(inside("/a", "/a/b"), false);
    assert.equal(inside("/a/b", "/"), true);
  });

  it("insideAny: one of the roots (resolved) or below one", () => {
    assert.equal(insideAny("/a/b/c", ["/x", "/a/b"]), true);
    assert.equal(insideAny("/a/b", ["/a/b/"]), true);
    assert.equal(insideAny("/a/bc", ["/a/b"]), false);
    assert.equal(insideAny("/a/b/../c", ["/a/b"]), false);
    assert.equal(insideAny("/a", []), false);
  });
});

describe("time helpers", () => {
  it("hhmm: local hours and minutes, zero-padded", () => {
    assert.equal(hhmm(new Date(2026, 0, 2, 3, 4, 5)), "03:04");
    assert.equal(hhmm(new Date(2026, 0, 2, 23, 59)), "23:59");
  });

  it("fileStamp: UTC to the second, no separators", () => {
    assert.equal(fileStamp(new Date("2026-11-28T10:15:00.123Z")), "20261128T101500Z");
    assert.equal(fileStamp(new Date("2026-01-02T03:04:05.000Z")), "20260102T030405Z");
  });
});
