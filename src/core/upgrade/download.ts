// The download (upgrade walkthrough §2.7, Prepare): a release's code is GitHub's tarball of its commit,
// `GET /repos/R/tarball/<commit>` (a redirect to codeload), extracted into the slot's `.partial` folder with
// the archive's top folder stripped. What is trusted is GitHub's API and download host over TLS (only those
// two hosts, a size cap, src/core/upgrade/github.ts); the tag's checks are the scan's (releases.ts). No git
// runs anywhere here. Before extracting, every entry of the archive is read: an absolute path, a `..`, a
// hard link, a device or a symbolic link pointing outside the slot refuses it. Each tarball is kept in
// `~/.fushi/releases/` with its sha256, for an install while GitHub can't be reached (journey l 2′); a kept
// tarball whose sha256 no longer matches is dropped, never installed. One implementation, run by
// tools/github-release.ts for both the chat upgrade's prepare and a terminal deploy.
import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { program } from "../process/programs.ts";
import { spawnProcess } from "../process/spawn.ts";
import {
  type Download,
  dropDownload,
  ensureReleasesDir,
  keepDownload,
  pruneDownloads,
  readDownload,
  tarballFile,
} from "./cache.ts";
import type { GitHub } from "./github.ts";

/** Unpacked, a release is about 10 MB; a tarball that unpacks past this is refused (a gzip bomb). */
export const UNPACKED_MAX_BYTES = 500 * 1024 * 1024;

export class DownloadError extends Error {
  readonly step = "download";
}

/** The sha256 of a file, hex. */
export async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

// ---- The archive's entries ----

function field(b: Buffer, off: number, len: number): string {
  const s = b.subarray(off, off + len);
  const z = s.indexOf(0);
  return (z === -1 ? s : s.subarray(0, z)).toString("utf8");
}

