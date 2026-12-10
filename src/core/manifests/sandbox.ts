// The manifest runner's network sandbox (T8): every manifest command runs inside an OS sandbox that lets
// it reach only the hosts its manifest declares (`hosts`, default none).
//
// macOS: `sandbox-exec` (the Seatbelt mechanism Claude Code's own sandbox uses; the SDK does not export
// its runtime, so FUSHI generates its own profile). The profile denies all networking (`deny network*`:
// TCP, UDP, DNS through mDNSResponder, Unix sockets) except, when the tool declares hosts, one TCP port on
// localhost: a proxy fushid starts for that call (src/core/network/proxy.ts), which lets through only the
// declared hosts. Every profile FUSHI builds, setup's too, starts from `(deny default)` (`baseProfile`) and
// allows back only what commands need: running and forking, signals and process information within its own
// sandbox, reading files, writing (narrowed below), the devices, Python's own semaphores, a few IOKit reads,
// the sysctls named in `BASE_SYSCTLS`, and a short list of Mach services (logging, user and group lookups,
// the temp-folder helper, fonts, the UTI map, notify). Everything else is denied by construction:
// LaunchServices (`open`, registering a handler), Apple events, writing preferences through `cfprefsd`,
// Spotlight, the Keychain, Shortcuts, a bundled XPC service (which launchd would start outside the sandbox),
// the pasteboard, the window server, TCC, signalling a process outside the sandbox (launchd also removes or
// restarts a job only for a caller that may signal it), another process's details, arguments and environment,
// other programs' shared memory and semaphores, and every service not named. `launchctl` doesn't run: launchd
// answers its `enable` and `disable` without asking the caller's sandbox (a copy of it still can: safeguards
// §8). A setuid program (`ps`) doesn't start, as under any Seatbelt profile. A tool that declares hosts also
// gets the certificate-trust services its TLS checks need; one that declares `keychain` gets the Keychain's
// services and `security`. The command finds the proxy through HTTPS_PROXY / HTTP_PROXY / ALL_PROXY (both
// cases) and NODE_USE_ENV_PROXY. Limits: only programs that honour those variables reach a declared host
// (curl, git over HTTPS, Python, Go; not ssh, so git over SSH and Kerberos KDC traffic are refused); a direct
// connection fails with "Operation not permitted" and the runner can't name its host; the proxy doesn't check
// what a declared name resolves to.
//
// Writes: every manifest call and version probe gets a write scope (`PrepareOptions.writes`; owner decision
// 2026-12-05): its own per-call temp folder and the folders its manifest declares as `writable` (a probe:
// its temp folder only), and `(deny file-write*)` everywhere else but /dev's null, zero, tty and fd nodes
// (`writeScopeRules`), never in a `.git` or a bare `<name>.git` inside them (src/core/process/git-denies.ts
// `gitFoldersUnder`). The runner checks each declared folder at each call (run.ts `writeScope`).
//
// FUSHI's runtime home: the runner passes it as `PrepareOptions.denyWrites` for every manifest call, so no
// command writes there, scoped or not (its persona config, packs, lock file, registry, secrets): denied last,
// after every allow, so a scope folder can't allow it again. The call's own temp folder stays writable when
// it lies inside (`keep`).
//
// Reads: the runner also passes the runtime home as `PrepareOptions.denyReads` for every manifest call
// (`readDenyRules`): nothing in it is read, listed, stat-ed, tested for existence or run (the registry,
// secrets, transcripts, persona config and memory, packs, logs, backups, the console socket's folder), but
// the folders the runner names inside it (the call's repos among FUSHI's clones, the pinned source snapshots,
// the call's own temp folder; programs run only from the last two) and the folders on the way to them, as
// metadata only. Seatbelt judges real paths, so a link that leads from an allowed folder into a denied one is
// denied. The console socket is out of reach twice: `(deny network*)` refuses a Unix
// socket connect (the proxy's allow names one TCP port only), and its folder is unreadable.
//
// Tags (owner decision 2026-12-10): on macOS every deny FUSHI writes into a runner profile carries
// `(with message "fushi:<nonce> <tag>")` (`denyTag`), the nonce new for each call (`PrepareOptions.tag`). The
// kernel then names the call and the rule in its Sandbox line (`Sandbox: <name>(<pid>) deny(1) <op> <target>`,
// then the message), which a diagnosis reads from a `log stream` it starts for that purpose alone
// (./denials.ts). A message changes no decision: allows and denies are the same with or without one. With a
// tag, the Keychain's services also get an explicit deny (they are denied by `(deny default)` either way), so
// its line says `keychain`, and the one sysctl every process start asks for, `kern.iossupportversion`, is
// denied without a report, so it adds nothing to the kernel's shared report budget. A `sandbox-exec` that
// rejects a tagged profile (`tagSelfTest`, once per process) runs every profile untagged; `sandboxTags(false)`
// turns tags off altogether.
//
// Linux (documented fallback, not exercised on this machine): a tool with no hosts runs under
// `unshare --user --map-root-user --net` (an empty network namespace); a tool that declares hosts is
// refused, since the proxy bridge into a namespace isn't built in M0; so is a call with a write scope (the
// namespace doesn't restrict writes, so `denyWrites` isn't enforced there either, nor `denyReads`; and a Unix
// socket bound to a path, the console's included, is reached through the file system, not the network
// namespace). Any other platform: refused.
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { type Connector, HostProxy } from "../network/proxy.ts";
import { gitFoldersUnder, reEscape } from "../process/git-denies.ts";
import { spawnProcess } from "../process/spawn.ts";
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
   * Further Seatbelt rules, after the write scope and `denyReads` (FUSHI's image tool: its read denies and its
   * own temp files, src/core/adapter/imagetool.ts): the caller's own rules for this call, so a deny of its
   * holds inside a folder `denyReads` allows. Built by the caller from checked paths. macOS only: the Linux
   * runner refuses a call with any.
   */
  rules?: readonly string[];
  /**
   * Folders no write reaches, whatever `writes` or `rules` allow (FUSHI's runtime home, for every manifest
   * call): denied last. `keep`: folders inside them that stay writable (the call's own temp folder). Real,
   * absolute paths. macOS only: the Linux runner doesn't restrict writes (see the header).
   */
  denyWrites?: WriteDeny;
  /**
   * Folders nothing in is read or run (FUSHI's runtime home, for every manifest call), but what `ReadDeny`
   * allows inside them: after the write scope, before `denyWrites`. Never with `rules`: whichever came last
   * would win over the other. Real, absolute paths. macOS only: the Linux runner doesn't restrict reads (see
   * the header).
   */
  denyReads?: ReadDeny;
  /**
   * The tool declares `keychain` (./schema.ts): its profile lets it reach the Keychain's services and run
   * `/usr/bin/security`, which every other profile denies. macOS only.
   */
  keychain?: boolean;
  /**
   * The call's nonce: every deny in its profile names it and the rule (`denyTag`), so a diagnosis's log
   * stream tells this call's denials apart. 12 lower-case hex characters (`newTag`); ignored when tags are off
   * (`sandboxTags`). macOS only.
   */
  tag?: string;
}

