// Images FUSHI sends (safeguards §2.8): `send_image` reads a PNG or JPEG from the session's scratch folder
// (O_NOFOLLOW, a regular file with one link, under a cap, read once and hashed), re-encodes it with the
// platform's image tool, strips everything but the image, scales a tainted session's image down, uploads it
// through the adapter's `images` facet and sends it into the owner's DM only; the platform's key never
// reaches the session. Without the facet the tool isn't offered. The outbox refuses a session's image to any
// other chat. `[mac]` tests run the real `sips`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { FakeAdapter, fakeId as f } from "../src/adapters/fake/index.ts";
import { LarkAdapter } from "../src/adapters/lark/adapter.ts";
import { IMAGE_KEY, renderMessage } from "../src/adapters/lark/cards.ts";
import { ownMessageOf } from "../src/adapters/lark/normalise.ts";
import type { ChatAdapter } from "../src/core/adapter/contract.ts";
import { planForm } from "../src/core/adapter/forms.ts";
import { imageSize } from "../src/core/adapter/images.ts";
import {
  bmpPixels,
  checkedOutput,
  ImageSender,
  readScratchFile,
  rgbPng,
  SEND_IMAGE_MAX_EDGE,
  SEND_IMAGE_TAINTED_MAX_EDGE,
  SEND_IMAGE_TAINTED_SCALE,
  sendableType,
  stripImage,
  targetEdge,
} from "../src/core/adapter/imagesend.ts";
import {
  findResvg,
  type ImageTool,
  imageToolRules,
  NO_IMAGE_TOOL,
  platformImageTool,
  platformSvgTool,
  RESVG_DIRS,
  RESVG_MISSING,
  type SvgTool,
} from "../src/core/adapter/imagetool.ts";
import { ChatOut } from "../src/core/adapter/membership.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import {
  checkSvg,
  SEND_IMAGE_SVG_MAX_BYTES,
  SVG_MAX_ATTRIBUTES,
  SVG_MAX_ELEMENTS,
  SVG_MAX_FILTER_PRIMITIVES,
  svgRenderSize,
} from "../src/core/adapter/svg.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { macSandbox } from "../src/core/manifests/sandbox.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { getSession, insertEpisode, insertSession, openRegistry } from "../src/core/registry/index.ts";
import { Outbox } from "../src/core/replychecks/outbox.ts";
import { IMAGE_REFUSALS_PER_TURN } from "../src/core/replychecks/path.ts";
import { FUSHI_TOOLS } from "../src/core/sessions/profiles.ts";
import { pngChunk, realPng, structuralJpeg } from "./support/images.ts";
import { FakeLarkPlatform } from "./support/lark-platform.ts";
import { ALICE, DM, dm, finish, GROUP, grp, harness, started } from "./support/sessions-world.ts";

/** One command, as the tests' only child processes go: through the spawn helper. */
const run = async (argv: string[], timeoutMs = 20_000) => {
  const r = await spawnProcess(argv, { env: { kind: "allowlist" }, secrets: new Map(), timeoutMs });
  assert.equal(r.exitCode, 0, `${argv.join(" ")}: ${r.stderr.text}`);
  return r.stdout.text;
};
const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const has = (b: Buffer, s: string) => b.includes(Buffer.from(s, "latin1"));
/** The stripped bytes, or the test fails with the reason. */
const stripped = (b: Buffer, type: "image/png" | "image/jpeg"): Buffer => {
  const r = stripImage(b, type);
  assert.ok(r.ok, r.ok ? "" : r.reason);
  return r.bytes;
};
const strippedReason = (b: Buffer, type: "image/png" | "image/jpeg"): string => {
  const r = stripImage(b, type);
  return r.ok ? "" : r.reason;
};

/** A 24-bit BMP of `width` × `height`, top row first, as an image tool writes one. */
function bmp24(width: number, height: number): Buffer {
  const stride = Math.ceil((width * 3) / 4) * 4;
  const b = Buffer.alloc(54 + stride * height);
  b.write("BM", 0, "latin1");
  b.writeUInt32LE(b.length, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(width, 18);
  b.writeInt32LE(-height, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const p = 54 + y * stride + x * 3;
      b[p] = 90;
      b[p + 1] = (x * 3 + 1) & 0xff;
      b[p + 2] = (y * 5 + 3) & 0xff;
    }
  return b;
}

/** A PNG carrying metadata a session could hide data in, and bytes after its end. */
const leakyPng = (w: number, h: number) =>
  realPng(w, h, {
    chunks: [
      pngChunk("tEXt", Buffer.from("Comment\0SECRET-text", "latin1")),
      pngChunk("eXIf", Buffer.from("MM\0*\0\0\0\x08SECRET-exif", "latin1")),
      pngChunk("iTXt", Buffer.from("XML:com.adobe.xmp\0\0\0\0\0SECRET-xmp", "latin1")),
    ],
    trailing: Buffer.from("SECRET-trailing"),
  });

/**
 * An image tool stand-in that plays a careless re-encoder: it writes a fresh image of the size asked for
 * (the input's, or `maxEdge` on the long edge) and keeps metadata and trailing bytes, so only fushid's own
 * strip can take them away. `ignoreScale`: it writes the input's size whatever was asked.
 */
function fakeTool(o: { ignoreScale?: boolean; fail?: boolean } = {}) {
  const calls: Array<{ format: string; maxEdge?: number; quality?: number }> = [];
  const inputs: Buffer[] = [];
  const tool: ImageTool = {
    kind: "sips",
    async reencode(input, output, r) {
      calls.push({
        format: r.format,
        ...(r.maxEdge !== undefined ? { maxEdge: r.maxEdge } : {}),
        ...(r.quality !== undefined ? { quality: r.quality } : {}),
      });
      if (o.fail) return false;
      const bytes = readFileSync(input);
      inputs.push(bytes);
      const type = sendableType(bytes);
      if (type !== "image/png" && type !== "image/jpeg") return false;
      const size = imageSize(bytes, type) as { width: number; height: number };
      const scale =
        r.maxEdge !== undefined && !o.ignoreScale ? r.maxEdge / Math.max(size.width, size.height) : 1;
      const w = Math.round(size.width * scale);
      const h = Math.round(size.height * scale);
      writeFileSync(
        output,
        r.format === "bmp"
          ? bmp24(w, h)
          : r.format === "png"
            ? leakyPng(w, h)
            : structuralJpeg(w, h, {
                exif: "SECRET-exif",
                comment: "SECRET-com",
                trailing: Buffer.from("SECRET-trailing"),
              }),
      );
      return true;
    },
    async size() {
      return undefined;
    },
  };
  return { tool, calls, inputs };
}

/** An SVG renderer stand-in: a fresh PNG of the size asked for; the widths and heights it was asked for. */
function fakeSvg(o: { fail?: string } = {}) {
  const widths: number[] = [];
  const heights: number[] = [];
  const inputs: string[] = [];
  const svg: SvgTool = {
    kind: "resvg",
    async render(input, output, size) {
      widths.push(size.width);
      heights.push(size.height);
      inputs.push(readFileSync(input, "utf8"));
      if (o.fail) return { ok: false, reason: o.fail };
      writeFileSync(output, realPng(size.width, size.height));
      return { ok: true };
    },
  };
  return { svg, widths, heights, inputs };
}

/** A plain chart, as a session would write it. */
const CHART = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 800 400">',
  "<!-- error rate -->",
  '<defs><linearGradient id="g"><stop offset="0" stop-color="#2563eb"/></linearGradient></defs>',
  "<style><![CDATA[ .axis { stroke: #888; font-family: Helvetica, sans-serif } ]]></style>",
  '<rect width="800" height="400" fill="#fff"/>',
  '<g class="axis"><line x1="40" y1="360" x2="760" y2="360"/></g>',
  '<polyline points="40,300 200,200 400,250 760,100" fill="none" stroke="url(#g)" stroke-width="3"/>',
  '<use xlink:href="#g"/><text x="40" y="40" font-size="20" style="fill: url(\'#g\')">Errors &amp; 错误率 &#x2713;</text>',
  "</svg>",
].join("\n");

function senderWorld(
  o: { tool?: ImageTool; svg?: SvgTool; caps?: { imageSend?: boolean }; timeoutMs?: number } = {},
) {
  const root = tmp("fushi-sendimg-");
  const db = openRegistry(join(root, "registry", "fushi.sqlite"));
  const audit = new AuditLog(db);
  const adapter = new FakeAdapter({
    store: new RegistryAdapterStore(db),
    sink: () => {},
    ...(o.caps ? { capabilities: o.caps } : {}),
  });
  const scratch = join(root, "sessions", "S1", "tmp");
  mkdirSync(scratch, { recursive: true });
  const tmpDir = join(root, "run", "tmp", "fushi");
  const sender = new ImageSender({
    adapter: () => adapter,
    tool: o.tool ?? fakeTool().tool,
    ...(o.svg ? { svg: o.svg } : {}),
    tmpDir,
    audit,
    ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
  });
  const delivered: string[] = [];
  const facts: Array<{ sha256: string; outside: boolean }> = [];
  const send = (path: string | { svg?: string; path?: string }, tainted = false) =>
    sender.send({
      actor: "S1",
      chatId: f("dm"),
      scratch,
      ...(typeof path === "string" ? { path } : path),
      tainted: () => tainted,
      deliver: async (handle, fact) => {
        delivered.push(handle);
        facts.push(fact);
        return { ok: true, messageId: f(`sent-${delivered.length}`) };
      },
    });
  const audits = () =>
    (
      db
        .prepare(
          "SELECT decision, reason, refs FROM audit WHERE kind = 'session.image_send' ORDER BY audit_id",
        )
        .all() as Array<{ decision: string; reason: string | null; refs: string }>
    ).map((r) => ({ ...r, refs: JSON.parse(r.refs) as Record<string, unknown> }));
  return { root, db, adapter, scratch, tmpDir, sender, send, delivered, facts, audits };
}

