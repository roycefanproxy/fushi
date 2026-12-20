// Shared spawn helper (T7, T8): the only way to start a child process. A lint rule (biome.json,
// noRestrictedImports) bans `child_process` everywhere outside src/core/process/.
// argv array, never a shell; own process group, killed whole on timeout or abort (SIGTERM, then SIGKILL);
// output captured under byte and line caps; environment built by policy, with the T3 blocklist applied last.
// `spawnStreaming` is the long-running variant (T7: the Claude Code process behind each Agent SDK session):
// its stdin and stdout stay open, and a kill reaches its whole process group.
import { type ChildProcess, execFile, spawn as nodeSpawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { childEnv, type Secrets } from "../secrets/file.ts";
import { stripCredentials } from "./envshape.ts";

/** Variables every child may get under the allowlist policy, when the parent has them. */
export const BASIC_ENV: readonly string[] = ["PATH", "HOME", "LANG", "TMPDIR", "TZ", "USER"];
const BASIC_PREFIXES: readonly string[] = ["LC_"];
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export type EnvPolicy =
  /**
   * Basics plus the named variables, taken from the parent environment. For manifest tools and group and
   * coding sessions. `credentials`: a session's, whose credential-shaped names (./envshape.ts) are stripped
   * but those `pass` names exactly (a manifest tool's declared variables aren't).
   */
  | {
      kind: "allowlist";
      extra?: readonly string[];
      credentials?: { pass: readonly string[]; include?: readonly string[]; never: readonly RegExp[] };
    }
  /**
   * The parent environment minus the T3 blocklist, and minus credential-shaped names (./envshape.ts) but
   * those `pass` names exactly. For clean owner sessions. `never`: names no list passes, the adapters'
   * credentials among them (envshape.ts `neverPassedFor`); required, so no caller can leave it out.
   */
  | {
      kind: "ownerMinusSecrets";
      pass?: readonly string[];
      include?: readonly string[];
      never: readonly RegExp[];
    };

export interface CaptureCap {
  bytes: number;
  /** Omitted: no line cap. */
  lines?: number;
  /** Also keep the raw bytes (`CapturedStream.bytes`): output that may be binary, e.g. git blobs. */
  binary?: boolean;
  /**
   * `head` (default): keep the first `bytes`/`lines`. `headTail`: when output exceeds the cap, keep both the
   * start and the end (half the budget each) so test summaries and late failures stay visible.
   */
  mode?: "head" | "headTail";
}

export interface SpawnOptions {
  env: EnvPolicy;
  /** The loaded secrets: their names and values are blocked from the child under either policy. */
  secrets: Secrets;
  /** The parent environment to build from; defaults to `process.env`. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Set after the policy, before the blocklist (the manifest runner's proxy variables). */
  set?: Readonly<Record<string, string>>;
  cwd?: string;
  /** Wall-clock limit; the child's process group gets SIGTERM, then SIGKILL after `killGraceMs`. */
  timeoutMs: number;
  /** Default 2000. */
  killGraceMs?: number;
  /**
   * When `true`, after the child exits (even with exit 0) kill any leftover processes still in its process
   * group (SIGTERM, then SIGKILL) before resolving.
   */
  killGroupOnExit?: boolean;
  /** Called immediately after the child spawns with its PID (= its detached process group ID). */
  onSpawn?: (pid: number) => void;
  /** Per stream; default 1 MiB and no line cap. Output past the cap is read and counted, not kept. */
  capture?: CaptureCap;
  stderrCapture?: CaptureCap;
  /** Written to the child's stdin, which is then closed. Without it stdin is closed at once. */
  input?: string | Buffer;
  /** Aborting kills the child's process group the same way a timeout does. */
  signal?: AbortSignal;
  /**
   * Told each stderr chunk as it arrives, before the cap (repo-clones.md G6: a first clone's progress and its
   * stall watch). It must return at once; a throw is ignored.
   */
  onStderr?: (text: string) => void;
  /** Told each stdout chunk as it arrives, before the cap (a setup step's last lines). Same rules. */
  onStdout?: (text: string) => void;
  /**
   * A memory cap: the child's process group is killed as on a timeout once its resident memory, summed over
   * the group, passes this (macOS doesn't enforce RLIMIT_AS, so it is polled with `ps`, every `rssPollMs`,
   * default 200). The result says so (`memoryExceeded`). A poll that fails is skipped.
   */
  maxRssBytes?: number;
  rssPollMs?: number;
}

export interface CapturedStream {
  text: string;
  truncated: boolean;
  /** Lines kept in `text`, and lines and bytes the child wrote in all. */
  lines: number;
  totalLines: number;
  totalBytes: number;
  /** Present when truncated, e.g. "[output truncated: kept 10 of 500 lines, 600 of 30000 bytes]". */
  note?: string;
  /** The kept bytes as written, when the capture asked for them (`binary`). */
  bytes?: Buffer;
}

export interface SpawnResult {
  stdout: CapturedStream;
  stderr: CapturedStream;
  /** Null when the child was killed by a signal or never started. */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  /** Set when the child could not be started, e.g. "spawn git ENOENT". */
  error?: string;
  /** The group passed `maxRssBytes` and was killed. */
  memoryExceeded?: boolean;
  durationMs: number;
}

/** The resident memory of every process in group `pgid`, in bytes, by `ps`; undefined when it can't be read. */
export function groupRss(pgid: number): Promise<number | undefined> {
  return new Promise((resolve) => {
    execFile(
      "/bin/ps",
      ["-A", "-o", "pgid=,rss="],
      { timeout: 2000, maxBuffer: 4 * 1024 * 1024 },
      (err, out) => {
        if (err) return resolve(undefined);
        let kb = 0;
        for (const line of out.split("\n")) {
          const [g, r] = line.trim().split(/\s+/);
          if (Number(g) === pgid) kb += Number(r) || 0;
        }
        resolve(kb * 1024);
      },
    );
  });
}

const DEFAULT_CAPTURE: CaptureCap = { bytes: 1_048_576 };
const DEFAULT_GRACE_MS = 2000;

/** Builds a child's environment by policy. The T3 blocklist (`childEnv`) is applied under both policies. */
export function buildEnv(
  policy: EnvPolicy,
  secrets: Secrets,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  if (policy.kind === "ownerMinusSecrets")
    return childEnv(stripCredentials(base, policy.never, policy.pass, policy.include), secrets);
  const extra = policy.extra ?? [];
  const bad = extra.filter((n) => !ENV_NAME.test(n));
  if (bad.length > 0) throw new Error(`invalid environment variable name: ${bad.join(", ")}`);
  const wanted = new Set([...BASIC_ENV, ...extra]);
  const picked: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (wanted.has(key) || BASIC_PREFIXES.some((p) => key.startsWith(p))) picked[key] = value;
  }
  const c = policy.credentials;
  return childEnv(c ? stripCredentials(picked, c.never, c.pass, c.include) : picked, secrets);
}

