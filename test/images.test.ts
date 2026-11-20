// Images a session sees (src/core/adapter/images.ts) on the fake adapter: read as is when small enough,
// resized with `sips` (through a stand-in for the spawn helper) when too big, only JPEG/PNG/GIF/WebP, same
// chat only, every failure a placeholder, every read audited with the message ID and sizes, never content.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { FakeAdapter, fakeId as f } from "../src/adapters/fake/index.ts";
import {
  IMAGE_DOWNLOAD_MAX_BYTES,
  IMAGE_MAX_BYTES,
  IMAGE_MAX_EDGE,
  ImageReader,
  imagePlaceholder,
  imageSize,
  sniffImage,
} from "../src/core/adapter/images.ts";
import { platformImageTool } from "../src/core/adapter/imagetool.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { fakeSips, jpeg, NOT_AN_IMAGE, png } from "./support/images.ts";

const HOME = "home";
const acl = aclSchema(["fake"]).parse({
  owner: { id: f("owner"), tenantId: f(HOME) },
  chats: [{ id: f("team"), answer: "everyone", mode: "mention" }],
  alertSources: [{ id: f("alertbot"), chats: "all" }],
});

function setup(
  o: { spawn?: ReturnType<typeof fakeSips>["spawn"]; platform?: NodeJS.Platform; timeoutMs?: number } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "fushi-images-"));
  const db = openRegistry(join(root, "registry", "fushi.sqlite"));
  const adapter = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: () => {} });
  adapter.addGroup("team", { members: { owner: HOME, bob: HOME } });
  adapter.addGroup("other", { members: { owner: HOME, bob: HOME } });
  const tmp = join(root, "run", "tmp", "fushi");
  const reader = new ImageReader({
    adapter: () => adapter,
    acl: () => acl,
    tmpDir: tmp,
    secrets: () => new Map([["LARK_APP_SECRET", "s3cr3t"]]),
    audit: new AuditLog(db),
    // The shared image tool, as fushid makes it, with the spawn stand-in and a fixed user temp folder.
    tool: platformImageTool({
      secrets: () => new Map([["LARK_APP_SECRET", "s3cr3t"]]),
      platform: o.platform ?? "darwin",
      ...(o.spawn ? { spawn: o.spawn } : {}),
      ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
      userTempDir: async () => "/private/var/folders/zz/test/T",
    }),
    ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
  });
  const post = (id: string, chat: string, sender: string, bytes: Uint8Array) => {
    adapter.postWhileDown({ id, chat, sender, tenant: HOME, images: [{ key: "k", bytes }] });
    return f(`${id}/k`);
  };
  const audits = () =>
    (
      db
        .prepare(
          "SELECT actor, decision, reason, refs FROM audit WHERE kind = 'session.image' ORDER BY audit_id",
        )
        .all() as Array<{ actor: string; decision: string; reason: string | null; refs: string }>
    ).map((r) => ({ ...r, refs: JSON.parse(r.refs) as Record<string, unknown> }));
  return { adapter, reader, post, audits, tmp };
}

const ctx = { actor: "s1", via: "view_image" as const };

describe("image bytes", () => {
  it("are typed by their own signature, and sized from their header", () => {
    assert.equal(sniffImage(png(10, 20)), "image/png");
    assert.equal(sniffImage(jpeg(10, 20)), "image/jpeg");
    assert.equal(sniffImage(Buffer.from("GIF89a\x0a\x00\x14\x00")), "image/gif");
    assert.equal(sniffImage(Buffer.from("RIFF\x00\x00\x00\x00WEBPVP8 ")), "image/webp");
    assert.equal(sniffImage(NOT_AN_IMAGE), undefined);
    assert.equal(sniffImage(Buffer.from("BM6\x00")), undefined);
    assert.deepEqual(imageSize(png(4000, 3000), "image/png"), { width: 4000, height: 3000 });
    assert.deepEqual(imageSize(jpeg(1600, 900), "image/jpeg"), { width: 1600, height: 900 });
    assert.deepEqual(imageSize(Buffer.from("GIF89a\x0a\x00\x14\x00\x00"), "image/gif"), {
      width: 10,
      height: 20,
    });
  });
});