/** The rules a tagged profile names in its denies' messages (./denials.ts reads them back). */
export const DENY_TAGS = [
  "keychain",
  "read",
  "write",
  "home-write",
  "git-write",
  "program",
  "network",
  "other",
] as const;
export type DenyTag = (typeof DENY_TAGS)[number];

/** A call's nonce: 12 lower-case hex characters. */
export const TAG_NONCE = /^[0-9a-f]{12}$/;

let tagsOn = true;
/** Whether runner profiles carry tags; `false` turns them off for this process (a `sandbox-exec` that refuses them). */
export function sandboxTags(on?: boolean): boolean {
  if (on !== undefined) tagsOn = on;
  return tagsOn;
}

/** Per `sandbox-exec` path: whether it takes a tagged profile (`tagSelfTest`), asked once per process. */
const selfTests = new Map<string, Promise<boolean>>();

/**
 * Whether `exe` takes a tagged profile: one tagged deny around `/usr/bin/true`. Asked once per process and
 * path before the first tagged profile runs, so no tool's profile is refused for its messages: one that fails
 * runs untagged. Off macOS the profile text keeps its tags (nothing runs it there).
 */
export function tagSelfTest(exe: string = SANDBOX_EXEC): Promise<boolean> {
  if (process.platform !== "darwin") return Promise.resolve(true);
  let t = selfTests.get(exe);
  if (!t) {
    const profile = [
      "(version 1)",
      "(allow default)",
      `(deny file-read* (literal "/nonexistent/fushi-tag-self-test")${denyTag("000000000000", "read")})`,
    ].join("\n");
    t = spawnProcess([exe, "-p", profile, "/usr/bin/true"], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      timeoutMs: 10_000,
      capture: { bytes: 2048, lines: 10 },
    }).then(
      (r) => r.exitCode === 0,
      () => false,
    );
    selfTests.set(exe, t);
  }
  return t;
}