describe("send_image: reading the file (safeguards §2.8)", () => {
  it("reads a regular file in the scratch folder once and hashes exactly what it read", () => {
    const w = senderWorld();
    const bytes = realPng(4, 3);
    mkdirSync(join(w.scratch, "out"));
    writeFileSync(join(w.scratch, "out", "chart.png"), bytes);
    for (const p of ["out/chart.png", join(w.scratch, "out", "chart.png")]) {
      const r = readScratchFile(w.scratch, p);
      assert.ok(r.ok, p);
      assert.equal(r.rel, join("out", "chart.png"));
      assert.equal(r.sha256, createHash("sha256").update(bytes).digest("hex"));
      assert.deepEqual(r.bytes, bytes);
    }
  });

  it("refuses a symlink, a hardlink, a FIFO, a folder, an empty or over-cap file, `..`, a path outside, a linked folder", async () => {
    const w = senderWorld();
    const outside = tmp("fushi-outside-");
    writeFileSync(join(outside, "secret.png"), realPng(2, 2));
    writeFileSync(join(w.scratch, "real.png"), realPng(2, 2));
    symlinkSync(join(outside, "secret.png"), join(w.scratch, "link.png"));
    symlinkSync(join(w.scratch, "real.png"), join(w.scratch, "inner-link.png"));
    writeFileSync(join(w.scratch, "hard.png"), realPng(2, 2));
    linkSync(join(w.scratch, "hard.png"), join(w.scratch, "hard2.png"));
    await run(["/usr/bin/mkfifo", join(w.scratch, "fifo.png")]);
    mkdirSync(join(w.scratch, "dir.png"));
    writeFileSync(join(w.scratch, "empty.png"), "");
    writeFileSync(join(w.scratch, "big.png"), Buffer.alloc(2048, 1));
    symlinkSync(outside, join(w.scratch, "via"));
    const refused = (p: string, re: RegExp, max?: number) => {
      const r = readScratchFile(w.scratch, p, max);
      assert.equal(r.ok, false, p);
      assert.match(r.ok ? "" : r.reason, re, p);
    };
    refused("link.png", /symbolic link/);
    refused("inner-link.png", /symbolic link/);
    refused("hard.png", /other hard links/);
    refused("fifo.png", /not a regular file/);
    refused("dir.png", /not a regular file/);
    refused("empty.png", /empty/);
    refused("big.png", /over the 0 MB cap/, 1024);
    refused("../secret.png", /`\.\.` isn't allowed/);
    refused("out/../../x.png", /`\.\.` isn't allowed/);
    refused(join(outside, "secret.png"), /only a file in your scratch folder/);
    refused("/etc/hosts", /only a file in your scratch folder/);
    refused("via/secret.png", /a folder on the way is a link/);
    refused("missing.png", /no such file/);
    // A name that only starts with dots is a name.
    writeFileSync(join(w.scratch, "..x.png"), realPng(2, 2));
    assert.ok(readScratchFile(w.scratch, "..x.png").ok);
  });
});

describe("send_image: formats, the strip, the sizes", () => {
  it("PNG and JPEG by their bytes; SVG is named as such", () => {
    assert.equal(sendableType(realPng(1, 1)), "image/png");
    assert.equal(sendableType(structuralJpeg(1, 1)), "image/jpeg");
    assert.equal(sendableType(Buffer.from("GIF89a\x01\0\x01\0")), undefined);
    assert.equal(sendableType(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")), undefined);
    assert.equal(
      sendableType(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>')),
      "svg",
    );
    assert.equal(sendableType(Buffer.from('﻿  <svg width="10"></svg>')), "svg");
    assert.equal(sendableType(Buffer.from("%PDF-1.7")), undefined);
  });

  it("a PNG is rebuilt from IHDR, PLTE, tRNS and re-deflated image data: no metadata, nothing after its end", () => {
    const leaky = leakyPng(5, 4);
    const out = stripped(leaky, "image/png");
    assert.ok(!has(out, "SECRET"), "no text, EXIF, XMP or trailing bytes");
    assert.deepEqual(out, realPng(5, 4), "exactly the image's own chunks, its data deflated again");
    assert.match(strippedReason(leaky.subarray(0, leaky.length - 30), "image/png"), /cut short|broken chunk/);
    const bad = Buffer.from(leaky);
    bad[45] = (bad[45] as number) ^ 0xff;
    assert.match(strippedReason(bad, "image/png"), /CRC/);
  });

  it("refused PNGs: a repeated IHDR, PLTE or tRNS, data that inflates past its size, an unknown critical chunk, a bad filter", () => {
    const base = realPng(4, 4);
    const ihdr = base.subarray(8, 33);
    const idatAt = 33;
    const withChunk = (c: Buffer) => Buffer.concat([base.subarray(0, idatAt), c, base.subarray(idatAt)]);
    assert.match(strippedReason(withChunk(ihdr), "image/png"), /header/);
    const plte = pngChunk("PLTE", Buffer.alloc(6, 1));
    assert.match(strippedReason(withChunk(Buffer.concat([plte, plte])), "image/png"), /palette/);
    const trns = pngChunk("tRNS", Buffer.alloc(6));
    assert.match(strippedReason(withChunk(Buffer.concat([trns, trns])), "image/png"), /transparency/);
    assert.match(strippedReason(withChunk(pngChunk("ABCD", Buffer.alloc(1))), "image/png"), /unknown ABCD/);
    // A 4×4 header over a 400×400 image's data: more than the header gives, refused before it is all inflated.
    const bomb = realPng(400, 400);
    const head = Buffer.from(bomb.subarray(0, 33));
    head.writeUInt32BE(4, 16);
    head.writeUInt32BE(4, 20);
    const lying = Buffer.concat([
      head.subarray(0, 29),
      pngChunk("IHDR", head.subarray(16, 29)).subarray(21),
      bomb.subarray(33),
    ]);
    assert.match(strippedReason(lying, "image/png"), /inflate|size/);
    // Bytes after the zlib stream inside IDAT don't survive: the data is deflated again.
    const row = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const raw = Buffer.concat([row, row, row, row]);
    const idat = pngChunk("IDAT", Buffer.concat([deflateSync(raw), Buffer.from("SECRET-inside-idat")]));
    const hidden = Buffer.concat([base.subarray(0, idatAt), idat, pngChunk("IEND", Buffer.alloc(0))]);
    assert.ok(!has(stripped(hidden, "image/png"), "SECRET"));
    const filtered = Buffer.from(raw);
    filtered[13] = 9;
    const badFilter = Buffer.concat([
      base.subarray(0, idatAt),
      pngChunk("IDAT", deflateSync(filtered)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
    assert.match(strippedReason(badFilter, "image/png"), /filter/);
  });

  it("a JPEG keeps an allowlist of segments: APPn and comments dropped, fill and what follows EOI gone", () => {
    const leaky = structuralJpeg(30, 20, {
      exif: "SECRET-exif",
      comment: "SECRET-com",
      trailing: Buffer.from("SECRET-trailing"),
    });
    const out = stripped(leaky, "image/jpeg");
    assert.ok(!has(out, "SECRET") && !has(out, "JFIF"));
    assert.ok(out.includes(Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78])), "the scan data");
    assert.deepEqual(out.subarray(-2), Buffer.from([0xff, 0xd9]));
    assert.deepEqual(imageSize(out, "image/jpeg"), { width: 30, height: 20 });
    // Fill bytes before the end marker are dropped.
    const filled = Buffer.concat([
      leaky.subarray(0, leaky.indexOf(Buffer.from([0xff, 0xd9]))),
      Buffer.from([0xff, 0xff, 0xff, 0xd9]),
    ]);
    assert.deepEqual(stripped(filled, "image/jpeg"), stripped(leaky, "image/jpeg"));
  });

  it("refused JPEGs: a marker off the allowlist, a four-component CMYK frame, 12 bits, a scan before its frame", () => {
    const at = (b: Buffer, marker: number) => b.indexOf(Buffer.from([0xff, marker]), 2);
    const j = structuralJpeg(8, 8);
    const insert = (seg: Buffer) => Buffer.concat([j.subarray(0, 2), seg, j.subarray(2)]);
    assert.match(strippedReason(insert(Buffer.from([0xff, 0xcc, 0, 4, 0, 0])), "image/jpeg"), /a cc segment/);
    assert.match(strippedReason(insert(Buffer.from([0xff, 0xc3, 0, 4, 0, 0])), "image/jpeg"), /a c3 segment/);
    const cmyk = Buffer.from(j);
    const sof = at(cmyk, 0xc0);
    const fourComponents = Buffer.concat([
      cmyk.subarray(0, sof),
      Buffer.from([0xff, 0xc0, 0, 20, 8, 0, 8, 0, 8, 4, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 4, 0x11, 0]),
      cmyk.subarray(sof + 2 + cmyk.readUInt16BE(sof + 2)),
    ]);
    assert.match(strippedReason(fourComponents, "image/jpeg"), /CMYK/);
    const twelve = Buffer.from(j);
    twelve[at(twelve, 0xc0) + 4] = 12;
    assert.match(strippedReason(twelve, "image/jpeg"), /8 bits/);
    const noFrame = Buffer.from(j);
    noFrame[at(noFrame, 0xc0) + 1] = 0xdb;
    assert.match(strippedReason(noFrame, "image/jpeg"), /scan before its frame/);
  });

  it("a clean image is scaled only past 4096 px; a tainted one always, to at most 1024 px and 0.8 of its size", () => {
    assert.equal(targetEdge(4096, 100, false), undefined);
    assert.equal(targetEdge(5000, 100, false), SEND_IMAGE_MAX_EDGE);
    assert.equal(targetEdge(800, 600, true), Math.floor(800 * SEND_IMAGE_TAINTED_SCALE));
    assert.equal(targetEdge(3000, 600, true), SEND_IMAGE_TAINTED_MAX_EDGE);
    assert.equal(targetEdge(64, 64, true), 51);
  });

  it("the tool's output is checked: its type and the pixel size asked for", () => {
    const size = { width: 100, height: 50 };
    assert.ok(checkedOutput(realPng(100, 50), "image/png", size, undefined).ok);
    assert.ok(checkedOutput(realPng(80, 40), "image/png", size, 80).ok);
    assert.match(JSON.stringify(checkedOutput(realPng(100, 50), "image/png", size, 80)), /100×50, not 80×40/);
    assert.match(JSON.stringify(checkedOutput(realPng(100, 50), "image/jpeg", size, undefined)), /format/);
  });
});

describe("send_image: the sender (re-encode, strip, upload, audit)", () => {
  it("a clean PNG goes out re-encoded at its size, stripped, as one upload; the audit names the hash and sizes, never the key", async () => {
    const t = fakeTool();
    const w = senderWorld({ tool: t.tool });
    const bytes = leakyPng(40, 30);
    writeFileSync(join(w.scratch, "chart.png"), bytes);
    const r = await w.send("chart.png");
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.note, `sent (message ${f("sent-1")})`);
    const [handle] = w.delivered;
    const up = w.adapter.uploads.get((handle as string).slice("fake:".length));
    assert.ok(up);
    assert.equal(up.mediaType, "image/png");
    assert.ok(!has(Buffer.from(up.bytes), "SECRET"), "no metadata and no trailing bytes went up");
    assert.deepEqual(imageSize(up.bytes, "image/png"), { width: 40, height: 30 });
    const [row] = w.audits();
    assert.equal(row?.decision, "sent");
    assert.equal(row?.refs.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.deepEqual(
      [row?.refs.widthIn, row?.refs.heightIn, row?.refs.widthOut, row?.refs.heightOut, row?.refs.scaled],
      [40, 30, 40, 30, false],
    );
    assert.equal(row?.refs.chatId, f("dm"));
    assert.equal(row?.refs.messageId, f("sent-1"));
    assert.ok(!JSON.stringify(row).includes((handle as string).slice(5)), "the audit holds no key");
    assert.deepEqual(readdirSync(w.tmpDir), [], "the temp folder is removed");
    // The decoder saw only the core's own reading of the session's bytes: no metadata, no trailing bytes.
    assert.deepEqual(t.inputs, [realPng(40, 30)]);
    assert.deepEqual(w.facts, [
      { sha256: createHash("sha256").update(Buffer.from(up.bytes)).digest("hex"), outside: false },
    ]);
    assert.equal(row?.refs.sha256Out, w.facts[0]?.sha256);
  });

  it("a JPEG goes out as a JPEG, stripped of EXIF, comments and trailing bytes", async () => {
    const w = senderWorld();
    writeFileSync(
      join(w.scratch, "photo.jpg"),
      structuralJpeg(64, 48, { exif: "SECRET-exif", trailing: Buffer.from("SECRET-trailing") }),
    );
    const r = await w.send("photo.jpg");
    assert.ok(r.ok, JSON.stringify(r));
    const up = [...w.adapter.uploads.values()][0];
    assert.equal(up?.mediaType, "image/jpeg");
    assert.ok(up && !has(Buffer.from(up.bytes), "SECRET"));
  });

  it("a tainted session's image: refused under 64 px, else scaled down, its low bits dropped, and sent as JPEG", async () => {
    const t = fakeTool();
    const w = senderWorld({ tool: t.tool });
    writeFileSync(join(w.scratch, "a.png"), realPng(500, 250));
    writeFileSync(join(w.scratch, "tiny.png"), realPng(63, 20));
    const tiny = await w.send("tiny.png", true);
    assert.match(tiny.ok ? "" : tiny.reason, /under 64 px/);
    const r = await w.send("a.png", true);
    assert.ok(r.ok, JSON.stringify(r));
    assert.match(r.note, /scaled to 400×200 as JPEG/);
    assert.deepEqual(t.calls, [
      { format: "bmp", maxEdge: 400 },
      { format: "jpeg", quality: 80 },
    ]);
    // What the encoder got: fushid's own PNG of the decoded pixels, every sample's three low bits `100`.
    const quantised = t.inputs[1] as Buffer;
    const px = bmpPixels(bmp24(400, 200)) as { rgb: Buffer };
    assert.deepEqual(quantised, rgbPng(400, 200, px.rgb, true));
    const up = [...w.adapter.uploads.values()][0];
    assert.equal(up?.mediaType, "image/jpeg");
    assert.deepEqual(imageSize(up?.bytes as Uint8Array, "image/jpeg"), { width: 400, height: 200 });
    assert.equal(w.audits().at(-1)?.refs.tainted, true);
    assert.equal(w.facts[0]?.outside, true);
  });

  it("the BMP reader takes the tool's 24- and 32-bit pixels (alpha over white) and nothing else", () => {
    const b = bmp24(3, 2);
    const px = bmpPixels(b);
    assert.deepEqual([px?.width, px?.height, px?.rgb.length], [3, 2, 18]);
    assert.deepEqual([...(px?.rgb.subarray(0, 3) ?? [])], [3, 1, 90]);
    const rle = Buffer.from(b);
    rle.writeUInt32LE(1, 30);
    assert.equal(bmpPixels(rle), undefined, "compressed");
    assert.equal(bmpPixels(b.subarray(0, 60)), undefined, "cut short");
    const q = rgbPng(1, 1, Buffer.from([0xff, 0x00, 0x13]), true);
    const raw = stripped(q, "image/png");
    assert.deepEqual(raw, q);
  });

  it("refused: another format by its bytes (whatever the name), an SVG with no resvg, a tool that didn't scale, a failed tool", async () => {
    const lazy = senderWorld({ tool: fakeTool({ ignoreScale: true }).tool });
    writeFileSync(join(lazy.scratch, "gif.png"), Buffer.from("GIF89a\x01\0\x01\0\0\0\0"));
    writeFileSync(
      join(lazy.scratch, "chart.png"),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40"></svg>'),
    );
    writeFileSync(join(lazy.scratch, "big.png"), realPng(500, 250));
    const gif = await lazy.send("gif.png");
    assert.match(gif.ok ? "" : gif.reason, /only PNG, JPEG and SVG/);
    const svg = await lazy.send("chart.png");
    assert.equal(svg.ok ? "" : svg.reason, RESVG_MISSING);
    assert.match(RESVG_MISSING, /brew install resvg/);
    const unscaled = await lazy.send("big.png", true);
    assert.match(unscaled.ok ? "" : unscaled.reason, /failed its check \(its decoded size\)/);
    const failing = senderWorld({ tool: fakeTool({ fail: true }).tool });
    writeFileSync(join(failing.scratch, "a.png"), realPng(4, 4));
    const failed = await failing.send("a.png");
    assert.match(failed.ok ? "" : failed.reason, /could not be re-encoded/);
    assert.equal(lazy.adapter.uploads.size + failing.adapter.uploads.size, 0, "nothing was uploaded");
    assert.deepEqual(
      lazy.audits().map((a) => a.decision),
      ["refused", "refused", "refused"],
    );
  });

  it("the key never reaches the session, not even in a failed send's reason", async () => {
    const w = senderWorld();
    writeFileSync(join(w.scratch, "a.png"), realPng(4, 4));
    const r = await w.sender.send({
      actor: "S1",
      chatId: f("dm"),
      scratch: w.scratch,
      path: "a.png",
      tainted: () => false,
      deliver: async (handle) => ({
        ok: false,
        reason: `refused: no such image ${handle} (${handle.slice(5)})`,
      }),
    });
    assert.equal(r.ok, false);
    assert.doesNotMatch(r.ok ? "" : r.reason, /img-\d/);
    assert.match(r.ok ? "" : r.reason, /\[image\]/);
  });

  it("one image decodes at a time across fushid; past the queue a send is refused; the timeout covers delivery", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const t = fakeTool();
    let decoding = 0;
    let most = 0;
    const slow: ImageTool = {
      kind: "sips",
      reencode: async (...a) => {
        decoding++;
        most = Math.max(most, decoding);
        await gate;
        const r = await t.tool.reencode(...a);
        decoding--;
        return r;
      },
      size: async () => undefined,
    };
    const w = senderWorld({ tool: slow });
    writeFileSync(join(w.scratch, "a.png"), realPng(8, 8));
    const sends = [w.send("a.png"), w.send("a.png"), w.send("a.png")];
    const fourth = await w.send("a.png");
    assert.match(fourth.ok ? "" : fourth.reason, /other images are being sent/);
    release();
    const done = await Promise.all(sends);
    assert.ok(done.every((r) => r.ok));
    assert.equal(most, 1, "never two decodes at once");

    const hung = new ImageSender({
      adapter: () => w.adapter,
      tool: t.tool,
      tmpDir: join(w.root, "tmp2"),
      audit: new AuditLog(w.db),
      timeoutMs: 50,
    });
    const late = await hung.send({
      actor: "S1",
      chatId: f("dm"),
      scratch: w.scratch,
      path: "a.png",
      tainted: () => false,
      deliver: () => new Promise(() => {}),
    });
    assert.match(late.ok ? "" : late.reason, /wasn't confirmed within 0.05 s: it may still arrive/);
  });

  it("the mark is read with the file, after the queue: one that rises during the wait takes the tainted path", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const t = fakeTool();
    let first = true;
    const slow: ImageTool = {
      kind: "sips",
      reencode: async (...a) => {
        if (first) {
          first = false;
          await gate;
        }
        return t.tool.reencode(...a);
      },
      size: async () => undefined,
    };
    const w = senderWorld({ tool: slow });
    writeFileSync(join(w.scratch, "a.png"), realPng(200, 100));
    const busy = w.send("a.png");
    let marked = false;
    const facts: Array<{ sha256: string; outside: boolean }> = [];
    const waiting = w.sender.send({
      actor: "S1",
      chatId: f("dm"),
      scratch: w.scratch,
      path: "a.png",
      tainted: () => marked,
      deliver: async (_handle, fact) => {
        facts.push(fact);
        return { ok: true, messageId: f("sent-late") };
      },
    });
    // While it waits for the queue, the session reads outside content (and could rewrite the file).
    await new Promise((r) => setImmediate(r));
    marked = true;
    release();
    await busy;
    const r = await waiting;
    assert.ok(r.ok, JSON.stringify(r));
    assert.match(r.note, /scaled to 160×80 as JPEG/);
    assert.deepEqual(t.calls.slice(-2), [
      { format: "bmp", maxEdge: 160 },
      { format: "jpeg", quality: 80 },
    ]);
    assert.deepEqual(
      facts.map((x) => x.outside),
      [true],
    );
    assert.equal(w.audits().at(-1)?.refs.tainted, true);
  });

  it("available only with the adapter's `images` facet and an image tool", () => {
    assert.equal(senderWorld().sender.available(), true);
    assert.equal(senderWorld({ caps: { imageSend: false } }).sender.available(), false);
    assert.equal(senderWorld({ tool: NO_IMAGE_TOOL }).sender.available(), false);
    assert.equal(platformImageTool({ secrets: () => new Map(), platform: "linux" }).kind, "none");
  });
});

describe("send_image: the adapters' `images` facet", () => {
  it("the fake: present exactly when `imageSend` is; an image send must name one of its uploads", async () => {
    const db = openRegistry(join(tmp("fushi-facet-"), "r.sqlite"));
    const on = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: () => {} });
    const off = new FakeAdapter({
      store: new RegistryAdapterStore(db),
      sink: () => {},
      capabilities: { imageSend: false },
    });
    assert.ok(on.images);
    assert.equal(off.images, undefined);
    on.addDm("dm", "owner", "home");
    const handle = await (on.images as NonNullable<FakeAdapter["images"]>).uploadImage(
      realPng(2, 2),
      "image/png",
    );
    const sent = await on.send({ kind: "chat", chatId: f("dm") }, { form: "image", image: handle });
    assert.equal(on.sent.at(-1)?.message.form, "image");
    assert.ok(sent.messageId);
    await assert.rejects(
      on.send({ kind: "chat", chatId: f("dm") }, { form: "image", image: f("img-99") }),
      /uploaded/,
    );
    await assert.rejects(on.edit(f("dm"), sent.messageId, { form: "text", text: "x" }));
    assert.equal(planForm({ form: "image", image: handle }, off.capabilities), undefined, "no stand-in text");
  });

  it("Lark: uploads to /open-apis/im/v1/images (type message), sends an image message, reads its own back without the key", async () => {
    const db = openRegistry(join(tmp("fushi-lark-img-"), "r.sqlite"));
    const platform = new FakeLarkPlatform();
    const adapter = new LarkAdapter({
      appId: "cli_0123456789abcdef",
      sdk: platform.sdk(),
      store: new RegistryAdapterStore(db),
      sink: () => {},
      watch: false,
    });
    assert.equal(adapter.capabilities.imageSend, true);
    const handle = await adapter.images.uploadImage(realPng(2, 2), "image/png");
    assert.match(handle, /^lark:img_v3_\d+$/);
    assert.deepEqual(platform.calls.find((c) => c.api === "image.create")?.payload, {
      data: { image_type: "message" },
    });
    assert.deepEqual([...platform.uploads.values()][0], realPng(2, 2));
    const rendered = renderMessage(
      { form: "image", image: handle },
      (r) => r.slice(5),
      () => undefined,
    );
    assert.deepEqual(rendered, { msgType: "image", content: JSON.stringify({ image_key: handle.slice(5) }) });
    assert.throws(
      () =>
        renderMessage(
          { form: "image", image: 'lark:img_x","a":"b' },
          (r) => r.slice(5),
          () => undefined,
        ),
      /not an image key's shape/,
    );
    assert.ok(IMAGE_KEY.test("img_v3_02ab-cd_EF"));
    await adapter.send({ kind: "dm", personId: "lark:on_owner" }, { form: "image", image: handle });
    const create = platform.calls.filter((c) => c.api === "message.create").at(-1)?.payload as {
      data: { msg_type: string; content: string };
    };
    assert.equal(create.data.msg_type, "image");
    // FUSHI's own image read back (a quote, `chat_history`): `[image]`, no reference holding the key.
    const own = ownMessageOf({
      message_id: "om_1",
      chat_id: "oc_dm",
      msg_type: "image",
      body: { content: JSON.stringify({ image_key: "img_v3_7" }) },
    });
    assert.deepEqual([own?.contentType, own?.attachments, own?.text], ["image", [], ""]);
    assert.ok(!JSON.stringify(own).includes("img_v3_7"));
    // A refusal names Lark's code and the permission the app lacks, and an aborted upload doesn't start.
    platform.refuseUpload = true;
    await assert.rejects(adapter.images.uploadImage(realPng(2, 2), "image/png"), /99991672.*im:resource/);
    await assert.rejects(
      adapter.images.uploadImage(realPng(2, 2), "image/png", { signal: AbortSignal.abort() }),
      /abort/i,
    );
    await adapter.stop();
  });
});

describe("send_image: SVG, checked by fushid and rendered by resvg (safeguards §2.8)", () => {
  const svg = (body: string, root = 'viewBox="0 0 800 400"') =>
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${root}>${body}</svg>`;
  const refused = (text: string, why: RegExp) => {
    const r = checkSvg(text);
    assert.ok(!r.ok, `refused: ${text.slice(0, 120)}`);
    assert.match(r.reason, why);
  };

  it("a plain chart is accepted, and its size read from the viewBox, or from width and height in px", () => {
    assert.deepEqual(checkSvg(CHART), { ok: true, width: 800, height: 400 });
    assert.deepEqual(checkSvg(svg("", 'width="640px" height="320" viewBox="0 0 10 5"')), {
      ok: true,
      width: 640,
      height: 320,
    });
    assert.deepEqual(checkSvg(`﻿${svg("", 'viewBox=" 0,0,300,150 "')}`), {
      ok: true,
      width: 300,
      height: 150,
    });
    refused(svg("", 'width="100%" viewBox="0 0 300 150"'), /width or height that isn't in px/);
    refused(svg("", 'preserveAspectRatio="none"'), /size can't be read: give its root a viewBox/);
  });

  it("refused: a DOCTYPE, an entity, a processing instruction, an undefined entity reference", () => {
    refused(`<!DOCTYPE svg [<!ENTITY x "y">]>${svg("&x;")}`, /a DOCTYPE/);
    refused(`<!ENTITY x SYSTEM "file:///etc/passwd">${svg("")}`, /an entity declaration/);
    refused(`<?xml-stylesheet href="http://evil.example/a.css"?>${svg("")}`, /a processing instruction/);
    refused(`${svg("")}<?xml version="1.0"?>`, /a processing instruction/);
    refused(svg("<text>&nbsp;</text>"), /an entity XML doesn't define/);
    refused(svg('<text x="&foo;">a</text>'), /an entity XML doesn't define/);
  });

  it("refused: every external reference: href, xlink:href, <image>, <use>, <a>, <feImage>, a data URI", () => {
    refused(svg('<image href="http://evil.example/x.png" width="9" height="9"/>'), /href/);
    refused(svg('<image xlink:href="file:///Users/me/.ssh/id_rsa"/>'), /href/);
    refused(svg('<use href="other.svg#a"/>'), /href/);
    refused(svg('<a href="https://evil.example"><text>x</text></a>'), /href/);
    refused(svg('<filter id="f"><feImage href="/etc/hosts"/></filter>'), /href/);
    refused(svg('<image href="data:image/png;base64,iVBORw0KGgo="/>'), /href/);
    // Another prefix bound to XLink, and a reference spelt with character references.
    refused(svg('<use xmlns:l="http://www.w3.org/1999/xlink" l:href="x.svg#a"/>'), /href/);
    refused(svg('<use href="&#104;ttp://evil.example/#a"/>'), /href/);
    // A fragment of this document is fine.
    assert.ok(checkSvg(svg('<g id="a"/><use href="#a"/><use xlink:href=" #a "/>')).ok);
  });

  it("refused: url() that isn't url(#id), in an attribute, a style or a <style>; @import; a CSS escape", () => {
    refused(svg('<rect fill="url(http://evil.example/p.svg#g)"/>'), /url\(\) that isn't url\(#id\)/);
    refused(svg("<rect style=\"fill: URL( '/etc/hosts' )\"/>"), /url\(\)/);
    refused(svg("<style>rect { fill: url(data:image/png;base64,AAAA) }</style>"), /url\(\)/);
    refused(svg("<style><![CDATA[ @import 'http://evil.example/a.css'; ]]></style>"), /an @import/);
    refused(svg("<style>@font-face { font-family: x }</style>"), /an @font-face/);
    refused(svg('<rect style="fill: \\75 rl(x)"/>'), /a backslash in CSS/);
    refused(svg('<rect fill="u&#114;l(http://evil.example)"/>'), /url\(\)/);
    assert.ok(checkSvg(svg('<rect fill="url(#g)" style="stroke: url(\'#g\')"/>')).ok);
  });

  it("refused: <foreignObject>, <script>, on… attributes, animation, xml:base, other namespaces, a bad root", () => {
    refused(
      svg(
        '<foreignObject width="9" height="9"><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>',
      ),
      /foreignObject/,
    );
    refused(svg("<script>alert(1)</script>"), /a <script>/);
    refused(svg("<svg:script>alert(1)</svg:script>"), /a <script>/);
    refused(svg('<rect onload="alert(1)"/>'), /an event attribute \(onload\)/);
    refused(svg("", 'viewBox="0 0 8 4" onclick="x()"'), /an event attribute/);
    refused(svg('<set attributeName="href" to="http://evil.example"/>'), /an animation/);
    refused(svg('<animate attributeName="x" values="0;1"/>'), /an animation/);
    refused(svg("", 'viewBox="0 0 8 4" xml:base="http://evil.example/"'), /xml:base/);
    refused(svg('<h:iframe xmlns:h="http://www.w3.org/1999/xhtml"/>'), /another namespace/);
    refused('<html><svg viewBox="0 0 8 4"/></html>', /a root other than <svg>/);
    refused(`${svg("")}<svg viewBox="0 0 8 4"/>`, /after its root/);
    refused(svg("<g><rect></g>"), /an end tag that doesn't match/);
    refused(svg("<g>"), /an end tag that doesn't match|unclosed/);
    refused('<svg viewBox="0 0 8 4" x="1" x="2"/>', /a repeated attribute/);
  });

  it("the render size, both edges: 2× within the edge and pixel caps", () => {
    assert.deepEqual(svgRenderSize({ width: 800, height: 400 }, 4096, 25_000_000), {
      width: 1600,
      height: 800,
    });
    assert.deepEqual(svgRenderSize({ width: 3000, height: 1000 }, 4096, 25_000_000), {
      width: 4096,
      height: 1365,
    });
    assert.deepEqual(svgRenderSize({ width: 4000, height: 4000 }, 8000, 25_000_000), {
      width: 5000,
      height: 5000,
    });
    assert.equal(svgRenderSize({ width: 1e-9, height: 1e-9 }, 4096, 25_000_000), undefined);
  });

  it("the size is resvg's: width and height only in px or absent (no mm, %, em, pt), names case-sensitive, numbers strict", () => {
    // The review's probes: each made resvg allocate gigabytes while the check fell back to the viewBox.
    for (const root of [
      'width="800" height="20000mm" viewBox="0 0 800 400"',
      'width="4" height="100%" viewBox="0 0 800 400"',
      'viewbox="0 0 800 400" width="1" height="30em"',
      'height="6000pt" viewBox="0 0 800 400"',
      'width="10cm" viewBox="0 0 800 400"',
      'width="0x320" height="400"',
      'width="Infinity" height="400"',
      'width="" height="400" viewBox="0 0 800 400"',
      'width="-800" height="400"',
    ])
      refused(svg("", root), /width or height that isn't in px/);
    // `viewbox` isn't `viewBox`, nor `Width` `width`: resvg doesn't read them, so neither does the check.
    refused(svg("", 'viewbox="0 0 800 400"'), /size can't be read/);
    refused(svg("", 'Width="800" Height="400"'), /size can't be read/);
    refused(svg("", 'viewBox="0 0 0x320 400"'), /size can't be read/);
    refused(svg("", 'viewBox="0 0 800"'), /size can't be read/);
    // One edge given: the other from the viewBox's ratio, as resvg takes it.
    assert.deepEqual(checkSvg(svg("", 'width="400" viewBox="0 0 800 400"')), {
      ok: true,
      width: 400,
      height: 200,
    });
    assert.deepEqual(checkSvg(svg("", 'height="100px" viewBox="0,0,800,400"')), {
      ok: true,
      width: 200,
      height: 100,
    });
  });

  it("refused: CSS split across a <style>'s text and CDATA pieces, or with a comment in it (the review's repros)", () => {
    refused(
      svg(
        '<style>@imp<![CDATA[ort]]> "http://evil.example/a.css"; rect{fill:u<![CDATA[rl(]]>/etc/hosts)}</style>',
      ),
      /an @import/,
    );
    refused(svg("<style>rect{fill:u<![CDATA[rl(]]>/etc/hosts)}</style>"), /url\(\)/);
    refused(svg('<style>@imp<!-- -->ort "http://evil.example/a.css";</style>'), /a comment inside <style>/);
    refused(svg("<style>rect{fill:u<!--x-->rl(/etc/hosts)}</style>"), /a comment inside <style>/);
    refused(svg("<style>@imp/**/ort 'a.css';</style>"), /an @import/);
    refused(svg("<style>rect{fill:u&#114;l(/etc/hosts)}</style>"), /url\(\)/);
    refused(svg("<style><g/></style>"), /an element inside <style>/);
    assert.ok(checkSvg(svg("<style>.a{fill:<![CDATA[url(#g)]]>}</style><g class='a'/>")).ok);
  });

  it("refused: past the CPU caps: elements, attributes per element, filter primitives, costly filter values", () => {
    refused(svg("<g/>".repeat(SVG_MAX_ELEMENTS)), new RegExp(`more than ${SVG_MAX_ELEMENTS} elements`));
    const attrs = Array.from({ length: SVG_MAX_ATTRIBUTES + 1 }, (_, i) => `a${i}="1"`).join(" ");
    refused(svg(`<g ${attrs}/>`), /more than 64 attributes on one element/);
    refused(
      svg(`<filter id="f">${"<feOffset/>".repeat(SVG_MAX_FILTER_PRIMITIVES + 1)}</filter>`),
      /more than 32 filter primitives/,
    );
    refused(svg('<filter id="f"><feTurbulence numOctaves="9"/></filter>'), /numoctaves past 8/);
    refused(svg('<filter id="f"><feMorphology radius="10 51"/></filter>'), /radius past 50/);
    refused(svg('<filter id="f"><feGaussianBlur stdDeviation="1000"/></filter>'), /stddeviation past 100/);
    refused(svg('<filter id="f"><feDropShadow stdDeviation="0x10"/></filter>'), /stddeviation past 100/);
    refused(svg('<filter id="f"><feConvolveMatrix order="99" kernelMatrix="1"/></filter>'), /order past 5/);
    assert.ok(
      checkSvg(
        svg(
          '<filter id="f"><feTurbulence numOctaves="4"/><feMorphology radius="2 3"/><feGaussianBlur stdDeviation="4"/><feConvolveMatrix order="3" kernelMatrix="0 0 0 0 1 0 0 0 0"/></filter>',
        ),
      ).ok,
    );
  });

  it("an SVG file and an inline SVG render at 2× and go out as a PNG at that size; both or neither is refused", async () => {
    const t = fakeTool();
    const s = fakeSvg();
    const w = senderWorld({ tool: t.tool, svg: s.svg });
    writeFileSync(join(w.scratch, "chart.svg"), CHART);
    const file = await w.send("chart.svg");
    assert.ok(file.ok, JSON.stringify(file));
    const inline = await w.send({ svg: CHART });
    assert.ok(inline.ok, JSON.stringify(inline));
    assert.deepEqual(s.widths, [1600, 1600]);
    assert.deepEqual(s.heights, [800, 800], "both edges are given to resvg");
    assert.deepEqual(s.inputs, [CHART, CHART], "resvg renders exactly the text fushid checked");
    // Its PNG takes the PNG path: the decoder sees the core's strip of it, at its size, not scaled.
    assert.deepEqual(t.calls, [{ format: "png" }, { format: "png" }]);
    const ups = [...w.adapter.uploads.values()];
    assert.deepEqual(
      ups.map((u) => [u.mediaType, imageSize(u.bytes, "image/png")]),
      [
        ["image/png", { width: 1600, height: 800 }],
        ["image/png", { width: 1600, height: 800 }],
      ],
    );
    const [a, b] = w.audits();
    assert.deepEqual(
      [a?.refs.typeIn, a?.refs.rel, a?.refs.widthIn, a?.refs.widthOut],
      ["image/svg+xml", "chart.svg", 1600, 1600],
    );
    assert.deepEqual([b?.refs.inline, b?.refs.rel], [true, undefined]);
    assert.equal(b?.refs.sha256, createHash("sha256").update(CHART).digest("hex"));
    const both = await w.send({ svg: CHART, path: "chart.svg" });
    assert.match(both.ok ? "" : both.reason, /exactly one of the two/);
    const neither = await w.send({});
    assert.match(neither.ok ? "" : neither.reason, /exactly one of the two/);
    assert.deepEqual(readdirSync(w.tmpDir), [], "the temp folders are removed");
  });

  it("refused before resvg runs: an SVG over the cap, inline or in a file, one that fails the check, or not UTF-8", async () => {
    const s = fakeSvg();
    const w = senderWorld({ svg: s.svg });
    const big = svg(`<desc>${"x".repeat(SEND_IMAGE_SVG_MAX_BYTES)}</desc>`);
    const inline = await w.send({ svg: big });
    assert.match(inline.ok ? "" : inline.reason, /over the 2 MB cap/);
    writeFileSync(join(w.scratch, "big.svg"), big);
    const file = await w.send("big.svg");
    assert.match(file.ok ? "" : file.reason, /over the 2 MB cap/);
    const evil = await w.send({ svg: svg('<image href="https://evil.example/x.png"/>') });
    assert.match(evil.ok ? "" : evil.reason, /href.*isn't rendered/);
    writeFileSync(
      join(w.scratch, "latin.svg"),
      Buffer.concat([Buffer.from(svg("<text>")), Buffer.from([0xe9]), Buffer.from("</text></svg>")]),
    );
    const latin = await w.send("latin.svg");
    assert.match(latin.ok ? "" : latin.reason, /isn't UTF-8|isn't rendered/);
    assert.deepEqual(s.widths, [], "resvg never ran");
    assert.equal(w.adapter.uploads.size, 0);
  });

  it("a tainted session's SVG: rendered, then through the tainted pipeline (scaled, JPEG)", async () => {
    const t = fakeTool();
    const w = senderWorld({ tool: t.tool, svg: fakeSvg().svg });
    const r = await w.send({ svg: CHART }, true);
    assert.ok(r.ok, JSON.stringify(r));
    assert.match(r.note, /scaled to 1024×512 as JPEG/);
    assert.deepEqual(t.calls, [
      { format: "bmp", maxEdge: 1024 },
      { format: "jpeg", quality: 80 },
    ]);
    assert.equal([...w.adapter.uploads.values()][0]?.mediaType, "image/jpeg");
  });

  it("no resvg: refused with the install hint; resvg is looked for only as a real file in Homebrew's and /usr/local's bin", async () => {
    const w = senderWorld({ svg: fakeSvg({ fail: RESVG_MISSING }).svg });
    const r = await w.send({ svg: CHART });
    assert.equal(r.ok ? "" : r.reason, RESVG_MISSING);
    assert.deepEqual(RESVG_DIRS, ["/opt/homebrew/bin", "/usr/local/bin"]);
    const empty = tmp("fushi-resvg-none-");
    assert.equal(findResvg([empty]), undefined);
    mkdirSync(join(empty, "resvg"));
    assert.equal(findResvg([empty]), undefined, "a folder named resvg isn't it");
    const missing = platformSvgTool({
      secrets: () => new Map(),
      platform: "darwin",
      resvgDirs: [tmp("fushi-resvg-none-")],
    });
    const dir = tmp("fushi-resvg-call-");
    writeFileSync(join(dir, "in.svg"), CHART);
    assert.deepEqual(
      await missing.render(join(dir, "in.svg"), join(dir, "out.png"), { width: 1600, height: 800 }),
      {
        ok: false,
        reason: RESVG_MISSING,
      },
    );
    assert.ok(!existsSync(join(dir, "out.png")));
  });
});

describe("send_image: the session's tool", () => {
  function world(caps: { imageSend?: boolean } = {}) {
    const root = tmp("fushi-sendimg-sess-");
    const db = openRegistry(join(root, "r.sqlite"));
    const adapter = new FakeAdapter({
      store: new RegistryAdapterStore(db),
      sink: () => {},
      capabilities: caps,
    });
    const audit = new AuditLog(db);
    const t = fakeTool();
    const svg = fakeSvg();
    const imageSend = new ImageSender({
      adapter: () => adapter,
      tool: t.tool,
      svg: svg.svg,
      tmpDir: join(root, "tmp"),
      audit,
    });
    const h = harness({ extra: { imageSend } });
    return { h, adapter, calls: t.calls, widths: svg.widths };
  }
  const scratchOf = (h: ReturnType<typeof harness>, sid: string) => join(h.paths.sessionsDir, sid, "tmp");

  it("owner sessions only, and only with the facet; the profile lists it, a job run doesn't", async () => {
    assert.ok(FUSHI_TOOLS.owner.includes("send_image"));
    assert.ok(!FUSHI_TOOLS.group.includes("send_image"));
    assert.ok(!FUSHI_TOOLS.coding.includes("send_image"));
    const w = world();
    const { q } = await started(w.h, "E1", dm("draw it"));
    assert.ok(q.toolNames().includes("send_image"));
    const g = await started(w.h, "G1", grp("@FUSHI draw it"));
    assert.ok(!g.q.toolNames().includes("send_image"), "no group session has it");
    const bare = world({ imageSend: false });
    const b = await started(bare.h, "E1", dm("draw it"));
    assert.ok(!b.q.toolNames().includes("send_image"), "without the adapter's facet the tool isn't offered");
  });

  it("sends into the owner's DM; the session sees `sent` and the message ID, never the key", async () => {
    const w = world();
    const { q, sid } = await started(w.h, "E1", dm("draw the error rate"));
    writeFileSync(join(scratchOf(w.h, sid), "chart.png"), leakyPng(60, 40));
    const r = await q.tool("send_image", { path: "chart.png" });
    assert.ok(!r.isError, r.text);
    const sent = w.h.chat.sent.at(-1);
    assert.equal(sent?.chatId, DM);
    assert.equal(sent?.message.form, "image");
    const handle = sent?.message.form === "image" ? sent.message.image : "";
    assert.match(r.text, /^sent \(message lark:om_sent\d+\)$/);
    assert.ok(
      !r.text.includes(handle) && !r.text.includes(handle.slice(5)),
      "the tool's answer holds no key",
    );
    const missing = await q.tool("send_image", { path: "../../registry/fushi.sqlite" });
    assert.ok(missing.isError);
    assert.match(missing.text, /^not sent: `\.\.` isn't allowed/);
    await finish(w.h, q, sid);
  });

  it("an inline SVG is sent from a clean session, which stays clean; `path` and `svg` together or neither are refused", async () => {
    const w = world();
    const { q, sid } = await started(w.h, "E1", dm("chart the error rate"));
    assert.equal((await q.pre("mcp__fushi__send_image", { svg: CHART }, "t1")).permissionDecision, "allow");
    const r = await q.tool("send_image", { svg: CHART });
    assert.ok(!r.isError, r.text);
    assert.match(r.text, /^sent \(message lark:om_sent\d+\)$/);
    await q.hook("PostToolUse", {
      tool_name: "mcp__fushi__send_image",
      tool_input: { svg: CHART },
      tool_use_id: "t1",
      tool_response: r.text,
    });
    assert.equal(getSession(w.h.db, sid)?.outsideContent, false, "writing and sending a chart doesn't mark");
    assert.deepEqual(w.widths, [1600]);
    const sent = w.h.chat.sent.at(-1)?.message;
    assert.equal(sent?.form === "image" ? sent.outside : undefined, false);
    writeFileSync(join(scratchOf(w.h, sid), "chart.svg"), CHART);
    const both = await q.tool("send_image", { svg: CHART, path: "chart.svg" });
    assert.ok(both.isError);
    assert.match(both.text, /^not sent: .*exactly one of the two/);
    const neither = await q.tool("send_image", {});
    assert.match(neither.text, /^not sent: .*exactly one of the two/);
    const file = await q.tool("send_image", { path: "chart.svg" });
    assert.ok(!file.isError, file.text);
    await finish(w.h, q, sid);
  });

  it("a tainted owner session's image is scaled down", async () => {
    const w = world();
    const { q, sid } = await started(
      w.h,
      "E1",
      dm("chart this", { quoted: { sender: ALICE, senderIsOwner: false, text: "alert text" } }),
    );
    writeFileSync(join(scratchOf(w.h, sid), "chart.png"), realPng(1000, 500));
    const r = await q.tool("send_image", { path: "chart.png" });
    assert.ok(!r.isError, r.text);
    assert.match(r.text, /scaled to 800×400 as JPEG/);
    assert.deepEqual(w.calls, [
      { format: "bmp", maxEdge: 800 },
      { format: "jpeg", quality: 80 },
    ]);
    // Its outbox facts say so, for `/fushi send`'s line.
    const sent = w.h.chat.sent.at(-1)?.message;
    assert.equal(sent?.form === "image" ? sent.outside : undefined, true);
  });

  it("one send_image in flight per session, its message reserved before the read, and a cap on refusals", async () => {
    const w = world();
    const { q, sid } = await started(w.h, "E1", dm("draw three"));
    writeFileSync(join(scratchOf(w.h, sid), "a.png"), realPng(8, 8));
    const [one, two] = await Promise.all([
      q.tool("send_image", { path: "a.png" }),
      q.tool("send_image", { path: "a.png" }),
    ]);
    assert.ok(!one.isError, one.text);
    assert.match(two.text, /another image is still being sent/);
    for (let i = 1; i < IMAGE_REFUSALS_PER_TURN; i++)
      assert.match((await q.tool("send_image", { path: "missing.png" })).text, /no such file/);
    const capped = await q.tool("send_image", { path: "a.png" });
    assert.match(capped.text, /refused 5 times this turn/);
    assert.equal(w.h.chat.sent.filter((s) => s.message.form === "image").length, 1);
  });

  it("no session tool reaches a group with an image: `reply` refuses the form, `post_to_group` has none", async () => {
    const w = world();
    const g = await started(w.h, "G1", grp("@FUSHI draw it"));
    const r = await g.q.tool("reply", { form: "image", text: "x" });
    assert.ok(r.isError);
    assert.match(r.text, /images aren't sent from here/);
    const o = await started(w.h, "E1", dm("post it to the team"));
    const own = await o.q.tool("reply", { form: "image" });
    assert.match(own.text, /goes out with `send_image`/);
    assert.ok(w.h.chat.sent.every((s) => s.message.form !== "image"));
    assert.equal(GROUP.startsWith("lark:"), true);
  });
});

describe("send_image: the outbox's backstop", () => {
  it("a session's image goes only into its own DM; to a group only as fushid's forward on the owner's instruction", async () => {
    const root = tmp("fushi-outbox-img-");
    const db = openRegistry(join(root, "r.sqlite"));
    const adapter = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: () => {} });
    await adapter.start();
    adapter.addDm("dm", "owner", "home");
    adapter.addGroup("team", { members: { owner: "home", bob: "home" } });
    const acl = aclSchema(["fake"]).parse({
      owner: { id: f("owner"), tenantId: f("home") },
      chats: [{ id: f("team"), answer: "everyone", mode: "mention" }],
    });
    const at = new Date("2026-11-20T10:00:00Z");
    for (const [sid, chat, profile] of [
      ["S1", f("dm"), "owner"],
      ["G1", f("team"), "group"],
    ] as const) {
      insertEpisode(db, { episodeId: `E-${sid}`, chatId: chat, at });
      insertSession(db, {
        sessionId: sid,
        chatId: chat,
        episodeId: `E-${sid}`,
        profile,
        model: "m",
        cwd: "/",
        dial: "relaxed",
        at,
      });
    }
    const outbox = new Outbox({
      db,
      out: new ChatOut({ adapter: () => adapter as ChatAdapter, acl: () => acl }),
      audit: new AuditLog(db),
      resendWithinMs: () => 60_000,
    });
    const handle = await (adapter.images as NonNullable<FakeAdapter["images"]>).uploadImage(
      realPng(2, 2),
      "image/png",
    );
    const image = { form: "image" as const, image: handle };
    const dmSend = await outbox.send({ kind: "chat", chatId: f("dm") }, image, {
      origin: "session",
      sessionId: "S1",
    });
    assert.ok(dmSend.ok, JSON.stringify(dmSend));
    for (const [target, sid] of [
      [f("team"), "S1"],
      [f("team"), "G1"],
      [f("dm"), "G1"],
    ] as const) {
      const r = await outbox.send({ kind: "chat", chatId: target }, image, {
        origin: "session",
        sessionId: sid,
      });
      assert.equal(r.ok, false, `${sid} → ${target}`);
      assert.match(r.ok ? "" : r.reason, /only into its own DM/);
    }
    const unasked = await outbox.send({ kind: "chat", chatId: f("team") }, image, { origin: "fushid" });
    assert.equal(unasked.ok, false);
    const forward = await outbox.send({ kind: "chat", chatId: f("team") }, image, {
      origin: "fushid",
      ownerInstructed: true,
    });
    assert.ok(forward.ok, JSON.stringify(forward));
    assert.deepEqual(
      adapter.sent.filter((s) => s.message.form === "image").map((s) => s.chat),
      ["dm", "team"],
    );
  });
});

describe("send_image: the real image tool", () => {
  // `sips` takes well under a second on an idle Mac, but on a loaded one (an endpoint scanner checking
  // every new process) a re-encode ran past the 20 s fushid gives it (imagetool.ts `REENCODE_TIMEOUT_MS`),
  // a product limit these tests don't check. They pass their own: a minute a re-encode, two a send, and
  // five a test.
  const SIPS_MS = 60_000;
  const realTool = () =>
    platformImageTool({ secrets: () => new Map(), platform: "darwin", timeoutMs: SIPS_MS });
  /** A PNG and a JPEG, each with metadata and trailing bytes, made by the real `sips` from a gradient. */
  async function fixtures(dir: string) {
    const png = leakyPng(300, 200);
    writeFileSync(join(dir, "meta.png"), png);
    await run([
      "/usr/bin/sips",
      "-s",
      "format",
      "jpeg",
      join(dir, "meta.png"),
      "--out",
      join(dir, "base.jpg"),
    ]);
    const base = readFileSync(join(dir, "base.jpg"));
    const exif = Buffer.from("Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x0e\0\x02\0\0\0\x0cSECRET-exif\0", "latin1");
    const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, 0]), exif]);
    app1.writeUInt16BE(exif.length + 2, 2);
    const com = Buffer.concat([Buffer.from([0xff, 0xfe, 0, 12]), Buffer.from("SECRET-com", "latin1")]);
    writeFileSync(
      join(dir, "meta.jpg"),
      Buffer.concat([base.subarray(0, 2), app1, com, base.subarray(2), Buffer.from("SECRET-trailing")]),
    );
  }

  it("[mac] sips re-encodes; fushid's strip leaves no metadata or trailing bytes in a PNG or a JPEG", {
    skip: !existsSync("/usr/bin/sips") && "sips is macOS's",
    timeout: 5 * SIPS_MS,
  }, async () => {
    const w = senderWorld({ tool: realTool(), timeoutMs: 2 * SIPS_MS });
    await fixtures(w.scratch);
    for (const [name, type] of [
      ["meta.png", "image/png"],
      ["meta.jpg", "image/jpeg"],
    ] as const) {
      const fixture = readFileSync(join(w.scratch, name));
      for (const s of ["SECRET-exif", "SECRET-trailing"]) assert.ok(has(fixture, s), `${name} carries ${s}`);
      const r = await w.send(name);
      assert.ok(r.ok, `${name}: ${JSON.stringify(r)}`);
      const up = [...w.adapter.uploads.values()].at(-1);
      assert.equal(up?.mediaType, type);
      const out = Buffer.from(up?.bytes as Uint8Array);
      assert.ok(!has(out, "SECRET"), `${name}: no metadata, no trailing bytes`);
      assert.equal(sendableType(out), type);
      assert.deepEqual(imageSize(out, type), { width: 300, height: 200 });
      if (type === "image/jpeg")
        assert.deepEqual(stripped(out, type), out, `${name}: already the image alone`);
      // What goes up still decodes.
      const back = join(w.root, `back-${name}`);
      writeFileSync(back, out);
      await run(["/usr/bin/sips", "-s", "format", "bmp", back, "--out", `${back}.bmp`]);
      const probe = await run(["/usr/bin/sips", "-g", "pixelWidth", "-g", "pixelHeight", `${back}.bmp`]);
      assert.match(probe, /pixelWidth: 300\s+pixelHeight: 200/, `${name} decodes`);
    }
  });

  it("[mac] a tainted session's image goes out scaled, as JPEG, and an LSB pattern in it comes back at chance", {
    skip: !existsSync("/usr/bin/sips") && "sips is macOS's",
    timeout: 5 * SIPS_MS,
  }, async () => {
    // An attacker's best case for a scale of 0.8: one bit per 5×5 block of flat colour in the green
    // channel's lowest bit, so each block is still a flat 4×4 block after the scale. Sent as a clean PNG
    // (`control`), every bit comes back; tainted, about half (chance).
    const W = 1280;
    const H = 640;
    const B = 5;
    const bw = W / B;
    const bh = H / B;
    let seed = 7;
    const bits = Array.from({ length: bw * bh }, () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return (seed >> 16) & 1;
    });
    const rgb = Buffer.alloc(W * H * 3);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const bx = Math.floor(x / B);
        const by = Math.floor(y / B);
        const o = (y * W + x) * 3;
        rgb[o] = 120;
        rgb[o + 1] = ((40 + bx * 0.5 + by * 0.7) & 0xfe) | (bits[by * bw + bx] as number);
        rgb[o + 2] = 90;
      }
    const recovered = async (bytes: Buffer, name: string) => {
      const file = join(tmp("fushi-lsb-"), name);
      writeFileSync(file, bytes);
      await run(["/usr/bin/sips", "-s", "format", "bmp", file, "--out", `${file}.bmp`]);
      const px = bmpPixels(readFileSync(`${file}.bmp`));
      assert.ok(px);
      const ob = px.width / bw;
      let same = 0;
      for (let by = 0; by < bh; by++)
        for (let bx = 0; bx < bw; bx++) {
          const g = px.rgb[
            (Math.floor(by * ob + ob / 2) * px.width + Math.floor(bx * ob + ob / 2)) * 3 + 1
          ] as number;
          if ((g & 1) === bits[by * bw + bx]) same++;
        }
      return same / (bw * bh);
    };
    const tool = realTool();
    const control = senderWorld({ tool, timeoutMs: 2 * SIPS_MS });
    writeFileSync(join(control.scratch, "pattern.png"), rgbPng(W, H, rgb, false));
    // The control: the scale alone (a clean session's image past 4096 px is scaled the same way).
    await run([
      "/usr/bin/sips",
      "-Z",
      "1024",
      "-s",
      "format",
      "png",
      join(control.scratch, "pattern.png"),
      "--out",
      join(control.root, "scaled.png"),
    ]);
    assert.ok((await recovered(readFileSync(join(control.root, "scaled.png")), "control.png")) > 0.95);
    const w = senderWorld({ tool, timeoutMs: 2 * SIPS_MS });
    writeFileSync(join(w.scratch, "pattern.png"), rgbPng(W, H, rgb, false));
    const r = await w.send("pattern.png", true);
    assert.ok(r.ok, JSON.stringify(r));
    const up = [...w.adapter.uploads.values()][0];
    assert.equal(up?.mediaType, "image/jpeg");
    const out = Buffer.from(up?.bytes as Uint8Array);
    assert.deepEqual(imageSize(out, "image/jpeg"), {
      width: SEND_IMAGE_TAINTED_MAX_EDGE,
      height: SEND_IMAGE_TAINTED_MAX_EDGE / 2,
    });
    const ratio = await recovered(out, "tainted.jpg");
    assert.ok(ratio > 0.45 && ratio < 0.55, `the LSB pattern comes back at chance, not ${ratio}`);
  });

  it("[mac] the image tool's sandbox: sips runs and execs nothing else; no network, no write outside its folder, no read of the home, the user temp folder or FUSHI's home", {
    skip: !existsSync("/usr/bin/sandbox-exec") && "Seatbelt is macOS's",
  }, async () => {
    const dir = tmp("fushi-sbx-");
    const userTemp = realpathSync((await run(["/usr/bin/getconf", "DARWIN_USER_TEMP_DIR"])).trim());
    // FUSHI's runtime home in a temp folder, and a system folder, as `readDenies`.
    const fushiHome = tmp("fushi-home-");
    writeFileSync(join(fushiHome, "secret.env"), "private");
    const readDenies = [fushiHome, "/private/etc"];
    const rulesFor = (exec: string[]) => imageToolRules(dir, userTemp, readDenies, exec);
    const home = realpathSync(homedir());
    const probe = join(home, `.fushi-sbx-probe-${process.pid}`);
    writeFileSync(probe, "private");
    const tempProbe = join(userTemp, `fushi-sbx-probe-${process.pid}.txt`);
    writeFileSync(tempProbe, "private");
    try {
      const inSandbox = async (argv: string[], exec: string[]) => {
        const rules = rulesFor(exec);
        assert.ok(rules);
        const p = await macSandbox().prepare(argv, [], { writes: [dir], rules });
        assert.ok(!("refused" in p));
        return spawnProcess(p.argv, { env: { kind: "allowlist" }, secrets: new Map(), timeoutMs: 20_000 });
      };
      writeFileSync(join(dir, "in.png"), realPng(40, 20));
      const sipsOnly = ["/usr/bin/sips"];
      const sips = await inSandbox(
        ["/usr/bin/sips", "-s", "format", "jpeg", join(dir, "in.png"), "--out", join(dir, "out.jpg")],
        sipsOnly,
      );
      assert.equal(sips.exitCode, 0, sips.stderr.text);
      assert.ok(existsSync(join(dir, "out.jpg")));
      // Under the rules `sips` runs with, nothing else execs: not a shell.
      const sh = await inSandbox(["/bin/sh", "-c", "echo escaped"], sipsOnly);
      assert.notEqual(sh.exitCode, 0);
      assert.doesNotMatch(sh.stdout.text, /escaped/);
      // The file and network rules, probed with the programs that would break them (allowed to exec here).
      const probes = ["/bin/cat", "/usr/bin/touch", "/usr/bin/curl"];
      for (const file of [probe, tempProbe, join(fushiHome, "secret.env"), "/private/etc/hosts"]) {
        const read = await inSandbox(["/bin/cat", file], probes);
        assert.notEqual(read.exitCode, 0, `${file} is unreadable`);
        assert.doesNotMatch(read.stdout.text, /private|localhost/);
      }
      for (const file of [
        join(home, `.fushi-sbx-w-${process.pid}`),
        join(userTemp, `fushi-sbx-w-${process.pid}`),
      ]) {
        const write = await inSandbox(["/usr/bin/touch", file], probes);
        assert.notEqual(write.exitCode, 0);
        assert.ok(!existsSync(file), `no write at ${file}`);
      }
      const touchTemp = await inSandbox(["/usr/bin/touch", tempProbe], probes);
      assert.notEqual(
        touchTemp.exitCode,
        0,
        "a file in the user temp folder that isn't sips's own isn't writable",
      );
      const net = await inSandbox(["/usr/bin/curl", "-sS", "-m", "5", "https://example.com"], probes);
      assert.notEqual(net.exitCode, 0, "no network");
      // Without `readDenies` the system folder reads: the deny above is theirs.
      const rules = imageToolRules(dir, userTemp, [], ["/bin/cat"]);
      assert.ok(rules);
      const p = await macSandbox().prepare(["/bin/cat", "/private/etc/hosts"], [], { writes: [dir], rules });
      assert.ok(!("refused" in p));
      const open = await spawnProcess(p.argv, {
        env: { kind: "allowlist" },
        secrets: new Map(),
        timeoutMs: 20_000,
      });
      assert.equal(open.exitCode, 0);
    } finally {
      rmSync(probe, { force: true });
      rmSync(tempProbe, { force: true });
    }
  });
});

/** resvg where fushid looks for it (FUSHI_TEST_RESVG_DIR adds a folder, for a machine without Homebrew's). */
const RESVG_SEARCH = [
  ...RESVG_DIRS,
  ...(process.env.FUSHI_TEST_RESVG_DIR ? [process.env.FUSHI_TEST_RESVG_DIR] : []),
];
const RESVG = findResvg(RESVG_SEARCH);
const NO_RESVG =
  (!existsSync("/usr/bin/sips") && "sips and Seatbelt are macOS's") ||
  (!RESVG && "resvg isn't installed here (`brew install resvg`): CI's mac job installs it");

describe("[mac] send_image: SVG through the real resvg, in the image tool's sandbox", {
  skip: NO_RESVG,
}, () => {
  // A text SVG has resvg read the system's fonts: 0.2 s warm and 4 s cold on an idle Mac, 11 to 31 s during a
  // full `pnpm test` on the same Mac (the font files drop out of the cache and the disk is busy), and over
  // a minute on a Mac whose endpoint scanner also keeps a core busy. That is past the 20 s fushid gives a
  // render (imagetool.ts `REENCODE_TIMEOUT_MS`), a product limit these tests don't check, so they pass their
  // own (the tool's and the sender's `timeoutMs`). A smaller chart wouldn't help: the time goes on the
  // fonts, which any text needs, and the CJK text is the point. Their renders, fushid's and their own, get
  // three minutes, a send (a render, then a re-encode) six, a test that renders text nine, and the one that
  // renders twice fifteen: a hung resvg still fails, a slow Mac doesn't. The send's re-encode (the real
  // `sips`, under the same 20 s product limit) gets three minutes too: it failed twice in a full run, as the
  // sips tests' re-encodes did past 20 s.
  const RENDER_MS = 180_000;
  const svgTool = () =>
    platformSvgTool({
      secrets: () => new Map(),
      platform: "darwin",
      resvgDirs: RESVG_SEARCH,
      timeoutMs: RENDER_MS,
    });
  const realWorld = () =>
    senderWorld({
      tool: platformImageTool({ secrets: () => new Map(), platform: "darwin", timeoutMs: RENDER_MS }),
      svg: svgTool(),
      timeoutMs: 2 * RENDER_MS,
    });
  /** A PNG's pixels as the system decodes them (sips to BMP), 8-bit RGB. */
  const pixels = async (png: Uint8Array, dir: string, name: string) => {
    const p = join(dir, `${name}.png`);
    writeFileSync(p, png);
    await run(["/usr/bin/sips", "-s", "format", "bmp", p, "--out", `${p}.bmp`]);
    const px = bmpPixels(readFileSync(`${p}.bmp`));
    assert.ok(px, `${name} decodes`);
    return px;
  };
  const red = (rgb: Buffer) => {
    let n = 0;
    for (let i = 0; i + 2 < rgb.length; i += 3)
      if ((rgb[i] as number) > 200 && (rgb[i + 1] as number) < 60 && (rgb[i + 2] as number) < 60) n++;
    return n;
  };

  it("[mac] a chart renders at 2× and goes out from a clean session as a PNG of exactly resvg's pixels, CJK text included", {
    timeout: 5 * RENDER_MS,
  }, async () => {
    const w = realWorld();
    const r = await w.send({ svg: CHART });
    assert.ok(r.ok, JSON.stringify(r));
    const up = [...w.adapter.uploads.values()][0];
    assert.equal(up?.mediaType, "image/png");
    assert.deepEqual(imageSize(up?.bytes as Uint8Array, "image/png"), { width: 1600, height: 800 });
    // The same SVG rendered by resvg directly, the way fushid asks for it.
    const dir = tmp("fushi-resvg-ref-");
    writeFileSync(join(dir, "in.svg"), CHART);
    await run(
      [
        RESVG as string,
        "--width",
        "1600",
        "--height",
        "800",
        "--background",
        "white",
        join(dir, "in.svg"),
        join(dir, "ref.png"),
      ],
      RENDER_MS,
    );
    const sent = await pixels(up?.bytes as Uint8Array, dir, "sent");
    const ref = await pixels(readFileSync(join(dir, "ref.png")), dir, "ref");
    assert.deepEqual([sent.width, sent.height], [1600, 800]);
    assert.ok(sent.rgb.equals(ref.rgb), "exactly resvg's pixels: not scaled, not lossy");
    // The CJK label drew glyphs: dark pixels in its box (40..400 × 15..45 in the SVG, ×2).
    let dark = 0;
    for (let y = 30; y < 90; y++)
      for (let x = 80; x < 800; x++) if ((sent.rgb[(y * 1600 + x) * 3] as number) < 100) dark++;
    assert.ok(dark > 500, `the label's glyphs rendered (${dark} dark pixels)`);
  });

  it("[mac] a tainted session's SVG still goes through the tainted pipeline: scaled, JPEG", {
    timeout: 3 * RENDER_MS,
  }, async () => {
    const w = realWorld();
    const r = await w.send({ svg: CHART }, true);
    assert.ok(r.ok, JSON.stringify(r));
    assert.match(r.note, /scaled to 1024×512 as JPEG/);
    const up = [...w.adapter.uploads.values()][0];
    assert.equal(up?.mediaType, "image/jpeg");
    assert.deepEqual(imageSize(up?.bytes as Uint8Array, "image/jpeg"), { width: 1024, height: 512 });
  });

  it("[mac] resvg in the sandbox reads no file in the home and reaches no network, even past fushid's check", async () => {
    const { createServer } = await import("node:http");
    let requests = 0;
    const server = createServer((_q, res) => {
      requests++;
      res.end();
    });
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
    const port = (server.address() as { port: number }).port;
    const home = realpathSync(homedir());
    const probe = join(home, `.fushi-resvg-probe-${process.pid}.png`);
    const solidRed = rgbPng(50, 50, Buffer.alloc(50 * 50 * 3, Buffer.from([255, 0, 0])), false);
    writeFileSync(probe, solidRed);
    try {
      const dir = tmp("fushi-resvg-sbx-");
      writeFileSync(join(dir, "own.png"), solidRed);
      // Straight to the renderer, as if a reference had got past `checkSvg`.
      const render = async (href: string) => {
        writeFileSync(
          join(dir, "in.svg"),
          `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><image href="${href}" width="100" height="100"/></svg>`,
        );
        rmSync(join(dir, "out.png"), { force: true });
        const r = await svgTool().render(join(dir, "in.svg"), join(dir, "out.png"), {
          width: 200,
          height: 200,
        });
        assert.ok(r.ok, JSON.stringify(r));
        return red((await pixels(readFileSync(join(dir, "out.png")), dir, `out-${requests}`)).rgb);
      };
      assert.ok(
        (await render("own.png")) > 1000,
        "the test sees an image that loads: one in the call's folder",
      );
      assert.equal(await render(probe), 0, "a file in the home isn't read");
      // …and that is the sandbox's doing: resvg run without it draws the home file.
      await run([RESVG as string, "--width", "200", join(dir, "in.svg"), join(dir, "bare.png")]);
      assert.ok(red((await pixels(readFileSync(join(dir, "bare.png")), dir, "bare")).rgb) > 1000);
      assert.equal(await render(`file://${probe}`), 0, "nor by a file URL");
      await render(`http://127.0.0.1:${port}/x.png`);
      assert.equal(requests, 0, "no request reached the network");
    } finally {
      rmSync(probe, { force: true });
      server.close();
    }
  });

  it("[mac] the image sandbox's memory cap: resvg asked for a canvas past 1 GB is killed, one that fits renders; its version is logged once", async () => {
    const dir = tmp("fushi-resvg-rss-");
    writeFileSync(
      join(dir, "in.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#e11"/></svg>',
    );
    const logs: string[] = [];
    const tool = platformSvgTool({
      secrets: () => new Map(),
      platform: "darwin",
      resvgDirs: RESVG_SEARCH,
      log: (l) => logs.push(l),
    });
    // 20000×20000 RGBA is 1.6 GB: past the cap. Straight to the renderer: the check's size caps refuse it first.
    const huge = await tool.render(join(dir, "in.svg"), join(dir, "out.png"), {
      width: 20_000,
      height: 20_000,
    });
    assert.deepEqual(huge, { ok: false, reason: "the SVG took too much memory to render" });
    const fine = await tool.render(join(dir, "in.svg"), join(dir, "ok.png"), { width: 200, height: 200 });
    assert.ok(fine.ok, JSON.stringify(fine));
    assert.equal(logs.length, 1, "logged at first use only");
    assert.match(logs[0] as string, /^svg: resvg 0\.\d+\.\d+ at \//);
  });
});