/** Runs `argv[0]` with `argv.slice(1)`, never through a shell. Resolves with the outcome; never rejects on a child failure. */
export function spawnProcess(argv: readonly string[], options: SpawnOptions): Promise<SpawnResult> {
  const [program, ...args] = argv;
  if (!program) return Promise.reject(new Error("spawnProcess: empty argv"));
  const env = options.set
    ? streamingEnv({
        env: options.env,
        secrets: options.secrets,
        set: options.set,
        ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}),
      })
    : buildEnv(options.env, options.secrets, options.baseEnv);
  const grace = options.killGraceMs ?? DEFAULT_GRACE_MS;
  const started = performance.now();
  const out = new Capture(options.capture ?? DEFAULT_CAPTURE);
  const err = new Capture(options.stderrCapture ?? DEFAULT_CAPTURE);

  return new Promise((resolve) => {
    let timedOut = false;
    let aborted = false;
    let spawnError: string | undefined;
    let settled = false;
    let memoryExceeded = false;
    let rssWatch: NodeJS.Timeout | undefined;
    const timers: NodeJS.Timeout[] = [];

    const child = nodeSpawn(program, args, {
      cwd: options.cwd,
      env,
      shell: false,
      // Own process group, so a kill reaches everything the child started.
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    if (child.pid !== undefined && options.onSpawn) {
      try {
        options.onSpawn(child.pid);
      } catch {}
    }

    const isGroupAlive = (): boolean => {
      if (child.pid === undefined) return false;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {}
      }
    };
    const stop = () => {
      killGroup("SIGTERM");
      timers.push(
        setTimeout(() => {
          killGroup("SIGKILL");
          // Something that left the group may still hold the pipes open; stop waiting for it.
          timers.push(setTimeout(() => finish(null, "SIGKILL"), grace));
        }, grace),
      );
    };

    let reaping = false;
    let reaped = false;
    let closeResult: { code: number | null; sig: NodeJS.Signals | null } | undefined;

    const finish = (code: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      if (rssWatch) clearInterval(rssWatch);
      options.signal?.removeEventListener("abort", onAbort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const result: SpawnResult = {
        stdout: out.result(),
        stderr: err.result(),
        exitCode: code,
        signal: sig,
        timedOut,
        aborted,
        durationMs: Math.round(performance.now() - started),
      };
      if (spawnError !== undefined) result.error = spawnError;
      if (memoryExceeded) result.memoryExceeded = true;
      resolve(result);
    };

    /** Kills any process still in the child's process group after the child exited (S3). */
    const reapLeftovers = (fallbackCode: number | null, fallbackSig: NodeJS.Signals | null) => {
      if (reaping || reaped || settled || !isGroupAlive()) return;
      reaping = true;
      killGroup("SIGTERM");
      const termDeadline = performance.now() + Math.min(grace, 300);
      let killed = false;
      let killDeadline = 0;
      const done = () => {
        reaping = false;
        reaped = true;
        if (closeResult !== undefined) finish(closeResult.code, closeResult.sig);
        else timers.push(setTimeout(() => finish(fallbackCode, fallbackSig), grace));
      };
      const poll = () => {
        if (settled) return;
        if (!isGroupAlive()) {
          done();
          return;
        }
        const now = performance.now();
        if (!killed && now >= termDeadline) {
          killed = true;
          killGroup("SIGKILL");
          killDeadline = now + 200;
        } else if (killed && now >= killDeadline) {
          done();
          return;
        }
        timers.push(setTimeout(poll, 20));
      };
      timers.push(setTimeout(poll, 20));
    };

    const onAbort = () => {
      if (settled || aborted || timedOut) return;
      aborted = true;
      stop();
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      out.push(chunk);
      if (options.onStdout)
        try {
          options.onStdout(chunk.toString("utf8"));
        } catch {}
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      err.push(chunk);
      if (options.onStderr)
        try {
          options.onStderr(chunk.toString("utf8"));
        } catch {}
    });
    child.stdin?.on("error", () => {}); // a child that exits without reading its stdin
    child.on("error", (e) => {
      spawnError = e.message;
      if (child.pid === undefined) finish(null, null);
    });
    child.once("exit", (code, sig) => {
      if (options.killGroupOnExit && !timedOut && !aborted && !memoryExceeded) {
        reapLeftovers(code, sig);
      }
    });
    child.on("close", (code, sig) => {
      if (options.killGroupOnExit && !timedOut && !aborted && !memoryExceeded) {
        closeResult = { code, sig };
        if (reaping) return;
        if (!reaped && isGroupAlive()) {
          reapLeftovers(code, sig);
          return;
        }
      }
      finish(code, sig);
    });

    timers.push(
      setTimeout(() => {
        if (settled || aborted) return;
        timedOut = true;
        stop();
      }, options.timeoutMs),
    );
    const cap = options.maxRssBytes;
    if (cap !== undefined && child.pid !== undefined) {
      const pgid = child.pid;
      let polling = false;
      rssWatch = setInterval(() => {
        if (polling || settled || memoryExceeded) return;
        polling = true;
        void groupRss(pgid).then((rss) => {
          polling = false;
          if (settled || memoryExceeded || timedOut || aborted || rss === undefined || rss <= cap) return;
          memoryExceeded = true;
          stop();
        });
      }, options.rssPollMs ?? 200);
      rssWatch.unref?.();
    }
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    if (options.input !== undefined) child.stdin?.end(options.input);
    else child.stdin?.end();
  });
}