/** A new call's nonce for `PrepareOptions.tag`, or undefined when tags are off. */
export function newTag(): string | undefined {
  return tagsOn ? randomBytes(6).toString("hex") : undefined;
}

/**
 * The modifier that names the call and the rule in the kernel's line for a deny: ` (with message
 * "fushi:<nonce> <tag>")`, or "" without a nonce. The nonce must be `TAG_NONCE`'s shape (nothing to escape).
 */
export function denyTag(nonce: string | undefined, tag: DenyTag): string {
  if (nonce === undefined) return "";
  if (!TAG_NONCE.test(nonce)) throw new Error("bad sandbox tag");
  return ` (with message "fushi:${nonce} ${tag}")`;
}

/** The write deny of `PrepareOptions.denyWrites` (`writeDenyRules`). */
export interface WriteDeny {
  /** Folders and files no write reaches, each with everything under it. */
  dirs: readonly string[];
  /** Folders inside `dirs` that stay writable, each with everything under it. */
  keep?: readonly string[];
}

/** The read deny of `PrepareOptions.denyReads` (`readDenyRules`). */
export interface ReadDeny {
  /**
   * Folders whose files, listings, metadata and existence no command reads, and whose programs none runs,
   * each with everything under it.
   */
  dirs: readonly string[];
  /** Folders inside them that stay readable (not runnable), each with everything under it. */
  allow?: readonly string[];
  /** Folders inside them that stay readable and whose programs may run, each with everything under it. */
  run?: readonly string[];
  /**
   * Folders inside them that stay readable, their programs runnable, by the shape of their name: each
   * subfolder of `parent` whose name matches `name` (a profile regex for one path segment), with everything
   * under it.
   */
  allowNamed?: ReadonlyArray<{ parent: string; name: string }>;
  /**
   * Files in or among them that stay readable (not runnable) by their exact name only (`literal`): a tool's
   * declared `credentials`. Seatbelt judges the real path, so a link put at such a name leads only where its
   * target's rules say.
   */
  files?: readonly string[];
}

export interface RunnerSandbox {
  readonly kind: string;
  /** The sandbox enforces `PrepareOptions.writes`; the runner refuses a scoped call in one that doesn't. */
  readonly writeScopes?: boolean;
  prepare(argv: readonly string[], hosts: readonly string[], options?: PrepareOptions): Promise<Prepared>;
}

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/**
 * The Mach services every profile FUSHI builds may look up (the rest are denied by `(deny default)`): logging,
 * user and group lookups, the temp-folder helper, darwin notifications, fonts and the UTI map (read only;
 * registering goes through LaunchServices, which isn't here). Taken from the bundled CLI's own session
 * profile, less LaunchServices, the Keychain and Apple events.
 */
