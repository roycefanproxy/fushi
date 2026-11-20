// Images a session sees (T5, T7): the images of the message a turn answers go with the turn, and any other
// image of the session's own chat opens on demand (`view_image`, by the reference its placeholder shows).
// Both come through here: the adapter's `readAttachment` (same chat only: the platform says where the
// message is), then the bytes are checked (JPEG, PNG, GIF or WebP only, by their own signature, never the
// platform's word), downscaled to at most `IMAGE_MAX_EDGE` px on the long edge and re-encoded where they
// are too big, with the shared image tool (./imagetool.ts: macOS `sips` under its Seatbelt sandbox, no
// network, writes only in the temp folder, the home's files unreadable). A temporary file lives in its own 0700
// folder under `run/tmp/<persona>` (the file 0600) and is deleted right after; nothing is cached. Every
// read is audited (`session.image`: the message ID, sizes and outcome, never the content), and nothing
// throws: a refusal, a network failure, a timeout or a failed resize is a placeholder saying why.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AuditLog } from "../audit/index.ts";
import type { Acl } from "../config/schema.ts";
import type { SpawnOptions, SpawnResult } from "../process/spawn.ts";
import type { Secrets } from "../secrets/file.ts";
import { type AttachmentRead, AttachmentTooLarge, type ChatAdapter } from "./contract.ts";
import { type ImageTool, platformImageTool } from "./imagetool.ts";

/** The image types the model takes. */
export const MODEL_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;
export type ModelImageType = (typeof MODEL_IMAGE_TYPES)[number];
/** Longer edges are scaled down to this. */
export const IMAGE_MAX_EDGE = 1568;
/** One image as it goes to the model, after any resize (its base64 form stays within 5 MB). */
export const IMAGE_MAX_BYTES = 3_750_000;
/** One download, before any resize. */
export const IMAGE_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;
/** One read, download and resize together. */
export const IMAGE_READ_TIMEOUT_MS = 10_000;
/** Images attached to one turn; the rest stay placeholders that `view_image` opens. */
export const TURN_IMAGES_MAX = 5;

export interface LoadedImage {
  mediaType: ModelImageType;
  /** Base64. */
  data: string;
  /** Bytes as sent (after any resize). */
  bytes: number;
}

/** Why an image isn't shown: each has its placeholder (`imagePlaceholder`). */
export type ImageFailure = "unreadable" | "unsupported" | "too_large" | "not_found";

export type ImageResult =
  | {
      ok: true;
      image: LoadedImage;
      messageId: string;
      /** Who sent the message that carries it, as `chat_history` labels people. */
      source: "owner" | "fushi" | "person" | "alert";
    }
  | { ok: false; failure: ImageFailure; reason: string };

const PLACEHOLDER: Record<ImageFailure, string> = {
  unreadable: "[image: could not be read]",
  unsupported: "[image: not JPEG, PNG, GIF or WebP, not shown]",
  too_large: "[image: too large to show]",
  not_found: "[image: not in this chat]",
};

/** The placeholder a session reads instead of an image that couldn't be shown. */
export function imagePlaceholder(failure: ImageFailure): string {
  return PLACEHOLDER[failure];
}

export interface ImageReaderOptions {
  adapter: () => ChatAdapter | undefined;
  acl: () => Acl;
  /** Temporary files go in a fresh 0700 folder under here (`run/tmp/<persona>`), deleted after each read. */
  tmpDir: string;
  secrets: () => Secrets;
  audit: AuditLog;
  spawn?: (argv: readonly string[], options: SpawnOptions) => Promise<SpawnResult>;
  /** `sips` is macOS only: elsewhere an image that needs a resize isn't shown. */
  platform?: NodeJS.Platform;
  /**
   * The shared image tool (./imagetool.ts: `sips` under its Seatbelt sandbox), which the image sender uses
   * too. Absent: the platform's, made from `spawn` and `platform`.
   */
  tool?: ImageTool;
  /**
   * The sticker library: a sticker's reference opens its frames as one image (src/core/stickers), read
   * through a message of the same chat only; undefined when it wasn't seen there.
   */
  stickers?: {
    has(ref: string): boolean;
    image(chatId: string, ref: string, signal?: AbortSignal): Promise<AttachmentRead | undefined>;
  };
  timeoutMs?: number;
}

export interface ImageReadContext {
  /** Who asked (a session ID), for the audit row. */
  actor: string;
  /** Attached to a turn, or opened with `view_image`. */
  via: "turn" | "view_image";
}

