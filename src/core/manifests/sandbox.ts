// The manifest runner's network sandbox (T8): every manifest command runs inside an OS sandbox that lets
// it reach only the hosts its manifest declares (`hosts`, default none).
//
// macOS: `sandbox-exec` (the Seatbelt mechanism Claude Code's own sandbox uses; the SDK does not export
// its runtime, so FUSHI generates its own profile). The profile denies all networking (`deny network*`:
// TCP, UDP, DNS through mDNSResponder, Unix sockets) except, when the tool declares hosts, one TCP port on
// localhost: a proxy fushid starts for that call (src/core/network/proxy.ts), which lets through only the
// declared hosts. The command finds it through HTTPS_PROXY / HTTP_PROXY / ALL_PROXY (both cases) and
// NODE_USE_ENV_PROXY. Limits: only programs that honour those variables reach a declared host (curl, git
// over HTTPS, Python, Go; not ssh, so git over SSH and Kerberos KDC traffic are refused); a direct
// connection fails with "Operation not permitted" and the runner can't name its host; the proxy doesn't
// check what a declared name resolves to.
//
// Writes: by default the filesystem is restricted here only in FUSHI's runtime home (below; argv-only
// commands, allowlisted environment). A call with a write scope (`PrepareOptions.writes`: passthrough tools
// and typed tools that declare `writable`, safeguards §3) gets `(deny
// file-write*)` and writes only inside the scope's folders and to /dev's null, zero, tty and fd nodes
// (`writeScopeRules`), never in a `.git` or a bare `<name>.git` inside them (src/core/process/git-denies.ts
// `gitFoldersUnder`).
// Any tool can opt in by passing a scope; the runner passes one only for those tools, so every other tool's
// profile has no scope.
//
// FUSHI's runtime home: the runner passes it as `PrepareOptions.denyWrites` for every manifest call, so no
// command writes there, scoped or not (its persona config, packs, lock file, registry, secrets): denied last,
// after every allow, so a scope folder can't allow it again. The call's own temp folder stays writable when
// it lies inside (`keep`).
//
// Linux (documented fallback, not exercised on this machine): a tool with no hosts runs under
// `unshare --user --map-root-user --net` (an empty network namespace); a tool that declares hosts is
// refused, since the proxy bridge into a namespace isn't built in M0; so is a call with a write scope (the
// namespace doesn't restrict writes, so `denyWrites` isn't enforced there either). Any other platform:
// refused.
import { type Connector, HostProxy } from "../network/proxy.ts";
import { gitFoldersUnder } from "../process/git-denies.ts";
import { hasControlChar } from "./passthrough.ts";

export interface PreparedCall {
  /** The argv to spawn: the sandbox wrapper, then the tool's own argv. */
  argv: string[];
  /** Variables set for the child (the proxy's address). */
  env: Record<string, string>;
  /** After the child ended: hosts the sandbox refused, and the proxy closed. */
  finish(): Promise<{ denied: string[] }>;
}

export type Prepared = PreparedCall | { refused: string };

export interface PrepareOptions {
  /**
   * The only folders the command may write in (real, absolute paths; each with everything under it). Absent:
   * no write restriction.
   */
  writes?: readonly string[];
  /**
   * Further Seatbelt rules, after the write scope (FUSHI's image tool: its read denies and its own temp
   * files, src/core/adapter/imagetool.ts). Built by the caller from checked paths. macOS only: the Linux
   * runner refuses a call with any.
   */
  rules?: readonly string[];
  /**
   * Folders no write reaches, whatever `writes` or `rules` allow (FUSHI's runtime home, for every manifest
   * call): denied last. `keep`: folders inside them that stay writable (the call's own temp folder). Real,
   * absolute paths. macOS only: the Linux runner doesn't restrict writes (see the header).
   */
  denyWrites?: { dirs: readonly string[]; keep?: readonly string[] };
}

export interface RunnerSandbox {
  readonly kind: string;
  /** The sandbox enforces `PrepareOptions.writes`; the runner refuses a scoped call in one that doesn't. */
  readonly writeScopes?: boolean;
  prepare(argv: readonly string[], hosts: readonly string[], options?: PrepareOptions): Promise<Prepared>;
}

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/**
 * The Seatbelt profile: everything but networking allowed; networking only to the proxy's port. With `writes`,
 * writing only in those folders (`writeScopeRules`); with `denyWrites`, never in those (`writeDenyRules`),
 * last of all.
 */
export function seatbeltProfile(
  proxyPort?: number,
  writes?: readonly string[],
  rules: readonly string[] = [],
  denyWrites?: PrepareOptions["denyWrites"],
): string {
  const lines = ["(version 1)", "(allow default)", "(deny network*)"];
  if (proxyPort !== undefined) {
    if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) throw new Error("bad proxy port");
    lines.push(`(allow network-outbound (remote ip "localhost:${proxyPort}"))`);
  }
  if (writes !== undefined) lines.push(...writeScopeRules(writes));
  lines.push(...rules);
  if (denyWrites !== undefined) lines.push(...writeDenyRules(denyWrites.dirs, denyWrites.keep));
  return lines.join("\n");
}

/** The device nodes a command may still open for writing under a write scope. */
const DEVICE_WRITES = ["/dev/null", "/dev/zero", "/dev/tty", "/dev/dtracehelper"];

