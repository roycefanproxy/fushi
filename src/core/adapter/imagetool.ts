// The platform's image tool (genericity §4.3.2 `ImageTools`, until the platform port of PR 6 holds it), shared
// by every image fushid decodes: a session's image before `send_image` uploads it (./imagesend.ts) and
// someone's image `view_image` opens (./images.ts). One image is decoded and written again as PNG or JPEG,
// its long edge scaled down on request, or its pixel size read. macOS has `sips` (/usr/bin/sips); elsewhere
// there is none yet (`kind: "none"`), so nothing is re-encoded and `send_image` isn't offered. Linux supplies
// its own later.
//
// The decoder parses bytes someone else made, so it never runs with fushid's rights (safeguards §2.8): each
// call runs under the runner's Seatbelt sandbox (src/core/manifests/sandbox.ts, `macSandbox`) with no
// network, writes only in the call's own temp folder (and the temp files `sips` itself makes in the user
// temp folder, by their name's shape: `<UUID>` and `.<UUID>-<suffix>`, nothing else there), and file
// contents read nowhere in the home, other volumes, the shared user folder, `/var/folders` or `/tmp` but
// that temp folder and those temp files (plus `readDenies`, FUSHI's runtime home when it lies elsewhere).
// It execs nothing but its own program and can't reach LaunchServices (so it can't open an app). System
// frameworks and fonts stay readable. The SVG renderer (resvg, `platformSvgTool`) runs in the same sandbox. A call the sandbox refuses, or a system with no user temp folder to
// name, fails: nothing is decoded unsandboxed.
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { hasControlChar } from "../manifests/passthrough.ts";
import { macSandbox, type RunnerSandbox } from "../manifests/sandbox.ts";
import { type SpawnOptions, type SpawnResult, spawnProcess } from "../process/spawn.ts";
import type { Secrets } from "../secrets/file.ts";
import { pathForms } from "../sessions/fspaths.ts";
import { secretReadDenies } from "../sessions/profiles.ts";

/** What the tool writes: PNG or JPEG to send, BMP (uncompressed pixels) for fushid to read itself. */
export type ImageFormat = "png" | "jpeg" | "bmp";

export interface ReencodeOptions {
  format: ImageFormat;
  /** Scale so the long edge is this many pixels (only ever asked to shrink). Absent: keep the size. */
  maxEdge?: number;
  /** JPEG quality, 1 to 100. */
  quality?: number;
}

export interface ImageTool {
  readonly kind: "sips" | "none";
  /**
   * Decodes `input` and writes a fresh encoding of its pixels to `output`, both in the same private folder
   * (the call's sandbox writes only there). True when the tool ran cleanly; the caller checks what it wrote.
   * Never throws.
   */
  reencode(input: string, output: string, o: ReencodeOptions, signal?: AbortSignal): Promise<boolean>;
  /** The pixel size of `input` as the decoder reads it, or undefined. Never throws. */
  size(input: string, signal?: AbortSignal): Promise<{ width: number; height: number } | undefined>;
}

export const SIPS = "/usr/bin/sips";
export const REENCODE_TIMEOUT_MS = 20_000;
/**
 * A decoder's resident memory, at most, summed over its process group (sips, ffmpeg, resvg): past it the
 * group is killed. A crafted image or SVG can ask for a huge canvas; this keeps the machine's memory.
 */
export const IMAGE_TOOL_MAX_RSS_BYTES = 1024 * 1024 * 1024;

export interface PlatformImageToolOptions {
  secrets: () => Secrets;
  platform?: NodeJS.Platform;
  spawn?: (argv: readonly string[], options: SpawnOptions) => Promise<SpawnResult>;
  timeoutMs?: number;
  /** The sandbox each call runs in (tests); macOS's Seatbelt runner by default. */
  sandbox?: RunnerSandbox;
  /** The user temp folder `sips` writes its own temp files in (`getconf DARWIN_USER_TEMP_DIR` by default). */
  userTempDir?: () => Promise<string | undefined>;
  /** More folders whose contents the decoder never reads (FUSHI's runtime home when it is outside the home). */
  readDenies?: readonly string[];
  /** The decoder's memory cap (tests): IMAGE_TOOL_MAX_RSS_BYTES by default. */
  maxRssBytes?: number;
}