export class ImageReader {
  readonly #o: ImageReaderOptions;
  readonly #tool: ImageTool;
  constructor(o: ImageReaderOptions) {
    this.#o = o;
    this.#tool =
      o.tool ??
      platformImageTool({
        secrets: o.secrets,
        ...(o.platform ? { platform: o.platform } : {}),
        ...(o.spawn ? { spawn: o.spawn } : {}),
        ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
      });
  }

  /** One image of `chatId` by its attachment reference. Never throws. */
  async read(chatId: string, ref: string, ctx: ImageReadContext): Promise<ImageResult> {
    const abort = new AbortController();
    const facts: Facts = {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<ImageResult>((resolve) => {
      timer = setTimeout(() => {
        abort.abort();
        resolve(fail("unreadable", "timed out"));
      }, this.#o.timeoutMs ?? IMAGE_READ_TIMEOUT_MS);
      timer.unref?.();
    });
    const loading = this.#load(chatId, ref, abort.signal, facts).catch((err: unknown) =>
      fail("unreadable", (err as Error).message.slice(0, 200)),
    );
    const r = await Promise.race([loading, timedOut]);
    clearTimeout(timer);
    abort.abort();
    this.#o.audit.write({
      actor: ctx.actor,
      kind: "session.image",
      decision: r.ok ? "read" : r.failure === "unreadable" ? "failed" : "refused",
      ...(r.ok ? {} : { reason: r.reason }),
      refs: {
        chatId,
        ref,
        via: ctx.via,
        ...(facts.messageId ? { messageId: facts.messageId } : {}),
        ...(facts.downloaded !== undefined ? { downloadedBytes: facts.downloaded } : {}),
        ...(facts.mediaType ? { mediaType: facts.mediaType } : {}),
        ...(r.ok ? { sentBytes: r.image.bytes, resized: facts.resized === true } : {}),
      },
    });
    return r;
  }

  async #load(chatId: string, ref: string, signal: AbortSignal, facts: Facts): Promise<ImageResult> {
    const adapter = this.#o.adapter();
    if (!adapter) return fail("unreadable", "the chat platform is not connected");
    if (!adapter.capabilities.attachmentRead && this.#o.stickers?.has(ref) !== true)
      return fail("unreadable", "the chat platform can't read images");
    let got: AttachmentRead | undefined;
    try {
      const stickers = this.#o.stickers;
      got =
        stickers?.has(ref) === true
          ? await stickers.image(chatId, ref, signal)
          : await adapter.readAttachment(chatId, ref, { maxBytes: IMAGE_DOWNLOAD_MAX_BYTES, signal });
    } catch (err) {
      if (err instanceof AttachmentTooLarge) return fail("too_large", "the download is over the size cap");
      return fail("unreadable", (err as Error).message.slice(0, 200));
    }
    if (!got) return fail("not_found", "no such image in this chat");
    facts.messageId = got.messageId;
    facts.downloaded = got.bytes.length;
    const type = sniffImage(got.bytes);
    if (!type) return fail("unsupported", "not a JPEG, PNG, GIF or WebP image");
    facts.mediaType = type;
    const fitted = await this.#fit(Buffer.from(got.bytes), type, signal, facts);
    if (!fitted.ok) return fitted;
    return { ok: true, image: fitted.image, messageId: got.messageId, source: this.#source(chatId, got) };
  }

  #source(chatId: string, got: AttachmentRead): "owner" | "fushi" | "person" | "alert" {
    if (got.from.kind === "own") return "fushi";
    const acl = this.#o.acl();
    const { senderId, tenantId } = got.from;
    if (senderId === acl.owner.id && tenantId === acl.owner.tenantId) return "owner";
    const alert = acl.alertSources.some(
      (a) => a.id === senderId && (a.chats === "all" || a.chats.includes(chatId)),
    );
    return alert ? "alert" : "person";
  }

  /** The image as the model takes it: as is when small enough, else scaled down and re-encoded. */
  async #fit(
    bytes: Buffer,
    type: ModelImageType,
    signal: AbortSignal,
    facts: Facts,
  ): Promise<{ ok: true; image: LoadedImage } | { ok: false; failure: ImageFailure; reason: string }> {
    const size = imageSize(bytes, type);
    if (size && Math.max(size.width, size.height) <= IMAGE_MAX_EDGE && bytes.length <= IMAGE_MAX_BYTES)
      return { ok: true, image: loaded(type, bytes) };
    if (this.#tool.kind === "none") return fail("too_large", "it needs a resize, which this system can't do");
    mkdirSync(this.#o.tmpDir, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(this.#o.tmpDir, "img-"));
    try {
      const input = join(dir, `in.${EXT[type]}`);
      writeFileSync(input, bytes, { mode: 0o600 });
      const known = size ?? (await this.#tool.size(input, signal));
      if (!known) return fail("unreadable", "its size could not be read");
      const wide = Math.max(known.width, known.height) > IMAGE_MAX_EDGE;
      // PNG stays PNG (transparency); everything else, or a PNG still too big, becomes JPEG.
      let format: "png" | "jpeg" = type === "image/png" ? "png" : "jpeg";
      let out = await this.#sips(input, join(dir, `out.${format}`), format, wide, signal);
      if (out && out.length > IMAGE_MAX_BYTES && format === "png") {
        format = "jpeg";
        out = await this.#sips(input, join(dir, "out.jpeg"), format, wide, signal);
      }
      if (!out) return fail("unreadable", "it could not be resized");
      facts.resized = true;
      if (out.length > IMAGE_MAX_BYTES) return fail("too_large", "it is over the size cap after a resize");
      return { ok: true, image: loaded(format === "png" ? "image/png" : "image/jpeg", out) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The image tool: scaled to `IMAGE_MAX_EDGE` when `wide`, written as `format`; undefined when it failed. */
  async #sips(
    input: string,
    output: string,
    format: "png" | "jpeg",
    wide: boolean,
    signal: AbortSignal,
  ): Promise<Buffer | undefined> {
    const ok = await this.#tool.reencode(
      input,
      output,
      { format, ...(wide ? { maxEdge: IMAGE_MAX_EDGE } : {}), ...(format === "jpeg" ? { quality: 80 } : {}) },
      signal,
    );
    if (!ok) return undefined;
    try {
      return readFileSync(output);
    } catch {
      return undefined;
    }
  }
}

interface Facts {
  messageId?: string;
  downloaded?: number;
  mediaType?: ModelImageType;
  resized?: boolean;
}

interface Size {
  width: number;
  height: number;
}

const EXT: Record<ModelImageType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};

const fail = (failure: ImageFailure, reason: string) => ({ ok: false as const, failure, reason });

function loaded(mediaType: ModelImageType, bytes: Buffer): LoadedImage {
  return { mediaType, data: bytes.toString("base64"), bytes: bytes.length };
}

/** The image type by the bytes' own signature; undefined for anything the model doesn't take. */
export function sniffImage(b: Uint8Array): ModelImageType | undefined {
  const at = (i: number, ...xs: number[]) => xs.every((x, j) => b[i + j] === x);
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return undefined;
}

/** The pixel size from the image's header; undefined where it can't be read. */
export function imageSize(b: Uint8Array, type: ModelImageType): Size | undefined {
  const u16be = (i: number) => ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0);
  const u16le = (i: number) => (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
  const u24le = (i: number) => u16le(i) | ((b[i + 2] ?? 0) << 16);
  const ok = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : undefined);
  if (type === "image/png") {
    // The first chunk must be IHDR (13 bytes) for its width and height to mean anything.
    if (b.length < 24 || u16be(8) !== 0 || u16be(10) !== 13) return undefined;
    if (String.fromCharCode(b[12] ?? 0, b[13] ?? 0, b[14] ?? 0, b[15] ?? 0) !== "IHDR") return undefined;
    return ok(u16be(16) * 65536 + u16be(18), u16be(20) * 65536 + u16be(22));
  }
  if (type === "image/gif") return b.length < 10 ? undefined : ok(u16le(6), u16le(8));
  if (type === "image/webp") {
    if (b.length < 30) return undefined;
    const chunk = String.fromCharCode(b[12] ?? 0, b[13] ?? 0, b[14] ?? 0, b[15] ?? 0);
    if (chunk === "VP8 ") return ok(u16le(26) & 0x3fff, u16le(28) & 0x3fff);
    if (chunk === "VP8L") {
      const bits = ((b[21] ?? 0) | ((b[22] ?? 0) << 8) | ((b[23] ?? 0) << 16) | ((b[24] ?? 0) << 24)) >>> 0;
      return ok((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (chunk === "VP8X") return ok(u24le(24) + 1, u24le(27) + 1);
    return undefined;
  }
  // JPEG: walk the markers to the first start-of-frame.
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return undefined;
    const marker = b[i + 1] ?? 0;
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      i += 2;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return ok(u16be(i + 7), u16be(i + 5));
    i += 2 + u16be(i + 2);
  }
  return undefined;
}