/**
 * The Seatbelt rules of a write scope (reusable by any tool): every write denied, then allowed again in
 * each folder (the folder itself and everything under it; Seatbelt judges the real path, so a symlink can't
 * lead out) and on the harmless device nodes, then denied again in every `.git` and bare `<name>.git` at
 * any depth inside them, existing or not: a folder that holds a repository writes none of its git setup,
 * which the owner's git would run later. The later rule wins in Seatbelt, so the allows come after the first deny. A folder must be
 * absolute, real (no symlink in it: the caller resolves it), and free of characters a profile string would
 * need escaped.
 */
export function writeScopeRules(dirs: readonly string[]): string[] {
  checkFolders(dirs);
  const allow = [
    ...dirs.map((d) => `(subpath "${d}")`),
    ...DEVICE_WRITES.map((d) => `(literal "${d}")`),
    '(subpath "/dev/fd")',
  ];
  const git = dirs.map((d) => `(regex #"${gitFoldersUnder(d)}")`);
  return [
    "(deny file-write*)",
    `(allow file-write* ${allow.join(" ")})`,
    ...(git.length > 0 ? [`(deny file-write* ${git.join(" ")})`] : []),
  ];
}

/**
 * The Seatbelt rule that no write reaches `dirs` (each folder and everything under it), but in the `keep`
 * folders inside one. It goes last: the later rule wins in Seatbelt, so no allow before it (a write scope,
 * a caller's rules) reaches those folders, and a kept folder's own denies (its `.git`s) stay. Seatbelt judges
 * the real path, so the caller passes real paths (and a symlinked folder's link as well). Same folder rules
 * as `writeScopeRules`.
 */
export function writeDenyRules(dirs: readonly string[], keep: readonly string[] = []): string[] {
  checkFolders([...dirs, ...keep]);
  const plain: string[] = [];
  const rules: string[] = [];
  for (const d of [...new Set(dirs)]) {
    const inside = keep.filter((k) => k.startsWith(`${d}/`));
    if (inside.length === 0) plain.push(`(subpath "${d}")`);
    else
      rules.push(
        `(deny file-write* (require-all (subpath "${d}") ${inside.map((k) => `(require-not (subpath "${k}"))`).join(" ")}))`,
      );
  }
  return [...(plain.length > 0 ? [`(deny file-write* ${plain.join(" ")})`] : []), ...rules];
}

/** Folders a profile string can name: absolute, not `/`, no `..`, nothing a profile string would need escaped. */
function checkFolders(dirs: readonly string[]): void {
  for (const d of dirs)
    if (
      !d.startsWith("/") ||
      d === "/" ||
      /["\\]/.test(d) ||
      hasControlChar(d) ||
      d.split("/").includes("..")
    )
      throw new Error(`not a folder a write scope can name: ${JSON.stringify(d)}`);
}

export function proxyEnv(port: number): Record<string, string> {
  const url = `http://127.0.0.1:${port}`;
  return {
    HTTPS_PROXY: url,
    https_proxy: url,
    HTTP_PROXY: url,
    http_proxy: url,
    ALL_PROXY: url,
    all_proxy: url,
    NO_PROXY: "",
    no_proxy: "",
    NODE_USE_ENV_PROXY: "1",
  };
}

export function macSandbox(o: { sandboxExec?: string; connect?: Connector } = {}): RunnerSandbox {
  const exe = o.sandboxExec ?? SANDBOX_EXEC;
  return {
    kind: "sandbox-exec",
    writeScopes: true,
    async prepare(argv, hosts, options = {}) {
      const writes = options.writes;
      if (hosts.length === 0) {
        return {
          argv: [exe, "-p", seatbeltProfile(undefined, writes, options.rules, options.denyWrites), ...argv],
          env: {},
          finish: async () => ({ denied: [] }),
        };
      }
      const proxy = new HostProxy({ allowed: hosts, ...(o.connect ? { connect: o.connect } : {}) });
      const port = await proxy.start();
      return {
        argv: [exe, "-p", seatbeltProfile(port, writes, options.rules, options.denyWrites), ...argv],
        env: proxyEnv(port),
        finish: async () => {
          await proxy.close();
          return { denied: [...proxy.denied] };
        },
      };
    },
  };
}

export function linuxSandbox(o: { unshare?: string } = {}): RunnerSandbox {
  const exe = o.unshare ?? "unshare";
  return {
    kind: "unshare",
    async prepare(argv, hosts, options = {}) {
      if (options.writes !== undefined || (options.rules?.length ?? 0) > 0)
        return {
          refused:
            "this tool writes only in its own folders, which the Linux runner can't enforce; run it on macOS",
        };
      if (hosts.length > 0)
        return {
          refused:
            "this tool declares network hosts, and on Linux the runner can only run tools with no network (M0); run it on macOS",
        };
      return {
        argv: [exe, "--user", "--map-root-user", "--net", "--", ...argv],
        env: {},
        finish: async () => ({ denied: [] }),
      };
    },
  };
}

/** No OS sandbox on this platform: every manifest call is refused (fail closed). */
export const NO_SANDBOX: RunnerSandbox = {
  kind: "none",
  prepare: async () => ({ refused: `the manifest runner has no network sandbox on ${process.platform}` }),
};

export function platformSandbox(platform: NodeJS.Platform = process.platform): RunnerSandbox {
  if (platform === "darwin") return macSandbox();
  if (platform === "linux") return linuxSandbox();
  return NO_SANDBOX;
}
