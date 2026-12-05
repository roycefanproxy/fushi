// fushid's check, at each start, that launchd will start it again. Any program can ask launchd to disable a
// job of the owner's, from inside the runner's sandbox too (a re-signed copy of `launchctl`, or a program
// speaking launchd's protocol: launchd doesn't ask the caller's sandbox; safeguards §8), and a disabled job
// stays disabled: after the next login or restart, fushid wouldn't start. So fushid asks launchd whether its
// own LaunchAgent is disabled, and tells the owner once, until it is enabled again.
import { spawnProcess } from "../core/process/spawn.ts";
import { LABEL_PREFIX } from "./status.ts";

/** launchd's command line, by its absolute path (never looked up on the PATH). */
export const LAUNCHCTL = "/bin/launchctl";

/** The notice's slot: one notice while the job stays disabled (src/core/audit/once.ts). */
export const DISABLED_SLOT = "launchagent-disabled";

/**
 * What `launchctl print-disabled gui/<uid>` says of `label`: true when disabled (`=> disabled`, or `=> true`
 * on older macOS), false when enabled, undefined when it isn't listed.
 */
export function disabledIn(output: string, label: string): boolean | undefined {
  for (const line of output.split("\n")) {
    const m = line.match(/^\s*"([^"]+)"\s*=>\s*(\S+)/);
    if (m?.[1] === label) return m[2] === "disabled" || m[2] === "true";
  }
  return undefined;
}

/** The owner's line about a disabled LaunchAgent. */
export function disabledNotice(label: string, uid: number): string {
  return `Your LaunchAgent ${label} is disabled, so launchd won't start FUSHI after your next login or restart. If you didn't disable it, a program did: any program can ask launchd to. To enable it again: \`launchctl enable gui/${uid}/${label}\`.`;
}

export interface LaunchAgentCheck {
  persona: string;
  uid: number;
  /** One notice per state (`claim` again only after a `clear`). */
  once: { claim(slot: string, content: string): boolean; clear(slot: string): void };
  tell: (text: string) => void;
  log: (message: string) => void;
  /** `launchctl print-disabled` (tests replace it). */
  printDisabled?: (uid: number) => Promise<{ code: number | null; stdout: string }>;
}

/** Asks launchd whether fushid's own LaunchAgent is disabled; tells the owner once if so. */
export async function checkLaunchAgent(o: LaunchAgentCheck): Promise<boolean | undefined> {
  const label = `${LABEL_PREFIX}${o.persona}`;
  const print =
    o.printDisabled ??
    (async (uid: number) => {
      const r = await spawnProcess([LAUNCHCTL, "print-disabled", `gui/${uid}`], {
        env: { kind: "allowlist" },
        secrets: new Map(),
        timeoutMs: 10_000,
        capture: { bytes: 262_144 },
      });
      return { code: r.error === undefined ? r.exitCode : null, stdout: r.stdout.text };
    });
  const r = await print(o.uid);
  if (r.code !== 0) {
    o.log(`launchagent: launchd didn't say whether ${label} is disabled (exit ${r.code})`);
    return undefined;
  }
  const disabled = disabledIn(r.stdout, label);
  if (disabled !== true) {
    o.once.clear(DISABLED_SLOT);
    return disabled;
  }
  o.log(`launchagent: ${label} is disabled: launchd won't start fushid at the next login`);
  if (o.once.claim(DISABLED_SLOT, label)) o.tell(disabledNotice(label, o.uid));
  return true;
}
