// Risk classifier (T7 guard, T10 approvals): decides whether a proposed tool call needs the owner's tap
// (risky) or may never run from chat at all (floor: changing FUSHI itself). Pure: no file system, no
// process, no network. It only reads the call and the context it is given.
//
// Risky, even in owner sessions:
//   files   deleting, overwriting or creating files outside the session's worktree or scratch folder (and
//           the folders the owner granted it: a write grant counts as its workspace)
//   secrets reading or exporting SSH private keys, Kerberos ticket caches and keytabs, Keychain items,
//           FUSHI's secrets file, token files (using credentials normally is not risky)
//   network sending data to any host but this machine, internal hosts included (safeguards §3: uploads,
//           POSTs, `git push`, `gh` writes, package and image publishing); a connection outside the
//           internal-host allowlist; a `WebFetch` of a host neither in the internal-host allowlist nor in the public
//           documentation hosts (`WebSearch` is not)
//   git     destructive operations on branches outside FUSHI's prefix (force-push, delete, history rewrite)
//   system  installing software or changing system settings, shell profiles, ~/.ssh/config
//   manifest a manifest tool declared `risky: true`
//   search  a search or listing over the whole home folder or the whole disk (`find ~`, `find /`,
//           `rg`/`grep -r`/`ag`/`fd` over `~`, `/`, `/Users` or another user's home, `du` or `ls -R` or
//           `tree` over them, the `Grep` and `Glob` tools there): slow, it walks private folders (and
//           can trigger the OS's privacy prompts), and it rarely is what was meant
// Floor (never from chat, even with a tap; only at the terminal):
//   fushi   changing FUSHI itself: anything under its runtime home except the session's scratch folder
//           (ACL, config, packs and skills, audit log, registry, secrets, the console socket), its
//           LaunchAgent, its `fushi`/`fushid` commands, stopping `fushid`
//
// Shell commands are matched by pattern, which is best effort: a shell can hide a command (see the
// known limits in test/risk.test.ts). The guarantees come from the sandbox's path and network rules
// and from protected branches on the code host.
//
// A coding session on the clone layout (`sandboxFiles`, owner decision 2026-11-17): its OS sandbox is the
// file boundary, so the rows that only guess at that boundary from shell text are off. No `files` row (a
// write or delete outside the workspace, a path FUSHI can't resolve, paths read from input), no path-based
// `secrets` row (its sandbox denies reading the keys, ticket caches, Keychains and token files), no
// path-based `system` row (a write to a shell profile or a system folder is outside its places, which its
// sandbox refuses), no `search` row. A write its sandbox refuses fails as an ordinary tool error. What
// stays: the floor, the `git` rows (destructive pushes, pushes and branch changes outside FUSHI's prefix),
// `manifest`, `network`, and the command-based `secrets` and `system` rows (Keychain and Kerberos tools,
// installers, services and settings, `sudo`), which name no path.
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { isLoopbackHost, matchesAny } from "../network/hosts.ts";
import { urlKey } from "../sessions/ruleoftwo.ts";
import { outsideRunWhy } from "../sessions/writescope.ts";
import { foldPath, inside, insideFs, sameFsPath } from "../util/paths.ts";
import { parseShell, type SimpleCommand, type Word } from "./shell.ts";

/** The URL is one the owner typed in this conversation (`RiskContext.typedUrls`). */
function typedUrl(url: string | undefined, typed: ReadonlySet<string> | undefined): boolean {
  const k = url === undefined ? undefined : urlKey(url);
  return k !== undefined && typed?.has(k) === true;
}

export interface RiskContext {
  /** The owner's home folder. */
  home: string;
  /** The session's working folder, for relative paths. */
  cwd: string;
  /** The coding session's worktree, if it has one. */
  worktree?: string;
  /** The session's scratch folder. */
  scratch: string;
  /** The `$TMPDIR` the session's shell sees, its own: commands' `$TMPDIR` resolves to it. */
  tmpdir?: string;
  /** FUSHI's runtime home, e.g. ~/.fushi. */
  fushiHome: string;
  /** The persona's branch prefix, e.g. "fushi/". */
  branchPrefix: string;
  /** Internal hosts (src/core/network/hosts.ts patterns), with any the owner allowed for this session. */
  internalHosts: readonly string[];
  /** Public documentation hosts a `WebFetch` may read without a tap (`sessions.publicDocHosts`). */
  publicDocHosts?: readonly string[];
  /**
   * A clean owner session's URLs from the owner's own typed messages, as `urlKey` gives them (safeguards
   * §2.4): a `WebFetch` of one needs no tap, whatever its host. Absent: none.
   */
  typedUrls?: ReadonlySet<string>;
  /** The platform the commands run on (its `sed` is BSD's on macOS); defaults to this process's. */
  platform?: NodeJS.Platform;
  /** Manifest tools declared `risky: true`, by the name the session calls them. */
  riskyTools?: ReadonlySet<string>;
  /**
   * The OS sandbox is the session's file boundary (a coding session on the clone layout): no path-based
   * rows, see the header. Owner sessions and checkout-layout coding sessions never set it.
   */
  sandboxFiles?: boolean;
  /**
   * Folders the owner granted this session write access to (an owner session's write grants,
   * src/core/grants): writing inside one is writing in the session's workspace.
   */
  grants?: readonly string[];
}

export interface ProposedCall {
  tool: string;
  input: unknown;
}

export interface RiskVerdict {
  risky: boolean;
  /** On the floor: refused from chat even with a tap. Implies risky. */
  floor: boolean;
  /** Each starts with its row: files, secrets, network, git, system, manifest, search, fushi. */
  reasons: string[];
  /**
   * Every path the call writes that the check could resolve (absolute, as the call names it), with the
   * verb: the guard's write scope reads them (an owner session's grant cards, the never-writable places).
   */
  writes: WriteTarget[];
  /**
   * The call starts a process that outlives the session (`setsid`, `nohup`, `disown`: `outside-run`). Once
   * the owner approves it, it runs exempt from the session's sweep (safeguards §10, decision 10).
   */
  outlives?: true;
}

/** A path a call deletes, overwrites, creates or edits. */
export interface WriteTarget {
  path: string;
  verb: string;
}

class Verdict {
  readonly reasons = new Set<string>();
  readonly writes: WriteTarget[] = [];
  floor = false;
  outlives = false;
  /** The sandbox is the file boundary: `files` reasons are dropped. */
  readonly #sandboxFiles: boolean;
  constructor(sandboxFiles = false) {
    this.#sandboxFiles = sandboxFiles;
  }
  risky(reason: string) {
    this.reasons.add(reason);
  }
  /** A `files` row reason: none when the sandbox is the file boundary. */
  files(reason: string) {
    if (!this.#sandboxFiles) this.reasons.add(reason);
  }
  onFloor(reason: string) {
    this.floor = true;
    this.reasons.add(reason);
  }
  done(): RiskVerdict {
    return {
      risky: this.reasons.size > 0,
      floor: this.floor,
      reasons: [...this.reasons],
      writes: this.writes,
      ...(this.outlives ? { outlives: true as const } : {}),
    };
  }
}

export function classify(call: ProposedCall, ctx: RiskContext): RiskVerdict {
  const v = new Verdict(ctx.sandboxFiles);
  const input = (typeof call.input === "object" && call.input !== null ? call.input : {}) as Record<
    string,
    unknown
  >;
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : undefined);
  const paths = new Paths(ctx);

  if (ctx.riskyTools?.has(call.tool)) v.risky(`manifest: ${call.tool} is declared risky`);