export const BASE_SERVICES: readonly string[] = [
  "com.apple.bsd.dirhelper",
  "com.apple.FontObjectsServer",
  "com.apple.fonts",
  "com.apple.logd",
  "com.apple.lsd.mapdb",
  "com.apple.system.logger",
  "com.apple.system.notification_center",
  "com.apple.system.opendirectoryd.libinfo",
  "com.apple.system.opendirectoryd.membership",
];

/** The certificate-trust services a TLS client checks a server with (Go, curl, Python): for declared hosts. */
export const TLS_SERVICES: readonly string[] = ["com.apple.trustd.agent", "com.apple.TrustEvaluationAgent"];

/** The Keychain's services: for a tool that declares `keychain` only. */
export const KEYCHAIN_SERVICES: readonly string[] = ["com.apple.SecurityServer", "com.apple.securityd.xpc"];

/**
 * Programs no command runs: launchd's control. From a default-deny profile launchd still answers its `enable`
 * and `disable` (probed 2026-12-05), and its `print` (any job's settings and environment) until the
 * process-information deny; `kickstart` and `bootout` it refuses, since the profile signals only its own
 * sandbox's processes. A copy of `launchctl` re-signed ad hoc still runs and still disables a job (safeguards
 * §8): fushid checks its own LaunchAgent at each start (src/daemon/launchagent.ts).
 */
export const NEVER_RUN: readonly string[] = ["/bin/launchctl"];

/** The Keychain's command line: run only by a tool that declares `keychain`. */
export const KEYCHAIN_PROGRAM = "/usr/bin/security";

/**
 * The sysctls a command may read, by name: the machine's CPUs, memory, OS version, boot time, interfaces
 * (`net.routetable.`) and `sysconf`'s limits. Taken from the bundled CLI's own session profile, less the
 * process table (`kern.proc.`), plus what node's `os.uptime()` and `sysconf` need (probed 2026-12-05). Not
 * `kern.procargs2`: it hands over any of the owner's processes' arguments and environment (fushid's, a
 * session's, a shell's, another tool's tokens).
 */
export const BASE_SYSCTLS: readonly string[] = [
  "hw.activecpu",
  "hw.busfrequency_compat",
  "hw.byteorder",
  "hw.cacheconfig",
  "hw.cachelinesize_compat",
  "hw.cpufamily",
  "hw.cpufrequency",
  "hw.cpufrequency_compat",
  "hw.cputype",
  "hw.l1dcachesize_compat",
  "hw.l1icachesize_compat",
  "hw.l2cachesize_compat",
  "hw.l3cachesize_compat",
  "hw.logicalcpu",
  "hw.logicalcpu_max",
  "hw.machine",
  "hw.memsize",
  "hw.ncpu",
  "hw.nperflevels",
  "hw.packages",
  "hw.pagesize",
  "hw.pagesize_compat",
  "hw.physicalcpu",
  "hw.physicalcpu_max",
  "hw.tbfrequency_compat",
  "hw.vectorunit",
  "kern.aiomax",
  "kern.aioprocmax",
  "kern.argmax",
  "kern.bootargs",
  "kern.boottime",
  "kern.hostname",
  "kern.job_control",
  "kern.maxfiles",
  "kern.maxfilesperproc",
  "kern.maxproc",
  "kern.maxprocperuid",
  "kern.ngroups",
  "kern.osproductversion",
  "kern.osrelease",
  "kern.ostype",
  "kern.osvariant_status",
  "kern.osversion",
  "kern.posix.sem.max",
  "kern.posix1version",
  "kern.saved_ids",
  "kern.secure_kernel",
  "kern.sysv.semmns",
  "kern.tcsm_available",
  "kern.tcsm_enable",
  "kern.usrstack64",
  "kern.version",
  "kern.willshutdown",
  "machdep.cpu.brand_string",
  "machdep.ptrauth_enabled",
  "security.mac.lockdown_mode_state",
  "sysctl.proc_cputype",
  "sysctl.proc_native",
  "sysctl.proc_translated",
  "vm.loadavg",
];