/** Keeps up to `cap.lines` lines and `cap.bytes` bytes (head-only, or head & tail when `cap.mode === "headTail"`). */
export class Capture {
  readonly #cap: CaptureCap;
  readonly #chunks: Buffer[] = [];
  #kept = 0;
  #keptLines = 0;
  #full = false;
  #totalBytes = 0;
  #newlines = 0;
  #lastByte = -1;
  // Used only when `cap.mode === "headTail"` and the stream exceeds the cap:
  #overflowed = false;
  #headBuf: Buffer = Buffer.alloc(0);
  readonly #tailChunks: Buffer[] = [];
  #tailBytes = 0;
  #tailTrimmed = false;

  constructor(cap: CaptureCap) {
    this.#cap = cap;
  }

  #headBudget(): { bytes: number; lines: number | undefined } {
    const bytes = Math.max(1, Math.floor(this.#cap.bytes / 2));
    const lines = this.#cap.lines !== undefined ? Math.max(1, Math.floor(this.#cap.lines / 2)) : undefined;
    return { bytes, lines };
  }

  #tailBudget(): { bytes: number; lines: number | undefined } {
    const head = this.#headBudget();
    const bytes = Math.max(1, this.#cap.bytes - head.bytes);
    const lines =
      this.#cap.lines !== undefined && head.lines !== undefined
        ? Math.max(1, this.#cap.lines - head.lines)
        : undefined;
    return { bytes, lines };
  }

  #pushTail(buf: Buffer): void {
    if (buf.length === 0) return;
    const cap = this.#tailBudget().bytes;
    if (buf.length >= cap) {
      this.#tailChunks.length = 0;
      this.#tailChunks.push(buf.subarray(buf.length - cap));
      this.#tailBytes = cap;
      this.#tailTrimmed = true;
      return;
    }
    this.#tailChunks.push(buf);
    this.#tailBytes += buf.length;
    while (this.#tailBytes > cap && this.#tailChunks.length > 0) {
      const excess = this.#tailBytes - cap;
      const first = this.#tailChunks[0] as Buffer;
      if (first.length <= excess) {
        this.#tailChunks.shift();
        this.#tailBytes -= first.length;
      } else {
        this.#tailChunks[0] = first.subarray(excess);
        this.#tailBytes -= excess;
      }
      this.#tailTrimmed = true;
    }
  }

  #splitHead(all: Buffer): { head: Buffer; rest: Buffer } {
    const { bytes, lines } = this.#headBudget();
    let end = Math.min(all.length, bytes);
    if (lines !== undefined) {
      let seen = 0;
      let i = -1;
      while (seen < lines) {
        i = all.indexOf(10, i + 1);
        if (i === -1 || i >= end) break;
        seen++;
        if (seen === lines) end = i + 1;
      }
    }
    return { head: all.subarray(0, end), rest: all.subarray(end) };
  }