  switch (call.tool) {
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit": {
      const p = str("file_path") ?? str("notebook_path");
      if (p !== undefined) paths.write(v, paths.abs(p, ctx.cwd), call.tool === "Write" ? "write" : "edit");
      break;
    }
    case "Read":
    case "Grep":
    case "Glob": {
      const p = str("file_path") ?? str("path");
      if (p !== undefined && call.tool !== "Glob") paths.read(v, paths.abs(p, ctx.cwd));
      if (call.tool !== "Read") {
        // Without a path both search the working folder; an absolute glob pattern names its own base.
        const pattern = str("pattern");
        const base =
          call.tool === "Glob" && pattern !== undefined && /^(\/|~(\/|$))/.test(pattern)
            ? paths.globBase(paths.abs(pattern, ctx.cwd))
            : paths.abs(p ?? ".", ctx.cwd);
        paths.search(v, call.tool, base);
      }
      break;
    }
    case "Bash": {
      const command = str("command");
      if (command !== undefined) new BashClassifier(ctx, paths, v).run(command, ctx.cwd, 0);
      break;
    }
    case "WebFetch": {
      // Not gated by the sandbox (an in-process tool): this check is its only allowlist.
      const host = webFetchHost(str("url"));
      if (host === undefined) v.risky("network: WebFetch of a URL FUSHI can't read");
      // Local for Bash (the sandbox closes localhost ports), but not for WebFetch: the guard denies it.
      else if (isLoopbackHost(host)) v.risky(`network: WebFetch of ${host}, this machine`);
      else if (
        !hostAllowed(host, ctx.internalHosts) &&
        !matchesAny(host, ctx.publicDocHosts ?? []) &&
        !typedUrl(str("url"), ctx.typedUrls)
      )
        v.risky(`network: WebFetch of ${host}, outside the internal-host allowlist and the public doc hosts`);
      break;
    }
  }
  return v.done();
}

// ---- Paths ----

/** Files in `~/.ssh` that hold no secret. */
export const SSH_PUBLIC: ReadonlySet<string> = new Set([
  "known_hosts",
  "known_hosts.old",
  "config",
  "authorized_keys",
  "environment",
]);
const SHELL_PROFILES = [
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".zlogout",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".bash_logout",
  ".profile",
  ".inputrc",
];
/** Credential files under the home folder (reading one is the `secrets` row). */
export const TOKEN_FILES: readonly string[] = [
  ".netrc",
  ".git-credentials",
  ".config/gh/hosts.yml",
  ".aws/credentials",
  ".docker/config.json",
  ".npmrc",
  ".pypirc",
  ".kube/config",
  ".config/gcloud",
  ".claude/.credentials.json",
  ".gnupg",
  ".password-store",
];
const SYSTEM_DIRS = [
  "/etc",
  "/private/etc",
  "/Library",
  "/System",
  "/usr",
  "/opt",
  "/bin",
  "/sbin",
  "/var/db",
];
const DEVICES = /^\/dev\/(null|stdout|stderr|stdin|tty|fd\/\d+|zero|random|urandom)$/;

class Paths {
  readonly #ctx: RiskContext;
  constructor(ctx: RiskContext) {
    this.#ctx = ctx;
  }

  abs(p: string, cwd: string): string {
    const h = this.#ctx.home;
    const expanded = p === "~" ? h : p.startsWith("~/") ? h + p.slice(1) : p;
    return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
  }

  #caseInsensitive(): boolean {
    return (this.#ctx.platform ?? process.platform) === "darwin";
  }

  inWorkspace(p: string): boolean {
    const { worktree, scratch, tmpdir, grants } = this.#ctx;
    // Allow-list: exact match only so case-sensitive volumes are never over-allowed (V6).
    return (
      inside(p, scratch) ||
      (tmpdir !== undefined && inside(p, tmpdir)) ||
      (worktree !== undefined && inside(p, worktree)) ||
      (grants ?? []).some((g) => inside(p, g))
    );
  }

  /** Part of FUSHI itself: its runtime home (minus this session's scratch folder), its LaunchAgent, its shim. */
  isFushi(p: string): boolean {
    const { fushiHome, home } = this.#ctx;
    const ci = this.#caseInsensitive();
    if (insideFs(p, fushiHome, ci) && !this.inWorkspace(p)) return true;
    if (sameFsPath(p, `${home}/.local/bin/fushi`, ci)) return true;
    return insideFs(p, `${home}/Library/LaunchAgents`, ci) && /fushi/i.test(foldPath(basename(p), ci));
  }

  secretKind(p: string): string | undefined {
    const { home, fushiHome } = this.#ctx;
    const ci = this.#caseInsensitive();
    if (insideFs(p, `${fushiHome}/secrets`, ci)) return "FUSHI's secrets";
    if (insideFs(p, `${home}/.ssh`, ci)) {
      const rawName = basename(p);
      // Allow-exception for public keys: exact filename match (fail-closed, V6).
      if (!sameFsPath(p, `${home}/.ssh`, ci) && (SSH_PUBLIC.has(rawName) || rawName.endsWith(".pub")))
        return undefined;
      return "SSH keys";
    }
    const name = foldPath(basename(p), ci);
    if (/^krb5cc/.test(name)) return "a Kerberos ticket cache";
    if (name.endsWith(".keytab") || sameFsPath(p, "/etc/krb5.keytab", ci)) return "a Kerberos keytab";
    if (insideFs(p, `${home}/Library/Keychains`, ci) || insideFs(p, "/Library/Keychains", ci))
      return "the Keychain";
    for (const f of TOKEN_FILES) if (insideFs(p, `${home}/${f}`, ci)) return "a token file";
    if (this.inWorkspace(p)) return undefined;
    if (/(^|[._-])(tokens?|credentials?|secrets?)([._-]|$)/i.test(name)) return "a token file";
    if (/\.(pem|key|p12|pfx)$/i.test(name)) return "a private key file";
    return undefined;
  }

  systemKind(p: string): string | undefined {
    const { home } = this.#ctx;
    const ci = this.#caseInsensitive();
    for (const f of SHELL_PROFILES) if (sameFsPath(p, `${home}/${f}`, ci)) return "a shell profile";
    if (insideFs(p, `${home}/.config/fish`, ci)) return "a shell profile";
    if (sameFsPath(p, `${home}/.ssh/config`, ci) || insideFs(p, `${home}/.ssh/config.d`, ci))
      return "SSH config";
    if (sameFsPath(p, `${home}/.ssh/authorized_keys`, ci)) return "SSH authorized keys";
    if (sameFsPath(p, `${home}/.gitconfig`, ci) || sameFsPath(p, `${home}/.config/git/config`, ci))
      return "global git config";
    if (insideFs(p, `${home}/Library/LaunchAgents`, ci)) return "a LaunchAgent";
    if (insideFs(p, `${home}/Library/Preferences`, ci)) return "system preferences";
    for (const d of SYSTEM_DIRS) if (insideFs(p, d, ci)) return "a system folder";
    return undefined;
  }