/** Name prefixes of sysctls a command may read (as `BASE_SYSCTLS`). */
export const BASE_SYSCTL_PREFIXES: readonly string[] = [
  "hw.optional.",
  "hw.perflevel",
  "machdep.cpu.",
  "net.routetable.",
];

/**
 * The POSIX semaphores a command may use: Python's multiprocessing names its own `/mp-<8 random
 * characters>`, and a lock, a queue or a pool needs one. No other name and no shared memory: those would let
 * a command open, change or remove any of the owner's programs' semaphores and segments (probed 2026-12-05;
 * nothing else the runners run needs them). A host Python's own `/mp-` names stay reachable by guessing
 * them; macOS has no way to list them.
 */
export const SEMAPHORE_PREFIX = "/mp-";

const services = (names: readonly string[]) => names.map((n) => `(global-name "${n}")`).join(" ");

/**
 * The base of every profile FUSHI builds, the manifest runner's and setup's: `(deny default)`, then what
 * commands need and nothing that reaches past the sandbox (see the header). `tls`: the trust services, for a
 * command with hosts; `keychain`: the Keychain's services and `security`. No network: the caller allows its
 * proxy's port after it.
 */
export function baseProfile(o: { tls?: boolean; keychain?: boolean; tag?: string } = {}): string[] {
  const t = o.tag;
  const neverRun = [...NEVER_RUN, ...(o.keychain ? [] : [KEYCHAIN_PROGRAM])];
  // Tagged, `security` gets its own deny so its line says `keychain` (the same denies either way).
  const execDenies =
    t === undefined
      ? [`(deny process-exec* ${neverRun.map((p) => `(literal "${p}")`).join(" ")})`]
      : [
          `(deny process-exec* ${NEVER_RUN.map((p) => `(literal "${p}")`).join(" ")}${denyTag(t, "program")})`,
          ...(o.keychain
            ? []
            : [`(deny process-exec* (literal "${KEYCHAIN_PROGRAM}")${denyTag(t, "keychain")})`]),
        ];
  return [
    "(version 1)",
    `(deny default${denyTag(t, "other")})`,
    "(allow process-exec process-fork)",
    ...execDenies,
    // Without the deny, the same-sandbox allow alone leaves every other process's program, open files and
    // details answering (probed 2026-12-05).
    `(deny process-info*${denyTag(t, "other")})`,
    "(allow process-info* (target same-sandbox))",
    "(allow signal (target same-sandbox))",
    "(allow mach-priv-task-port (target same-sandbox))",
    "(allow user-preference-read)",
    "(allow file-read* file-test-existence)",
    "(allow file-write*)",
    `(allow file-ioctl ${["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/dtracehelper", "/dev/tty"].map((d) => `(literal "${d}")`).join(" ")})`,
    `(allow ipc-posix-sem (ipc-posix-name-prefix "${SEMAPHORE_PREFIX}"))`,
    '(allow iokit-open (iokit-registry-entry-class "IOSurfaceRootUserClient") (iokit-registry-entry-class "RootDomainUserClient") (iokit-user-client-class "IOSurfaceSendRight"))',
    "(allow iokit-get-properties)",
    `(deny sysctl-read${denyTag(t, "other")})`,
    `(allow sysctl-read ${[
      ...BASE_SYSCTLS.map((n) => `(sysctl-name "${n}")`),
      ...BASE_SYSCTL_PREFIXES.map((n) => `(sysctl-name-prefix "${n}")`),
    ].join(" ")})`,
    // Every process start asks for it (probed 2026-12-10): denied as before, without a report.
    ...(t === undefined
      ? []
      : ['(deny sysctl-read (sysctl-name "kern.iossupportversion") (with no-report))']),
    "(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))",
    `(allow mach-lookup ${services(BASE_SERVICES)})`,
    ...(o.tls ? [`(allow mach-lookup ${services(TLS_SERVICES)})`] : []),
    ...(o.keychain ? [`(allow mach-lookup ${services(KEYCHAIN_SERVICES)})`] : []),
    // Denied by `(deny default)` already: named, so its line says `keychain`.
    ...(o.keychain || t === undefined
      ? []
      : [`(deny mach-lookup ${services(KEYCHAIN_SERVICES)}${denyTag(t, "keychain")})`]),
    `(deny network*${denyTag(t, "network")})`,
  ];
}

