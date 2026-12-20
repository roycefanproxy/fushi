// In-sandbox supervisor for `run_checks` on macOS Seatbelt (W1 / V2).
//
// Each check runs under a tiny `/usr/bin/perl` supervisor started INSIDE the same Seatbelt sandbox
// (`sandbox-exec -p <profile> /usr/bin/perl -e <script> -- <checkArgv...>`). While the check runs, the
// supervisor blocks in `select()` on a `SIGCHLD` self-pipe and dedicated control fd 3 (0% CPU polling).
// When the check's main process exits (or fushid writes `ABORT` on timeout/abort):
//   1. The supervisor sends `kill(15, -1)` (`SIGTERM` to every process in this exact Seatbelt sandbox; the
//      supervisor ignores `SIGTERM`) and reports `EXITED <code> <sig>` on dedicated control fd 4.
//   2. fushid lists live non-zombie PIDs owned by the current user (`ps -A -o pid=,uid=,stat=`, excluding
//      zombies because macOS/XNU allows `kill(pid, 0)` on root `<defunct>` zombies), generates a fresh
//      128-bit random nonce, and sends `SCAN <nonce> <pids...>` on fd 3.
//   3. Inside Seatbelt, `kill(0, $p)` succeeds ONLY for live processes in this exact sandbox (`EPERM` for
//      same-user processes outside the sandbox and for processes in another sandbox with the same profile).
//      Any surviving PID (`$p != $$`) receives `kill(9, $p)` and the supervisor replies `ALIVE <n>`.
//   4. Once a scan finds zero survivors, the supervisor writes `CLEAR <nonce>` on fd 4, closes fd 4, and
//      executes `kill(9, -1)` — an atomic kernel sandbox-wide `SIGKILL` covering any sub-ms fork relay AND
//      terminating the supervisor itself with `SIGKILL`.
// fushid reports the check clean ONLY when it receives `EXITED`, reads the matching `CLEAR <nonce>` on fd 4,
// and observes the supervisor terminate with `SIGKILL`. If the supervisor dies early, times out, fails `ps`,
// or never confirms the nonce, fushid fails closed (`leftoversAlive: true`).
import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as osConstants } from "node:os";
import type { Readable, Writable } from "node:stream";
import type { Secrets } from "../secrets/file.ts";
import { Capture, type CaptureCap, type CapturedStream, type EnvPolicy, streamingEnv } from "./spawn.ts";
import { liveOwnPidsAsync } from "./tree.ts";

/** Apple-signed SIP platform Perl binary on macOS. */
export const SUPERVISOR_PERL_BIN = "/usr/bin/perl";

const DEFAULT_CAPTURE: CaptureCap = { bytes: 1_048_576 };
const DEFAULT_MAX_SCAN_ROUNDS = 8;
const DEFAULT_REAP_DEADLINE_MS = 4_000;
const SCAN_RETRY_MS = 25;
const PS_TIMEOUT_MS = 3_000;

const SIGNAL_BY_NUM = new Map<number, NodeJS.Signals>();
for (const [name, num] of Object.entries(osConstants.signals)) {
  if (typeof num === "number" && !SIGNAL_BY_NUM.has(num)) {
    SIGNAL_BY_NUM.set(num, name as NodeJS.Signals);
  }
}

/**
 * Self-contained Perl supervisor executed inside `sandbox-exec -p <profile>`.
 * Uses dedicated fds 3 (fushid -> supervisor) and 4 (supervisor -> fushid), both closed in the check child
 * before `exec` so the check can never spoof control messages.
 */
