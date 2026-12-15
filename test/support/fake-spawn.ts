// In-memory `spawn` seam helper for manifest runner and probe tests (src/core/manifests/run.ts):
// builds the real child environment (env policy, `set`, and the T3 secret blocklist via `streamingEnv` /
// `buildEnv`) and applies the same stdout/stderr byte and line capture caps as `spawnProcess`, without
// starting a child OS process.
import {
  buildEnv,
  type CaptureCap,
  type CapturedStream,
  type SpawnOptions,
  type SpawnResult,
  streamingEnv,
} from "../../src/core/process/spawn.ts";

const DEFAULT_CAP: CaptureCap = { bytes: 1_048_576 };

/** Applies the exact byte/line cap rules of `spawnProcess` to a string or Buffer. */
export function capStream(data: string | Buffer, cap: CaptureCap = DEFAULT_CAP): CapturedStream {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const totalBytes = buf.length;
  let newlines = 0;
  for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, i + 1)) newlines++;
  const totalLines = newlines + (totalBytes > 0 && buf[totalBytes - 1] !== 10 ? 1 : 0);
  let take = Math.min(totalBytes, cap.bytes);
  if (cap.lines !== undefined) {
    let keptLines = 0;
    let i = -1;
    for (; keptLines < cap.lines; ) {
      i = buf.indexOf(10, i + 1);
      if (i === -1 || i >= take) break;
      keptLines++;
      if (keptLines === cap.lines) take = i + 1;
    }
  }
  const raw = buf.subarray(0, take);
  let text = raw.toString("utf8");
  const truncated = take < totalBytes;
  if (truncated) {
    if (text.endsWith("\uFFFD")) text = text.slice(0, -1);
    const nl = text.lastIndexOf("\n");
    if (nl >= 0) text = text.slice(0, nl + 1);
  }
  const lines = text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  const stream: CapturedStream = { text, truncated, lines, totalLines, totalBytes };
  if (cap.binary) stream.bytes = raw;
  if (truncated) {
    stream.note = `[output truncated: kept ${lines} of ${totalLines} lines, ${Buffer.byteLength(text)} of ${totalBytes} bytes]`;
  }
  return stream;
}

export interface FakeSpawnCall {
  argv: readonly string[];
  options: SpawnOptions;
  /** The real environment `spawnProcess` would pass to the child (policy + `set` + secret blocklist). */
  env: Record<string, string>;
  cwd: string | undefined;
}

export interface FakeSpawnReply {
  stdout?: string | Buffer;
  stderr?: string | Buffer;
  /** Default 0, or null when `timedOut`/`aborted`/`signal`/`error` is set. */
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  timedOut?: boolean;
  aborted?: boolean;
  error?: string;
  durationMs?: number;
}

/**
 * Builds a `spawn` function for `RunOptions.spawn` / `ProbeOptions.spawn` / `ToolFingerprintsOptions.spawn`.
 * Evaluates the real child env (`streamingEnv` / `buildEnv`) and applies the caller's capture caps.
 */
export function fakeSpawn(
  handler: (call: FakeSpawnCall) => FakeSpawnReply | Promise<FakeSpawnReply>,
): (argv: readonly string[], options: SpawnOptions) => Promise<SpawnResult> {
  return async (argv, options) => {
    if (!argv[0]) throw new Error("spawnProcess: empty argv");
    const env = options.set
      ? streamingEnv({
          env: options.env,
          secrets: options.secrets,
          set: options.set,
          ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}),
        })
      : buildEnv(options.env, options.secrets, options.baseEnv);
    const r = await handler({ argv, options, env, cwd: options.cwd });
    const timedOut = r.timedOut ?? false;
    const aborted = r.aborted ?? false;
    const signal = r.signal ?? (timedOut || aborted ? "SIGTERM" : null);
    const exitCode =
      r.exitCode !== undefined
        ? r.exitCode
        : r.error !== undefined || timedOut || aborted || signal !== null
          ? null
          : 0;
    const stdout = capStream(r.stdout ?? "", options.capture ?? DEFAULT_CAP);
    const stderr = capStream(r.stderr ?? "", options.stderrCapture ?? DEFAULT_CAP);
    return {
      stdout,
      stderr,
      exitCode,
      signal,
      timedOut,
      aborted,
      ...(r.error !== undefined ? { error: r.error } : {}),
      durationMs: r.durationMs ?? 1,
    };
  };
}