/**
 * The Seatbelt profile: `baseProfile` (with the trust services when there is a proxy, the Keychain with
 * `keychain`); networking only to the proxy's port. With `writes`, writing only in those folders
 * (`writeScopeRules`); with `denyReads`, reading and running nothing in those but what it allows
 * (`readDenyRules`), or else the caller's `rules`, never both (whichever came last would win over the
 * other); with `denyWrites`, never writing in those (`writeDenyRules`), last of all.
 */
export function seatbeltProfile(
  proxyPort?: number,
  writes?: readonly string[],
  rules: readonly string[] = [],
  denyWrites?: PrepareOptions["denyWrites"],
  denyReads?: ReadDeny,
  o: { keychain?: boolean; tag?: string } = {},
): string {
  if (denyReads !== undefined && rules.length > 0)
    throw new Error(
      "a profile takes the home's read deny or a caller's own rules, not both: whichever came last would win over the other",
    );
  const t = o.tag;
  const lines = baseProfile({
    tls: proxyPort !== undefined,
    ...(o.keychain ? { keychain: true } : {}),
    ...(t !== undefined ? { tag: t } : {}),
  });
  if (proxyPort !== undefined) {
    if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) throw new Error("bad proxy port");
    lines.push(`(allow network-outbound (remote ip "localhost:${proxyPort}"))`);
  }
  if (writes !== undefined) lines.push(...writeScopeRules(writes, t));
  if (denyReads !== undefined) lines.push(...readDenyRules(denyReads, t));
  lines.push(...rules);
  if (denyWrites !== undefined) lines.push(...writeDenyRules(denyWrites.dirs, denyWrites.keep, t));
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
export function writeScopeRules(dirs: readonly string[], tag?: string): string[] {
  checkFolders(dirs);
  const allow = [
    ...dirs.map((d) => `(subpath "${d}")`),
    ...DEVICE_WRITES.map((d) => `(literal "${d}")`),
    '(subpath "/dev/fd")',
  ];
  const git = dirs.map((d) => `(regex #"${gitFoldersUnder(d)}")`);
  return [
    `(deny file-write*${denyTag(tag, "write")})`,
    `(allow file-write* ${allow.join(" ")})`,
    ...(git.length > 0 ? [`(deny file-write* ${git.join(" ")}${denyTag(tag, "git-write")})`] : []),
  ];
}

/**
 * The Seatbelt rule that no write reaches `dirs` (each folder and everything under it), but in the `keep`
 * folders inside one. It goes last: the later rule wins in Seatbelt, so no allow before it (a write scope,
 * a caller's rules) reaches those folders, and a kept folder's own denies (its `.git`s) stay. Seatbelt judges
 * the real path, so the caller passes real paths (and a symlinked folder's link as well). Same folder rules
 * as `writeScopeRules`.
 */
export function writeDenyRules(
  dirs: readonly string[],
  keep: readonly string[] = [],
  tag?: string,
): string[] {
  checkFolders([...dirs, ...keep]);
  const plain: string[] = [];
  const rules: string[] = [];
  for (const d of [...new Set(dirs)]) {
    const inside = keep.filter((k) => k.startsWith(`${d}/`));
    if (inside.length === 0) plain.push(`(subpath "${d}")`);
    else
      rules.push(
        `(deny file-write* (require-all (subpath "${d}") ${inside.map((k) => `(require-not (subpath "${k}"))`).join(" ")})${denyTag(tag, "home-write")})`,
      );
  }
  return [
    ...(plain.length > 0 ? [`(deny file-write* ${plain.join(" ")}${denyTag(tag, "home-write")})`] : []),
    ...rules,
  ];
}

