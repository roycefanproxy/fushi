// Forwarded chat history as a session reads it (core/adapter/forward.ts): one entry per message, nested
// bundles in braces, media as placeholders, every cap held (depth, messages, characters) with "+N more".
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import { contentText } from "../src/core/adapter/content.ts";
import {
  FORWARD_CAPS,
  FORWARD_SLACK_CHARS,
  FORWARD_UNREADABLE,
  type ForwardCaps,
  type ForwardedItem,
  forwardImages,
  forwardTranscript,
  isForwardText,
} from "../src/core/adapter/forward.ts";

const AT = "2026-11-13T06:20:00.000Z";
const text = (from: string, t: string, extra: Partial<ForwardedItem> = {}): ForwardedItem => ({
  from,
  sentAt: AT,
  text: t,
  contentType: "text",
  attachments: [],
  ...extra,
});
const bundle = (from: string, items: ForwardedItem[] | undefined, extra: Partial<ForwardedItem> = {}) =>
  text(from, "", { contentType: "forward", ...(items ? { items } : {}), ...extra });

describe("forwarded history transcripts", () => {
  it("names who sent each message and when; media as placeholders; nested bundles in braces", () => {
    const out = forwardTranscript([
      text("Alice Tan", "the deploy is stuck\nsince 06:00"),
      text("participant 1", "", { contentType: "image", attachments: [{ kind: "image", ref: "x:1" }] }),
      bundle("Bob", [text("Carol", "first"), text("participant 2", "", { contentType: "sticker" })]),
      bundle("Dan", undefined, { unread: "failed" }),
    ]);
    assert.equal(
      out,
      [
        "[forwarded history: 4 messages]",
        "[Alice Tan · 2026-11-13 06:20Z] the deploy is stuck",
        "  since 06:00",
        "[participant 1 · 2026-11-13 06:20Z] [image ref=x:1]",
        "[Bob · 2026-11-13 06:20Z] forwarded 2 messages: {",
        "  [Carol · 2026-11-13 06:20Z] first",
        "  [participant 2 · 2026-11-13 06:20Z] [sticker]",
        "}",
        `[Dan · 2026-11-13 06:20Z] ${FORWARD_UNREADABLE}`,
      ].join("\n"),
    );
    assert.ok(isForwardText(out) && isForwardText(FORWARD_UNREADABLE));
    assert.ok(!isForwardText("forwarded history: plain text"));
    assert.equal(contentText({ text: "", contentType: "forward", attachments: [] }), "[forwarded history]");
  });

  it("a bundle nested past the depth cap isn't expanded; past the message cap the rest is +N more", () => {
    const deep = bundle("A", [bundle("B", [bundle("C", [text("D", "too deep")])])]);
    const out = forwardTranscript([deep], { ...FORWARD_CAPS, depth: 2 });
    assert.match(out, /\[B · [^\]]+\] \[forwarded history: 1 message, not expanded\]/);
    assert.ok(!out.includes("too deep"));
    const many = Array.from({ length: 8 }, (_, i) => text(`p${i}`, `m${i}`));
    const capped = forwardTranscript(many, { ...FORWARD_CAPS, messages: 3 });
    assert.deepEqual(capped.split("\n").slice(1), [
      "[p0 · 2026-11-13 06:20Z] m0",
      "[p1 · 2026-11-13 06:20Z] m1",
      "[p2 · 2026-11-13 06:20Z] m2",
      "(+5 more)",
    ]);
    // A nested level cut short gets its own marker, and the level above its own.
    const nested = forwardTranscript([bundle("X", many), text("after", "y")], {
      ...FORWARD_CAPS,
      messages: 3,
    });
    assert.match(nested, /\n {2}\(\+6 more\)\n\}\n\(\+1 more\)$/);
  });

  it("a sender label stays on one line with no brackets; a long message is cut", () => {
    const out = forwardTranscript([text("Eve [admin]\n{x}", "y".repeat(900))]);
    assert.match(out, /^\[forwarded history: 1 message\]\n\[Eve admin x · /);
    assert.ok(out.length < 700 && out.endsWith("…"));
  });

  it("a long post is cut before its images, whose placeholders stay whole; they are the forward's images", () => {
    const img = { kind: "image" as const, ref: "lark:om_fw/img_v3_0abc" };
    const items = [
      text("Alice", `${"z".repeat(900)}\nsecond line`, { contentType: "post", attachments: [img] }),
      bundle("Bob", [
        text("Zed", "", { contentType: "image", attachments: [{ ...img, ref: "lark:om_fw/img_2" }] }),
      ]),
    ];
    const out = forwardTranscript(items);
    const first = out.split("\n")[1] as string;
    assert.match(first, /^\[Alice · [^\]]+\] z+… \[image ref=lark:om_fw\/img_v3_0abc\]$/);
    assert.ok(first.length <= FORWARD_CAPS.entryChars + 40);
    assert.match(out, /\n {2}\[Zed · [^\]]+\] \[image ref=lark:om_fw\/img_2\]\n\}$/);
    assert.deepEqual(
      forwardImages(items, out).map((a) => a.ref),
      ["lark:om_fw/img_v3_0abc", "lark:om_fw/img_2"],
    );
    // An image the transcript left out (past a cap) isn't one of them.
    const tight = forwardTranscript(items, { ...FORWARD_CAPS, messages: 1 });
    assert.deepEqual(
      forwardImages(items, tight).map((a) => a.ref),
      ["lark:om_fw/img_v3_0abc"],
    );
  });

  it("holds every cap for any bundle, and never throws (property)", () => {
    const kinds: ForwardedItem["contentType"][] = ["text", "post", "image", "sticker", "other"];
    const leaf: fc.Arbitrary<ForwardedItem> = fc
      .tuple(
        fc.string({ maxLength: 60 }),
        fc.constantFrom(AT, "not a time", ""),
        fc.string({ maxLength: 900 }),
        fc.constantFrom(...kinds),
      )
      .map(([from, sentAt, t, contentType]) => ({
        from,
        ...(sentAt ? { sentAt } : {}),
        text: t,
        contentType,
        attachments: [],
      }));
    const tree = fc.letrec<{ item: ForwardedItem }>((tie) => ({
      item: fc.oneof(
        { depthSize: "small", withCrossShrink: true },
        leaf,
        fc
          .tuple(fc.string({ maxLength: 20 }), fc.array(tie("item"), { maxLength: 6 }))
          .map(([from, items]): ForwardedItem => bundle(from, items)),
      ),
    })).item;
    const caps = fc.record({
      depth: fc.integer({ min: 1, max: 4 }),
      messages: fc.integer({ min: 1, max: 30 }),
      chars: fc.integer({ min: 200, max: 4_000 }),
      entryChars: fc.integer({ min: 20, max: 600 }),
    });
    fc.assert(
      fc.property(fc.array(tree, { maxLength: 12 }), caps, (items: ForwardedItem[], c: ForwardCaps) => {
        const out = forwardTranscript(items, c);
        assert.ok(isForwardText(out));
        assert.ok(out.length <= c.chars + FORWARD_SLACK_CHARS * c.depth, `${out.length} > ${c.chars}`);
        const entries = out.split("\n").filter((l) => /^\s*\[/.test(l)).length - 1;
        assert.ok(entries <= c.messages, `${entries} entries > ${c.messages}`);
        // Nesting shows at most `depth` levels: indent 2 per level below the first.
        const deepest = Math.max(...out.split("\n").map((l) => (l.match(/^ */)?.[0].length ?? 0) / 2));
        assert.ok(deepest <= c.depth, `indent ${deepest} > ${c.depth}`);
      }),
      { numRuns: 300 },
    );
  });
});