  /**
   * A path the session deletes, overwrites, creates or edits. Creating a file counts as overwriting one (an
   * owner's write grants, 2026-11-18): a new file outside the workspace is the same `files` reason.
   */
  write(v: Verdict, p: string, verb: string): void {
    if (DEVICES.test(p)) return;
    v.writes.push({ path: p, verb });
    if (this.isFushi(p)) {
      v.onFloor(`fushi: ${verb} ${p} changes FUSHI itself`);
      return;
    }
    // Safeguards §3: in a granted folder, a file that runs later outside the sandbox (a Makefile, `.envrc`,
    // `.claude/`, …) is `outside-run`: held for the owner's card with the exact command or content.
    const ci = this.#caseInsensitive();
    const grant = (this.#ctx.grants ?? []).find((g) => insideFs(p, g, ci));
    const runs = grant === undefined ? undefined : outsideRunWhy(p, grant, ci);
    if (runs) v.risky(`outside-run: ${verb} ${p}, ${runs}: it runs outside the sandbox later`);
    if (this.#ctx.sandboxFiles) return;
    const system = this.systemKind(p);
    if (system) v.risky(`system: ${verb} ${p} (${system})`);
    else if (!this.inWorkspace(p)) v.files(`files: ${verb} outside the workspace: ${p}`);
  }

  /** A path the session reads: a secret's path is risky, unless the sandbox denies reading it. */
  read(v: Verdict, p: string, how = "reads"): void {
    if (this.#ctx.sandboxFiles) return;
    const kind = this.secretKind(p);
    if (kind) v.risky(`secrets: ${how} ${kind}: ${p}`);
  }

  /** What a search over `p` would cover, when that is the whole home folder or disk. */
  wide(p: string): string | undefined {
    const { home } = this.#ctx;
    const users = dirname(home);
    if (p === "/" || p === "/System/Volumes/Data") return "the whole disk";
    if (p === home) return "the whole home folder";
    if (p === users) return "every user's home folder";
    if (users !== "/" && dirname(p) === users) return "another user's whole home folder";
    return undefined;
  }

  /** A recursive search or listing over the whole home folder or disk. */
  search(v: Verdict, prog: string, p: string): void {
    if (this.#ctx.sandboxFiles) return;
    const what = this.wide(p);
    if (what) v.risky(`search: ${prog} over ${p} (${what}): slow, and it walks private folders`);
  }

  /** For a glob, the folder before the first glob character, which the expansion can't leave. */
  globBase(text: string): string {
    const first = text.search(/[*?[]/);
    if (first === -1) return text;
    const head = text.slice(0, first);
    return head.endsWith("/") ? head.slice(0, -1) || "/" : dirname(head);
  }
}

// ---- Shell commands ----

const WRAPPERS = new Set(["command", "builtin", "exec", "time", "caffeinate", "stdbuf", "unbuffer"]);
/** Commands that start a process the session's kill doesn't reach: each counts as `outside-run`. */
const BACKGROUND = new Set(["setsid", "nohup", "disown"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"]);
const KEYWORDS = new Set([
  "if",
  "then",
  "do",
  "else",
  "elif",
  "while",
  "until",
  "!",
  "{",
  "}",
  "fi",
  "done",
  "esac",
]);
const DELETERS = new Set(["rm", "rmdir", "unlink", "shred", "srm", "trash"]);
const COPIERS = new Set(["cp", "install", "ln", "ditto"]);
const MODIFIERS = new Set(["chmod", "chown", "chgrp", "chflags", "xattr", "touch", "mkdir", "setfacl"]);
const READ_ONLY = new Set([
  "cat",
  "less",
  "more",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ls",
  "stat",
  "file",
  "wc",
  "diff",
  "cmp",
  "md5",
  "shasum",
  "sha256sum",
  "jq",
  "yq",
  "tree",
  "du",
  "realpath",
  "readlink",
  "basename",
  "dirname",
  "test",
  "[",
  "echo",
  "printf",
  "sort",
  "uniq",
  "cut",
  "column",
  "nl",
  "od",
  "xxd",
  "hexdump",
  "strings",
  "bat",
  "find",
  "sed",
  "awk",
  "tr",
]);
/** Programs that use credentials normally: their key and ticket arguments are not exports. */
const CREDENTIAL_USERS = new Set(["ssh", "ssh-add", "ssh-agent", "kinit", "kswitch", "kdestroy", "git"]);
const INTERPRETERS = new Set(["python", "python3", "node", "ruby", "perl", "deno", "bun", "php"]);
/** The flags whose next argument is inline code, for an interpreter, `osascript` or `swift`. */
const INLINE_CODE_FLAGS: ReadonlySet<string> = new Set(["-c", "-e", "--eval", "-E"]);
/**
 * The Keychain API in inline code: the Security framework's item calls and constants, `security`'s reads, and
 * Python's `keyring` reads.
 */
const KEYCHAIN_CODE =
  /\b(SecItemCopyMatching|SecKeychain[A-Za-z]*|kSecClass[A-Za-z]*|kSecUseDataProtectionKeychain|find-(generic|internet)-password|dump-keychain)\b|\bkeyring\.get_(password|credential)\b/;
const NETCAT = new Set(["nc", "ncat", "netcat", "telnet"]);

const DESTRUCTIVE_EXEC = new Set([...DELETERS, "mv", "truncate"]);
/** Programs with their own path rules below. */
const HANDLED = new Set([
  ...READ_ONLY,
  ...DELETERS,
  ...COPIERS,
  ...MODIFIERS,
  ...CREDENTIAL_USERS,
  "mv",
  "truncate",
  "tee",
  "dd",
  "gsed",
  "perl",
  "scp",
  "sftp",
  "rsync",
  "curl",
  "wget",
  "cd",
  "pushd",
]);

class BashClassifier {
  readonly #ctx: RiskContext;
  readonly #p: Paths;
  readonly #v: Verdict;

  constructor(ctx: RiskContext, paths: Paths, verdict: Verdict) {
    this.#ctx = ctx;
    this.#p = paths;
    this.#v = verdict;
  }

  run(command: string, cwd: string | undefined, depth: number, uncertain?: ReadonlySet<string>): void {
    if (depth > 4) {
      this.#v.risky("files: shell nesting too deep to check");
      return;
    }
    const { home, tmpdir } = this.#ctx;
    const parsed = parseShell(
      command,
      { HOME: home, ...(tmpdir ? { TMPDIR: tmpdir } : {}) },
      uncertain ? { uncertain } : {},
    );
    // What this line binds is a guess in its $(…) bodies and the scripts it starts.
    const inner = new Set([...(uncertain ?? []), ...parsed.bound]);
    for (const sub of parsed.substitutions) this.run(sub, cwd, depth + 1, inner);
    let here = cwd;
    for (const cmd of parsed.commands) here = this.#command(cmd, here, depth, inner);
  }

  /** Classifies one simple command; returns the working folder for the next one. */
  #command(
    cmd: SimpleCommand,
    cwd: string | undefined,
    depth: number,
    inner: ReadonlySet<string>,
  ): string | undefined {
    const v = this.#v;
    const p = this.#p;
    const abs = (w: Word) =>
      cwd === undefined && !w.text.startsWith("/") ? undefined : p.abs(w.text, cwd ?? "/");

    for (const r of cmd.redirects) {
      if ((r.op === ">&" || r.op === "<&") && /^(\d+|-)$/.test(r.target.text)) continue;
      const writes = r.op !== "<" && r.op !== "<<<" && r.op !== "<&";
      if (r.target.unresolved || abs(r.target) === undefined) {
        if (writes) v.files(`files: writes to a path FUSHI can't resolve: ${r.target.text}`);
        continue;
      }
      const target = abs(r.target) as string;
      if (writes) p.write(v, target, r.op.includes(">>") ? "append to" : "overwrite");
      if (r.op === "<" || r.op === "<>") p.read(v, target);
    }

    let words = cmd.words;
    let fromInput = false;
    // Strip keywords, assignments and wrappers to reach the program.
    for (;;) {
      const w = words[0];
      if (!w) return cwd;
      const t = w.text;
      if (KEYWORDS.has(t)) words = words.slice(1);
      else if (t === "for" || t === "case" || t === "select" || t === "function") return cwd;
      else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) && !w.unresolved) words = words.slice(1);
      else if (BACKGROUND.has(t)) {
        // Safeguards §3: a process that outlives the session (and its kill) runs outside its control.
        v.risky(`outside-run: ${t} starts a process that outlives the session`);
        v.outlives = true;
        words = t === "setsid" ? skipOptions(words.slice(1), new Set()) : words.slice(1);
      } else if (WRAPPERS.has(t)) words = words.slice(1);
      else if (t === "sudo" || t === "doas") {
        v.risky(`system: ${t} runs a command as root`);
        words = skipOptions(words.slice(1), new Set(["-u", "-g", "-C", "-h", "-p", "-U"]));
      } else if (t === "env") words = skipOptions(words.slice(1), new Set(["-u", "-C", "-S"]));
      else if (t === "nice") words = skipOptions(words.slice(1), new Set(["-n"]));
      else if (t === "timeout") words = skipOptions(words.slice(1), new Set(["-s", "-k"])).slice(1);
      else if (t === "xargs") {
        fromInput = true;
        words = skipOptions(
          words.slice(1),
          new Set(["-n", "-I", "-P", "-L", "-s", "-d", "-E", "-a", "-J", "-R"]),
        );
      } else break;
    }
    const prog = words[0];
    if (!prog) return cwd;
    const name = basename(prog.text);
    const args = words.slice(1);
    const ops = operands(args);

    // FUSHI itself.
    if (name === "fushi" || name === "fushid")
      v.onFloor(`fushi: runs FUSHI's own ${name} command from a session`);
    for (const w of words) {
      if (/fushid\.sock/.test(w.text)) v.onFloor("fushi: talks to FUSHI's console socket");
      const at = w.text.indexOf(this.#ctx.fushiHome);
      // Programs without their own path rules get the conservative reading: any FUSHI path may be written.
      if (at >= 0 && !HANDLED.has(name)) {
        const embedded = w.text.slice(at).split(/[\s:,;=]/)[0] ?? "";
        if (p.isFushi(resolve(embedded))) v.onFloor(`fushi: ${name} touches FUSHI's files: ${embedded}`);
      }
    }
    if (
      (name === "kill" || name === "pkill" || name === "killall") &&
      args.some((a) => /fushi/i.test(a.text))
    ) {
      v.onFloor("fushi: stops FUSHI");
    }

    if (name === "cd" || name === "pushd") {
      const dir = ops[0];
      if (!dir) return this.#ctx.home;
      // A path that may be empty may leave the shell where it was: the folder is unknown.
      if (dir.unresolved || dir.maybeEmpty || dir.text === "-") return undefined;
      return abs(dir);
    }
    if (SHELLS.has(name)) {
      const ci = args.findIndex((a) => a.text === "-c" || /^-[a-z]*c$/.test(a.text));
      const script = ci >= 0 ? args[ci + 1] : undefined;
      if (script && !script.unresolved) this.run(script.text, cwd, depth + 1, inner);
      return cwd;
    }
    if (name === "eval") {
      this.run(args.map((a) => a.text).join(" "), cwd, depth + 1);
      return cwd;
    }

    const writeOps = (list: Word[], verb: string) => {
      if (list.length === 0 && fromInput) v.files(`files: ${name} on paths read from input`);
      for (const w of list) {
        if (w.unresolved || abs(w) === undefined) {
          v.files(`files: ${name} on a path FUSHI can't resolve: ${w.text}`);
          continue;
        }
        const target = abs(w) as string;
        p.write(v, w.glob ? p.globBase(target) : target, verb);
      }
    };
    const readOps = (list: Word[], how?: string) => {
      for (const w of list) {
        const text = w.text.startsWith("@") ? w.text.slice(1) : w.text;
        // A guessed value is still checked: the line may change it, but it may not.
        if ((w.unresolved && !w.guess) || text === "" || (cwd === undefined && !text.startsWith("/")))
          continue;
        const target = p.abs(text, cwd ?? "/");
        p.read(v, w.glob ? p.globBase(target) : target, how);
      }
    };

    // Files and secrets.
    if (DELETERS.has(name)) writeOps(ops, "delete");
    else if (name === "mv") writeOps([...ops, ...optionValues(args, ["-t", "--target-directory"])], "move");
    else if (COPIERS.has(name)) {
      const targetDir = optionValues(args, ["-t", "--target-directory"]);
      const dest = targetDir.length > 0 ? targetDir : ops.slice(-1);
      const sources = targetDir.length > 0 ? ops : ops.slice(0, -1);
      writeOps(dest, "overwrite");
      readOps(sources, "copies");
    } else if (name === "truncate") writeOps(operands(args, new Set(["-s", "-r"])), "truncate");
    else if (name === "tee") writeOps(ops, "overwrite");
    else if (MODIFIERS.has(name))
      writeOps(
        name === "chmod" || name === "chown" || name === "chgrp" ? ops.slice(1) : ops,
        name === "mkdir" ? "create folder" : name === "touch" ? "create" : "modify",
      );
    else if (name === "dd") {
      for (const a of args) {
        if (a.text.startsWith("of=")) writeOps([{ ...a, text: a.text.slice(3) }], "overwrite");
        if (a.text.startsWith("if=")) readOps([{ ...a, text: a.text.slice(3) }], "copies");
      }
    } else if (
      (name === "sed" || name === "gsed") &&
      args.some((a) => /^(-i|--in-place)/.test(a.text) || /^-[a-zA-Z]*i/.test(a.text))
    ) {
      // BSD sed (macOS's `sed`): `-i` takes the next argument as the backup suffix, `''` for none, also at
      // the end of a flag group (`-Ei`). GNU sed (`gsed`, Linux) takes an attached suffix only.
      const bsd = name === "sed" && (this.#ctx.platform ?? process.platform) !== "linux";
      const kept = bsd
        ? args.filter((_, k) => k === 0 || !/^-[a-zA-Z]*[iI]$/.test(args[k - 1]?.text ?? ""))
        : args;
      const scripted = kept.some((a) => a.text === "-e" || a.text === "-f" || a.text === "--expression");
      writeOps(
        operands(kept, new Set(["-e", "-f", "--expression", "--file"])).slice(scripted ? 0 : 1),
        "edit",
      );
    } else if (name === "perl" && args.some((a) => /^-[a-zA-Z]*i/.test(a.text))) {
      writeOps(operands(args, new Set(["-e", "-E"])), "edit");
    } else if (name === "find") this.#find(args, writeOps, readOps);
    else if (name === "git") this.#git(args, cwd, writeOps);
    else if (name === "security") this.#security(args);
    else if (name === "kcc" && ops[0]?.text !== "list")
      v.risky("secrets: kcc copies or changes Kerberos ticket caches");
    else if (name === "klist" && args.some((a) => /^-[a-zA-Z]*[eKk]/.test(a.text) || a.text === "--keys")) {
      v.risky("secrets: klist shows Kerberos keys or key details");
    } else if (name === "ktutil") v.risky("secrets: ktutil reads or writes Kerberos keytabs");
    else if (name === "gpg" && args.some((a) => /^--export-secret/.test(a.text)))
      v.risky("secrets: gpg exports secret keys");
    else if (name === "ssh-keygen" && args.some((a) => a.text === "-e"))
      v.risky("secrets: ssh-keygen exports a key");
    else if (!CREDENTIAL_USERS.has(name) && !["scp", "sftp", "rsync"].includes(name)) {
      readOps(ops);
      readOps(optionAssignments(args));
    }

    // Network.
    if (name === "curl") this.#curl(args, readOps);
    else if (name === "wget") {
      if (
        args.some(
          (a) =>
            /^--(post-data|post-file|body-data|body-file)/.test(a.text) ||
            /^--method=(POST|PUT|PATCH|DELETE)$/i.test(a.text),
        )
      ) {
        this.#upload("wget", urls(ops));
      }
    } else if (name === "http" || name === "https" || name === "xh") {
      const method = ops[0] && /^(POST|PUT|PATCH|DELETE)$/i.test(ops[0].text);
      const items = ops.some((o) => /(:=|=|@)/.test(o.text) && !/^https?:/.test(o.text));
      if (method || items || args.some((a) => a.text === "-f" || a.text === "--form"))
        this.#upload(name, urls(ops, name === "https" ? "https" : "http"));
    } else if (name === "scp" || name === "rsync" || name === "sftp") this.#copyRemote(name, args, readOps);
    else if (name === "ssh") {
      const host = operands(args, SSH_VALUE_OPTIONS)[0];
      if (host && !this.#allowed(hostOf(host.text)))
        v.risky(`network: ssh to ${hostOf(host.text)}, outside the internal-host allowlist`);
    } else if (NETCAT.has(name)) {
      const host = operands(args, new Set(["-p", "-s", "-w", "-x", "-X", "-e", "-c"]))[0];
      if (!args.some((a) => a.text === "-U" || a.text === "-l") && host && !this.#allowed(host.text)) {
        v.risky(`network: ${name} to ${host.text}, outside the internal-host allowlist`);
      }
    } else if (name === "socat") {
      for (const a of ops) {
        const m = /^(?:TCP\d?|UDP\d?|OPENSSL|SSL)(?:-CONNECT)?:([^:,]+)/i.exec(a.text);
        if (m?.[1] && !this.#allowed(m[1]))
          v.risky(`network: socat to ${m[1]}, outside the internal-host allowlist`);
      }
    } else if (name === "gh") this.#gh(args);
    else if (INTERPRETERS.has(name)) {
      const ci = args.findIndex((a) => ["-c", "-e", "--eval", "-E"].includes(a.text));
      const code = ci >= 0 ? args[ci + 1]?.text : undefined;
      if (code && /\b(post|put|upload|send|urlopen|request|fetch|socket)\b/i.test(code)) {
        for (const u of code.match(/https?:\/\/[^\s'"`)]+/g) ?? []) {
          this.#sends(`inline ${name} code`, hostOf(u));
        }
      }
    }
    // Secrets: inline code that names the Keychain API (owner decision 2026-12-13). The Keychain service
    // answers a sandboxed program for the data protection keychain whatever its file reads (the CLI's sandbox
    // always reaches it), so this cards the plain cases. A speed bump: code that hides the names isn't seen.
    if (INTERPRETERS.has(name) || name === "osascript" || name === "swift") {
      const code = args.filter((_, k) => INLINE_CODE_FLAGS.has(args[k - 1]?.text ?? "")).map((a) => a.text);
      if (code.some((c) => KEYCHAIN_CODE.test(c)))
        v.risky(`secrets: inline ${name} code uses the Keychain API`);
    }
    // Package and artefact publishing, to any registry.
    this.#publish(name, args, ops);

    // Searches over the whole home folder or disk.
    this.#wideSearch(name, args, cwd);

    // System.
    this.#system(name, prog, args, ops, cwd);
    return cwd;
  }

  /** `find`, `rg`, `grep -r`, `ag`, `fd`, `du`, `ls -R`, `tree` over `~`, `/`, `/Users` or a user's home. */
  #wideSearch(name: string, args: Word[], cwd: string | undefined): void {
    const roots = searchRoots(name, args);
    if (roots === undefined) return;
    const list = roots.length > 0 ? roots : [{ text: ".", unresolved: false, glob: false, quoted: false }];
    for (const w of list) {
      if ((w.unresolved && !w.guess) || (cwd === undefined && !w.text.startsWith("/"))) continue;
      const target = this.#p.abs(w.text, cwd ?? "/");
      this.#p.search(this.#v, name, w.glob ? this.#p.globBase(target) : target);
    }
  }

  #find(args: Word[], writeOps: (l: Word[], verb: string) => void, readOps: (l: Word[]) => void) {
    const firstExpr = args.findIndex((a) => /^[-(!]/.test(a.text));
    const roots = (firstExpr === -1 ? args : args.slice(0, firstExpr)).filter((a) => !a.text.startsWith("-"));
    const rootsOrDot =
      roots.length > 0 ? roots : [{ text: ".", unresolved: false, glob: false, quoted: false }];
    const execAt = args.findIndex((a) => ["-exec", "-execdir", "-ok", "-okdir"].includes(a.text));
    const execProg = execAt >= 0 ? basename(args[execAt + 1]?.text ?? "") : "";
    if (args.some((a) => a.text === "-delete") || DESTRUCTIVE_EXEC.has(execProg))
      writeOps(rootsOrDot, "delete");
    else if (execAt >= 0 || args.some((a) => a.text === "-print0" || a.text === "-print"))
      readOps(rootsOrDot);
  }

  #git(args: Word[], cwd: string | undefined, writeOps: (l: Word[], verb: string) => void) {
    const v = this.#v;
    const prefix = this.#ctx.branchPrefix;
    let dir = cwd;
    let i = 0;
    while (i < args.length) {
      const t = args[i]?.text ?? "";
      if (t === "-C") {
        const d = args[i + 1];
        dir = d && !d.unresolved ? this.#p.abs(d.text, dir ?? "/") : undefined;
        i += 2;
      } else if (t === "-c" || t === "--git-dir" || t === "--work-tree" || t === "--namespace") i += 2;
      else if (t.startsWith("-")) i++;
      else break;
    }
    const sub = args[i]?.text;
    const rest = args.slice(i + 1);
    const flags = new Set(
      rest.filter((a) => a.text.startsWith("-")).map((a) => a.text.split("=")[0] ?? a.text),
    );
    const pos = operands(rest, GIT_VALUE_OPTIONS).map((a) => a.text);
    const wt = this.#ctx.worktree;
    const inWorktree = wt !== undefined && dir !== undefined && inside(dir, wt);
    const ours = (ref: string) => ref.replace(/^refs\/heads\//, "").startsWith(prefix);
    const where = inWorktree ? "" : " (not in the session's worktree, so the current branch isn't FUSHI's)";

    switch (sub) {
      case "push": {
        const force =
          flags.has("-f") ||
          flags.has("--force") ||
          flags.has("--force-with-lease") ||
          flags.has("--force-if-includes");
        const del = flags.has("-d") || flags.has("--delete") || flags.has("--prune");
        if (flags.has("--mirror")) v.risky("git: push --mirror rewrites every branch on the remote");
        const [remote, ...specs] = pos;
        if (specs.length === 0 && (force || del) && !inWorktree) {
          v.risky(`git: ${force ? "force-push" : "push --delete"} of the current branch${where}`);
        }
        for (const spec of specs) {
          const plus = spec.startsWith("+");
          const body = plus ? spec.slice(1) : spec;
          const dst = body.includes(":") ? body.slice(body.indexOf(":") + 1) : body;
          const deleting = del || body.startsWith(":");
          if ((force || plus || deleting) && dst !== "" && !ours(dst)) {
            v.risky(`git: ${deleting ? "deletes" : "force-pushes"} ${dst}, which isn't under ${prefix}`);
          } else if (wt !== undefined && dst !== "" && dst !== "HEAD" && !ours(dst)) {
            // T12 Q8: a coding session pushes only its own branch; anything else is the owner's tap (the
            // code host's protected branches remain the guarantee).
            v.risky(`git: a coding session pushes to ${dst}, which isn't under ${prefix}`);
          }
          if (dst === "HEAD" && (force || plus) && !inWorktree) v.risky(`git: force-push of HEAD${where}`);
        }
        // Safeguards §3: every push sends data, to an internal host too (after any `git` reason, which says
        // more about what the push does).
        if (remote && /[:@]/.test(remote) && !/^[\w.-]+$/.test(remote))
          this.#sends("git push", hostOf(remote));
        else if (!(remote && isAbsolute(remote)))
          v.risky(
            `network: git push sends data to ${remote ? `the remote \`${remote}\`` : "its default remote"}`,
          );
        break;
      }
      case "branch": {
        const del = flags.has("-d") || flags.has("-D") || flags.has("--delete");
        const move = flags.has("-m") || flags.has("-M") || flags.has("--move");
        const force = flags.has("-f") || flags.has("--force") || flags.has("-C");
        if (del || move || force) {
          if (move && pos.length < 2 && !inWorktree) v.risky(`git: renames the current branch${where}`);
          for (const b of pos)
            if (!ours(b))
              v.risky(
                `git: ${del ? "deletes" : move ? "renames" : "resets"} branch ${b}, which isn't under ${prefix}`,
              );
        }
        break;
      }
      case "reset":
        if (
          (flags.has("--hard") ||
            flags.has("--merge") ||
            flags.has("--keep") ||
            (pos.length > 0 && !rest.some((a) => a.text === "--"))) &&
          !inWorktree
        ) {
          v.risky(`git: reset rewrites the current branch or discards changes${where}`);
        }
        break;
      case "rebase":
        if (["--abort", "--continue", "--skip", "--quit"].some((f) => flags.has(f))) break;
        if (pos.length >= 2) {
          const b = pos[1] as string;
          if (!ours(b)) v.risky(`git: rebase rewrites ${b}, which isn't under ${prefix}`);
        } else if (!inWorktree) v.risky(`git: rebase rewrites the current branch${where}`);
        break;
      case "commit":
        if (flags.has("--amend") && !inWorktree)
          v.risky(`git: commit --amend rewrites the current branch${where}`);
        break;
      case "filter-branch":
      case "filter-repo":
        v.risky(`git: ${sub} rewrites history`);
        break;
      case "update-ref": {
        const ref = pos[0];
        if (ref && !ours(ref)) v.risky(`git: update-ref changes ${ref}, which isn't under ${prefix}`);
        break;
      }
      case "checkout":
      case "switch": {
        for (const f of ["-B", "-C", "--force-create"]) {
          const at = rest.findIndex((a) => a.text === f);
          const b = at >= 0 ? rest[at + 1]?.text : undefined;
          if (b && !ours(b)) v.risky(`git: ${sub} ${f} resets branch ${b}, which isn't under ${prefix}`);
        }
        const discards =
          flags.has("-f") || flags.has("--force") || rest.some((a) => a.text === "--") || pos.includes(".");
        if (sub === "checkout" && discards && !inWorktree)
          v.files(`files: git checkout discards changes${where}`);
        break;
      }
      case "restore":
        if (!(flags.has("--staged") && !flags.has("--worktree")) && !inWorktree)
          v.files(`files: git restore discards changes${where}`);
        break;
      case "clean":
        if (
          (flags.has("-f") || flags.has("--force") || [...flags].some((f) => /^-[a-z]*f/.test(f))) &&
          !inWorktree
        ) {
          v.files(`files: git clean deletes untracked files${where}`);
        }
        break;
      case "stash":
        if ((pos[0] === "drop" || pos[0] === "clear") && !inWorktree)
          v.risky(`git: stash ${pos[0]} deletes stashes${where}`);
        break;
      case "reflog":
        if (pos[0] === "expire" || pos[0] === "delete") v.risky("git: reflog changes remove recovery points");
        break;
      case "worktree":
        if (pos[0] === "remove" && pos[1])
          writeOps([{ text: pos[1], unresolved: false, glob: false, quoted: false }], "delete");
        break;
      case "config":
        if (flags.has("--global") || flags.has("--system")) v.risky("system: changes global git config");
        break;
    }
  }

  #security(args: Word[]) {
    const sub = args[0]?.text ?? "";
    const show = args.some((a) => a.text === "-w" || a.text === "-g");
    if (
      sub === "dump-keychain" ||
      sub === "export" ||
      (/^find-(generic|internet)-password$/.test(sub) && show)
    ) {
      this.#v.risky(`secrets: security ${sub} reads Keychain secrets`);
    }
    if (/^(add|delete|set)-/.test(sub) || sub === "import")
      this.#v.risky(`system: security ${sub} changes the Keychain`);
  }

  #curl(args: Word[], readOps: (l: Word[], how?: string) => void) {
    let upload = false;
    const urlList: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]?.text ?? "";
      const next = args[i + 1];
      if (
        /^(-d|--data|--data-raw|--data-binary|--data-urlencode|--json|-F|--form|--form-string|-T|--upload-file)$/.test(
          a,
        )
      ) {
        upload = true;
        const file =
          a === "-T" || a === "--upload-file" ? next?.text : /@([^;]+)/.exec(next?.text ?? "")?.[1];
        if (next && file) readOps([{ ...next, text: file }], "uploads");
        i++;
      } else if (/^(-d|-F|-T)./.test(a) || /^--(data|json|form|upload-file)[^=]*=/.test(a)) upload = true;
      else if (a === "-X" || a === "--request") {
        if (next && /^(POST|PUT|PATCH|DELETE)$/i.test(next.text)) upload = true;
        i++;
      } else if (/^-X(POST|PUT|PATCH|DELETE)$/i.test(a) || /^--request=(POST|PUT|PATCH|DELETE)$/i.test(a))
        upload = true;
      else if (a === "--url") {
        if (next) urlList.push(next.text);
        i++;
      } else if (CURL_VALUE_OPTIONS.has(a)) i++;
      else if (!a.startsWith("-")) urlList.push(a);
    }
    if (args.some((a) => a.text === "-G" || a.text === "--get")) upload = false;
    if (upload)
      this.#upload(
        "curl",
        urlList.map((u) => hostOf(u)),
      );
  }

  /**
   * Data sent to a host (safeguards §3: uploads whatever the host): risky to every host but this machine,
   * internal hosts included, since other people can read what lands there.
   */
  #upload(prog: string, hosts: string[]) {
    for (const h of hosts) if (h !== "") this.#sends(prog, h);
  }

  /** `network: <what> sends data to <host>` (with where the host stands), unless it is this machine. */
  #sends(what: string, host: string) {
    if (isLoopbackHost(host.toLowerCase().replace(/^\[|\]$/g, ""))) return;
    this.#v.risky(
      `network: ${what} sends data to ${host}${this.#allowed(host) ? "" : ", outside the internal-host allowlist"}`,
    );
  }

  #copyRemote(name: string, args: Word[], readOps: (l: Word[], how?: string) => void) {
    const ops = operands(
      args,
      new Set(["-i", "-F", "-P", "-p", "-o", "-c", "-l", "-S", "-J", "-e", "--rsh", "-B", "-D"]),
    );
    const isRemote = (t: string) => /^(rsync:\/\/|sftp:\/\/|scp:\/\/)/.test(t) || /^[^/:]+:/.test(t);
    if (name === "sftp") {
      const host = ops[0];
      if (host) this.#sends("sftp", hostOf(host.text));
      return;
    }
    const dest = ops.at(-1);
    const sources = ops.slice(0, -1);
    if (dest && isRemote(dest.text)) this.#sends(name, hostOf(dest.text));
    readOps(
      sources.filter((s) => !isRemote(s.text)),
      "copies",
    );
  }

  /** `gh` uploads (safeguards §3), to any host: gists, releases, PRs, issues and comments, API writes. */
  #gh(args: Word[]) {
    const [a, b] = [args[0]?.text, args[1]?.text];
    const host =
      optionValues(args, ["--hostname"])[0]?.text ??
      optionValues(args, ["-R", "--repo"])
        .map((r) => /^([^/]+\.[^/]+)\//.exec(r.text)?.[1])
        .find((h) => h !== undefined) ??
      "github.com";
    if (a === "gist" && (b === "create" || b === "edit")) this.#sends(`gh gist ${b}`, host);
    if (a === "release" && (b === "create" || b === "upload" || b === "edit"))
      this.#sends(`gh release ${b}`, host);
    if (
      (a === "pr" || a === "issue") &&
      (b === "create" || b === "comment" || b === "edit" || b === "review")
    )
      this.#sends(`gh ${a} ${b}`, host);
    if (a === "api") {
      const writes = args.some(
        (x, i) =>
          ((x.text === "-X" || x.text === "--method") &&
            /^(POST|PUT|PATCH|DELETE)$/i.test(args[i + 1]?.text ?? "")) ||
          /^--method=(POST|PUT|PATCH|DELETE)$/i.test(x.text) ||
          ["-f", "-F", "--field", "--raw-field", "--input"].includes(x.text),
      );
      if (writes) this.#sends("gh api", host);
    }
  }

  /**
   * Package and artefact publishing (safeguards §3): an upload to its registry, whatever the host. The host
   * is the registry the command names, or the tool's default.
   */
  #publish(name: string, args: Word[], ops: Word[]) {
    const sub = ops[0]?.text ?? "";
    const opt = (...names: string[]) => optionValues(args, names)[0]?.text;
    const urlHost = (u: string | undefined, dflt: string) => (u ? hostOf(u) || dflt : dflt);
    if (["npm", "pnpm", "bun"].includes(name) && sub === "publish")
      this.#sends(`${name} publish`, urlHost(opt("--registry"), "registry.npmjs.org"));
    if (name === "yarn" && (sub === "publish" || (sub === "npm" && ops[1]?.text === "publish")))
      this.#sends("yarn publish", urlHost(opt("--registry"), "registry.yarnpkg.com"));
    const twine =
      name === "twine" || (/^python3?$/.test(name) && args[0]?.text === "-m" && args[1]?.text === "twine");
    if (twine && (name === "twine" ? sub : args[2]?.text) === "upload")
      this.#sends("twine upload", urlHost(opt("--repository-url"), "upload.pypi.org"));
    if ((name === "poetry" || name === "uv" || name === "hatch" || name === "flit") && sub === "publish")
      this.#sends(
        `${name} publish`,
        urlHost(opt("--repository-url", "--publish-url", "--index-url", "-r"), "upload.pypi.org"),
      );
    if (name === "cargo" && sub === "publish") this.#sends("cargo publish", "crates.io");
    if (name === "gem" && sub === "push") this.#sends("gem push", urlHost(opt("--host"), "rubygems.org"));
    if (
      (name === "docker" || name === "podman" || name === "nerdctl") &&
      (sub === "push" || (sub === "image" && ops[1]?.text === "push"))
    ) {
      const image = sub === "push" ? ops[1]?.text : ops[2]?.text;
      const first = image?.split("/")[0] ?? "";
      const registry = image?.includes("/") && /[.:]|^localhost$/.test(first) ? first : "docker.io";
      this.#sends(`${name} push`, registry);
    }
    if (name === "docker" && sub === "buildx" && args.some((a) => a.text === "--push"))
      this.#sends("docker buildx --push", "its image's registry");
  }

  #system(name: string, prog: Word, args: Word[], ops: Word[], cwd: string | undefined) {
    const v = this.#v;
    const sub = ops[0]?.text ?? "";
    const has = (...f: string[]) =>
      args.some((a) => f.includes(a.text) || f.some((x) => x.endsWith("=") && a.text.startsWith(x)));
    const progPath = prog.text.includes("/") && cwd !== undefined ? this.#p.abs(prog.text, cwd) : undefined;
    const localTool = progPath !== undefined && this.#p.inWorkspace(progPath);

    if (
      name === "brew" &&
      /^(install|reinstall|upgrade|uninstall|remove|rm|tap|untap|link|unlink|services|bundle|pin|unpin)$/.test(
        sub,
      )
    ) {
      v.risky(`system: brew ${sub} changes installed software`);
    }
    if (["npm", "pnpm", "yarn", "bun"].includes(name)) {
      const global = has("-g", "--global", "--location=global") || (name === "yarn" && sub === "global");
      if (global && /^(install|i|add|uninstall|remove|rm|un|link|update|up|upgrade|global)$/.test(sub))
        v.risky(`system: ${name} ${sub} -g changes global packages`);
      if (name === "npm" && sub === "link" && ops.length === 1)
        v.risky("system: npm link installs a global link");
    }
    if (name === "corepack" && /^(enable|disable|install|prepare)$/.test(sub))
      v.risky(`system: corepack ${sub} changes global tools`);
    const pipSub =
      name === "pip" || name === "pip3"
        ? sub
        : /^python3?$/.test(name) && args[0]?.text === "-m" && /^pip3?$/.test(args[1]?.text ?? "")
          ? (args[2]?.text ?? "")
          : "";
    if (/^(install|uninstall)$/.test(pipSub) && !localTool) {
      const target = optionValues(args, ["-t", "--target", "--prefix"])[0];
      const targetOk =
        target !== undefined && cwd !== undefined && this.#p.inWorkspace(this.#p.abs(target.text, cwd));
      if (!targetOk) v.risky(`system: pip ${pipSub} changes installed packages outside the workspace`);
    }
    if (
      (name === "pipx" ||
        name === "gem" ||
        name === "cargo" ||
        name === "go" ||
        name === "mas" ||
        name === "port") &&
      /^(install|uninstall|reinstall|upgrade)$/.test(sub)
    ) {
      v.risky(`system: ${name} ${sub} installs software`);
    }
    if (name === "uv" && sub === "tool") v.risky("system: uv tool installs software");
    if (
      ["softwareupdate", "installer", "rustup", "nix-env", "kextload", "systemextensionsctl"].includes(name)
    )
      v.risky(`system: ${name} changes installed software`);
    if (
      name === "launchctl" &&
      !/^(list|print|print-disabled|blame|dumpstate|help|version|managerpid|manageruid)$/.test(sub)
    ) {
      if (args.some((a) => /fushi/i.test(a.text))) v.onFloor("fushi: launchctl changes FUSHI's LaunchAgent");
      else v.risky(`system: launchctl ${sub} changes background services`);
    }
    if (name === "defaults" && /^(write|delete|import|rename)$/.test(sub))
      v.risky(`system: defaults ${sub} changes settings`);
    if (
      [
        "systemsetup",
        "csrutil",
        "spctl",
        "tccutil",
        "sysadminctl",
        "dseditgroup",
        "chsh",
        "fdesetup",
      ].includes(name)
    )
      v.risky(`system: ${name} changes system settings`);
    if (name === "networksetup" && args.some((a) => /^-set/.test(a.text)))
      v.risky("system: networksetup changes network settings");
    if (name === "scutil" && has("--set")) v.risky("system: scutil changes system settings");
    if (name === "pmset" && !has("-g")) v.risky("system: pmset changes power settings");
    if (name === "nvram" && args.some((a) => a.text.includes("=") || a.text === "-d"))
      v.risky("system: nvram changes firmware settings");
    if (name === "dscl" && args.some((a) => /^-(create|delete|append|merge|passwd|change)$/.test(a.text)))
      v.risky("system: dscl changes accounts");
    if (name === "crontab" && !has("-l")) v.risky("system: crontab changes scheduled jobs");
    if (name === "profiles" && /^(install|remove)$/.test(sub))
      v.risky(`system: profiles ${sub} changes configuration profiles`);
  }

  #allowed(host: string): boolean {
    return hostAllowed(host, this.#ctx.internalHosts);
  }
}