/**
 * Whether `name` is a `ReadDeny.allowNamed` name: one path segment as a profile regex, of letters, digits,
 * `_`, `-` and `@`, `*` or `+` after one of those or a class, and classes of those (no `.`, `/`, `^`, groups
 * or quotes, so it can't match across a `/`). In a class, a range is only within lower-case letters, upper-case
 * letters or digits (`[--0]` would take in `.` and `/`), none runs on from another (`[a-c-e]`), and a `-`
 * that isn't one is first or last. Seatbelt's
 * regexes don't take bounded repeats (`{40}` never matches), so none is allowed.
 */
export function segmentRegexOk(name: string): boolean {
  const plain = /[A-Za-z0-9_@-]/;
  const kind = (c: string) => (/[a-z]/.test(c) ? 1 : /[A-Z]/.test(c) ? 2 : /[0-9]/.test(c) ? 3 : 0);
  let i = 0;
  let atom = false;
  while (i < name.length) {
    const c = name[i] as string;
    if (c === "*" || c === "+") {
      if (!atom) return false;
      atom = false;
      i++;
    } else if (c === "[") {
      const end = name.indexOf("]", i + 1);
      if (end < 0) return false;
      const body = name.slice(i + 1, end);
      if (body.length === 0) return false;
      // After a range, a `-` can't start another from its end (`[a-c-e]`: Seatbelt refuses the profile).
      let rangeEnd = -1;
      for (let j = 0; j < body.length; j++) {
        const b = body[j] as string;
        if (!plain.test(b)) return false;
        if (b !== "-") continue;
        if (j === 0 || j === body.length - 1) continue;
        if (rangeEnd === j - 1) return false;
        const from = body[j - 1] as string;
        const to = body[j + 1] as string;
        if (kind(from) === 0 || kind(from) !== kind(to) || from > to) return false;
        j++;
        rangeEnd = j;
      }
      atom = true;
      i = end + 1;
    } else if (plain.test(c)) {
      atom = true;
      i++;
    } else return false;
  }
  return name.length > 0;
}

/**
 * The Seatbelt rules that nothing in `dirs` is read (files, listings, metadata, and existence, which
 * `access()` tests apart from them) or run (`process-exec`: a compiled program there would run, though no read
 * of it is allowed), but the `allow` and `run` folders and the `allowNamed` subfolders inside them, each with
 * everything under it (programs run only from `run` and `allowNamed` ones), and the folders on the way to
 * those, as metadata and existence only (`stat`, so `realpath` and git's path checks work through them; a
 * listing stays denied). Seatbelt judges the real path, so an allowed folder's link into a denied one stays
 * denied, and an allowed folder that is itself a link reads only where it leads, outside `dirs` or not at all:
 * the caller passes real paths for `dirs` and names the allowed folders inside them, unresolved. An allow
 * outside every denied folder needs no rule and gets none; no `dirs`, no rules. Same folder rules as
 * `writeScopeRules`.
 */