export const SUPERVISOR_SCRIPT = [
  "use strict;",
  "use warnings;",
  "use POSIX qw(WNOHANG _exit);",
  "$SIG{$_} = 'IGNORE' for qw(TERM INT HUP QUIT PIPE);",
  "open my $ci, '<&=', 3 or _exit(97);",
  "open my $co, '>&=', 4 or _exit(97);",
  "select((select($co), $| = 1)[0]);",
  "pipe(my $cr, my $cw) or _exit(97);",
  "$SIG{CHLD} = sub { syswrite($cw, '1', 1); };",
  "my $pid = fork();",
  "_exit(97) if !defined $pid;",
  "if ($pid == 0) {",
  "  close $ci; close $co; close $cr; close $cw;",
  "  $SIG{$_} = 'DEFAULT' for qw(TERM INT HUP QUIT PIPE CHLD);",
  "  setpgrp(0, 0);",
  "  _exit(127) if @ARGV == 0;",
  "  { exec { $ARGV[0] } @ARGV; }",
  '  print STDERR "spawn $ARGV[0]: $!\\n";',
  "  _exit(127);",
  "}",
  "my ($code, $sig, $aborted, $in_buf, $in_eof, $grace_ticks) = (-1, 0, 0, '', 0, 0);",
  "my $trigger_abort = sub {",
  "  return if $aborted;",
  "  $aborted = 1;",
  "  $grace_ticks = 6;",
  "  kill(15, -$pid); kill(15, $pid);",
  "};",
  "while (1) {",
  "  my $w = waitpid($pid, WNOHANG);",
  "  if ($w == $pid || $w < 0) {",
  "    my $st = ($w == $pid) ? $? : 0;",
  "    $sig = $st & 127;",
  "    $code = $sig ? -1 : (($st >> 8) & 255);",
  "    last;",
  "  }",
  "  my $rin = '';",
  "  vec($rin, fileno($cr), 1) = 1;",
  "  vec($rin, fileno($ci), 1) = 1 if !$in_eof;",
  "  my $n = select($rin, undef, undef, ($aborted && $grace_ticks > 0) ? 0.05 : undef);",
  "  if ($aborted && $grace_ticks > 0 && defined($n) && $n == 0) {",
  "    $grace_ticks--;",
  "    if ($grace_ticks <= 0) { kill(9, -$pid); kill(9, $pid); }",
  "    next;",
  "  }",
  "  next if !defined($n) || $n <= 0;",
  "  if (vec($rin, fileno($cr), 1)) { sysread($cr, my $d, 64); }",
  "  if (!$in_eof && vec($rin, fileno($ci), 1)) {",
  "    my $r = sysread($ci, my $chunk, 4096);",
  "    if (!defined($r) || $r == 0) {",
  "      $in_eof = 1;",
  "      $trigger_abort->();",
  "    } else {",
  "      $in_buf .= $chunk;",
  "      while ($in_buf =~ s/^([^\\n]*)\\n//) {",
  "        $trigger_abort->() if $1 eq 'ABORT';",
  "      }",
  "    }",
  "  }",
  "}",
  "$SIG{CHLD} = 'DEFAULT';",
  "close $cr; close $cw;",
  "kill(15, -1);",
  'print $co "EXITED $code $sig\\n";',
  "while (1) {",
  "  while ($in_buf !~ /\\n/ && !$in_eof) {",
  "    my $r = sysread($ci, my $chunk, 65536);",
  "    if (!defined($r) || $r == 0) { $in_eof = 1; last; }",
  "    $in_buf .= $chunk;",
  "  }",
  "  last if $in_buf !~ s/^([^\\n]*)\\n//;",
  "  my $line = $1;",
  "  next if $line eq '' || $line eq 'ABORT';",
  "  if ($line =~ /^SCAN ([0-9a-f]{32})(?: (.*))?$/) {",
  "    my ($nonce, $rest) = ($1, defined($2) ? $2 : '');",
  "    my $alive = 0;",
  "    for my $p (split(/ /, $rest)) {",
  "      next if $p !~ /^\\d+$/ || $p <= 1 || $p == $$;",
  "      if (kill(0, $p)) { $alive++; kill(9, $p); }",
  "    }",
  "    if ($alive > 0) {",
  '      print $co "ALIVE $alive\\n";',
  "    } else {",
  '      print $co "CLEAR $nonce\\n";',
  "      close $co; close $ci;",
  "      kill(9, -1);",
  "      _exit(0);",
  "    }",
  "  }",
  "}",
  "kill(9, -1);",
  "_exit(98);",
].join("\n");

/** Process listing probe used by `spawnSupervisedCheck` to feed candidate PIDs into the sandbox scan. */
export interface CheckVerifyProbe {
  /** Lists live non-zombie PIDs owned by the current user; `undefined` fails closed. */
  readonly liveOwnPids: () => Promise<readonly number[] | undefined>;
}

export interface SupervisedSpawnOptions {
  readonly sandboxExec: string;
  readonly profile: string;
  readonly argv: readonly string[];
  readonly env: EnvPolicy;
  readonly secrets: Secrets;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly set?: Readonly<Record<string, string>> | undefined;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly onSpawn?: ((pid: number) => void) | undefined;
  readonly capture?: CaptureCap | undefined;
  readonly stderrCapture?: CaptureCap | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Optional probe override for tests; defaults to `liveOwnPidsAsync`. */
  readonly verifyProbe?: CheckVerifyProbe | undefined;
  /** Maximum verification scan rounds before failing closed (default 8). */
  readonly maxScanRounds?: number | undefined;
  /** Maximum wall time allowed for post-exit reap verification (default 4000 ms). */
  readonly reapDeadlineMs?: number | undefined;
}