/** A pax header's records (`<len> <key>=<value>\n`). */
function pax(b: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < b.length) {
    const sp = b.indexOf(0x20, i);
    if (sp === -1) break;
    const len = Number(b.subarray(i, sp).toString("ascii"));
    if (!Number.isInteger(len) || len <= 0) break;
    const rec = b.subarray(sp + 1, i + len - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/**
 * Every entry of a plain tar, checked before anything is extracted: one top folder (stripped), then relative
 * paths with no `..`; regular files, folders and symbolic links only, a link's target staying inside.
 */
export function checkArchive(file: string): void {
  const fd = openSync(file, "r");
  const no = (why: string) => new DownloadError(`the release archive is refused: ${why}`);
  try {
    const header = Buffer.alloc(512);
    let pos = 0;
    let top: string | undefined;
    let next: Record<string, string> = {};
    for (;;) {
      if (readSync(fd, header, 0, 512, pos) < 512) throw no("it ends early");
      if (header.every((x) => x === 0)) return;
      const size = Number.parseInt(field(header, 124, 12).trim() || "0", 8);
      if (!Number.isFinite(size) || size < 0) throw no("an entry has no size");
      const type = String.fromCharCode(header[156] as number);
      const data = () => {
        const d = Buffer.alloc(size);
        readSync(fd, d, 0, size, pos + 512);
        return d;
      };
      const after = pos + 512 + Math.ceil(size / 512) * 512;
      if (type === "g") {
        pos = after;
        continue;
      }
      if (type === "x") {
        next = pax(data());
        pos = after;
        continue;
      }
      if (type === "L" || type === "K") {
        const v = data().toString("utf8").replace(/\0+$/, "");
        next = { ...next, [type === "L" ? "path" : "linkpath"]: v };
        pos = after;
        continue;
      }
      const prefix = field(header, 345, 155);
      const name = next.path ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
      const link = next.linkpath ?? field(header, 157, 100);
      next = {};
      if (name.startsWith("/")) throw no(`${name} is an absolute path`);
      const parts = name.split("/").filter((p) => p !== "" && p !== ".");
      if (parts.includes("..")) throw no(`${name} goes up a folder (..)`);
      const first = parts[0] ?? "";
      if (top === undefined) top = first;
      else if (first !== top) throw no(`${name} is outside the archive's top folder`);
      const rest = parts.slice(1).join("/");
      if (type === "2") {
        if (link.startsWith("/")) throw no(`the link ${rest} points at an absolute path`);
        const target = posix.normalize(posix.join(posix.dirname(rest), link));
        if (target === ".." || target.startsWith("../")) throw no(`the link ${rest} points outside the slot`);
      } else if (type !== "0" && type !== "\0" && type !== "5" && type !== "7")
        throw no(`${rest || name} isn't a file, a folder or a symbolic link (type ${JSON.stringify(type)})`);
      pos = after;
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * The tarball unpacked into `dir` (made if missing), its top folder stripped. It is gunzipped first, at most
 * `max` bytes (a gzip bomb stops there), its entries checked (checkArchive), then `tar -x` of the plain
 * archive (the system tar).
 */
export async function extract(tarball: string, dir: string, max = UNPACKED_MAX_BYTES): Promise<void> {
  const work = mkdtempSync(join(tmpdir(), "fushi-tar-"));
  const plain = join(work, "release.tar");
  let bytes = 0;
  const cap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.byteLength;
      if (bytes > max)
        cb(new DownloadError(`the release unpacks past ${Math.round(max / 1048576)} MB: refused`));
      else cb(null, chunk);
    },
  });
  try {
    try {
      await pipeline(
        createReadStream(tarball),
        createGunzip(),
        cap,
        createWriteStream(plain, { mode: 0o600 }),
      );
    } catch (e) {
      if (e instanceof DownloadError) throw e;
      throw new DownloadError(`the release tarball didn't unpack: ${(e as Error).message}`);
    }
    checkArchive(plain);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const r = await spawnProcess(
      [program("tar"), "-x", "-f", plain, "-C", dir, "--strip-components", "1", "--no-same-owner"],
      {
        env: { kind: "allowlist" },
        secrets: new Map(),
        set: { LC_ALL: "C" },
        timeoutMs: 120_000,
        capture: { bytes: 64_000 },
      },
    );
    if (r.exitCode !== 0) {
      const why = (r.stderr.text || r.error || "").trim().split("\n").at(-1) || `exit ${r.exitCode}`;
      throw new DownloadError(`tar couldn't unpack the release: ${why}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export interface GetRelease {
  home: string;
  /** Undefined when GitHub isn't to be asked (offline): only a kept download will do. */
  github: GitHub | undefined;
  repo: string;
  tag: string;
  commit: string;
  message: string;
  date: string;
  /** The slot's `.partial` folder: made and filled. */
  dir: string;
  now?: () => Date;
}

/**
 * The release's files in `dir`: from the kept download when there is one for the commit and its sha256
 * still matches, else downloaded from GitHub and then kept. Throws a DownloadError saying why.
 */
export async function getRelease(o: GetRelease): Promise<{ from: "cache" | "github"; download: Download }> {
  const now = o.now ?? (() => new Date());
  const kept = readDownload(o.home, o.repo, o.commit);
  if (kept) {
    const file = tarballFile(o.home, o.commit);
    if ((await sha256File(file)) === kept.sha256) {
      rmSync(o.dir, { recursive: true, force: true });
      await extract(file, o.dir);
      return { from: "cache", download: kept };
    }
    // Changed on disk since it was kept: dropped, never installed; downloaded again when GitHub answers.
    dropDownload(o.home, o.commit);
    if (!o.github)
      throw new DownloadError(
        `the kept download of ${o.tag} changed on disk (its sha256 doesn't match), and GitHub can't be reached`,
      );
  }
  if (!o.github) throw new DownloadError(`GitHub can't be reached, and ${o.tag} isn't downloaded yet`);
  const dir = ensureReleasesDir(o.home);
  const part = join(dir, `.${o.commit}.tar.gz.partial-${process.pid}`);
  try {
    const bytes = await o.github.tarball(o.commit, part).catch((e: unknown) => {
      throw new DownloadError(`couldn't download ${o.tag}: ${(e as Error).message}`);
    });
    const sha256 = await sha256File(part);
    rmSync(o.dir, { recursive: true, force: true });
    await extract(part, o.dir);
    const d: Download = {
      repo: o.repo,
      tag: o.tag,
      commit: o.commit,
      sha256,
      message: o.message,
      date: o.date,
      downloadedAt: now().toISOString(),
      bytes,
    };
    keepDownload(o.home, d, part);
    pruneDownloads(o.home, o.repo, o.commit);
    return { from: "github", download: d };
  } finally {
    if (existsSync(part)) rmSync(part, { force: true });
  }
}