export function readDenyRules(d: ReadDeny, tag?: string): string[] {
  const named = d.allowNamed ?? [];
  checkFolders([
    ...d.dirs,
    ...(d.allow ?? []),
    ...(d.run ?? []),
    ...(d.files ?? []),
    ...named.map((n) => n.parent),
  ]);
  for (const n of named)
    if (!segmentRegexOk(n.name)) throw new Error(`not a folder name a read allow can match: ${n.name}`);
  const dirs = [...new Set(d.dirs)];
  if (dirs.length === 0) return [];
  const inside = (p: string) => dirs.some((top) => p.startsWith(`${top}/`));
  const allow = [...new Set(d.allow ?? [])].filter(inside);
  const run = [...new Set(d.run ?? [])].filter(inside);
  const files = [...new Set(d.files ?? [])].filter((f) => dirs.includes(f) || inside(f));
  const parents = named.filter((n) => dirs.includes(n.parent) || inside(n.parent));
  const byName = parents.map((n) => `(regex #"^${reEscape(n.parent)}/${n.name}(/|$)")`);
  const runs = [...run.map((a) => `(subpath "${a}")`), ...byName];
  const reads = [...allow.map((a) => `(subpath "${a}")`), ...runs];
  // The folders on the way: from each denied folder down to each allowed folder's parent, and a named
  // allow's parent itself.
  const ways = new Set<string>();
  for (const top of dirs) {
    for (const w of wayIn([...allow, ...run, ...files], top)) ways.add(w);
    for (const n of parents)
      if (n.parent === top || n.parent.startsWith(`${top}/`)) {
        ways.add(n.parent);
        for (const w of wayIn([n.parent], top)) ways.add(w);
      }
  }
  return [
    `(deny file-read* file-test-existence process-exec* ${dirs.map((x) => `(subpath "${x}")`).join(" ")}${denyTag(tag, "read")})`,
    ...(reads.length > 0 ? [`(allow file-read* file-test-existence ${reads.join(" ")})`] : []),
    ...(runs.length > 0 ? [`(allow process-exec* ${runs.join(" ")})`] : []),
    ...(files.length > 0
      ? [`(allow file-read* file-test-existence ${files.map((f) => `(literal "${f}")`).join(" ")})`]
      : []),
    ...(ways.size > 0
      ? [
          `(allow file-read-metadata file-test-existence ${[...ways]
            .sort()
            .map((w) => `(literal "${w}")`)
            .join(" ")})`,
        ]
      : []),
  ];
}

/** The folders from `top` (included) down to each path's parent, for paths inside `top`. */
export function wayIn(paths: readonly string[], top: string): string[] {
  const out = new Set<string>();
  for (const path of paths) {
    if (path === top || !path.startsWith(`${top}/`)) continue;
    for (let d = dirname(path); d.length >= top.length; d = dirname(d)) {
      out.add(d);
      if (d === top) break;
    }
  }
  return [...out].sort();
}

/**
 * Folders a profile string can name: absolute, not `/`, written plainly (no `..` or `.` part, no empty one:
 * no `//` and no trailing `/`, which would keep a rule from matching the folder and the prefix checks here
 * from seeing what is inside it), nothing a profile string would need escaped.
 */
function checkFolders(dirs: readonly string[]): void {
  for (const d of dirs)
    if (!nameableFolder(d)) throw new Error(`not a folder a write scope can name: ${JSON.stringify(d)}`);
}

/** Whether a profile string can name `d` (`checkFolders`): a caller drops a path that isn't, rather than fail. */
export function nameableFolder(d: string): boolean {
  return (
    d.startsWith("/") &&
    d !== "/" &&
    !/["\\]/.test(d) &&
    !hasControlChar(d) &&
    !d
      .split("/")
      .slice(1)
      .some((part) => part === "" || part === "." || part === "..")
  );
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
      // A tag only when tags are on and this `sandbox-exec` takes them.
      const tag = options.tag !== undefined && tagsOn && (await tagSelfTest(exe)) ? options.tag : undefined;
      if (hosts.length === 0) {
        return {
          argv: [
            exe,
            "-p",
            seatbeltProfile(undefined, writes, options.rules, options.denyWrites, options.denyReads, {
              ...(options.keychain ? { keychain: true } : {}),
              ...(tag !== undefined ? { tag } : {}),
            }),
            ...argv,
          ],
          env: {},
          finish: async () => ({ denied: [] }),
        };
      }
      const proxy = new HostProxy({ allowed: hosts, ...(o.connect ? { connect: o.connect } : {}) });
      const port = await proxy.start();
      return {
        argv: [
          exe,
          "-p",
          seatbeltProfile(port, writes, options.rules, options.denyWrites, options.denyReads, {
            ...(options.keychain ? { keychain: true } : {}),
            ...(tag !== undefined ? { tag } : {}),
          }),
          ...argv,
        ],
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
