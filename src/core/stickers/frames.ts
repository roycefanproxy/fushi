// A sticker as one still image the describing model can read (design: the sticker library). A still sticker
// is used as it is. An animated one (a platform may send animated WebP) is decoded with ffmpeg at 48×48 grey, the
// mean absolute difference between consecutive frames measures its motion, and the frames at equal steps
// of the total motion (plus the first and the last) are picked, dropping any that barely differ from the
// pick before; those are tiled in order into one PNG (200 px tiles, at most 3×3). Plain scene detection
// (`select=gt(scene,t)`) is threshold-sensitive and bunches its picks at the start, so it isn't used.
// Without ffmpeg an animated sticker is its first frame (macOS `sips`), noted as such. ffmpeg and `sips`
// parse other people's bytes, and an animated WebP, GIF or APNG can't be stripped first the way a still
// image can, so both run only in the image tool's sandbox (src/core/adapter/imagetool.ts `sandboxedRunner`:
// no network, writes only in the call's temp folder, the home's and FUSHI's files unreadable); where there
// is no sandbox nothing runs, and an animated sticker isn't shown (fail closed). Temporary files live in a
// fresh 0700 folder (files 0600), deleted after. A still sticker is used as it is: no tool runs.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_MAX_BYTES, type ModelImageType, sniffImage } from "../adapter/images.ts";
import { type SandboxedRun, sandboxedRunner } from "../adapter/imagetool.ts";
import type { SpawnOptions, SpawnResult } from "../process/spawn.ts";
import type { Secrets } from "../secrets/file.ts";

/** Motion budgets: the picks sit at each of these equal steps of the total motion. */
export const MOTION_STEPS = 9;
/** At most this many frames in the grid (3×3). */
export const GRID_MAX = 9;
/** A pick whose mean absolute difference (0–255) to the pick before is below this is dropped. */
export const MIN_PICK_DIFF = 3;
/** Frames are compared at this edge, in grey. */
export const PROBE_EDGE = 48;
/** Each grid tile's edge in the rendered PNG. */
export const TILE_EDGE = 200;
/** Frames decoded at most (longer animations are judged by their first frames). */
export const DECODE_FRAMES_MAX = 600;
export const FRAMES_TIMEOUT_MS = 15_000;
/** Where ffmpeg is looked for (Homebrew on Apple silicon and Intel, then the system's). */
export const FFMPEG_CANDIDATES = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"];
const SIPS = "/usr/bin/sips";
/** What the session reads when an animated sticker could only be shown by its first frame. */
export const FIRST_FRAME_NOTE = "animated, first frame only";

/** The first ffmpeg found, or undefined. */
export function findFfmpeg(candidates: readonly string[] = FFMPEG_CANDIDATES): string | undefined {
  return candidates.find((p) => existsSync(p));
}

/** Mean absolute difference of two equal-length grey frames, 0–255. */
export function meanAbsDiff(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  return sum / n;
}

/**
 * The frame indices to show, in order: the first frame, the frame where each equal step of the total motion
 * is reached (`steps` budgets), and the last; a pick barely different from the one kept before it
 * (`minDiff`) is dropped; past `max`, evenly thinned (the first and the last kept).
 */
export function pickFrames(
  frames: readonly Uint8Array[],
  o: { steps?: number; max?: number; minDiff?: number } = {},
): number[] {
  const n = frames.length;
  if (n === 0) return [];
  if (n === 1) return [0];
  const steps = o.steps ?? MOTION_STEPS;
  const max = o.max ?? GRID_MAX;
  const minDiff = o.minDiff ?? MIN_PICK_DIFF;
  const diffs = [0];
  for (let i = 1; i < n; i++) diffs.push(meanAbsDiff(frames[i - 1] as Uint8Array, frames[i] as Uint8Array));
  const total = diffs.reduce((a, b) => a + b, 0);
  if (total === 0) return [0];
  const picks = [0];
  let cum = 0;
  let step = 1;
  for (let i = 1; i < n; i++) {
    cum += diffs[i] as number;
    // A hair of slack, so a step that lands exactly on a frame isn't missed by rounding.
    while (step < steps && cum + total * 1e-9 >= (total * step) / steps) {
      if (picks.at(-1) !== i) picks.push(i);
      step++;
    }
  }
  if (picks.at(-1) !== n - 1) picks.push(n - 1);
  const kept = [picks[0] as number];
  for (const p of picks.slice(1)) {
    if (meanAbsDiff(frames[p] as Uint8Array, frames[kept.at(-1) as number] as Uint8Array) >= minDiff)
      kept.push(p);
  }
  if (kept.length <= max) return kept;
  const thinned: number[] = [];
  for (let i = 0; i < max; i++) {
    const p = kept[Math.round((i * (kept.length - 1)) / (max - 1))] as number;
    if (thinned.at(-1) !== p) thinned.push(p);
  }
  return thinned;
}

