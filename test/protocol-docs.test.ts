import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { generate, OUTPUTS, ROOT } from "../tools/gen-protocol.ts";

describe("generated protocol reference", async () => {
  const outputs = await generate();
  for (const key of Object.keys(OUTPUTS) as (keyof typeof OUTPUTS)[]) {
    it(`${OUTPUTS[key]} matches protocol/v1.ts`, () => {
      const onDisk = readFileSync(join(ROOT, OUTPUTS[key]), "utf8");
      assert.ok(onDisk === outputs[key], `${OUTPUTS[key]} is stale: run pnpm gen:protocol`);
    });
  }

  it("the JSON Schema defines the handshake, the responses and errors, a request and an event", () => {
    const defs = JSON.parse(outputs.schema).$defs as Record<string, unknown>;
    for (const name of [
      "Hello",
      "Welcome",
      "ResponseOk",
      "ResponseErr",
      "ConnectionError",
      "SessionsListRequest",
    ])
      assert.ok(name in defs, name);
    assert.ok("ApprovalResolvedEvent" in defs && "ApprovalResolvedData" in defs);
  });
});