  push(chunk: Buffer): void {
    this.#totalBytes += chunk.length;
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) this.#newlines++;
    if (chunk.length > 0) this.#lastByte = chunk[chunk.length - 1] ?? -1;

    if (this.#cap.mode === "headTail") {
      if (this.#overflowed) {
        this.#pushTail(chunk);
        return;
      }
      const totalLines = this.#newlines + (this.#totalBytes > 0 && this.#lastByte !== 10 ? 1 : 0);
      const overBytes = this.#totalBytes > this.#cap.bytes;
      const overLines = this.#cap.lines !== undefined && totalLines > this.#cap.lines;
      if (!overBytes && !overLines) {
        if (chunk.length > 0) {
          this.#chunks.push(chunk);
          this.#kept += chunk.length;
        }
        return;
      }
      this.#overflowed = true;
      const prior = Buffer.concat(this.#chunks);
      this.#chunks.length = 0;
      const headNeed = this.#headBudget().bytes;
      if (prior.length >= headNeed) {
        const { head, rest } = this.#splitHead(prior);
        this.#headBuf = head;
        this.#pushTail(rest);
        this.#pushTail(chunk);
      } else {
        const takeFromChunk = Math.min(chunk.length, headNeed - prior.length);
        const combined = Buffer.concat([prior, chunk.subarray(0, takeFromChunk)]);
        const { head, rest } = this.#splitHead(combined);
        this.#headBuf = head;
        this.#pushTail(rest);
        this.#pushTail(chunk.subarray(takeFromChunk));
      }
      return;
    }

    if (this.#full) return;
    let take = Math.min(chunk.length, this.#cap.bytes - this.#kept);
    if (this.#cap.lines !== undefined) {
      // Stop after the newline that ends the last allowed line.
      let i = -1;
      for (let n = this.#keptLines; n < this.#cap.lines; n++) {
        i = chunk.indexOf(10, i + 1);
        if (i === -1 || i >= take) break;
        this.#keptLines++;
        if (this.#keptLines === this.#cap.lines) {
          take = i + 1;
          this.#full = true;
        }
      }
    }
    if (take > 0) this.#chunks.push(chunk.subarray(0, take));
    this.#kept += take;
    if (this.#kept >= this.#cap.bytes) this.#full = true;
  }

  result(): CapturedStream {
    const totalLines = this.#newlines + (this.#totalBytes > 0 && this.#lastByte !== 10 ? 1 : 0);
    if (this.#cap.mode === "headTail" && this.#overflowed) {
      let headText = this.#headBuf.toString("utf8");
      if (headText.endsWith("\uFFFD")) headText = headText.slice(0, -1);
      const hnl = headText.lastIndexOf("\n");
      if (hnl >= 0) headText = headText.slice(0, hnl + 1);

      let tailRaw = Buffer.concat(this.#tailChunks);
      // Skip leading UTF-8 continuation bytes if the byte cap cut mid-codepoint.
      let start = 0;
      while (start < tailRaw.length && ((tailRaw[start] as number) & 0xc0) === 0x80) start++;
      if (start > 0) tailRaw = tailRaw.subarray(start);
      let tailText = tailRaw.toString("utf8");
      if (this.#tailTrimmed) {
        const firstNl = tailText.indexOf("\n");
        if (firstNl >= 0 && firstNl + 1 < tailText.length) tailText = tailText.slice(firstNl + 1);
      }
      const tailLineCap = this.#tailBudget().lines;
      if (tailLineCap !== undefined && tailText !== "") {
        const hadTrailingNl = tailText.endsWith("\n");
        const parts = (hadTrailingNl ? tailText.slice(0, -1) : tailText).split("\n");
        if (parts.length > tailLineCap) {
          tailText = `${parts.slice(-tailLineCap).join("\n")}${hadTrailingNl ? "\n" : ""}`;
        }
      }
      const countLines = (s: string) => (s === "" ? 0 : s.split("\n").length - (s.endsWith("\n") ? 1 : 0));
      const keptLines = countLines(headText) + countLines(tailText);
      const keptBytes = Buffer.byteLength(headText) + Buffer.byteLength(tailText);
      const omittedLines = Math.max(0, totalLines - keptLines);
      const omittedBytes = Math.max(0, this.#totalBytes - keptBytes);
      const sep = `${headText.endsWith("\n") || headText === "" ? "" : "\n"}... [omitted ${omittedLines} lines, ${omittedBytes} bytes] ...\n`;
      const text = `${headText}${sep}${tailText}`;
      return {
        text,
        truncated: true,
        lines: keptLines,
        totalLines,
        totalBytes: this.#totalBytes,
        note: `[output truncated: kept ${keptLines} of ${totalLines} lines (head & tail), ${keptBytes} of ${this.#totalBytes} bytes]`,
      };
    }

    const raw = Buffer.concat(this.#chunks);
    let text = raw.toString("utf8");
    const truncated = this.#kept < this.#totalBytes;
    if (truncated) {
      if (text.endsWith("�")) text = text.slice(0, -1); // a multi-byte character cut by the byte cap
      const nl = text.lastIndexOf("\n");
      if (nl >= 0) text = text.slice(0, nl + 1); // drop a partial last line when a whole line fits
    }
    const lines = text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    const stream: CapturedStream = {
      text,
      truncated,
      lines,
      totalLines,
      totalBytes: this.#totalBytes,
    };
    if (this.#cap.binary) stream.bytes = raw;
    if (truncated) {
      stream.note = `[output truncated: kept ${lines} of ${totalLines} lines, ${Buffer.byteLength(text)} of ${this.#totalBytes} bytes]`;
    }
    return stream;
  }
}

export interface StreamingOptions {
  env: EnvPolicy;
  secrets: Secrets;
  baseEnv?: NodeJS.ProcessEnv;
  /** Set after the policy, before the blocklist (e.g. `CLAUDE_CONFIG_DIR`); the blocklist still applies. */
  set?: Readonly<Record<string, string>>;
  /** Removed after the policy, whatever it allowed (e.g. `CLAUDE_CODE_RESUME_INTERRUPTED_TURN`). */
  strip?: readonly string[];
  cwd?: string;
  /** Aborting kills the process group: SIGTERM, then SIGKILL after `killGraceMs`. */
  signal?: AbortSignal;
  /** Default 2000. */
  killGraceMs?: number;
  /** The child's stderr, as text; without it stderr is read and dropped. */
  onStderr?: (text: string) => void;
}

/** A long-running child in its own process group. It satisfies the Agent SDK's `SpawnedProcess`. */
export interface StreamingChild {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly pid: number | undefined;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  /** Signals the whole process group (falls back to the child alone). */
  kill(signal: NodeJS.Signals): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  once(event: "error", listener: (error: Error) => void): void;
  off(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  off(event: "error", listener: (error: Error) => void): void;
}

/** The environment a streaming child gets: policy, then `set`, minus `strip`, then the T3 blocklist. */
export function streamingEnv(
  options: Pick<StreamingOptions, "env" | "secrets" | "baseEnv" | "set" | "strip">,
): Record<string, string> {
  const env: NodeJS.ProcessEnv = { ...buildEnv(options.env, options.secrets, options.baseEnv) };
  for (const [k, v] of Object.entries(options.set ?? {})) {
    if (!ENV_NAME.test(k)) throw new Error(`invalid environment variable name: ${k}`);
    env[k] = v;
  }
  for (const k of options.strip ?? []) delete env[k];
  return childEnv(env, options.secrets);
}

/** Starts `argv` with open pipes in its own process group; never through a shell. */
export function spawnStreaming(argv: readonly string[], options: StreamingOptions): StreamingChild {
  const [program, ...args] = argv;
  if (!program) throw new Error("spawnStreaming: empty argv");
  const grace = options.killGraceMs ?? DEFAULT_GRACE_MS;
  const child: ChildProcess = nodeSpawn(program, args, {
    cwd: options.cwd,
    env: streamingEnv(options),
    shell: false,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdin?.on("error", () => {});
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (text: string) => options.onStderr?.(text));
  const killGroup = (sig: NodeJS.Signals): boolean => {
    if (child.pid === undefined) return false;
    try {
      process.kill(-child.pid, sig);
      return true;
    } catch {
      try {
        return child.kill(sig);
      } catch {
        return false;
      }
    }
  };
  // One `exit` and one `error` listener on the child, whatever the caller registers: the Agent SDK adds
  // `exit` listeners per `waitForExit()` and per `close()`, and while a closed Claude Code process lingers
  // (background work finishing) they piled up on the child (`MaxListenersExceededWarning: 11 exit
  // listeners`). The wrapper keeps its own lists and fans each event out.
  const listeners = { exit: new Fanout(), error: new Fanout() };
  child.once("exit", (code, sig) => {
    listeners.exit.emit(code, sig);
    listeners.exit.clear();
  });
  child.on("error", (err) => listeners.error.emit(err));
  if (options.signal) {
    const signal = options.signal;
    const onAbort = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      killGroup("SIGTERM");
      const t = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) killGroup("SIGKILL");
      }, grace);
      t.unref?.();
    };
    if (signal.aborted) onAbort();
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      listeners.exit.add(() => signal.removeEventListener("abort", onAbort), true);
    }
  }
  if (!child.stdin || !child.stdout) throw new Error("spawnStreaming: no pipes");
  const stdin = child.stdin;
  const stdout = child.stdout;
  return {
    stdin,
    stdout,
    get pid() {
      return child.pid;
    },
    get killed() {
      return child.killed;
    },
    get exitCode() {
      return child.exitCode;
    },
    get signalCode() {
      return child.signalCode;
    },
    kill: killGroup,
    // biome-ignore lint/suspicious/noExplicitAny: forwards the typed overloads above.
    on: (event: "exit" | "error", listener: (...a: any[]) => void) => {
      listeners[event].add(listener, false);
    },
    // biome-ignore lint/suspicious/noExplicitAny: as above.
    once: (event: "exit" | "error", listener: (...a: any[]) => void) => {
      listeners[event].add(listener, true);
    },
    // biome-ignore lint/suspicious/noExplicitAny: as above.
    off: (event: "exit" | "error", listener: (...a: any[]) => void) => {
      listeners[event].remove(listener);
    },
  } as StreamingChild;
}

/**
 * A streaming child's listeners for one event, kept outside the child: `on`/`once`/`off` semantics of an
 * EventEmitter (a listener added twice runs twice; `off` removes the last one added), no listener cap.
 */
class Fanout {
  // biome-ignore lint/suspicious/noExplicitAny: listeners of either event.
  #list: Array<{ fn: (...a: any[]) => void; once: boolean }> = [];

  // biome-ignore lint/suspicious/noExplicitAny: as above.
  add(fn: (...a: any[]) => void, once: boolean): void {
    this.#list.push({ fn, once });
  }

  // biome-ignore lint/suspicious/noExplicitAny: as above.
  remove(fn: (...a: any[]) => void): void {
    for (let i = this.#list.length - 1; i >= 0; i--) {
      if (this.#list[i]?.fn === fn) {
        this.#list.splice(i, 1);
        return;
      }
    }
  }

  clear(): void {
    this.#list = [];
  }

  emit(...args: unknown[]): void {
    const now = this.#list;
    this.#list = now.filter((l) => !l.once);
    for (const l of now) l.fn(...args);
  }
}

/** SIGKILLs a process group left behind (a Claude Code process whose fushid died); false if it is gone. */
export function killProcessGroup(pgid: number, signal: NodeJS.Signals = "SIGKILL"): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}
