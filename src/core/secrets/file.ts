// M0 secret store (T3): an owner-only file, never passed into a session's environment.
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

export class SecretsError extends Error {
  override name = "SecretsError";
}

export type Secrets = ReadonlyMap<string, string>;

const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Returns problems with the secrets folder and file; empty means they are safe: a real folder (no symlink)
 * at 0700 and a regular file at 0600, both owned by this OS user.
 */
export function checkSecretsPermissions(dir: string, file: string): string[] {
  return [...checkOne(dir, "folder", 0o700), ...checkOne(file, "file", 0o600)];
}

function checkOne(path: string, what: "folder" | "file", want: number): string[] {
  const s = lstatOf(path);
  if (!s) return [`secrets ${what} missing: ${path}`];
  const problems: string[] = [];
  if (s.isSymbolicLink()) problems.push(`secrets ${what} ${path} is a symlink`);
  else if (what === "folder" ? !s.isDirectory() : !s.isFile())
    problems.push(`secrets ${what} ${path} is not a ${what}`);
  const uid = process.getuid?.();
  if (uid !== undefined && s.uid !== uid)
    problems.push(`secrets ${what} ${path} is owned by uid ${s.uid}, not ${uid}`);
  const mode = s.mode & 0o777;
  if ((mode & 0o077) !== 0) problems.push(`secrets ${what} ${path} is ${octal(mode)}, want ${octal(want)}`);
  return problems;
}

/** Reads KEY=VALUE lines; refuses a file whose permissions are not owner-only. */
export function readSecrets(dir: string, file: string): Secrets {
  const problems = checkSecretsPermissions(dir, file);
  if (problems.length > 0) throw new SecretsError(problems.join("; "));
  const secrets = new Map<string, string>();
  for (const [i, line] of readFileSync(file, "utf8").split("\n").entries()) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    const name = eq > 0 ? trimmed.slice(0, eq).trim() : "";
    // Line numbers only: a malformed line may hold a secret value.
    if (!SECRET_NAME.test(name)) throw new SecretsError(`malformed line ${i + 1} in ${file}`);
    if (secrets.has(name)) throw new SecretsError(`duplicate secret ${name} in ${file}`);
    secrets.set(name, trimmed.slice(eq + 1).trim());
  }
  return secrets;
}

/**
 * For startup: `undefined` when the folder or the file does not exist yet (a limited start), the secrets
 * otherwise. Throws SecretsError when what exists is not owner-only: a loose file is never read.
 */
export function loadSecrets(dir: string, file: string): Secrets | undefined {
  if (!lstatOf(dir)) return undefined;
  const dirProblems = checkOne(dir, "folder", 0o700);
  if (dirProblems.length > 0) throw new SecretsError(dirProblems.join("; "));
  if (!lstatOf(file)) return undefined;
  return readSecrets(dir, file);
}

/** A value the KEY=VALUE file can hold as given: one line, no surrounding whitespace (the reader trims). */
export const STORABLE_SECRET_VALUE = /^[^\s](?:[^\r\n]*[^\s])?$/;

/**
 * Stores one secret (T2 `secrets.set`): creates the folder 0700 if needed, refuses a loose folder or file,
 * keeps every other line, and replaces the file atomically (a 0600 temp file renamed over it).
 */
export function writeSecret(dir: string, file: string, name: string, value: string): void {
  if (!SECRET_NAME.test(name)) throw new SecretsError(`invalid secret name ${name}`);
  // Never put the value in the message.
  if (!STORABLE_SECRET_VALUE.test(value))
    throw new SecretsError(`the value of ${name} must be one line without surrounding spaces`);
  if (!lstatOf(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const dirProblems = checkOne(dir, "folder", 0o700);
  if (dirProblems.length > 0) throw new SecretsError(dirProblems.join("; "));
  let lines: string[] = [];
  if (lstatOf(file)) {
    readSecrets(dir, file); // checks the permissions and the format before anything is changed
    lines = readFileSync(file, "utf8").split("\n");
    if (lines.at(-1) === "") lines.pop();
  }
  const line = `${name}=${value}`;
  const at = lines.findIndex((l) => {
    const t = l.trim();
    const eq = t.indexOf("=");
    return eq > 0 && t.slice(0, eq).trim() === name;
  });
  if (at === -1) lines.push(line);
  else lines[at] = line;
  const tmp = join(dir, `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, `${lines.join("\n")}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

/**
 * Environment for a child process (sessions, tools): drops every variable named like a secret (any case),
 * every variable whose value contains a secret value, and anything with the FUSHI_SECRET_ prefix.
 */
export function childEnv(base: NodeJS.ProcessEnv, secrets: Secrets): Record<string, string> {
  const drops = dropRule(secrets);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || drops(key, value) !== undefined) continue;
    env[key] = value;
  }
  return env;
}

/** The variables of `env` that `childEnv` would drop with these secrets loaded, each with why. */
export function childEnvDrops(
  env: Readonly<Record<string, string>>,
  secrets: Secrets,
): Array<{ name: string; by: "name" | "value" }> {
  const drops = dropRule(secrets);
  const out: Array<{ name: string; by: "name" | "value" }> = [];
  for (const [key, value] of Object.entries(env)) {
    const by = drops(key, value);
    if (by) out.push({ name: key, by });
  }
  return out;
}

/** Why `childEnv` drops a variable: its name is a secret's (or FUSHI_SECRET_*), or its value holds one. */
function dropRule(secrets: Secrets): (key: string, value: string) => "name" | "value" | undefined {
  const names = new Set([...secrets.keys()].map((k) => k.toUpperCase()));
  const values = [...secrets.values()].filter((v) => v !== "");
  return (key, value) => {
    const upper = key.toUpperCase();
    if (names.has(upper) || upper.startsWith("FUSHI_SECRET_")) return "name";
    return values.some((v) => value.includes(v)) ? "value" : undefined;
  };
}

function lstatOf(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function octal(mode: number): string {
  return mode.toString(8).padStart(3, "0");
}