/**
 * One decoder command, run in the image tool's sandbox: its argv with every file it touches inside `dir`.
 * Undefined when it couldn't run (no sandbox here, a path the profile can't name, the spawn failed).
 */
export type SandboxedRun = (
  argv: readonly string[],
  dir: string,
  signal?: AbortSignal,
) => Promise<SpawnResult | undefined>;

/**
 * The runner every image decoder goes through (`sips` here, ffmpeg for the sticker library's frames,
 * src/core/stickers/frames.ts): the program under `sandbox` (macOS's Seatbelt runner by default; anywhere
 * else none unless one is passed, so nothing runs: fail closed) with a write scope of `dir` and
 * `imageToolRules`, through the spawn helper with the allowlisted environment. ffmpeg needs no temp file
 * outside its folder (probed 2026-11-20); `sips`'s own are the two name shapes the rules allow.
 */
export function sandboxedRunner(o: PlatformImageToolOptions): SandboxedRun {
  const sandbox = o.sandbox ?? ((o.platform ?? process.platform) === "darwin" ? macSandbox() : undefined);
  const spawn = o.spawn ?? spawnProcess;
  let temp: Promise<string | undefined> | undefined;
  const userTemp = () => {
    temp ??= (o.userTempDir ?? (() => darwinUserTemp(o.secrets)))().catch(() => undefined);
    return temp;
  };
  return async (argv, dir, signal) => {
    if (!sandbox) return undefined;
    try {
      const real = realpathSync(dir);
      const program = argv[0] ?? "";
      const rules = imageToolRules(real, await userTemp(), o.readDenies ?? [], [
        ...new Set([program, realOr(program)]),
      ]);
      if (!rules) return undefined;
      const prepared = await sandbox.prepare(argv, [], { writes: [real], rules });
      if ("refused" in prepared) return undefined;
      try {
        return await spawn(prepared.argv, {
          env: { kind: "allowlist" },
          secrets: o.secrets(),
          timeoutMs: o.timeoutMs ?? REENCODE_TIMEOUT_MS,
          maxRssBytes: o.maxRssBytes ?? IMAGE_TOOL_MAX_RSS_BYTES,
          capture: { bytes: 4096 },
          stderrCapture: { bytes: 4096 },
          ...(signal ? { signal } : {}),
        });
      } finally {
        await prepared.finish();
      }
    } catch {
      return undefined;
    }
  };
}

/** The image tool this system has: `sips` under Seatbelt on macOS, none elsewhere. */
export function platformImageTool(o: PlatformImageToolOptions): ImageTool {
  if ((o.platform ?? process.platform) !== "darwin") return NO_IMAGE_TOOL;
  const sandboxed = sandboxedRunner(o);
  const run = (args: readonly string[], dir: string, signal?: AbortSignal) =>
    sandboxed([SIPS, ...args], dir, signal);
  return {
    kind: "sips",
    async reencode(input, output, r, signal) {
      if (dirname(input) !== dirname(output)) return false;
      const res = await run(
        [
          ...(r.maxEdge !== undefined ? ["-Z", String(Math.max(1, Math.floor(r.maxEdge)))] : []),
          "-s",
          "format",
          r.format,
          ...(r.format === "jpeg" ? ["-s", "formatOptions", String(r.quality ?? 85)] : []),
          input,
          "--out",
          output,
        ],
        dirname(input),
        signal,
      );
      return res?.exitCode === 0;
    },
    async size(input, signal) {
      const res = await run(["-g", "pixelWidth", "-g", "pixelHeight", input], dirname(input), signal);
      if (res?.exitCode !== 0) return undefined;
      const w = /pixelWidth:\s*(\d+)/.exec(res.stdout.text)?.[1];
      const h = /pixelHeight:\s*(\d+)/.exec(res.stdout.text)?.[1];
      return w && h ? { width: Number(w), height: Number(h) } : undefined;
    },
  };
}