/** The grid for `count` tiles: one row up to 3, then rows of 2 or 3. */
export function gridLayout(count: number): { cols: number; rows: number } {
  if (count <= 3) return { cols: Math.max(1, count), rows: 1 };
  if (count === 4) return { cols: 2, rows: 2 };
  return { cols: 3, rows: Math.ceil(count / 3) };
}

/** ffmpeg's `select` expression for these frame numbers (commas escaped for the filter graph). */
export function selectExpr(indices: readonly number[]): string {
  return indices.map((i) => `eq(n\\,${i})`).join("+");
}

/** The decode step: every frame (up to the cap) as 48×48 grey bytes, back to back. */
export function decodeArgs(ffmpeg: string, input: string, output: string): string[] {
  return [
    ffmpeg,
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-i",
    input,
    "-frames:v",
    String(DECODE_FRAMES_MAX),
    "-vf",
    `scale=${PROBE_EDGE}:${PROBE_EDGE},format=gray`,
    // One output frame per decoded frame (rawvideo would otherwise duplicate frames to a constant rate,
    // and the numbers would no longer match `select`'s `n`).
    "-fps_mode",
    "passthrough",
    "-f",
    "rawvideo",
    "-y",
    output,
  ];
}

/** The render step: the picked frames, scaled and tiled into one PNG (one frame alone: no tile). */
export function renderArgs(
  ffmpeg: string,
  input: string,
  output: string,
  picks: readonly number[],
): string[] {
  const { cols, rows } = gridLayout(picks.length);
  const filters = [`select='${selectExpr(picks)}'`, `scale=${TILE_EDGE}:${TILE_EDGE}`];
  if (picks.length > 1) filters.push(`tile=${cols}x${rows}:padding=4:color=white`);
  return [
    ffmpeg,
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    "-i",
    input,
    "-vf",
    filters.join(","),
    "-fps_mode",
    "vfr",
    "-frames:v",
    "1",
    "-y",
    output,
  ];
}

/** Whether the bytes say they are animated (WebP's animation flag, an APNG's `acTL`, a GIF's second frame). */
export function looksAnimated(b: Uint8Array, type: ModelImageType): boolean {
  if (type === "image/webp") {
    const chunk = String.fromCharCode(b[12] ?? 0, b[13] ?? 0, b[14] ?? 0, b[15] ?? 0);
    return chunk === "VP8X" && ((b[20] ?? 0) & 0x02) !== 0;
  }
  const s = Buffer.from(b.buffer, b.byteOffset, Math.min(b.length, 1 << 20)).toString("latin1");
  if (type === "image/png") {
    const actl = s.indexOf("acTL");
    const idat = s.indexOf("IDAT");
    return actl >= 0 && (idat < 0 || actl < idat);
  }
  if (type === "image/gif") {
    // Graphic control extensions: one per frame in practice.
    let n = 0;
    for (let i = s.indexOf("\x21\xf9"); i >= 0 && n < 2; i = s.indexOf("\x21\xf9", i + 2)) n++;
    return n >= 2;
  }
  return false;
}

export type FramesResult =
  | {
      ok: true;
      /** What the model reads: the still sticker as it is, the grid, or the first frame. */
      bytes: Buffer;
      mediaType: ModelImageType;
      animated: boolean;
      /** The frame numbers shown (animated, with ffmpeg). */
      frames?: number[];
      /** Frames decoded (animated, with ffmpeg). */
      frameCount?: number;
      /** `FIRST_FRAME_NOTE` when an animated sticker is shown by its first frame only. */
      note?: string;
    }
  | { ok: false; reason: string };

export interface StickerFramesOptions {
  /** Temporary files go in a fresh 0700 folder under here, deleted after each run. */
  tmpDir: string;
  secrets: () => Secrets;
  /** The ffmpeg binary; undefined: none (still image, or the first frame with `sips`). */
  ffmpeg?: string | undefined;
  spawn?: (argv: readonly string[], options: SpawnOptions) => Promise<SpawnResult>;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  /**
   * The image tool's sandboxed runner (shared with `view_image` and `send_image`). Absent: one made from
   * `spawn` and `platform` (macOS's Seatbelt; elsewhere none, so no tool runs).
   */
  run?: SandboxedRun;
}

