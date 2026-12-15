// Goldens of the sandbox profiles FUSHI writes itself (test/support/golden.ts): the manifest runner's
// Seatbelt profile (src/core/manifests/sandbox.ts) as the runner builds it for a call, and a setup step's
// profile (src/core/workspace/setup.ts `setupProfile`) for a registered repo's tree. The runner's calls go
// through the real macOS sandbox's `prepare` (it only builds the argv and starts the host proxy, so this
// runs on Linux too) and stop there: nothing is run.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AuditLog } from "../src/core/audit/index.ts";
import {
  macSandbox,
  type RunnerSandbox,
  runTool,
  seatbeltProfile,
  ToolSpec,
} from "../src/core/manifests/index.ts";
import { openRegistry } from "../src/core/registry/index.ts";
import { setupEnv, setupProfile } from "../src/core/workspace/setup.ts";
import { waitUntil } from "./support/clock.ts";
import { approve, world } from "./support/coding-world.ts";
import { assertGolden, Normaliser, sbplGolden, tempUnderTmp } from "./support/golden.ts";

tempUnderTmp();

/** A uid of the right shape for the profiles that name one (setup's pnpm lock folders). */
const UID = 501;

const tool = (over: Record<string, unknown>) =>
  ToolSpec.parse({
    description: "A golden fixture tool.",
    timeoutMs: 10_000,
    cap: { bytes: 4096, lines: 50 },
    dataClass: "aggregate",
    profiles: ["owner"],
    ...over,
  });

/** The runner's call as the sandbox was asked to prepare it, then refused before anything runs. */
async function prepared(spec: ToolSpec, args: unknown) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fushi-golden-sb-")));
  const home = join(root, "home");
  mkdirSync(join(home, ".cache", "acme"), { recursive: true });
  const callTmp = join(root, "calls");
  mkdirSync(callTmp);
  const seen: Array<{ argv: string[]; env: Record<string, string> }> = [];
  const real = macSandbox();
  const recording: RunnerSandbox = {
    kind: real.kind,
    ...(real.writeScopes ? { writeScopes: true } : {}),
    async prepare(argv, hosts, options) {
      const p = await real.prepare(argv, hosts, options);
      if ("refused" in p) return p;
      seen.push({ argv: p.argv, env: p.env });
      await p.finish();
      return { refused: "golden: recorded, not run" };
    },
  };
  await runTool(spec, args, {
    repos: { repos: [] },
    secrets: new Map(),
    audit: new AuditLog(openRegistry(join(root, "r.sqlite"))),
    actor: "s1",
    baseEnv: { PATH: "/usr/bin:/bin" },
    ownerPath: undefined,
    homes: { home, fushiHome: join(home, ".fushi") },
    tmpRoot: callTmp,
    sandbox: recording,
  });
  const call = seen[0];
  if (!call) throw new Error(`the runner never prepared ${spec.name}`);
  const n = new Normaliser().path(callTmp, "<call-tmp>").path(home, "<home>").path(root, "<root>");
  // A call's profile names its own nonce in each deny's message (src/core/manifests/sandbox.ts `denyTag`).
  const tidy = (s: string) =>
    n
      .text(s)
      .replace(/fushi-call-[A-Za-z0-9]{6}/g, "fushi-call-<random>")
      .replace(/fushi:[0-9a-f]{12} /g, "fushi:<nonce> ");
  const [exe, flag, profile, ...rest] = call.argv;
  const head = [
    `; argv: ${[exe, flag, "<profile>", ...rest].map((a) => tidy(a ?? "")).join(" ")}`,
    ...Object.keys(call.env)
      .sort()
      .map((k) => `; env: ${k}=${tidy(call.env[k] ?? "")}`),
  ];
  return `${head.join("\n")}\n${sbplGolden(tidy(profile ?? ""), n)}`;
}