/** A path by its real path (a symlinked program, such as Homebrew's ffmpeg); as given when it can't be resolved. */
function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** A folder a Seatbelt string can name: absolute, real, no quote, backslash, control character or `..`. */
const nameable = (d: string) =>
  d.startsWith("/") && d !== "/" && !/["\\]/.test(d) && !hasControlChar(d) && !d.split("/").includes("..");

/**
 * The image tool's own Seatbelt rules, after the call's write scope (`dir`): file contents read nowhere in
 * the home, `/Volumes`, `/Users/Shared`, `/private/var/folders`, `/private/tmp`, the owner's credentials
 * outside the home (src/core/sessions/profiles.ts `secretReadDenies`: the system Keychains, the Kerberos
 * keytab) or `readDenies` but `dir`;
 * `sips`'s own temp files in the user temp folder (`<UUID>` and `.<UUID>-<suffix>`, read and written); no
 * program run but `exec` (the tool itself, by the path given and its real path); no LaunchServices.
 * Undefined when a path can't be named safely or there is no user temp folder: the call then doesn't run.
 */
export function imageToolRules(
  dir: string,
  userTemp: string | undefined,
  readDenies: readonly string[],
  exec: readonly string[],
): string[] | undefined {
  let home: string;
  try {
    home = realpathSync(homedir());
  } catch {
    return undefined;
  }
  const inHome = (p: string) => p === home || p.startsWith(`${home}/`);
  const secrets = secretReadDenies(home)
    .flatMap((p) => pathForms(p))
    .filter((p) => !inHome(p) && nameable(p));
  const denies = [
    ...new Set([
      home,
      "/Volumes",
      "/Users/Shared",
      "/private/var/folders",
      "/private/tmp",
      ...secrets,
      ...readDenies,
    ]),
  ];
  if (!nameable(dir) || !denies.every(nameable) || !userTemp) return undefined;
  if (exec.length === 0 || !exec.every(nameable)) return undefined;
  const t = userTemp.replace(/\/+$/, "");
  // A plain path only (letters, digits, `_`, `-`, `.`, `/`), each dot matched literally: Seatbelt's regular
  // expressions know no `{n}` counts and no escapes, so the UUID is spelt out by character class.
  if (!nameable(t) || !/^[A-Za-z0-9_./-]+$/.test(t)) return undefined;
  const base = t.replace(/\./g, "[.]");
  const h4 = "[0-9A-F][0-9A-F][0-9A-F][0-9A-F]";
  const uuid = `${h4}${h4}-${h4}-${h4}-${h4}-${h4}${h4}${h4}`;
  const own = `(regex #"^${base}/${uuid}$" #"^${base}/[.]${uuid}-[A-Za-z0-9]+$")`;
  return [
    `(deny file-read-data ${denies.map((d) => `(subpath "${d}")`).join(" ")})`,
    `(allow file-read-data (subpath "${dir}") ${own})`,
    `(allow file-write* ${own})`,
    // It runs only its own program (by the path given and its real path): no shell, no other tool.
    "(deny process-exec*)",
    `(allow process-exec ${exec.map((e) => `(literal "${e}")`).join(" ")})`,
    // Nor can it ask LaunchServices to open an app or a URL.
    '(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name-prefix "com.apple.lsd."))',
  ];
}

/** macOS's per-user temp folder, by its real path (`getconf DARWIN_USER_TEMP_DIR`). */
async function darwinUserTemp(secrets: () => Secrets): Promise<string | undefined> {
  const r = await spawnProcess(["/usr/bin/getconf", "DARWIN_USER_TEMP_DIR"], {
    env: { kind: "allowlist" },
    secrets: secrets(),
    timeoutMs: 5_000,
  });
  const out = r.stdout.text.trim();
  return r.exitCode === 0 && out.startsWith("/") ? realpathSync(out) : undefined;
}

/** Where resvg is looked for: Homebrew's, then /usr/local's. */
export const RESVG_DIRS: readonly string[] = ["/opt/homebrew/bin", "/usr/local/bin"];
/** What the session is told when there is no resvg. */
export const RESVG_MISSING =
  "an SVG can't be rendered here: install resvg (`brew install resvg`; ask for it with workspace_request)";

export type SvgRender = { ok: true } | { ok: false; reason: string };

/**
 * The SVG renderer (safeguards §2.8): resvg, run like `sips` through `sandboxedRunner` (no network, writes
 * only in the call's folder, file contents read nowhere in the home, other volumes or the temp folders but
 * that folder, so only the SVG itself and the system's fonts and libraries; nothing exec'd but resvg; no
 * LaunchServices). resvg fetches nothing over the network in any case.
 */
export interface SvgTool {
  readonly kind: "resvg" | "none";
  /**
   * Renders `input` (an SVG fushid checked, ./svg.ts) to the PNG `output`, fitted in `size` (both edges are
   * given, so nothing the SVG says can make the canvas bigger), on white, both in the same private folder.
   * Never throws.
   */
  render(
    input: string,
    output: string,
    size: { width: number; height: number },
    signal?: AbortSignal,
  ): Promise<SvgRender>;
}

/**
 * The resvg binary: the first of `dirs` holding one, by its real path (Homebrew's link resolved), a regular
 * file this user may run. Looked up at each render, so one installed meanwhile is found.
 */
export function findResvg(dirs: readonly string[] = RESVG_DIRS): string | undefined {
  for (const d of dirs) {
    try {
      const r = realpathSync(join(d, "resvg"));
      if (!lstatSync(r).isFile()) continue;
      accessSync(r, constants.X_OK);
      return r;
    } catch {}
  }
  return undefined;
}

/** The SVG renderer this system has: resvg under the image tool's Seatbelt sandbox on macOS, none elsewhere. */
export function platformSvgTool(
  o: PlatformImageToolOptions & {
    resvgDirs?: readonly string[];
    /** Told once per resvg binary, at its first use, which version it is. */
    log?: (line: string) => void;
  },
): SvgTool {
  if ((o.platform ?? process.platform) !== "darwin" && !o.sandbox) return NO_SVG_TOOL;
  const sandboxed = sandboxedRunner(o);
  const logged = new Set<string>();
  return {
    kind: "resvg",
    async render(input, output, size, signal) {
      if (dirname(input) !== dirname(output)) return { ok: false, reason: "the SVG couldn't be rendered" };
      const resvg = findResvg(o.resvgDirs);
      if (!resvg) return { ok: false, reason: RESVG_MISSING };
      if (o.log && !logged.has(resvg)) {
        logged.add(resvg);
        const v = await sandboxed([resvg, "--version"], dirname(input), signal);
        const version = v?.exitCode === 0 ? v.stdout.text.trim().slice(0, 40) : "(its version unread)";
        o.log(`svg: resvg ${version} at ${resvg}`);
      }
      const res = await sandboxed(
        [
          resvg,
          "--width",
          String(Math.max(1, Math.floor(size.width))),
          "--height",
          String(Math.max(1, Math.floor(size.height))),
          "--background",
          "white",
          // Relative references resolve only in the call's folder (and the check refused them anyway).
          "--resources-dir",
          dirname(input),
          input,
          output,
        ],
        dirname(input),
        signal,
      );
      if (res?.exitCode === 0) return { ok: true };
      if (res?.memoryExceeded) return { ok: false, reason: "the SVG took too much memory to render" };
      // resvg's own message names what it couldn't parse; one line of it, never a path outside the folder.
      const line = res?.stderr.text
        .split("\n")
        .find((l) => /^Error/i.test(l.trim()))
        ?.trim()
        .slice(0, 200);
      return {
        ok: false,
        reason: res?.timedOut
          ? "the SVG took too long to render"
          : `the SVG couldn't be rendered${line ? ` (${line.split(dirname(input)).join("…")})` : ""}`,
      };
    },
  };
}

/** No SVG renderer: an SVG is refused. */
export const NO_SVG_TOOL: SvgTool = {
  kind: "none",
  render: async () => ({ ok: false, reason: RESVG_MISSING }),
};

/** No image tool on this system: nothing is re-encoded, so nothing is sent. */
export const NO_IMAGE_TOOL: ImageTool = {
  kind: "none",
  reencode: async () => false,
  size: async () => undefined,
};