/** Local, or matched by an internal host pattern. */
export function hostAllowed(host: string, internalHosts: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "" || h === "localhost" || h === "127.0.0.1" || h === "::1") return true;
  return matchesAny(h, internalHosts);
}

/** The host a `WebFetch` URL names; undefined when it isn't an http(s) URL. */
export function webFetchHost(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return undefined;
    return u.hostname === "" ? undefined : u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return undefined;
  }
}

const SSH_VALUE_OPTIONS = new Set([
  "-i",
  "-F",
  "-l",
  "-p",
  "-o",
  "-L",
  "-R",
  "-D",
  "-J",
  "-W",
  "-b",
  "-c",
  "-E",
  "-e",
  "-I",
  "-m",
  "-O",
  "-Q",
  "-S",
  "-w",
  "-B",
]);
const GIT_VALUE_OPTIONS = new Set([
  "-m",
  "-F",
  "-C",
  "-c",
  "-B",
  "-b",
  "-o",
  "--onto",
  "--format",
  "-u",
  "-s",
  "-X",
  "--strategy",
  "--author",
  "--date",
  "--exec",
  "-x",
  "--repo",
]);
const CURL_VALUE_OPTIONS = new Set([
  "-o",
  "-H",
  "-A",
  "-e",
  "-u",
  "-b",
  "-c",
  "-K",
  "-w",
  "-m",
  "-r",
  "-x",
  "-E",
  "--output",
  "--header",
  "--user-agent",
  "--referer",
  "--user",
  "--cookie",
  "--cookie-jar",
  "--config",
  "--write-out",
  "--max-time",
  "--range",
  "--proxy",
  "--cert",
  "--key",
  "--cacert",
  "--connect-timeout",
  "--retry",
  "--resolve",
]);