describe("image reads", () => {
  it("a small image goes as is: no resize, audited with the message ID and sizes only", async () => {
    const sips = fakeSips({});
    const s = setup({ spawn: sips.spawn });
    const bytes = png(800, 600);
    const ref = s.post("m1", "team", "bob", bytes);
    const r = await s.reader.read(f("team"), ref, ctx);
    assert.ok(r.ok);
    assert.equal(r.image.mediaType, "image/png");
    assert.equal(r.image.data, bytes.toString("base64"));
    assert.equal(r.messageId, f("m1"));
    assert.equal(r.source, "person");
    assert.equal(sips.calls.length, 0);
    const a = s.audits();
    assert.deepEqual(a, [
      {
        actor: "s1",
        decision: "read",
        reason: null,
        refs: {
          chatId: f("team"),
          ref,
          via: "view_image",
          messageId: f("m1"),
          downloadedBytes: bytes.length,
          mediaType: "image/png",
          sentBytes: bytes.length,
          resized: false,
        },
      },
    ]);
    assert.doesNotMatch(JSON.stringify(a), new RegExp(bytes.toString("base64").slice(0, 20)));
    // The owner's own image is the owner's, not outside content.
    const own = s.post("m2", "team", "owner", png(10, 10));
    const o = await s.reader.read(f("team"), own, ctx);
    assert.ok(o.ok);
    assert.equal(o.source, "owner");
  });

  it("an image too wide is scaled down with sips in a 0700 folder (file 0600), deleted after", async () => {
    const out = png(IMAGE_MAX_EDGE, 1176, 2_000);
    const sips = fakeSips({ out });
    const s = setup({ spawn: sips.spawn });
    const ref = s.post("m1", "team", "bob", png(4000, 3000));
    const r = await s.reader.read(f("team"), ref, ctx);
    assert.ok(r.ok);
    assert.equal(r.image.mediaType, "image/png");
    assert.equal(r.image.data, out.toString("base64"));
    assert.equal(sips.calls.length, 1);
    const call = sips.calls[0];
    assert.ok(call);
    const [bin, ...args] = call.argv;
    assert.equal(bin, "/usr/bin/sips");
    // Safeguards §2.8: someone else's bytes decode under the image tool's sandbox: no network, writes only
    // in the call's folder, the home's file contents unreadable.
    assert.deepEqual(call.wrapper.slice(0, 2), ["/usr/bin/sandbox-exec", "-p"]);
    const profile = call.wrapper[2] ?? "";
    assert.match(profile, /\(deny network\*\)/);
    assert.match(profile, /\(deny file-write\*\)/);
    assert.match(profile, /\(deny file-read-data \(subpath "[^"]+"\)/);
    assert.deepEqual(args.slice(0, 5), ["-Z", String(IMAGE_MAX_EDGE), "-s", "format", "png"]);
    assert.match(args[5] ?? "", /\/img-[^/]+\/in\.png$/);
    assert.equal(args[6], "--out");
    assert.match(args[7] ?? "", /\/img-[^/]+\/out\.png$/);
    assert.ok((args[5] ?? "").startsWith(s.tmp));
    assert.equal(call.inputMode, 0o600);
    assert.equal(call.dirMode, 0o700);
    // Nothing is left behind.
    assert.deepEqual(readdirSync(s.tmp), []);
    assert.equal(s.audits()[0]?.refs.resized, true);
  });

  it("an image over the byte cap is re-encoded as JPEG without upscaling", async () => {
    const sips = fakeSips({ out: jpeg(1000, 800, 1_000) });
    const s = setup({ spawn: sips.spawn });
    const ref = s.post("m1", "team", "bob", jpeg(1000, 800, IMAGE_MAX_BYTES + 1));
    const r = await s.reader.read(f("team"), ref, ctx);
    assert.ok(r.ok);
    assert.equal(r.image.mediaType, "image/jpeg");
    assert.deepEqual(sips.calls[0]?.argv.slice(1, 6), ["-s", "format", "jpeg", "-s", "formatOptions"]);
    assert.ok(!sips.calls[0]?.argv.includes("-Z"));
  });

  it("a PNG still too big after the resize becomes JPEG; still too big is a placeholder", async () => {
    const big = png(1500, 1000, IMAGE_MAX_BYTES + 10);
    const sips = fakeSips({ out: big });
    const s = setup({ spawn: sips.spawn });
    const ref = s.post("m1", "team", "bob", png(3000, 2000));
    const r = await s.reader.read(f("team"), ref, ctx);
    assert.ok(!r.ok);
    assert.equal(r.failure, "too_large");
    assert.deepEqual(
      sips.calls.map((c) => c.argv[5]),
      ["png", "jpeg"],
    );
    assert.equal(imagePlaceholder(r.failure), "[image: too large to show]");
    assert.equal(s.audits()[0]?.decision, "refused");
  });

  it("anything but JPEG, PNG, GIF or WebP is a placeholder, never sent", async () => {
    const s = setup({ spawn: fakeSips({}).spawn });
    const ref = s.post("m1", "team", "bob", NOT_AN_IMAGE);
    const r = await s.reader.read(f("team"), ref, ctx);
    assert.ok(!r.ok);
    assert.equal(r.failure, "unsupported");
    assert.equal(imagePlaceholder(r.failure), "[image: not JPEG, PNG, GIF or WebP, not shown]");
    assert.equal(s.audits()[0]?.decision, "refused");
    assert.equal(s.audits()[0]?.refs.messageId, f("m1"));
  });

  it("an image inside a forward is the forward's attachment and opens through it", async () => {
    const s = setup();
    const bytes = png(40, 30);
    const e = s.adapter.postWhileDown({
      id: "fw",
      chat: "team",
      sender: "bob",
      tenant: HOME,
      forwarded: [
        {
          from: "participant 1",
          text: "",
          contentType: "image",
          attachments: [{ kind: "image", ref: f("fw/k") }],
        },
      ],
      images: [{ key: "k", bytes }],
    });
    assert.deepEqual(e.attachments, [{ kind: "image", ref: f("fw/k") }]);
    assert.match(e.text, /\] \[image ref=fake:fw\/k\]$/);
    const r = await s.reader.read(f("team"), f("fw/k"), ctx);
    assert.ok(r.ok);
    assert.equal(r.messageId, f("fw"));
    assert.equal(r.image.data, bytes.toString("base64"));
  });

  it("another chat's image, or a reference that isn't one, is not found", async () => {
    const s = setup();
    const ref = s.post("m1", "other", "bob", png(10, 10));
    for (const r of [
      await s.reader.read(f("team"), ref, ctx),
      await s.reader.read(f("team"), "fake:nope/k", ctx),
      await s.reader.read(f("team"), "lark:om_1/img_1", ctx),
    ]) {
      assert.ok(!r.ok);
      assert.equal(r.failure, "not_found");
    }
  });

  it("failures degrade to placeholders: platform error, timeout, sips failure, no sips, download cap", async () => {
    const failing = setup();
    failing.adapter.failAttachments = true;
    const r1 = await failing.reader.read(f("team"), failing.post("m1", "team", "bob", png(10, 10)), ctx);
    assert.ok(!r1.ok);
    assert.equal(r1.failure, "unreadable");
    assert.equal(imagePlaceholder(r1.failure), "[image: could not be read]");
    assert.equal(failing.audits()[0]?.decision, "failed");

    const hanging = setup({ timeoutMs: 20 });
    hanging.adapter.hangAttachments = true;
    const r2 = await hanging.reader.read(f("team"), hanging.post("m1", "team", "bob", png(10, 10)), ctx);
    assert.ok(!r2.ok);
    assert.equal(r2.failure, "unreadable");
    assert.equal(r2.reason, "timed out");

    const broken = setup({ spawn: fakeSips({ exitCode: 1 }).spawn });
    const r3 = await broken.reader.read(f("team"), broken.post("m1", "team", "bob", png(5000, 10)), ctx);
    assert.ok(!r3.ok);
    assert.equal(r3.failure, "unreadable");
    assert.match(r3.reason, /resized/);
    assert.deepEqual(readdirSync(broken.tmp), []);

    const linux = setup({ platform: "linux", spawn: fakeSips({}).spawn });
    const r4 = await linux.reader.read(f("team"), linux.post("m1", "team", "bob", png(5000, 10)), ctx);
    assert.ok(!r4.ok);
    assert.equal(r4.failure, "too_large");
    assert.ok(!existsSync(linux.tmp));

    const huge = setup();
    const r5 = await huge.reader.read(
      f("team"),
      huge.post("m1", "team", "bob", Buffer.alloc(IMAGE_DOWNLOAD_MAX_BYTES + 1)),
      ctx,
    );
    assert.ok(!r5.ok);
    assert.equal(r5.failure, "too_large");
  });

  it("an image whose header can't be sized is sized with sips -g first", async () => {
    const sips = fakeSips({ size: { width: 3000, height: 2000 }, out: jpeg(1568, 1045) });
    const s = setup({ spawn: sips.spawn });
    // A JPEG signature with no start-of-frame.
    const ref = s.post("m1", "team", "bob", Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0, 0, 0, 0, 0, 0, 0, 0]));
    const r = await s.reader.read(f("team"), ref, ctx);
    assert.ok(r.ok);
    assert.deepEqual(sips.calls[0]?.argv.slice(1, 5), ["-g", "pixelWidth", "-g", "pixelHeight"]);
    assert.deepEqual(sips.calls[1]?.argv.slice(1, 3), ["-Z", String(IMAGE_MAX_EDGE)]);
  });
});
