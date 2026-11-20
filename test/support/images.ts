// Image bytes for tests: just enough of each format for the type signature and the pixel size the image
// reader looks at (nothing here is decodable), plus a spawn helper stand-in that plays `sips`.
import { statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type { SpawnOptions, SpawnResult } from "../../src/core/process/spawn.ts";

/** A PNG signature and IHDR of `width` × `height`, padded to `size` bytes. */
export function png(width: number, height: number, size = 64): Buffer {
  const b = Buffer.alloc(Math.max(size, 33));
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

/** A JPEG with an APP0 segment, then a baseline start-of-frame of `width` × `height`. */
export function jpeg(width: number, height: number, size = 64): Buffer {
  const head = Buffer.from([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x06,
    0x4a,
    0x46,
    0x49,
    0x46,
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
  ]);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length))]);
}

/** Bytes no image type matches (a PDF's start). */
export const NOT_AN_IMAGE = Buffer.from("%PDF-1.7\n%âãÏÓ\n1 0 obj\n");

export interface SipsCall {
  /** From `/usr/bin/sips` on: what the tool was asked. */
  argv: string[];
  /** What ran it: the sandbox wrapper before `sips` (`sandbox-exec -p <profile>`), empty without one. */
  wrapper: string[];
  /** The input file's mode and its folder's, as they were during the call. */
  inputMode: number;
  dirMode: number;
}

/**
 * A spawn helper stand-in for `sips` (bare, or under its sandbox wrapper): records each call and writes
 * `out` (or fails with `exitCode`) where `--out` points; `-g` answers with `size`.
 */
export function fakeSips(o: { out?: Buffer; exitCode?: number; size?: { width: number; height: number } }) {
  const calls: SipsCall[] = [];
  const spawn = async (argv: readonly string[], _options: SpawnOptions): Promise<SpawnResult> => {
    const at = Math.max(0, argv.indexOf("/usr/bin/sips"));
    const out = argv.indexOf("--out");
    const input = out > 0 ? (argv[out - 1] as string) : (argv.at(-1) as string);
    calls.push({
      argv: argv.slice(at),
      wrapper: argv.slice(0, at),
      inputMode: statSync(input).mode & 0o777,
      dirMode: statSync(dirname(input)).mode & 0o777,
    });
    const code = o.exitCode ?? 0;
    let stdout = "";
    if (argv.includes("-g") && o.size)
      stdout = `${input}\n  pixelWidth: ${o.size.width}\n  pixelHeight: ${o.size.height}\n`;
    if (out > 0 && code === 0) writeFileSync(argv[out + 1] as string, o.out ?? png(100, 100));
    const stream = (text: string) => ({ text, truncated: false, lines: 0, totalLines: 0, totalBytes: 0 });
    return {
      stdout: stream(stdout),
      stderr: stream(code === 0 ? "" : "sips: error"),
      exitCode: code,
      signal: null,
      timedOut: false,
      aborted: false,
      durationMs: 1,
    };
  };
  return { calls, spawn };
}

/** One PNG chunk: length, type, data, CRC. */
export function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

/**
 * A decodable RGB PNG of `width` × `height` (a gradient), with `chunks` (metadata, say) before its IDAT and
 * `trailing` bytes after its IEND.
 */
export function realPng(
  width: number,
  height: number,
  o: { chunks?: Buffer[]; trailing?: Buffer } = {},
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = width * 3 + 1;
  const raw = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = y * row + 1 + x * 3;
      raw[at] = (x * 7) & 0xff;
      raw[at + 1] = (y * 5) & 0xff;
      raw[at + 2] = 128;
    }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    ...(o.chunks ?? []),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
    o.trailing ?? Buffer.alloc(0),
  ]);
}

/** A JPEG segment: marker and length-prefixed payload. */
export function jpegSegment(marker: number, payload: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

/**
 * A well-formed JPEG's structure of `width` × `height` (tables, a baseline frame, one scan whose data holds a
 * stuffed 0xFF and a restart marker, EOI; not decodable), with APP0/APP1/COM metadata and `trailing` bytes.
 */
export function structuralJpeg(
  width: number,
  height: number,
  o: { exif?: string; comment?: string; trailing?: Buffer } = {},
): Buffer {
  const sof = Buffer.from([8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1")),
    ...(o.exif ? [jpegSegment(0xe1, Buffer.from(`Exif\0\0${o.exif}`, "latin1"))] : []),
    ...(o.comment ? [jpegSegment(0xfe, Buffer.from(o.comment, "latin1"))] : []),
    jpegSegment(0xdb, Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)])),
    jpegSegment(0xc0, sof),
    jpegSegment(0xc4, Buffer.concat([Buffer.from([0]), Buffer.alloc(16, 0), Buffer.alloc(0)])),
    jpegSegment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
    Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78]),
    Buffer.from([0xff, 0xd9]),
    o.trailing ?? Buffer.alloc(0),
  ]);
}