const RG_VALUE_OPTIONS = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-g",
  "--glob",
  "--iglob",
  "-t",
  "--type",
  "-T",
  "--type-not",
  "-A",
  "-B",
  "-C",
  "-m",
  "--max-count",
  "-d",
  "--max-depth",
  "-j",
  "--threads",
  "-M",
  "--max-columns",
  "--max-filesize",
  "-r",
  "--replace",
  "--sort",
  "--sortr",
  "--color",
  "--colors",
  "--type-add",
  "-E",
  "--encoding",
  "--pre",
  "--pre-glob",
  "--ignore-file",
  "--path-separator",
]);
const GREP_VALUE_OPTIONS = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-A",
  "-B",
  "-C",
  "-m",
  "--max-count",
  "--include",
  "--exclude",
  "--exclude-dir",
  "-d",
  "-D",
  "--color",
  "--label",
]);
const FD_VALUE_OPTIONS = new Set([
  "-e",
  "--extension",
  "-t",
  "--type",
  "-E",
  "--exclude",
  "-d",
  "--max-depth",
  "--min-depth",
  "-x",
  "--exec",
  "-X",
  "--exec-batch",
  "-S",
  "--size",
  "--changed-within",
  "--changed-before",
  "-j",
  "--threads",
  "--base-directory",
  "--search-path",
]);

