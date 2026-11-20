// Sticker test helpers: the owner's sticker cards as the fake platform saw them go out.
import type { FakeAdapter } from "../../src/adapters/fake/index.ts";
import type { OutboundMessage } from "../../src/core/adapter/contract.ts";

/** The sticker cards sent (not edits), oldest first. */
export function cardsFor(adapter: FakeAdapter): Array<Extract<OutboundMessage, { form: "sticker_card" }>> {
  return adapter.sent
    .filter((x) => x.op !== "edit" && x.message.form === "sticker_card")
    .map((x) => x.message as Extract<OutboundMessage, { form: "sticker_card" }>);
}
