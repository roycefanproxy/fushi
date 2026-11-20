// What a test's machine can't do when the tests themselves run inside a FUSHI coding session's sandbox:
// apply a macOS sandbox to a child (macOS refuses to nest them: `sandbox_apply: Operation not
// permitted`), or use localhost ports (the coding sandbox closes them: they would reach every local
// service). Each is a reason to skip, or false; tests that need one skip there, and say why. The owner's
// checkout and the pre-deploy run still run them.
import { existsSync } from "node:fs";
import { spawnProcess } from "../../src/core/process/spawn.ts";

const run = (argv: string[]) =>
  spawnProcess(argv, { env: { kind: "allowlist" }, secrets: new Map(), timeoutMs: 10_000 });

async function realSandbox(): Promise<string | false> {
  if (process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec"))
    return "needs macOS sandbox-exec";
  const r = await run(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]);
  return r.exitCode === 0 ? false : "a sandbox can't be applied inside this one (a coding session's sandbox)";
}

async function loopback(): Promise<string | false> {
  const js =
    "require('net').createServer().listen(0,'127.0.0.1',function(){this.close()}).on('error',()=>process.exit(1))";
  const r = await run([process.execPath, "-e", js]);
  return r.exitCode === 0 ? false : "localhost ports are closed here (a coding session's sandbox)";
}

/** Why the real macOS sandbox can't run here, or false. */
export const NO_REAL_SANDBOX = await realSandbox();
/** Why localhost ports can't be used here, or false. */
export const NO_LOOPBACK = await loopback();