describe("goldens: the manifest runner's Seatbelt profiles", () => {
  it("the default profile (no hosts, no write scope)", () => {
    assertGolden("seatbelt/default.sb", sbplGolden(seatbeltProfile(), new Normaliser()));
  });

  it("a tool with hosts: the proxy's one port, its variables", async () => {
    const spec = tool({
      name: "acme_stats",
      args: { service: { type: "pattern", regex: "[a-z0-9-]+", maxLen: 60 } },
      command: ["metrics-cli", "query", "--service={service}"],
      hosts: ["metrics.example.internal", "*.logs.example.internal"],
    });
    assertGolden("seatbelt/tool-with-hosts.sb", await prepared(spec, { service: "checkout" }));
  });

  it("a passthrough tool with writable folders: writes only there and in its call's temp folder", async () => {
    const spec = tool({
      name: "acme_read",
      command: ["/opt/acmecli/bin/acme"],
      dataClass: "user-level",
      writable: ["~/.cache/acme"],
      hosts: ["api.acme.example.internal"],
      passthrough: {
        globalFlags: { value: ["--region"], bare: ["--verbose"] },
        allow: [["logs", "search"]],
        denyFlags: ["--output"],
      },
    });
    assertGolden("seatbelt/passthrough-writable.sb", await prepared(spec, { argv: ["logs", "search"] }));
  });

  it("a tool with no hosts: no network at all", async () => {
    const spec = tool({
      name: "ticket_get",
      args: { id: { type: "pattern", regex: "TCK-[0-9]{4,8}", maxLen: 12 } },
      command: ["ticket-cli", "get", "{id}"],
    });
    assertGolden("seatbelt/tool-no-hosts.sb", await prepared(spec, { id: "TCK-1234" }));
  });

  it("a tool that declares `keychain` and `credentials` (the guide's `gh`): the Keychain's services, `security`, the Keychains' files and its credential file", async () => {
    const spec = tool({
      name: "vault_get",
      args: { item: { type: "pattern", regex: "[a-z0-9-]+", maxLen: 60 } },
      command: ["vault-cli", "get", "{item}"],
      keychain: true,
      credentials: ["~/.config/gh/hosts.yml"],
    });
    assertGolden("seatbelt/tool-keychain.sb", await prepared(spec, { item: "deploy-token" }));
  });
});

describe("goldens: a setup step's Seatbelt profile (a registered repo's tree)", () => {
  it("install (the proxy's port) and build (no network) steps, with their variables", async () => {
    const w = await world({
      fakeGit: true,
      monoExtra: `    setup:
      - name: install
        kind: install
        command: [pnpm, install, --frozen-lockfile]
        hosts: [registry.example.internal]
      - name: gen
        kind: build
        command: [pnpm, gen:protocol]
`,
    });
    await approve(w);
    await waitUntil(() => w.runner.calls.length === 2, 30_000);
    const places = w.runner.calls[0]?.places;
    if (!places) throw new Error("no setup places");
    const n = new Normaliser()
      .path(places.tree, "<tree>")
      .path(w.mono, "<checkout>")
      .path(w.home, "<home>")
      .path(w.root, "<root>");
    const placesLines = Object.entries(places)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `; places.${k}: ${n.text(String(v))}`);
    const envLines = (env: Record<string, string>) =>
      Object.keys(env)
        .sort()
        .map((k) => `; env: ${k}=${n.text(env[k] ?? "")}`);
    const port = 41234;
    const install = setupProfile(places, port, UID);
    const build = setupProfile(places, undefined, UID);
    assertGolden(
      "setup/install-step.sb",
      [
        ...placesLines,
        ...envLines(setupEnv(places.cache, { kind: "install" }, false, port)),
        sbplGolden(install, n),
      ].join("\n"),
    );
    assertGolden(
      "setup/build-step.sb",
      [
        ...placesLines,
        ...envLines(setupEnv(places.cache, { kind: "build" }, false)),
        sbplGolden(build, n),
      ].join("\n"),
    );
  });
});
