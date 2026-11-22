// The generated references (genericity plan §5.3, PR 16): docs/reference/config.md matches the config, ACL
// and repos schemas' descriptions, and every key has one; docs/reference/cli.md matches `fushi help`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as cli from "../tools/gen-cli-ref.ts";
import { generate, OUTPUT, ROOT } from "../tools/gen-config-ref.ts";

describe("generated config reference", () => {
  const out = generate();

  it(`${OUTPUT} matches src/core/config/schema.ts`, () => {
    const onDisk = readFileSync(join(ROOT, OUTPUT), "utf8");
    assert.ok(onDisk === out.markdown, `${OUTPUT} is stale: run pnpm gen:config-ref`);
  });

  it("every key has a description", () => {
    assert.deepEqual(out.undescribed, [], "add a .describe() to each, then run pnpm gen:config-ref");
  });

  it("is deterministic", () => {
    assert.equal(generate().markdown, out.markdown);
  });

  it("covers the three files, their nested keys and the value types", () => {
    for (const s of [
      "## config.yaml",
      "## acl.yaml",
      "## repos.yaml",
      "| `sessions.hostKinds.private` | list of [host patterns](#host-patterns)",
      "| `chats[].mode` | `mention` or `active`, or `post_only` | required |",
      "| `owner.id` | [internal ID](#internal-ids) | required |",
      "| `repos[].setup[].kind` | `install` or `build` | required |",
      "| `skills.sources.<name>.ref` | text | `main` |",
    ])
      assert.ok(out.markdown.includes(s), s);
  });
});

describe("generated CLI reference", () => {
  it(`${cli.OUTPUT} matches src/cli/help.ts`, () => {
    const onDisk = readFileSync(join(cli.ROOT, cli.OUTPUT), "utf8");
    assert.ok(onDisk === cli.generate(), `${cli.OUTPUT} is stale: run pnpm gen:cli-ref`);
  });
});