/** The value of a depth option (`-maxdepth 1`, `--max-depth=1`, `-L 1`), if given. */
function depthOf(args: Word[], names: string[]): number | undefined {
  const [w] = optionValues(args, names).slice(-1);
  if (!w || !/^\d+$/.test(w.text)) return undefined;
  return Number(w.text);
}

/**
 * The folders a recursive search or listing walks (empty: the working folder), or undefined when the
 * command doesn't walk: not a searcher, `grep` without `-r`, `ls` without `-R`, or a depth of at most 1.
 */
function searchRoots(name: string, args: Word[]): Word[] | undefined {
  const hasFlag = (re: RegExp, long: string[]) =>
    args.some((a) => long.includes(a.text) || (/^-[a-zA-Z]+$/.test(a.text) && re.test(a.text.slice(1))));
  switch (name) {
    case "find": {
      const firstExpr = args.findIndex((a) => /^[-(!]/.test(a.text) && !/^-[HLP]$/.test(a.text));
      const head = firstExpr === -1 ? args : args.slice(0, firstExpr);
      const depth = depthOf(args, ["-maxdepth"]);
      if (depth !== undefined && depth <= 1) return undefined;
      return head.filter((a) => !a.text.startsWith("-"));
    }
    case "rg":
    case "ag": {
      if (name === "rg" && (depthOf(args, ["-d", "--max-depth", "--maxdepth"]) ?? 2) <= 1) return undefined;
      if (name === "ag" && (depthOf(args, ["--depth"]) ?? 2) <= 1) return undefined;
      const ops = operands(args, RG_VALUE_OPTIONS);
      const patternGiven = args.some((a) =>
        ["-e", "--regexp", "-f", "--file", "--files"].includes(a.text.split("=")[0] ?? a.text),
      );
      return patternGiven ? ops : ops.slice(1);
    }
    case "grep":
    case "egrep":
    case "fgrep": {
      if (!hasFlag(/[rR]/, ["--recursive", "--dereference-recursive"])) return undefined;
      const ops = operands(args, GREP_VALUE_OPTIONS);
      const patternGiven = args.some((a) => ["-e", "--regexp", "-f", "--file"].includes(a.text));
      return patternGiven ? ops : ops.slice(1);
    }
    case "fd":
    case "fdfind": {
      if ((depthOf(args, ["-d", "--max-depth"]) ?? 2) <= 1) return undefined;
      const paths = optionValues(args, ["--search-path", "--base-directory"]);
      return [...paths, ...operands(args, FD_VALUE_OPTIONS).slice(1)];
    }
    case "du":
      return operands(args, new Set(["-d", "--max-depth", "-B", "--block-size", "-t", "--threshold", "-I"]));
    case "ls":
      if (!hasFlag(/R/, ["--recursive"])) return undefined;
      return operands(args, new Set(["-I", "--ignore", "-w", "--width", "--color", "--format", "--sort"]));
    case "tree":
      if ((depthOf(args, ["-L"]) ?? 2) <= 1) return undefined;
      return operands(args, new Set(["-L", "-P", "-I", "-o", "--filelimit", "-H", "-T", "--charset"]));
    default:
      return undefined;
  }
}

/** Words after the program that are operands: not options, and not values of the given value-taking options. */
function operands(args: Word[], valueOptions: ReadonlySet<string> = new Set()): Word[] {
  const out: Word[] = [];
  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as Word;
    if (endOfOptions) out.push(a);
    else if (a.text === "--") endOfOptions = true;
    else if (a.text.startsWith("-") && a.text !== "-") {
      if (valueOptions.has(a.text)) i++;
    } else out.push(a);
  }
  return out;
}

