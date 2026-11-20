// Images FUSHI sends (safeguards §2.8): a session made a PNG or JPEG in its own scratch folder and asks
// `send_image` to show it in the conversation it is in, the owner's DM. fushid, not the session, reads the
// file, checks it, re-encodes it and uploads it; the session gets "sent" and the message's ID, never the
// platform's key for the upload. An image reaches a group only when the owner forwards that DM message with
// `/fushi send` (src/core/commands/send.ts); no session tool posts one there.
//
// The file: named by a path inside the session's scratch folder (no `..`, no folder on the way that is a
// link), opened with O_NOFOLLOW (and O_NONBLOCK, so a FIFO can't hold the open), a regular file with one
// link and at most SEND_IMAGE_READ_MAX_BYTES, read once from that descriptor and hashed: the bytes checked
// are the bytes sent on. Only PNG and JPEG, by their signature, and SVG.
//
// SVG (a file in the scratch folder, or the text itself in the call, at most SEND_IMAGE_SVG_MAX_BYTES):
// fushid's own check refuses DTDs, entities, scripts, event attributes, embedded documents, animation and
// every reference that isn't a `#fragment` of the document (./svg.ts `checkSvg`); then resvg renders it to
// PNG at SVG_ZOOM (an 800-wide chart becomes 1600 px, within the edge and pixel caps) on white, in the same
// sandbox as the image tool (./imagetool.ts `platformSvgTool`). That PNG is the input from then on: stripped,
// re-encoded, and through the tainted pipeline when the session is marked. Without resvg an SVG is refused,
// naming `brew install resvg`; it never renders unsandboxed.
//
// Before anything decodes them, the bytes are cut to the image itself by the core's own reader
// (`stripImage`: a PNG rebuilt from its header, palette, transparency and re-deflated pixel data; a JPEG cut
// to an allowlist of segments), so no metadata parser ever runs on the session's bytes. Then the
// platform's image tool (./imagetool.ts, `sips` under its Seatbelt sandbox: no network, no reads of the
// home, writes only in its temp folder) decodes the pixels and writes them again into a fresh 0700 folder
// under `run/tmp/<persona>`, scaled down past SEND_IMAGE_MAX_EDGE. A tainted session's image is refused
// under SEND_IMAGE_TAINTED_MIN_EDGE, always scaled down (at most SEND_IMAGE_TAINTED_MAX_EDGE and
// SEND_IMAGE_TAINTED_SCALE of its size) and always written as lossy JPEG, 8 bits a sample, since pixels can
// carry data. The tool's output is stripped and checked again (signature, pixel size) and is the only
// thing sent: no text chunk, EXIF, XMP, ICC profile or comment, and nothing after the image's end. A
// clean session's PNG keeps its exact pixels. One image decodes at a time across fushid, and the whole
// send, upload and delivery included, has SEND_IMAGE_TIMEOUT_MS. Every send is audited
// (`session.image_send`: the hashes, sizes, pixel sizes, destination and message, never the key).
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import type { AuditLog } from "../audit/index.ts";
import type { ChatAdapter, UploadImageType } from "./contract.ts";
import { imageSize } from "./images.ts";
import { type ImageFormat, type ImageTool, NO_SVG_TOOL, type SvgTool } from "./imagetool.ts";
import { checkSvg, SEND_IMAGE_SVG_MAX_BYTES, svgRenderSize } from "./svg.ts";

/** One file read: anything longer is refused. */
export const SEND_IMAGE_READ_MAX_BYTES = 20 * 1024 * 1024;
/** One upload, after re-encoding (within what chat platforms take: 10 MB is a common limit). */
export const SEND_IMAGE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
/** A clean session's image: a longer edge is scaled down to this. */
export const SEND_IMAGE_MAX_EDGE = 4096;
/** A tainted session's image: its long edge at most this… */
export const SEND_IMAGE_TAINTED_MAX_EDGE = 1024;
/** …and at most this fraction of what it was, so every tainted image is resampled. */
export const SEND_IMAGE_TAINTED_SCALE = 0.8;
/**
 * A decoded image may hold at most this many pixels (a small file can claim a huge size; one decode of
 * 144 million took 590 MB).
 */
export const SEND_IMAGE_MAX_PIXELS = 25_000_000;
/** A tainted session's image must be at least this long on its long edge: a tiny one is all data. */
export const SEND_IMAGE_TAINTED_MIN_EDGE = 64;
/** JPEG quality of a clean session's re-encoded JPEG. */
export const SEND_IMAGE_JPEG_QUALITY = 85;
/** A tainted session's image is always written as JPEG (lossy, 8 bits a sample) at this quality. */
export const SEND_IMAGE_TAINTED_JPEG_QUALITY = 80;
/** The whole send: read, re-encode, upload, deliver. */
export const SEND_IMAGE_TIMEOUT_MS = 60_000;
/** Sends waiting their turn, beyond the one decoding (fushid decodes one image at a time): more are refused. */
export const SEND_IMAGE_QUEUE_MAX = 2;

export interface ScratchFile {
  bytes: Buffer;
  /** sha256 of exactly these bytes, hex. */
  sha256: string;
  /** The path inside the scratch folder. */
  rel: string;
}

