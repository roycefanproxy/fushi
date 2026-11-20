// The console socket's permission checks (T2, T15): its folder is the owner check (Node has no
// peer-credential API), so fushid refuses to start on a loose one and `fushi doctor` fails on it. Both
// import this small module; it reads only file metadata, so the `fushi` command can use it without
// pulling in the server.
import { lstatSync, type Stats } from "node:fs";
import { SOCKET_DIR_MODE, SOCKET_MODE } from "../../../protocol/v1.ts";

const octal = (m: number) => m.toString(8).padStart(3, "0");

/** `lstat`, or undefined when nothing is there. */
export function lstatOf(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Problems with the socket folder; empty means it is a real folder, ours, at 0700 or tighter. */
export function checkSocketDir(dir: string): string[] {
  const s = lstatOf(dir);
  if (!s) return [`socket folder missing: ${dir}`];
  const problems: string[] = [];
  if (s.isSymbolicLink()) problems.push(`socket folder ${dir} is a symlink`);
  else if (!s.isDirectory()) problems.push(`socket folder ${dir} is not a folder`);
  const uid = process.getuid?.();
  if (uid !== undefined && s.uid !== uid)
    problems.push(`socket folder ${dir} is owned by uid ${s.uid}, not ${uid}`);
  const mode = s.mode & 0o777;
  if ((mode & 0o077) !== 0)
    problems.push(`socket folder ${dir} is ${octal(mode)}, want ${octal(SOCKET_DIR_MODE)}`);
  return problems;
}

/** Problems with the socket itself; a missing one is none (fushid isn't running, which `hello` finds). */
export function checkSocketFile(path: string): string[] {
  const s = lstatOf(path);
  if (!s) return [];
  const problems: string[] = [];
  if (!s.isSocket()) problems.push(`${path} is not a socket`);
  const uid = process.getuid?.();
  if (uid !== undefined && s.uid !== uid) problems.push(`${path} is owned by uid ${s.uid}, not ${uid}`);
  const mode = s.mode & 0o777;
  if ((mode & 0o077) !== 0) problems.push(`socket ${path} is ${octal(mode)}, want ${octal(SOCKET_MODE)}`);
  return problems;
}