function optionValues(args: Word[], names: string[]): Word[] {
  const out: Word[] = [];
  args.forEach((a, i) => {
    for (const n of names) {
      if (a.text === n && args[i + 1]) out.push(args[i + 1] as Word);
      else if (a.text.startsWith(`${n}=`)) out.push({ ...a, text: a.text.slice(n.length + 1) });
    }
  });
  return out;
}

/** Values of `--opt=value` words that look like paths, for secret checks. */
function optionAssignments(args: Word[]): Word[] {
  return args
    .filter((a) => /^--?[\w-]+=/.test(a.text))
    .map((a) => ({ ...a, text: a.text.slice(a.text.indexOf("=") + 1) }))
    .filter((a) => a.text.includes("/"));
}

function skipOptions(words: Word[], valueOptions: ReadonlySet<string>): Word[] {
  let i = 0;
  while (i < words.length && (words[i]?.text ?? "").startsWith("-"))
    i += valueOptions.has(words[i]?.text ?? "") ? 2 : 1;
  return words.slice(i);
}

function urls(ops: Word[], scheme = "https"): string[] {
  return ops
    .filter((o) => /^(https?:\/\/)?[\w.-]+\.[a-z]{2,}/i.test(o.text))
    .map((o) => hostOf(o.text, scheme));
}

/** Host of a URL, scp-style `user@host:path`, or bare host. */
export function hostOf(text: string, scheme = "https"): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      return new URL(text).hostname;
    } catch {
      return text;
    }
  }
  const scpLike = /^(?:[^@/:]+@)?(\[[^\]]+\]|[^:/]+)(?::|$)/.exec(text);
  if (scpLike?.[1] && !text.startsWith("/")) return scpLike[1];
  try {
    return new URL(`${scheme}://${text}`).hostname;
  } catch {
    return text;
  }
}