export class StickerFrames {
  readonly #o: StickerFramesOptions;
  readonly #sandboxed: SandboxedRun;
  constructor(o: StickerFramesOptions) {
    this.#o = o;
    this.#sandboxed =
      o.run ??
      sandboxedRunner({
        secrets: o.secrets,
        ...(o.platform ? { platform: o.platform } : {}),
        ...(o.spawn ? { spawn: o.spawn } : {}),
        timeoutMs: o.timeoutMs ?? FRAMES_TIMEOUT_MS,
      });
  }

  /** One sticker's bytes as the image the model reads. Never throws. */
  async image(bytes: Uint8Array, signal?: AbortSignal): Promise<FramesResult> {
    const type = sniffImage(bytes);
    if (!type) return { ok: false, reason: "not a JPEG, PNG, GIF or WebP image" };
    mkdirSync(this.#o.tmpDir, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(this.#o.tmpDir, "sticker-"));
    try {
      const input = join(dir, `in.${EXT[type]}`);
      writeFileSync(input, bytes, { mode: 0o600 });
      const r = this.#o.ffmpeg
        ? await this.#withFfmpeg(this.#o.ffmpeg, input, dir, bytes, type, signal)
        : undefined;
      return r ?? (await this.#without(input, dir, bytes, type, signal));
    } catch (err) {
      return { ok: false, reason: (err as Error).message.slice(0, 200) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Undefined when ffmpeg couldn't decode it (the caller falls back as if there were no ffmpeg). */
  async #withFfmpeg(
    ffmpeg: string,
    input: string,
    dir: string,
    bytes: Uint8Array,
    type: ModelImageType,
    signal: AbortSignal | undefined,
  ): Promise<FramesResult | undefined> {
    const raw = join(dir, "frames.gray");
    const d = await this.#run(decodeArgs(ffmpeg, input, raw), dir, signal);
    const data = d?.exitCode === 0 ? readOr(raw) : undefined;
    const size = PROBE_EDGE * PROBE_EDGE;
    const count = data ? Math.floor(data.length / size) : 0;
    if (!data || count === 0) return undefined;
    if (count === 1) return still(bytes, type);
    const frames: Uint8Array[] = [];
    for (let i = 0; i < count; i++) frames.push(data.subarray(i * size, (i + 1) * size));
    const picks = pickFrames(frames);
    const out = join(dir, "grid.png");
    const r = await this.#run(renderArgs(ffmpeg, input, out, picks), dir, signal);
    const png = r?.exitCode === 0 ? readOr(out) : undefined;
    if (!png || sniffImage(png) !== "image/png")
      return { ok: false, reason: "the frames could not be rendered" };
    if (png.length > IMAGE_MAX_BYTES) return { ok: false, reason: "the frames are too large to show" };
    return { ok: true, bytes: png, mediaType: "image/png", animated: true, frames: picks, frameCount: count };
  }

  async #without(
    input: string,
    dir: string,
    bytes: Uint8Array,
    type: ModelImageType,
    signal: AbortSignal | undefined,
  ): Promise<FramesResult> {
    if (!looksAnimated(bytes, type)) return still(bytes, type);
    if ((this.#o.platform ?? process.platform) !== "darwin")
      return { ok: false, reason: "an animated sticker needs ffmpeg (or macOS sips) to be read" };
    const out = join(dir, "first.png");
    const r = await this.#run([SIPS, "-s", "format", "png", input, "--out", out], dir, signal);
    const png = r?.exitCode === 0 ? readOr(out) : undefined;
    if (!png || sniffImage(png) !== "image/png")
      return { ok: false, reason: "its first frame could not be read" };
    if (png.length > IMAGE_MAX_BYTES) return { ok: false, reason: "its first frame is too large to show" };
    return { ok: true, bytes: png, mediaType: "image/png", animated: true, note: FIRST_FRAME_NOTE };
  }

  /** One tool call in the image tool's sandbox; undefined when it couldn't run there. */
  async #run(
    argv: readonly string[],
    dir: string,
    signal: AbortSignal | undefined,
  ): Promise<SpawnResult | undefined> {
    return this.#sandboxed(argv, dir, signal);
  }
}

const EXT: Record<ModelImageType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};

function still(bytes: Uint8Array, type: ModelImageType): FramesResult {
  if (bytes.length > IMAGE_MAX_BYTES) return { ok: false, reason: "the sticker is too large to show" };
  return { ok: true, bytes: Buffer.from(bytes), mediaType: type, animated: false };
}

function readOr(file: string): Buffer | undefined {
  try {
    return readFileSync(file);
  } catch {
    return undefined;
  }
}