export type Refusal = { ok: false; reason: string };

/**
 * Reads one file the session named inside its scratch folder, as safeguards §2.8 says: no `..`, inside the
 * folder (as given or by its real path), no link on the way, O_NOFOLLOW, a regular file with one link, at
 * most `maxBytes`, read once from the open descriptor; refused if the file was swapped meanwhile.
 */
export function readScratchFile(
  scratch: string,
  path: string,
  maxBytes = SEND_IMAGE_READ_MAX_BYTES,
): ({ ok: true } & ScratchFile) | Refusal {
  const refuse = (reason: string): Refusal => ({ ok: false, reason });
  if (path.trim() === "" || path.includes("\0") || path.length > 1024) return refuse("not a file name");
  if (path.split(/[\\/]+/).includes(".."))
    return refuse("`..` isn't allowed: name a file in your scratch folder");
  let realScratch: string;
  try {
    realScratch = realpathSync(scratch);
  } catch {
    return refuse("your scratch folder doesn't exist");
  }
  const inside = (base: string, full: string): string | undefined => {
    const rel = relative(base, full);
    return rel === "" || rel.split(sep).includes("..") || isAbsolute(rel) ? undefined : rel;
  };
  let rel: string | undefined;
  if (isAbsolute(path)) {
    const full = normalize(path);
    rel = inside(scratch, full) ?? inside(realScratch, full);
  } else rel = inside(scratch, join(scratch, path));
  if (rel === undefined) return refuse(`only a file in your scratch folder (${scratch}) is sent`);
  const full = join(realScratch, rel);
  const parent = dirname(full);
  // Every folder on the way is a real folder inside the scratch folder: the open below follows no link
  // at its last step only.
  const parentOk = (): boolean => {
    try {
      return realpathSync(parent) === parent;
    } catch {
      return false;
    }
  };
  if (!parentOk()) return refuse("a folder on the way is a link or missing: name the file itself");
  let fd: number;
  try {
    fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EMLINK") return refuse("it is a symbolic link: name the file itself");
    if (code === "ENOENT") return refuse("no such file in your scratch folder");
    return refuse(`it can't be opened (${code ?? "error"})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return refuse("not a regular file (a folder, FIFO, socket or device)");
    if (st.nlink !== 1) return refuse("it has other hard links: write the image as a file of its own");
    if (st.size > maxBytes) return refuse(`over the ${Math.floor(maxBytes / (1024 * 1024))} MB cap`);
    if (st.size === 0) return refuse("the file is empty");
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.alloc(Math.min(1024 * 1024, maxBytes + 1 - total));
      if (buf.length === 0) break;
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      chunks.push(buf.subarray(0, n));
      total += n;
    }
    if (total > maxBytes) return refuse(`over the ${Math.floor(maxBytes / (1024 * 1024))} MB cap`);
    // The name still leads to the file that was read, through the same folders.
    let same = false;
    try {
      const now = lstatSync(full);
      same = now.isFile() && now.ino === st.ino && now.dev === st.dev && parentOk();
    } catch {}
    if (!same) return refuse("the file changed while it was read: write it again and send it once it's done");
    const bytes = Buffer.concat(chunks, total);
    return { ok: true, bytes, sha256: createHash("sha256").update(bytes).digest("hex"), rel };
  } finally {
    closeSync(fd);
  }
}

/** PNG or JPEG by the bytes' own signature; `svg` for what looks like SVG; undefined for anything else. */
export function sendableType(b: Uint8Array): UploadImageType | "svg" | undefined {
  const at = (i: number, ...xs: number[]) => xs.every((x, j) => b[i + j] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  const head = Buffer.from(b.subarray(0, 1024)).toString("utf8").replace(/^﻿/, "").trimStart();
  if (
    /^<\?xml\b/i.test(head) ||
    /^<svg\b/i.test(head) ||
    /^<!DOCTYPE\s+svg\b/i.test(head) ||
    /<svg[\s>]/i.test(head)
  )
    return "svg";
  return undefined;
}

export type Stripped = { ok: true; bytes: Buffer } | Refusal;

/**
 * The image itself, nothing else, or why the bytes aren't a well-formed PNG or JPEG of the kinds sent
 * (`stripPng`, `stripJpeg`). Run on the session's bytes before the decoder sees them, and again on the
 * decoder's output before it is sent. Pure.
 */
export function stripImage(b: Buffer, type: UploadImageType): Stripped {
  return type === "image/png" ? stripPng(b) : stripJpeg(b);
}

/** Channels per PNG colour type, and the bit depths each allows. */
const PNG_COLOUR: Record<number, { channels: number; depths: readonly number[] }> = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};

/** Adam7's passes: x start, y start, x step, y step. */
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

/** One chunk as written: length, type, data, CRC. */
function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

/**
 * A PNG rebuilt from what an image needs: IHDR (first, once, a valid header), PLTE and tRNS (at most once
 * each, before the image data, where the colour type allows them), the image data, IEND. Every chunk's CRC
 * is checked; an unknown critical chunk is refused, every ancillary one (text, EXIF, XMP, ICC, time,
 * animation) dropped. The IDAT stream is inflated, bounded by the size the header gives (each row's filter
 * byte checked, Adam7 too), must inflate to exactly that many bytes, and is deflated again by fushid: no
 * byte of the input's compressed stream, or after it, goes out. Nothing after IEND is kept.
 */
function stripPng(b: Buffer): Stripped {
  const bad = (why: string): Refusal => ({ ok: false, reason: `not a well-formed PNG (${why})` });
  if (sendableType(b) !== "image/png") return bad("its signature");
  let i = 8;
  let ihdr: Buffer | undefined;
  let plte: Buffer | undefined;
  let trns: Buffer | undefined;
  const idat: Buffer[] = [];
  let idatDone = false;
  for (;;) {
    if (i + 12 > b.length) return bad("cut short");
    const len = b.readUInt32BE(i);
    const type = b.toString("latin1", i + 4, i + 8);
    const end = i + 12 + len;
    if (len > 0x7fffffff || end > b.length || !/^[A-Za-z]{4}$/.test(type)) return bad("a broken chunk");
    if (crc32(b.subarray(i + 4, end - 4)) >>> 0 !== b.readUInt32BE(end - 4)) return bad("a chunk's CRC");
    const data = b.subarray(i + 8, end - 4);
    i = end;
    if (ihdr === undefined && type !== "IHDR") return bad("IHDR isn't first");
    if (idat.length > 0 && type !== "IDAT") idatDone = true;
    switch (type) {
      case "IHDR":
        if (ihdr !== undefined || len !== 13) return bad("its header");
        ihdr = data;
        break;
      case "PLTE":
        if (
          plte !== undefined ||
          trns !== undefined ||
          idat.length > 0 ||
          len === 0 ||
          len % 3 !== 0 ||
          len > 768
        )
          return bad("its palette");
        plte = data;
        break;
      case "tRNS":
        if (trns !== undefined || idat.length > 0) return bad("its transparency");
        trns = data;
        break;
      case "IDAT":
        if (idatDone) return bad("image data in pieces apart");
        idat.push(data);
        break;
      case "IEND":
        if (len !== 0 || idat.length === 0) return bad("its end");
        return rebuildPng(ihdr as Buffer, plte, trns, idat, bad);
      default:
        // A critical chunk this doesn't know (an upper-case first letter) changes how the image decodes.
        if (/^[A-Z]/.test(type)) return bad(`an unknown ${type} chunk`);
    }
  }
}

function rebuildPng(
  ihdr: Buffer,
  plte: Buffer | undefined,
  trns: Buffer | undefined,
  idat: Buffer[],
  bad: (why: string) => Refusal,
): Stripped {
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  const depth = ihdr[8] as number;
  const colour = ihdr[9] as number;
  const interlace = ihdr[12] as number;
  const kind = PNG_COLOUR[colour];
  if (width < 1 || height < 1 || width > 0x7fffffff || height > 0x7fffffff) return bad("its size");
  if (!kind?.depths.includes(depth) || ihdr[10] !== 0 || ihdr[11] !== 0 || interlace > 1)
    return bad("its header");
  if (width * height > SEND_IMAGE_MAX_PIXELS)
    return bad(`over ${SEND_IMAGE_MAX_PIXELS / 1_000_000} million pixels`);
  if (colour === 3 && plte === undefined) return bad("no palette");
  if ((colour === 0 || colour === 4) && plte !== undefined)
    return bad("a palette its colour type has none of");
  if ((colour === 4 || colour === 6) && trns !== undefined)
    return bad("transparency its colour type has none of");
  const bits = kind.channels * depth;
  // Rows per pass (one pass unless interlaced), each `1 + ceil(w × bits / 8)` bytes.
  const passes = interlace === 0 ? [[0, 0, 1, 1] as const] : ADAM7;
  const rows: number[] = [];
  let expected = 0;
  for (const [xs, ys, xd, yd] of passes) {
    const pw = width > xs ? Math.ceil((width - xs) / xd) : 0;
    const ph = height > ys ? Math.ceil((height - ys) / yd) : 0;
    if (pw === 0 || ph === 0) continue;
    const stride = 1 + Math.ceil((pw * bits) / 8);
    for (let r = 0; r < ph; r++) rows.push(expected + r * stride);
    expected += ph * stride;
  }
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch {
    return bad("its image data doesn't inflate to its size");
  }
  if (raw.length !== expected) return bad("its image data isn't the size its header gives");
  for (const at of rows) if ((raw[at] as number) > 4) return bad("a row's filter");
  return {
    ok: true,
    bytes: Buffer.concat([
      PNG_SIGNATURE,
      pngChunk("IHDR", ihdr),
      ...(plte ? [pngChunk("PLTE", plte)] : []),
      ...(trns ? [pngChunk("tRNS", trns)] : []),
      pngChunk("IDAT", deflateSync(raw)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The JPEG markers an image keeps (an allowlist): tables, a baseline, extended or progressive frame, scans. */
const JPEG_KEEP = new Set([0xdb, 0xc4, 0xc0, 0xc1, 0xc2, 0xdd, 0xda]);

/**
 * A JPEG cut to the segments an image needs, an allowlist: SOI, DQT, DHT, one SOF0, SOF1 or SOF2 (8 bits,
 * one or three components: a four-component CMYK or Adobe JPEG is refused), DRI, SOS with its scan (RSTn
 * only inside a scan), EOI. APPn segments (JFIF, EXIF, XMP, ICC, Adobe) and comments are dropped; any other
 * marker is refused; fill bytes before a marker and everything after EOI are dropped. A scan's
 * entropy-coded bytes are kept as written: whether bytes follow its last MCU isn't checked here. So the
 * session's bytes, stripped, only feed the decoder, and only the decoder's own output, stripped and checked
 * again, is sent.
 */
function stripJpeg(b: Buffer): Stripped {
  const bad = (why: string): Refusal => ({ ok: false, reason: `not a well-formed JPEG (${why})` });
  if (b[0] !== 0xff || b[1] !== 0xd8) return bad("its signature");
  const out: Buffer[] = [b.subarray(0, 2)];
  let i = 2;
  let frame = false;
  let scan = false;
  while (i < b.length) {
    if (b[i] !== 0xff) return bad("bytes between segments");
    while (b[i] === 0xff) i++;
    if (i >= b.length) return bad("cut short");
    const marker = b[i] as number;
    i++;
    if (marker === 0xd9) {
      if (!frame || !scan) return bad("no frame or scan");
      out.push(Buffer.from([0xff, 0xd9]));
      return { ok: true, bytes: Buffer.concat(out) };
    }
    if (marker === 0xd8 || marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7))
      return bad(`a stray ${marker.toString(16)} marker`);
    if (i + 2 > b.length) return bad("cut short");
    const len = b.readUInt16BE(i);
    if (len < 2 || i + len > b.length) return bad("a broken segment");
    const segment = b.subarray(i - 2, i + len);
    const body = b.subarray(i + 2, i + len);
    i += len;
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) continue;
    if (!JPEG_KEEP.has(marker)) return bad(`a ${marker.toString(16)} segment`);
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (frame || body.length < 6) return bad("its frame");
      const components = body[5] as number;
      if (body[0] !== 8) return bad("not 8 bits a sample");
      if (components === 4) return bad("a four-component CMYK image: write it as RGB");
      if (components !== 1 && components !== 3) return bad("its components");
      if (body.readUInt16BE(1) === 0 || body.readUInt16BE(3) === 0) return bad("its size");
      if (body.length !== 6 + 3 * components) return bad("its frame");
      frame = true;
    }
    if (marker === 0xda && !frame) return bad("a scan before its frame");
    out.push(segment);
    if (marker !== 0xda) continue;
    scan = true;
    // The entropy-coded data runs to the next marker that isn't a stuffed byte or a restart.
    const start = i;
    while (i < b.length) {
      if (b[i] === 0xff) {
        const next = b[i + 1];
        if (next === undefined) return bad("cut short");
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          i += 2;
          continue;
        }
        break;
      }
      i++;
    }
    out.push(b.subarray(start, i));
  }
  return bad("no end");
}

/**
 * The long edge a send asks for: undefined to keep the size. A clean session's image only past
 * SEND_IMAGE_MAX_EDGE; a tainted session's always (at least SEND_IMAGE_TAINTED_MIN_EDGE, checked first),
 * to at most SEND_IMAGE_TAINTED_MAX_EDGE and SEND_IMAGE_TAINTED_SCALE of its size.
 */
export function targetEdge(width: number, height: number, tainted: boolean): number | undefined {
  const edge = Math.max(width, height);
  if (!tainted) return edge > SEND_IMAGE_MAX_EDGE ? SEND_IMAGE_MAX_EDGE : undefined;
  return Math.max(1, Math.min(SEND_IMAGE_TAINTED_MAX_EDGE, Math.floor(edge * SEND_IMAGE_TAINTED_SCALE)));
}

export interface ImageSenderOptions {
  /** The running adapter, if any: its `images` facet uploads. */
  adapter: () => ChatAdapter | undefined;
  /** The platform's image tool (./imagetool.ts), sandboxed. */
  tool: ImageTool;
  /** The SVG renderer (./imagetool.ts `platformSvgTool`, resvg in the same sandbox). Absent: SVG refused. */
  svg?: SvgTool;
  /** Temporary files go in a fresh 0700 folder under here (`run/tmp/<persona>`), removed after each send. */
  tmpDir: string;
  audit: Pick<AuditLog, "write">;
  timeoutMs?: number;
}

/** What fushid records with the image it sends: the hash of the bytes uploaded, and whether it's tainted. */
export interface ImageFacts {
  sha256: string;
  outside: boolean;
}

export interface ImageSendRequest {
  /** The session sending (the audit row's actor). */
  actor: string;
  /** Where the image goes: the session's own chat (the owner's DM), for the audit row. */
  chatId: string;
  /** The session's scratch folder, and the path it named; or the SVG's text itself (exactly one of the two). */
  scratch: string;
  path?: string;
  svg?: string;
  /**
   * Whether the session has read outside content (its image is then scaled down and written as JPEG,
   * safeguards §2.8), read in the same synchronous stretch as the file, after any wait in the queue: a mark
   * that rose meanwhile counts.
   */
  tainted: () => boolean;
  signal?: AbortSignal;
  /** Sends the uploaded handle as the session's message (the turn's reply path): its message ID, or why not. */
  deliver(
    handle: string,
    facts: ImageFacts,
  ): Promise<{ ok: true; messageId: string } | { ok: false; reason: string }>;
}

export type ImageSendOutcome = { ok: true; messageId: string; note: string } | Refusal;

interface Facts {
  rel?: string;
  inline?: boolean;
  svgBytes?: number;
  sha256?: string;
  bytesIn?: number;
  typeIn?: string;
  widthIn?: number;
  heightIn?: number;
  bytesOut?: number;
  sha256Out?: string;
  typeOut?: string;
  widthOut?: number;
  heightOut?: number;
  scaled?: boolean;
  messageId?: string;
}

const EXT: Record<UploadImageType, string> = { "image/png": "png", "image/jpeg": "jpg" };
const FORMAT: Record<UploadImageType, ImageFormat> = { "image/png": "png", "image/jpeg": "jpeg" };

export class ImageSender {
  readonly #o: ImageSenderOptions;
  /** One decode at a time across fushid: the tail of the queue, and the sends in it (the one running too). */
  #queue: Promise<void> = Promise.resolve();
  #inFlight = 0;

  constructor(o: ImageSenderOptions) {
    this.#o = o;
  }

  /** Whether `send_image` can be offered: the adapter has the `images` facet and the system an image tool. */
  available(): boolean {
    const a = this.#o.adapter();
    return a?.capabilities.imageSend === true && a.images !== undefined && this.#o.tool.kind !== "none";
  }

  /**
   * One image, read, checked, re-encoded, uploaded and sent, one at a time across fushid, all of it within
   * the timeout (the upload is aborted at it; a delivery not confirmed by then is reported as such). Never
   * throws; audited either way.
   */
  async send(r: ImageSendRequest): Promise<ImageSendOutcome> {
    const facts: Facts = {};
    const ms = this.#o.timeoutMs ?? SEND_IMAGE_TIMEOUT_MS;
    /** The mark as `#prepare` read it with the file; a send refused before then reads it at the audit. */
    const mark: { tainted?: boolean } = {};
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    r.signal?.addEventListener("abort", onAbort, { once: true });
    let handle: string | undefined;
    let delivering = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let out: ImageSendOutcome;
    if (this.#inFlight > SEND_IMAGE_QUEUE_MAX) {
      out = { ok: false, reason: "other images are being sent now: try again in a minute" };
    } else {
      this.#inFlight++;
      let unlock: () => void = () => {};
      const mine = new Promise<void>((res) => {
        unlock = res;
      });
      const before = this.#queue;
      this.#queue = before.then(() => mine);
      const timedOut = new Promise<ImageSendOutcome>((res) => {
        timer = setTimeout(() => {
          abort.abort();
          res({
            ok: false,
            reason: delivering
              ? `the send wasn't confirmed within ${ms / 1000} s: it may still arrive, so don't send it again`
              : `not sent: it took longer than ${ms / 1000} s`,
          });
        }, ms);
        timer.unref?.();
      });
      const work = (async (): Promise<ImageSendOutcome> => {
        await before;
        abort.signal.throwIfAborted();
        const got = await this.#prepare(r, facts, mark, abort.signal);
        if (!got.ok) return got;
        handle = got.handle;
        delivering = true;
        const sent = await r.deliver(got.handle, {
          sha256: facts.sha256Out as string,
          outside: mark.tainted === true,
        });
        if (!sent.ok) return { ok: false, reason: `not sent: ${sent.reason}` };
        facts.messageId = sent.messageId;
        return {
          ok: true,
          messageId: sent.messageId,
          note: `sent (message ${sent.messageId})${facts.scaled ? `, scaled to ${facts.widthOut}×${facts.heightOut}` : ""}${mark.tainted ? " as JPEG" : ""}`,
        };
      })().catch(
        (err: unknown): ImageSendOutcome => ({
          ok: false,
          reason: abort.signal.aborted
            ? "not sent: stopped"
            : `not sent: ${(err as Error).message.slice(0, 200)}`,
        }),
      );
      out = await Promise.race([work, timedOut]);
      clearTimeout(timer);
      // The next send decodes once this one's work is over, even past the timeout.
      void work.finally(() => {
        this.#inFlight--;
        unlock();
      });
    }
    r.signal?.removeEventListener("abort", onAbort);
    // The platform's key never reaches the session, not even inside an error.
    if (!out.ok && handle !== undefined) out = { ok: false, reason: withoutHandle(out.reason, handle) };
    this.#o.audit.write({
      actor: r.actor,
      kind: "session.image_send",
      decision: out.ok ? "sent" : "refused",
      ...(out.ok ? {} : { reason: out.reason.slice(0, 300) }),
      refs: { chatId: r.chatId, tainted: mark.tainted ?? r.tainted(), ...facts },
    });
    return out;
  }

  async #prepare(
    r: ImageSendRequest,
    facts: Facts,
    mark: { tainted?: boolean },
    signal: AbortSignal,
  ): Promise<{ ok: true; handle: string } | Refusal> {
    const refuse = (reason: string): Refusal => ({ ok: false, reason });
    const adapter = this.#o.adapter();
    const facet = adapter?.capabilities.imageSend === true ? adapter.images : undefined;
    if (!facet) return refuse("this chat platform can't send images");
    if (this.#o.tool.kind === "none") return refuse("this system can't re-encode images, so none is sent");
    if ((r.path === undefined) === (r.svg === undefined))
      return refuse("name a file with `path` or give the SVG itself in `svg`: exactly one of the two");
    // The mark and the file in one synchronous stretch: nothing the session runs can come between them.
    const tainted = r.tainted();
    mark.tainted = tainted;
    let input: { bytes: Buffer; type: UploadImageType | "svg" | undefined };
    if (r.svg !== undefined) {
      facts.inline = true;
      const bytes = Buffer.from(r.svg, "utf8");
      input = { bytes, type: "svg" };
    } else {
      const file = readScratchFile(r.scratch, r.path as string);
      if (!file.ok) return file;
      facts.rel = file.rel;
      input = { bytes: file.bytes, type: sendableType(file.bytes) };
    }
    facts.sha256 = createHash("sha256").update(input.bytes).digest("hex");
    facts.bytesIn = input.bytes.length;
    if (input.type === "svg") {
      // Safeguards §2.8: fushid's check of the text, then resvg in the image tool's sandbox; its PNG takes
      // the same path as any other from here.
      facts.typeIn = "image/svg+xml";
      facts.svgBytes = input.bytes.length;
      const png = await this.#renderSvg(input.bytes, signal);
      if (!png.ok) return png;
      input = { bytes: png.bytes, type: "image/png" };
    }
    const type = input.type;
    if (!type || type === "svg")
      return refuse("only PNG, JPEG and SVG images are sent (by their bytes, not the file name)");
    if (facts.typeIn === undefined) facts.typeIn = type;
    const file = { bytes: input.bytes };
    const size = imageSize(file.bytes, type);
    if (!size) return refuse("its pixel size can't be read: write it again as a PNG or JPEG");
    facts.widthIn = size.width;
    facts.heightIn = size.height;
    if (size.width * size.height > SEND_IMAGE_MAX_PIXELS)
      return refuse(`over ${SEND_IMAGE_MAX_PIXELS / 1_000_000} million pixels`);
    if (tainted && Math.max(size.width, size.height) < SEND_IMAGE_TAINTED_MIN_EDGE)
      return refuse(
        `under ${SEND_IMAGE_TAINTED_MIN_EDGE} px: after outside content, an image that small isn't sent (a tiny image can be all data)`,
      );
    // Safeguards §2.8: only the core's own reading of the bytes reaches the decoder.
    const clean = stripImage(file.bytes, type);
    if (!clean.ok) return clean;
    const edge = targetEdge(size.width, size.height, tainted);
    const made = await this.#reencode(clean.bytes, type, size, edge, tainted, signal);
    if (!made.ok) return made;
    facts.bytesOut = made.bytes.length;
    facts.sha256Out = createHash("sha256").update(made.bytes).digest("hex");
    facts.typeOut = made.type;
    facts.widthOut = made.width;
    facts.heightOut = made.height;
    facts.scaled = edge !== undefined;
    signal.throwIfAborted();
    const handle = await facet.uploadImage(made.bytes, made.type, { signal });
    return { ok: true, handle };
  }

  /**
   * An SVG rendered to PNG (safeguards §2.8): checked by fushid (`checkSvg`: refused, never stripped), then
   * rendered by the SVG tool at SVG_ZOOM within the edge and pixel caps, on white, in a fresh 0700 folder.
   * The PNG it wrote is the input from here on.
   */
  async #renderSvg(bytes: Buffer, signal: AbortSignal): Promise<{ ok: true; bytes: Buffer } | Refusal> {
    if (bytes.length > SEND_IMAGE_SVG_MAX_BYTES)
      return { ok: false, reason: `the SVG is over the ${SEND_IMAGE_SVG_MAX_BYTES / (1024 * 1024)} MB cap` };
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) return { ok: false, reason: "the SVG isn't UTF-8 text" };
    const checked = checkSvg(text);
    if (!checked.ok) return checked;
    const size = svgRenderSize(checked, SEND_IMAGE_MAX_EDGE, SEND_IMAGE_MAX_PIXELS);
    if (size === undefined) return { ok: false, reason: "the SVG's size is too small to render" };
    mkdirSync(this.#o.tmpDir, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(this.#o.tmpDir, "svg-"));
    try {
      const input = join(dir, "in.svg");
      const output = join(dir, "out.png");
      writeFileSync(input, bytes, { mode: 0o600, flag: "wx" });
      const ran = await (this.#o.svg ?? NO_SVG_TOOL).render(input, output, size, signal);
      if (!ran.ok) return ran;
      let png: Buffer;
      try {
        // Its size before it is read: no bigger than any image read from the scratch folder.
        const st = lstatSync(output);
        if (!st.isFile() || st.size > SEND_IMAGE_READ_MAX_BYTES)
          return { ok: false, reason: "the SVG couldn't be rendered within the size cap" };
        png = readFileSync(output);
      } catch {
        return { ok: false, reason: "the SVG couldn't be rendered" };
      }
      if (sendableType(png) !== "image/png") return { ok: false, reason: "the SVG couldn't be rendered" };
      return { ok: true, bytes: png };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * The tool's fresh encoding, stripped and checked again (`checkedOutput`): the type asked for, the pixel
   * size asked for (the long edge `edge` when scaling, else the input's), within the upload cap. A clean
   * PNG stays PNG (over the cap, tried once more as JPEG); a tainted session's image is always JPEG.
   */
  async #reencode(
    bytes: Buffer,
    type: UploadImageType,
    size: { width: number; height: number },
    edge: number | undefined,
    tainted: boolean,
    signal: AbortSignal,
  ): Promise<{ ok: true; bytes: Buffer; type: UploadImageType; width: number; height: number } | Refusal> {
    mkdirSync(this.#o.tmpDir, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(this.#o.tmpDir, "send-"));
    try {
      const input = join(dir, `in.${EXT[type]}`);
      writeFileSync(input, bytes, { mode: 0o600, flag: "wx" });
      const attempt = async (as: UploadImageType) => {
        const output = join(dir, `out-${as === "image/png" ? "png" : "jpeg"}.${EXT[as]}`);
        const ran = await this.#o.tool.reencode(
          input,
          output,
          {
            format: FORMAT[as],
            ...(edge !== undefined ? { maxEdge: edge } : {}),
            ...(as === "image/jpeg"
              ? { quality: tainted ? SEND_IMAGE_TAINTED_JPEG_QUALITY : SEND_IMAGE_JPEG_QUALITY }
              : {}),
          },
          signal,
        );
        if (!ran) return undefined;
        let raw: Buffer;
        try {
          if (!lstatSync(output).isFile()) return undefined;
          raw = readFileSync(output);
        } catch {
          return undefined;
        }
        return checkedOutput(raw, as, size, edge);
      };
      let made = tainted ? await this.#tainted(dir, input, size, edge, signal) : await attempt(type);
      if (!tainted && made?.ok && made.bytes.length > SEND_IMAGE_UPLOAD_MAX_BYTES && type === "image/png")
        made = await attempt("image/jpeg");
      if (!made) return { ok: false, reason: "it could not be re-encoded: write it again as a PNG or JPEG" };
      if (!made.ok) return made;
      if (made.bytes.length > SEND_IMAGE_UPLOAD_MAX_BYTES)
        return {
          ok: false,
          reason: `over the ${SEND_IMAGE_UPLOAD_MAX_BYTES / (1024 * 1024)} MB upload cap after re-encoding`,
        };
      return made;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * A tainted session's image (safeguards §2.8), in three steps: the tool decodes it, scaled down, to an
   * uncompressed BMP; fushid reads those pixels itself (`bmpPixels`, alpha over white), drops every
   * sample's lowest TAINTED_DROPPED_BITS bits and writes its own PNG (`rgbPng`); the tool encodes that as a
   * lossy JPEG at SEND_IMAGE_TAINTED_JPEG_QUALITY, 8 bits a sample. No bit the session placed below that
   * survives, whatever it hid there.
   */
  async #tainted(
    dir: string,
    input: string,
    size: { width: number; height: number },
    edge: number | undefined,
    signal: AbortSignal,
  ): Promise<
    { ok: true; bytes: Buffer; type: UploadImageType; width: number; height: number } | Refusal | undefined
  > {
    const mid = join(dir, "mid.bmp");
    if (
      !(await this.#o.tool.reencode(
        input,
        mid,
        { format: "bmp", ...(edge !== undefined ? { maxEdge: edge } : {}) },
        signal,
      ))
    )
      return undefined;
    let pixels: ReturnType<typeof bmpPixels>;
    try {
      pixels = lstatSync(mid).isFile() ? bmpPixels(readFileSync(mid)) : undefined;
    } catch {
      return undefined;
    }
    if (!pixels) return { ok: false, reason: "the re-encoded image failed its check (its decoded pixels)" };
    const scale = edge === undefined ? 1 : edge / Math.max(size.width, size.height);
    if (
      Math.abs(pixels.width - Math.round(size.width * scale)) > 1 ||
      Math.abs(pixels.height - Math.round(size.height * scale)) > 1
    )
      return { ok: false, reason: "the re-encoded image failed its check (its decoded size)" };
    const quantised = join(dir, "quantised.png");
    writeFileSync(quantised, rgbPng(pixels.width, pixels.height, pixels.rgb, true), {
      mode: 0o600,
      flag: "wx",
    });
    const output = join(dir, "out.jpg");
    if (
      !(await this.#o.tool.reencode(
        quantised,
        output,
        { format: "jpeg", quality: SEND_IMAGE_TAINTED_JPEG_QUALITY },
        signal,
      ))
    )
      return undefined;
    try {
      if (!lstatSync(output).isFile()) return undefined;
      return checkedOutput(readFileSync(output), "image/jpeg", size, edge);
    } catch {
      return undefined;
    }
  }
}

/**
 * The pixels of a BMP the image tool wrote (uncompressed: 24 bits a pixel, or 32 with the standard BGRA
 * masks), top row first, as 8-bit RGB with any alpha laid over white. Undefined for anything else. Pure.
 */
export function bmpPixels(b: Buffer): { width: number; height: number; rgb: Buffer } | undefined {
  if (b.length < 54 || b.toString("latin1", 0, 2) !== "BM") return undefined;
  const offset = b.readUInt32LE(10);
  const header = b.readUInt32LE(14);
  const width = b.readInt32LE(18);
  const signed = b.readInt32LE(22);
  const bpp = b.readUInt16LE(28);
  const compression = b.readUInt32LE(30);
  const height = Math.abs(signed);
  if (header < 40 || b.readUInt16LE(26) !== 1 || width < 1 || height < 1) return undefined;
  if (width * height > SEND_IMAGE_MAX_PIXELS) return undefined;
  if (bpp === 24 ? compression !== 0 : bpp !== 32 || (compression !== 0 && compression !== 3))
    return undefined;
  if (compression === 3) {
    // The masks: in a V4/V5 header, or right after a 40-byte one.
    const at = 54;
    if (b.length < at + (header >= 56 ? 16 : 12)) return undefined;
    const [r, g, bl] = [b.readUInt32LE(at), b.readUInt32LE(at + 4), b.readUInt32LE(at + 8)];
    const a = header >= 56 ? b.readUInt32LE(at + 12) : 0xff000000;
    if (r !== 0x00ff0000 || g !== 0x0000ff00 || bl !== 0x000000ff || (a !== 0xff000000 && a !== 0))
      return undefined;
  }
  const bytesPer = bpp / 8;
  const stride = Math.ceil((width * bpp) / 32) * 4;
  if (offset < 54 || offset + stride * height > b.length) return undefined;
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    const row = offset + (signed > 0 ? height - 1 - y : y) * stride;
    for (let x = 0; x < width; x++) {
      const p = row + x * bytesPer;
      const alpha = bpp === 32 && compression === 3 ? (b[p + 3] as number) : 255;
      const over = (v: number) => Math.round((v * alpha + 255 * (255 - alpha)) / 255);
      const o = (y * width + x) * 3;
      rgb[o] = over(b[p + 2] as number);
      rgb[o + 1] = over(b[p + 1] as number);
      rgb[o + 2] = over(b[p] as number);
    }
  }
  return { width, height, rgb };
}