export interface SupervisedSpawnResult {
  readonly stdout: CapturedStream;
  readonly stderr: CapturedStream;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly error?: string | undefined;
  readonly durationMs: number;
  /** True when the in-sandbox supervisor could not verify that zero sandbox processes survived. */
  readonly leftoversAlive: boolean;
  readonly reapReason?: string | undefined;
}

/**
 * Starts `options.argv` under the in-sandbox Perl supervisor (`sandbox-exec -p <profile>`) and waits until
 * the check exits AND the supervisor confirms zero remaining processes in the sandbox with a fresh nonce.
 */
export function spawnSupervisedCheck(options: SupervisedSpawnOptions): Promise<SupervisedSpawnResult> {
  if (options.argv.length === 0) return Promise.reject(new Error("spawnSupervisedCheck: empty argv"));
  const env = streamingEnv({
    env: options.env,
    secrets: options.secrets,
    ...(options.set ? { set: options.set } : {}),
    ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}),
  });
  const probe: CheckVerifyProbe = options.verifyProbe ?? {
    liveOwnPids: () => liveOwnPidsAsync(PS_TIMEOUT_MS),
  };
  const maxScanRounds = Math.max(1, options.maxScanRounds ?? DEFAULT_MAX_SCAN_ROUNDS);
  const reapDeadlineMs = Math.max(200, options.reapDeadlineMs ?? DEFAULT_REAP_DEADLINE_MS);
  const started = performance.now();
  const out = new Capture(options.capture ?? DEFAULT_CAPTURE);
  const err = new Capture(options.stderrCapture ?? DEFAULT_CAPTURE);

  return new Promise((resolve) => {
    let timedOut = false;
    let aborted = false;
    let spawnError: string | undefined;
    let settled = false;
    let sawExited = false;
    let checkExitCode: number | null = null;
    let checkSignal: NodeJS.Signals | null = null;
    let expectedNonce: string | undefined;
    let clearedNonce: string | undefined;
    let scanRound = 0;
    let scanInFlight = false;
    let reapFailed = false;
    let reapReason: string | undefined;
    let ctrlOutBuf = "";
    const timers: NodeJS.Timeout[] = [];

    const child = nodeSpawn(
      options.sandboxExec,
      ["-p", options.profile, SUPERVISOR_PERL_BIN, "-e", SUPERVISOR_SCRIPT, "--", ...options.argv],
      {
        cwd: options.cwd,
        env,
        shell: false,
        detached: true,
        stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    const ctrlIn = child.stdio[3] as Writable | null | undefined;
    const ctrlOut = child.stdio[4] as Readable | null | undefined;
    ctrlIn?.on("error", () => {});
    ctrlOut?.on("error", () => {});

    if (child.pid !== undefined && options.onSpawn) {
      try {
        options.onSpawn(child.pid);
      } catch {}
    }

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

    const finish = (leftoversAlive: boolean, reason?: string) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      options.signal?.removeEventListener("abort", onAbort);
      try {
        ctrlIn?.destroy();
      } catch {}
      try {
        ctrlOut?.destroy();
      } catch {}
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        stdout: out.result(),
        stderr: err.result(),
        exitCode: checkExitCode,
        signal: checkSignal,
        timedOut,
        aborted,
        ...(spawnError !== undefined ? { error: spawnError } : {}),
        durationMs: Math.round(performance.now() - started),
        leftoversAlive,
        ...(leftoversAlive && reason !== undefined ? { reapReason: reason } : {}),
      });
    };

    const failReap = (reason: string) => {
      if (settled || reapFailed) return;
      reapFailed = true;
      reapReason = reason;
      try {
        ctrlIn?.end();
      } catch {}
      killGroup("SIGKILL");
      // Stop waiting if a detached descendant still holds stdout/stderr open.
      timers.push(setTimeout(() => finish(true, reason), 200));
    };

    let reapTimerStarted = false;
    const ensureReapDeadline = (ms: number, reason: string) => {
      if (reapTimerStarted) return;
      reapTimerStarted = true;
      timers.push(
        setTimeout(() => {
          if (settled) return;
          failReap(reason);
        }, ms),
      );
    };

    const startScanRound = () => {
      if (settled || reapFailed || scanInFlight || clearedNonce !== undefined) return;
      if (scanRound >= maxScanRounds) {
        failReap(`check left surviving background processes after ${scanRound} reap pass(es)`);
        return;
      }
      scanInFlight = true;
      scanRound++;
      void probe
        .liveOwnPids()
        .then((pids) => {
          scanInFlight = false;
          if (settled || reapFailed || clearedNonce !== undefined) return;
          if (pids === undefined) {
            failReap("could not verify check process cleanup (process listing failed)");
            return;
          }
          const nonce = randomBytes(16).toString("hex");
          expectedNonce = nonce;
          const selfPid = child.pid;
          const filtered = pids.filter((p) => Number.isInteger(p) && p > 1 && p !== selfPid);
          const line = filtered.length > 0 ? `SCAN ${nonce} ${filtered.join(" ")}\n` : `SCAN ${nonce}\n`;
          try {
            ctrlIn?.write(line);
          } catch {
            failReap("check supervisor control pipe closed before cleanup verification");
          }
        })
        .catch(() => {
          scanInFlight = false;
          failReap("could not verify check process cleanup (process listing failed)");
        });
    };

    const handleControlLine = (line: string) => {
      if (settled || reapFailed) return;
      const exited = /^EXITED (-?\d+) (\d+)$/.exec(line);
      if (exited) {
        sawExited = true;
        const codeNum = Number(exited[1]);
        const sigNum = Number(exited[2]);
        if (sigNum > 0) {
          checkExitCode = null;
          checkSignal = SIGNAL_BY_NUM.get(sigNum) ?? "SIGKILL";
        } else {
          checkExitCode = codeNum >= 0 ? codeNum : null;
          checkSignal = null;
        }
        ensureReapDeadline(reapDeadlineMs, "check supervisor timed out verifying sandbox cleanup");
        startScanRound();
        return;
      }
      const alive = /^ALIVE (\d+)$/.exec(line);
      if (alive) {
        const count = Number(alive[1]);
        if (scanRound >= maxScanRounds) {
          failReap(
            `check left surviving background processes after ${scanRound} reap pass(es) (${count} pid(s) still alive)`,
          );
          return;
        }
        timers.push(setTimeout(() => startScanRound(), SCAN_RETRY_MS));
        return;
      }
      const clear = /^CLEAR ([0-9a-f]{32})$/.exec(line);
      if (clear) {
        if (sawExited && expectedNonce !== undefined && clear[1] === expectedNonce) {
          clearedNonce = clear[1];
        }
      }
    };

    const requestAbort = () => {
      if (settled) return;
      try {
        ctrlIn?.write("ABORT\n");
      } catch {}
      // Give the supervisor time to kill the check (300 ms grace) and run the reap verification loop.
      ensureReapDeadline(reapDeadlineMs + 1_500, "check supervisor timed out after abort");
    };

    const onAbort = () => {
      if (settled || aborted || timedOut) return;
      aborted = true;
      requestAbort();
    };

    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    ctrlOut?.on("data", (chunk: Buffer) => {
      ctrlOutBuf += chunk.toString("utf8");
      for (;;) {
        const nl = ctrlOutBuf.indexOf("\n");
        if (nl < 0) break;
        const line = ctrlOutBuf.slice(0, nl);
        ctrlOutBuf = ctrlOutBuf.slice(nl + 1);
        handleControlLine(line);
      }
    });

    child.on("error", (e) => {
      spawnError = e.message;
      if (child.pid === undefined) finish(false);
    });

    // If the supervisor dies early while a rogue descendant holds stdout/stderr open, settle promptly
    // rather than hanging on open pipes.
    child.once("exit", () => {
      if (settled) return;
      timers.push(
        setTimeout(() => {
          if (settled) return;
          killGroup("SIGKILL");
          finish(
            true,
            reapReason ??
              (clearedNonce === undefined
                ? "check supervisor died before confirming sandbox cleanup"
                : "check left open pipes after supervisor exited"),
          );
        }, 300),
      );
    });

    child.on("close", (_supCode, supSig) => {
      if (settled) return;
      if (spawnError !== undefined && !sawExited) {
        finish(false);
        return;
      }
      const verifiedClean =
        !reapFailed &&
        sawExited &&
        expectedNonce !== undefined &&
        clearedNonce === expectedNonce &&
        supSig === "SIGKILL";
      if (verifiedClean) {
        finish(false);
        return;
      }
      killGroup("SIGKILL");
      const reason =
        reapReason ??
        (!sawExited
          ? "check supervisor exited before reporting check completion"
          : clearedNonce !== expectedNonce
            ? "check supervisor did not confirm sandbox cleanup"
            : "check supervisor did not complete final sandbox kill");
      finish(true, reason);
    });

    timers.push(
      setTimeout(() => {
        if (settled || aborted) return;
        timedOut = true;
        requestAbort();
      }, options.timeoutMs),
    );

    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}
