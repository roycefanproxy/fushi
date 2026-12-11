// Small file helpers: atomic replacement and an lstat that doesn't throw.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export interface AtomicWriteOptions {
  /** Default true: the temp file is fsynced before the rename. */
  fsync?: boolean | undefined;
  /** Runs once the temp file is written and closed, just before the rename: a throw keeps the old file. */
  beforeRename?: (() => void) | undefined;
}

/**
 * Replaces `file` with `data` atomically: a temp file in the same folder (hidden, named by the pid and a
 * random part, created exclusively) with mode `mode` exactly, fsynced, then renamed over it. A failure leaves
 * the old file and no temp file.
 */
export function writeFileAtomic(
  file: string,
  data: string | Buffer,
  mode: number,
  o: AtomicWriteOptions = {},
): void {
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    const fd = openSync(tmp, "wx", mode);
    try {
      // The mode exactly: `open`'s mode passes through the umask (077 in a coding sandbox).
      fchmodSync(fd, mode);
      // On a descriptor, writeFileSync writes until every byte is out (a single writeSync may write fewer).
      writeFileSync(fd, data);
      if (o.fsync !== false) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    o.beforeRename?.();
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

/** `lstat`, or undefined when it fails (nothing there, or anything else). */
export function lstatOf(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}