/** The low bits a tainted session's image loses in every sample (safeguards §2.8): `v & ~7 | 4`. */
export const TAINTED_DROPPED_BITS = 3;

/**
 * 8-bit RGB pixels as fushid's own PNG (filter 0 on every row), each sample's lowest TAINTED_DROPPED_BITS
 * bits set to the middle of their range when `quantise`. Pure.
 */
export function rgbPng(width: number, height: number, rgb: Buffer, quantise: boolean): Buffer {
  const row = width * 3 + 1;
  const raw = Buffer.alloc(row * height);
  const keep = 0xff & ~((1 << TAINTED_DROPPED_BITS) - 1);
  const mid = 1 << (TAINTED_DROPPED_BITS - 1);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width * 3; x++) {
      const v = rgb[y * width * 3 + x] as number;
      raw[y * row + 1 + x] = quantise ? (v & keep) | mid : v;
    }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * What the tool wrote, as it is sent: stripped to the image itself a second time (`stripImage`, which for a
 * PNG also inflates and deflates its data again), its signature the type asked for, its pixel size what was
 * asked (each edge within one pixel of the scaled size, or the input's when unscaled).
 */
export function checkedOutput(
  raw: Buffer,
  type: UploadImageType,
  size: { width: number; height: number },
  edge: number | undefined,
): { ok: true; bytes: Buffer; type: UploadImageType; width: number; height: number } | Refusal {
  const bad = (why: string): Refusal => ({
    ok: false,
    reason: `the re-encoded image failed its check (${why})`,
  });
  if (sendableType(raw) !== type) return bad("not the format asked for");
  const stripped = stripImage(raw, type);
  if (!stripped.ok) return bad(stripped.reason);
  const bytes = stripped.bytes;
  const got = imageSize(bytes, type);
  if (!got) return bad("no pixel size");
  const scale = edge === undefined ? 1 : edge / Math.max(size.width, size.height);
  const want = { width: Math.round(size.width * scale), height: Math.round(size.height * scale) };
  if (Math.abs(got.width - want.width) > 1 || Math.abs(got.height - want.height) > 1)
    return bad(`${got.width}×${got.height}, not ${want.width}×${want.height}`);
  return { ok: true, bytes, type, width: got.width, height: got.height };
}

/** `text` with the handle, and its platform part, taken out. */
function withoutHandle(text: string, handle: string): string {
  const parts = [handle, handle.includes(":") ? handle.slice(handle.indexOf(":") + 1) : ""].filter(
    (p) => p.length >= 4,
  );
  let out = text;
  for (const p of parts) out = out.split(p).join("[image]");
  return out;
}
