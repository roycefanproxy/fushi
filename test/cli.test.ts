// T15: the `fushi` command against a real console socket (walkthrough fushi-command.md journeys a–i):
// status, sessions, approvals, the kill switch, memory, jobs, `secret set`, `doctor`, help; every
// subcommand through the socket; state-changing ones with an idempotency key, retried after a dropped
// connection without acting twice; doctor failing on loose permissions.
import assert from "node:assert/strict";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { spawnProcess } from "../src/core/process/spawn.ts";
import { loadSecrets } from "../src/core/secrets/file.ts";
import { cli, ID, nowhere, SocketProxy, type World, world } from "./support/cli-world.ts";
import { waitUntil } from "./support/clock.ts";

const worlds: World[] = [];
async function w0(o: Parameters<typeof world>[0] = {}): Promise<World> {
  const w = await world(o);
  worlds.push(w);
  return w;
}
after(async () => {
  for (const w of worlds) await w.close().catch(() => {});
});

describe("a. first run: limited start, doctor, secret set", () => {
  it("a.2 doctor on a limited start warns and names the missing secret; exit 0", async () => {
    // A fushid from before repo clones, too: no repos.list, so no clone rows.
    const w = await w0({ secret: false, repos: false });
    const r = await cli(w.paths, ["doctor"]);
    assert.equal(r.code, 0);
    assert.match(
      r.out[0] ?? "",
      /^warn secrets permissions: .*fushi\.env doesn't exist yet \(limited start\)$/,
    );
    assert.match(r.out[1] ?? "", /^ok {3}socket permissions: /);
    assert.match(r.out[2] ?? "", /^ok {3}daemon reachable: fushid 0\.1\.0, protocol 1$/);
    assert.match(
      r.out[3] ?? "",
      /^warn daemon state: limited start: missing BOT_SECRET\. Run: fushi secret set BOT_SECRET$/,
    );
    assert.ok(!r.out.some((l) => l.includes("repo clones")), r.out.join("\n"));
  });

  it("a.3–6 secret set: hidden prompt, stored 0600 in a 0700 folder, the adapter starts; never echoed", async () => {
    const w = await w0({ secret: false });
    const r = await cli(w.paths, ["secret", "set", "BOT_SECRET"], {
      interactive: true,
      secret: "fresh-value-123",
    });
    assert.equal(r.code, 0);
    assert.deepEqual(r.io.prompts, ["Value for BOT_SECRET (typing is hidden):"]);
    assert.match(r.out[0] ?? "", /^Stored BOT_SECRET at .+\. Starting fake…$/);
    assert.equal(r.out[1], "fake connected.");
    assert.ok(!r.io.written.includes("fresh-value-123") && !r.err.join("").includes("fresh-value-123"));
    assert.equal(loadSecrets(w.paths.secretsDir, w.paths.secretsFile)?.get("BOT_SECRET"), "fresh-value-123");
    const audit = w.db.prepare("SELECT refs, reason FROM audit").all() as Array<{
      refs: string | null;
      reason: string | null;
    }>;
    assert.ok(!JSON.stringify(audit).includes("fresh-value-123"), "never in the audit log");
  });

  it("a.6′ a wrong secret: the adapter's error, exit 1", async () => {
    const w = await w0({ secret: false });
    w.adapter.fail = "auth failed";
    const r = await cli(w.paths, ["secret", "set", "BOT_SECRET"], { secret: "wrong-value" });
    assert.equal(r.code, 1);
    assert.equal(r.out.at(-1), "fake failed: auth failed. Run fushi secret set BOT_SECRET again.");
  });

  it("a.3′ a value as an argument is refused before anything is sent; 3‴ empty; 3⁗ no name", async () => {
    const w = await w0({ secret: false });
    const proxy = await SocketProxy.start(w.home, w.paths.socketFile);
    const arg = await cli(w.paths, ["secret", "set", "BOT_SECRET", "s3cret"], { socketFile: proxy.path });
    assert.equal(arg.code, 2);
    assert.equal(
      arg.err[0],
      "The value is read from the terminal, never an argument: it would stay in your shell history. Nothing was stored.",
    );
    assert.equal(proxy.seen.length, 0, "nothing sent");
    const empty = await cli(w.paths, ["secret", "set", "BOT_SECRET"], { socketFile: proxy.path });
    assert.deepEqual([empty.code, empty.err], [1, ["Nothing was stored."]]);
    assert.equal(proxy.of("secrets.set").length, 0);
    const none = await cli(w.paths, ["secret", "set"], { socketFile: proxy.path });
    assert.deepEqual(
      [none.code, none.err],
      [2, ["usage: fushi secret set <NAME>", "Missing now: BOT_SECRET"]],
    );
    await proxy.close();
  });

  it("a.3″ (Q1) one line from a pipe, the real command as a child process", async () => {
    const w = await w0({ secret: false });
    const main = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
    const r = await spawnProcess([process.execPath, main, "secret", "set", "BOT_SECRET"], {
      env: { kind: "allowlist", extra: ["FUSHI_HOME"] },
      secrets: new Map(),
      baseEnv: { ...process.env, FUSHI_HOME: w.home },
      timeoutMs: 20_000,
      input: "piped-value-42\nignored second line\n",
    });
    assert.equal(r.exitCode, 0, r.stderr.text);
    assert.match(r.stdout.text, /Stored BOT_SECRET at .+\. Starting fake…\nfake connected\.\n/);
    assert.ok(!r.stdout.text.includes("piped-value-42"));
    assert.equal(loadSecrets(w.paths.secretsDir, w.paths.secretsFile)?.get("BOT_SECRET"), "piped-value-42");
  });

  it("a.2′ fushid not running: doctor fails it; any other command exits 3", async () => {
    const p = nowhere();
    const d = await cli(p, ["doctor"]);
    assert.equal(d.code, 1);
    assert.ok(
      d.out.some((l) =>
        /^FAIL daemon reachable: fushid isn't running \(no socket at .*fushid\.sock\)\.?$/.test(l),
      ),
    );
    const s = await cli(p, ["status"]);
    assert.equal(s.code, 3);
    assert.match(s.err[0] ?? "", /^fushid isn't running/);
  });
});

describe("b. status", () => {
  it("b.1 the state in words; b.1′ stopped; b.1″ --json", async () => {
    const w = await w0({
      packs: () => ({
        loaded: [{ name: "git", version: "0.1.0", tools: 3, skills: 0, docs: 0, alertSources: 0 }],
        refused: [],
      }),
    });
    const r = await cli(w.paths, ["status"]);
    assert.equal(r.code, 0);
    assert.match(
      r.out[0] ?? "",
      /^fushid 0\.1\.0 · schema \d+, floor \d+ · persona fushi · up since .+ · protocol 1$/,
    );
    assert.equal(r.out[1], "Running");
    assert.equal(r.out[2], "fake: connected");
    assert.ok(
      r.out.some((l) => l === "Packs: git 0.1.0"),
      r.out.join("\n"),
    );
    await cli(w.paths, ["stop"]);
    const s = await cli(w.paths, ["status"]);
    assert.match(s.out[1] ?? "", /^Stopped since .+ by you on the console \(fushi start to start\)$/);
    const j = await cli(w.paths, ["status", "--json"]);
    const st = JSON.parse(j.out[0] ?? "{}") as { stopped: boolean; packs: unknown[] };
    assert.equal(st.stopped, true);
    assert.equal(st.packs.length, 1);
    await cli(w.paths, ["start"]);
  });

  it("b.2 a refused pack's reason, which can quote the pack, is written out on one line: status and doctor", async () => {
    // A CR, a line break, an escape sequence and a bidi control from a pack's own text: none reaches the
    // terminal as itself, so none can redraw or hide what the line says.
    const reason = 'policy.yaml: Unrecognized key: "SENTINEL-T1\rfine\nnext\u001b[2K\u202Eend"';
    const w = await w0({
      packs: () => ({ loaded: [], refused: [{ name: "acme", reason }] }),
    });
    const written = 'policy.yaml: Unrecognized key: "SENTINEL-T1\\u{D}fine\\u{A}next\\u{1B}[2K\\u{202E}end"';
    const s = await cli(w.paths, ["status"]);
    assert.ok(s.out.includes(`Pack refused: acme: ${written}`), s.out.join("\n"));
    const d = await cli(w.paths, ["doctor"]);
    assert.ok(
      d.out.some((l) => l.includes(`pack acme refused: ${written}`)),
      d.out.join("\n"),
    );
    for (const l of [...s.out, ...d.out])
      assert.ok(![..."\r\n\u001b\u202E"].some((c) => l.includes(c)), JSON.stringify(l));
  });
});

describe("c. sessions", () => {
  it("c.1 the list: ID, chat name, state, label; closed left out; --all keeps them", async () => {
    const w = await w0();
    const r = await cli(w.paths, ["sessions"]);
    assert.deepEqual(r.out, [
      's-7f3a  "Payments oncall"  working          ALR-88123 triage',
      "s-51aa  our DM             waiting for you  checkout retries",
      's-9d10  "Checkout team"    warm             checkout deploy',
      's-0c2e  "Checkout team"    stopped          deploy question',
    ]);
    const all = await cli(w.paths, ["sessions", "--all"]);
    assert.ok(all.out.some((l) => l.includes("old thing") && l.includes("closed")));
  });

  it("c.1″–1‴ --chat by handle or a part of the name; ambiguous: asked on a terminal, listed otherwise", async () => {
    const w = await w0();
    const h = await cli(w.paths, ["sessions", "--chat", "checkout-team"]);
    assert.deepEqual(h.out, [
      's-9d10  "Checkout team"  warm     checkout deploy',
      's-0c2e  "Checkout team"  stopped  deploy question',
    ]);
    const amb = await cli(w.paths, ["sessions", "--chat", "pay"]);
    assert.equal(amb.code, 2);
    assert.deepEqual(amb.err, [
      '2 chats match "pay":',
      '  1. "Payments oncall" (payments-oncall)',
      '  2. "Payouts team" (payouts)',
      "Name one: fushi sessions --chat <handle>.",
    ]);
    const asked = await cli(w.paths, ["sessions", "--chat", "pay"], { interactive: true, answers: ["1"] });
    assert.equal(asked.code, 0);
    assert.ok(asked.io.asked.length === 1);
    assert.ok(asked.out.some((l) => l.includes("ALR-88123 triage")));
    const none = await cli(w.paths, ["sessions", "--chat", "zzz"]);
    assert.equal(none.code, 1);
    assert.match(none.err[0] ?? "", /^No chat/);
  });

  it("c.2 show: the description first, then the entries", async () => {
    const w = await w0();
    const r = await cli(w.paths, ["sessions", "show", "7f3a"]);
    assert.equal(r.code, 0);
    assert.equal(r.out[0], 's-7f3a · "Payments oncall" (group) · working · ALR-88123 triage');
    assert.match(r.out[1] ?? "", /^Started \d\d:\d\d · 6 turns · topic T3$/);
    assert.equal(r.out[2], "Goal: find why checkout-api 5xx rose in region A");
    assert.match(r.out[3] ?? "", /^Last reply \d\d:\d\d: "Error rate is 4\.2%, all from one region"$/);
    assert.equal(r.out[4], "Waiting on: nothing");
    assert.equal(r.out[5], "(31 earlier entries)");
    const waiting = await cli(w.paths, ["sessions", "show", "checkout retries"]);
    assert.ok(
      waiting.out.includes("Waiting on: approval a-7a7a: rm -rf ~/old-build"),
      waiting.out.join("\n"),
    );
  });

  it("c.3 --follow: the description, then each new entry as it arrives; Ctrl+C ends the follow, not the session", async () => {
    const w = await w0();
    const { FakeIo } = await import("./support/cli-world.ts");
    const io = new FakeIo({ interactive: true });
    const run = cli(w.paths, ["sessions", "show", "7f3a", "--follow"], { io });
    await waitUntil(() => io.outLines.some((l) => l.startsWith("[")), 3_000);
    w.hub.publish("session.message", {
      sessionId: ID.triage,
      entry: { entryId: "e9", at: "2026-11-13T14:04:00.000Z", role: "assistant", text: "Rolled back." },
    });
    await waitUntil(() => io.outLines.some((l) => l.includes("Rolled back.")), 3_000);
    io.interrupt();
    const r = await run;
    assert.equal(r.code, 0);
    assert.ok(r.out.includes("Stopped following. The session keeps running."), r.out.join("\n"));
    assert.equal(w.sessions.calls.stop + w.sessions.calls.kill, 0);
  });

  it("c.4–5 stop and start by ID prefix or label words; repeats are no-ops; c.5′ refused while FUSHI is stopped", async () => {
    const w = await w0();
    const r = await cli(w.paths, ["sessions", "stop", "7f3a"]);
    assert.equal(r.code, 0);
    assert.equal(
      r.out[0],
      'Stopped: ALR-88123 triage in "Payments oncall". Interrupted 1 turn · killed 1 tool · dropped 1 reply. fushi sessions start 7f3a resumes it.',
    );
    assert.equal(
      (await cli(w.paths, ["sessions", "stop", "ALR", "triage"])).out[0],
      "Already stopped: ALR-88123 triage.",
    );
    assert.equal((await cli(w.paths, ["sessions", "start", "triage"])).out[0], "Started: ALR-88123 triage.");
    await cli(w.paths, ["stop"]);
    const refused = await cli(w.paths, ["sessions", "start", "0c2e"]);
    assert.deepEqual(
      [refused.code, refused.err],
      [1, ["FUSHI is stopped: fushi start first. Sessions stopped one by one stay stopped."]],
    );
    assert.equal(w.sessions.calls.start, 1);
    await cli(w.paths, ["start"]);
  });

  it("c.4′ ambiguous labels: listed, asked on a terminal; c.7 unknown", async () => {
    const w = await w0();
    const amb = await cli(w.paths, ["sessions", "stop", "checkout"]);
    assert.equal(amb.code, 2);
    assert.deepEqual(amb.err, [
      '2 sessions match "checkout":',
      "  1. s-51aa checkout retries (our DM)",
      '  2. s-9d10 checkout deploy ("Checkout team")',
      "Name one by its ID.",
    ]);
    assert.equal(w.sessions.calls.stop, 0);
    const pick = await cli(w.paths, ["sessions", "stop", "checkout"], { interactive: true, answers: ["2"] });
    assert.equal(pick.code, 0);
    assert.deepEqual(pick.io.asked, ["Which one? [1-2] "]);
    assert.match(pick.out.at(-1) ?? "", /^Stopped: checkout deploy/);
    const cancel = await cli(w.paths, ["sessions", "stop", "checkout"], { interactive: true, answers: [""] });
    assert.notEqual(cancel.code, 0);
    assert.equal(w.sessions.calls.stop, 1);
    const unknown = await cli(w.paths, ["sessions", "stop", "zzzz"]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.err[0] ?? "", /^No session/);
    const short = await cli(w.paths, ["sessions", "stop", "s-7"]);
    assert.notEqual(short.code, 0, "an ID prefix needs 4 characters");
  });

  it("c.6 kill asks first; --yes skips; no terminal and no --yes refuses", async () => {
    const w = await w0();
    const no = await cli(w.paths, ["sessions", "kill", "0c2e"]);
    assert.deepEqual(
      [no.code, no.err],
      [2, ["Refusing to kill without --yes when there's no terminal to ask."]],
    );
    const declined = await cli(w.paths, ["sessions", "kill", "0c2e"], { interactive: true, answers: ["n"] });
    assert.equal(
      declined.io.asked[0],
      'Kill s-0c2e (deploy question, "Checkout team")? It ends for good. [y/N] ',
    );
    assert.equal(w.sessions.calls.kill, 0);
    const yes = await cli(w.paths, ["sessions", "kill", "0c2e", "--yes"]);
    assert.equal(
      yes.out[0],
      "Killed: deploy question. Dropped 2 queued messages · blocked 1 send · denied 1 approval.",
    );
    assert.equal(w.sessions.calls.kill, 1);
  });
});

describe("d. approvals", () => {
  it("d.2 the pending list; d.3–5 decide shows the action, sends the hash, waits for approval.ran", async () => {
    const w = await w0();
    const l = await cli(w.paths, ["approvals"]);
    assert.match(
      l.out[0] ?? "",
      /^a-7a7a {2}risky action · session s-51aa \(checkout retries\) · our DM · expires /,
    );
    assert.equal(l.out[1], "  rm -rf ~/old-build");
    assert.equal(l.out.at(-1), "fushi approvals decide a-7a7a");
    const proxy = await SocketProxy.start(w.home, w.paths.socketFile);
    const d = await cli(w.paths, ["approvals", "decide", "a-7a7a"], {
      interactive: true,
      answers: ["a"],
      socketFile: proxy.path,
    });
    assert.equal(d.code, 0);
    assert.ok(d.out.includes("Action (bash): rm -rf ~/old-build"));
    assert.deepEqual(d.out.slice(-2), ["Approved a-7a7a; running…", "Done."]);
    const sent = proxy.of("approvals.decide")[0];
    assert.equal(sent?.params.actionHash, "a".repeat(64));
    assert.ok(sent?.key, "with an idempotency key");
    await proxy.close();
  });

  it("d.4′ decided meanwhile: already_decided, exit 0 when it matches the choice, 1 otherwise; d.2′ nothing pending", async () => {
    const w = await w0();
    await cli(w.paths, ["approvals", "decide", "a-7a7a", "approve"]);
    const same = await cli(w.paths, ["approvals", "decide", "a-7a7a", "approve"]);
    assert.equal(same.code, 0);
    assert.match(same.out.at(-1) ?? "", /^Already approved on the console at \d\d:\d\d\.$/);
    const other = await cli(w.paths, ["approvals", "decide", "a-7a7a", "deny"]);
    assert.equal(other.code, 1);
    assert.equal((await cli(w.paths, ["approvals"])).out[0], "Nothing is waiting for you.");
    assert.equal(w.approvals.calls.decide, 1);
  });
});

describe("e. the kill switch", () => {
  it("e.1 stop with its effects; e.1′ already; e.3 start; e.3′ already running", async () => {
    const w = await w0();
    const s = await cli(w.paths, ["stop"]);
    assert.match(
      s.out[0] ?? "",
      /^Stopped at .+\. Interrupted 2 turns · killed 1 tool · dropped 3 replies · cancelled 1 approval\. New messages wait for you; no jobs run\. fushi start to start\.$/,
    );
    assert.match((await cli(w.paths, ["stop", "all"])).out[0] ?? "", /^Already stopped since /);
    const st = await cli(w.paths, ["start"]);
    assert.match(st.out[0] ?? "", /^Started at .+ \(stopped .+\)\. Nothing interrupted was resumed\./);
    assert.equal((await cli(w.paths, ["start"])).out[0], "Already running.");
  });
});

describe("f. memory and jobs", () => {
  it("f.1–3 list, show, forget (asks; --yes); f.4 jobs until T13", async () => {
    const w = await w0();
    assert.deepEqual((await cli(w.paths, ["memory"])).out, [
      "persona (2): oncall-handover · deploy-windows",
      "repo:pay (1): retries",
    ]);
    const show = await cli(w.paths, ["memory", "show", "oncall-handover"]);
    assert.ok(show.out.includes("Handover is at 10:00 in the oncall group, every weekday."));
    const ask = await cli(w.paths, ["memory", "forget", "oncall-handover"], {
      interactive: true,
      answers: ["n"],
    });
    assert.equal(ask.io.asked.length, 1);
    assert.equal(w.memory.calls.forget, 0);
    const yes = await cli(w.paths, ["memory", "forget", "oncall-handover", "--yes"]);
    assert.match(yes.out[0] ?? "", /^Forgotten: oncall-handover \("Handover is at 10:00/);
    assert.equal(w.memory.calls.forget, 1);
    const jobs = await cli(w.paths, ["jobs"]);
    assert.deepEqual([jobs.code, jobs.err], [1, ["Jobs arrive with the scheduler (T13)."]]);
  });
});

describe("g. a dropped connection: a retry never acts twice", () => {
  const cases: Array<{ argv: string[]; method: string; count: (w: World) => number }> = [
    { argv: ["sessions", "stop", "7f3a"], method: "sessions.stop", count: (w) => w.sessions.calls.stop },
    {
      argv: ["approvals", "decide", "a-7a7a", "approve"],
      method: "approvals.decide",
      count: (w) => w.approvals.calls.decide,
    },
    {
      argv: ["memory", "forget", "deploy-windows", "--yes"],
      method: "memory.forget",
      count: (w) => w.memory.calls.forget,
    },
    { argv: ["stop"], method: "daemon.stop", count: (w) => w.hooks.dropSends },
  ];
  for (const c of cases)
    for (const when of ["before", "after"] as const)
      it(`${c.method}: dropped ${when} the commit, retried with the same key, done once`, async () => {
        const w = await w0();
        const proxy = await SocketProxy.start(w.home, w.paths.socketFile);
        proxy.drop(c.method, when);
        const r = await cli(w.paths, c.argv, { socketFile: proxy.path });
        assert.equal(r.code, 0, r.err.join("\n"));
        const sent = proxy.of(c.method);
        assert.equal(sent.length, 2, "sent twice");
        assert.ok(sent[0]?.key && sent[0].key === sent[1]?.key, "with one key");
        assert.equal(c.count(w), 1, "done once");
        await proxy.close();
      });

  it("secrets.set too: dropped after the commit, stored once", async () => {
    const w = await w0();
    const proxy = await SocketProxy.start(w.home, w.paths.socketFile);
    proxy.drop("secrets.set", "after");
    const r = await cli(w.paths, ["secret", "set", "OTHER_SECRET"], {
      secret: "v-123456",
      socketFile: proxy.path,
    });
    assert.equal(r.code, 0, r.err.join("\n"));
    const sent = proxy.of("secrets.set");
    assert.equal(sent.length, 2);
    assert.equal(sent[0]?.key, sent[1]?.key);
    const rows = w.db.prepare("SELECT count(*) AS n FROM audit WHERE kind = 'secrets.set'").get() as {
      n: number;
    };
    assert.ok(rows.n <= 1);
    assert.equal(loadSecrets(w.paths.secretsDir, w.paths.secretsFile)?.get("OTHER_SECRET"), "v-123456");
    await proxy.close();
  });

  it("g.5 fushid stays down: exit 3 and a line saying it may or may not have been done", async () => {
    const w = await w0();
    const proxy = await SocketProxy.start(w.home, w.paths.socketFile);
    proxy.drop("sessions.stop", "after", true);
    const r = await cli(w.paths, ["sessions", "stop", "7f3a"], { socketFile: proxy.path });
    assert.equal(r.code, 3);
    assert.match(r.err.join("\n"), /may or may not have been done/);
  });

  it("every subcommand goes through the socket; read-only ones send no key, state-changing ones do", async () => {
    const w = await w0();
    const proxy = await SocketProxy.start(w.home, w.paths.socketFile);
    const runs = [
      ["status"],
      ["sessions"],
      ["sessions", "show", "7f3a"],
      ["sessions", "stop", "7f3a"],
      ["sessions", "start", "7f3a"],
      ["sessions", "kill", "9d10", "--yes"],
      ["approvals"],
      ["approvals", "decide", "a-7a7a", "deny"],
      ["memory"],
      ["memory", "show", "deploy-windows"],
      ["memory", "forget", "deploy-windows", "--yes"],
      ["jobs"],
      ["stop"],
      ["start"],
    ];
    for (const argv of runs) await cli(w.paths, argv, { socketFile: proxy.path });
    await cli(w.paths, ["secret", "set", "OTHER_SECRET"], { secret: "v-654321", socketFile: proxy.path });
    const methods = new Set(proxy.seen.map((s) => s.method));
    for (const m of [
      "daemon.status",
      "sessions.list",
      "sessions.show",
      "sessions.stop",
      "sessions.start",
      "sessions.kill",
      "approvals.list",
      "approvals.decide",
      "memory.list",
      "memory.show",
      "memory.forget",
      "jobs.list",
      "daemon.stop",
      "daemon.start",
      "secrets.set",
    ])
      assert.ok(methods.has(m), `${m} went through the socket`);
    const mutating = new Set([
      "sessions.stop",
      "sessions.start",
      "sessions.kill",
      "approvals.decide",
      "memory.forget",
      "daemon.stop",
      "daemon.start",
      "secrets.set",
    ]);
    for (const s of proxy.seen) assert.equal(s.key !== undefined, mutating.has(s.method), s.method);
    await proxy.close();
  });
});

describe("h. doctor", () => {
  it("fails on a loose secrets file or folder, and on a loose socket folder", async () => {
    const w = await w0();
    chmodSync(w.paths.secretsFile, 0o644);
    const f = await cli(w.paths, ["doctor"]);
    assert.equal(f.code, 1);
    assert.match(f.out[0] ?? "", /^FAIL secrets permissions: .*is 644, want 600/);
    chmodSync(w.paths.secretsFile, 0o600);
    chmodSync(w.paths.secretsDir, 0o755);
    assert.equal((await cli(w.paths, ["doctor"])).code, 1);
    chmodSync(w.paths.secretsDir, 0o700);
    chmodSync(w.paths.runDir, 0o755);
    const s = await cli(w.paths, ["doctor"]);
    assert.equal(s.code, 1);
    assert.ok(
      s.out.some((l) => /^FAIL socket permissions: .*is 755, want 700/.test(l)),
      s.out.join("\n"),
    );
    chmodSync(w.paths.runDir, 0o700);
    const ok = await cli(w.paths, ["doctor"]);
    assert.equal(ok.code, 0);
    assert.match(ok.out.at(-1) ?? "", /^fushid 0\.1\.0 · persona fushi · up since .+ · headSeq \d+$/);
  });

  it("warns on a stop and on pending approvals; sends no idempotency key", async () => {
    const w = await w0();
    await cli(w.paths, ["stop"]);
    const proxy = await SocketProxy.start(w.home, w.paths.socketFile);
    const r = await cli(w.paths, ["doctor"], { socketFile: proxy.path });
    assert.equal(r.code, 0);
    assert.ok(
      r.out.some((l) => /^warn daemon state: stopped since .+ by you on the console/.test(l)),
      r.out.join("\n"),
    );
    assert.ok(proxy.seen.every((s) => s.key === undefined));
    await proxy.close();
    await cli(w.paths, ["start"]);
  });
});

describe("i. help, version and mistakes", () => {
  it("help, a group's help, --version offline, a typo, usage errors", async () => {
    const p = nowhere();
    const h = await cli(p, ["help"]);
    assert.equal(h.code, 0);
    assert.equal(h.out[0], "fushi: the owner's terminal for fushid.");
    assert.ok(h.out.includes("Sessions"));
    const g = await cli(p, ["help", "sessions"]);
    assert.ok(g.out.some((l) => l.includes("fushi sessions kill <session> [--yes]")));
    const v = await cli(p, ["--version"]);
    assert.deepEqual([v.code, v.out], [0, ["fushi 0.1.0"]]);
    const t = await cli(p, ["sesions", "list"]);
    assert.deepEqual(
      [t.code, t.err],
      [2, ['Unknown command "sesions". Did you mean fushi sessions? fushi help lists them.']],
    );
    const u = await cli(p, ["sessions", "stop"]);
    assert.equal(u.code, 2);
    assert.match(u.err[0] ?? "", /^usage: fushi sessions stop <session>/);
    const opt = await cli(p, ["status", "--bogus"]);
    assert.equal(opt.code, 2);
  });
});

describe("built only on the protocol", () => {
  it("src/cli imports only protocol/ and the small local allowlist", () => {
    const dir = fileURLToPath(new URL("../src/cli/", import.meta.url));
    const allowed = [
      /^\.\/[a-z]+\.ts$/,
      /^\.\.\/\.\.\/protocol\/(v1|ndjson)\.ts$/,
      /^\.\.\/\.\.\/package\.json$/,
      /^\.\.\/core\/config\/load\.ts$/,
      /^\.\.\/core\/secrets\/file\.ts$/,
      /^\.\.\/core\/protocol\/socketdir\.ts$/,
      /^\.\.\/core\/process\/envreport\.ts$/,
      /^\.\.\/core\/packs\/report\.ts$/,
      // A pack's own text written out (a refused pack's reason): a leaf module, no imports.
      /^\.\.\/core\/packs\/visible\.ts$/,
      // The upgrade's files (next, current, state.json): a leaf module, node built-ins only.
      /^\.\.\/core\/upgrade\/files\.ts$/,
      // `fushi config migrate` and doctor's schemaVersion check: the persona's config files, read and
      // rewritten on disk (fushid reads them live), never fushid's state.
      /^\.\.\/core\/config\/migrate\.ts$/,
      // CLI version drift: doctor's week of warnings and the change's wording, as the DM line has them (a
      // leaf module, no imports).
      /^\.\.\/core\/manifests\/versions\.ts$/,
      /^node:/,
    ];
    for (const f of [
      "main",
      "client",
      "commands",
      "config",
      "context",
      "doctor",
      "format",
      "help",
      "io",
      "targets",
    ]) {
      const text = readFileSync(join(dir, `${f}.ts`), "utf8");
      for (const m of text.matchAll(/^\s*(?:import|export)[^"']*?from\s+["']([^"']+)["']/gm)) {
        const spec = m[1] as string;
        assert.ok(
          allowed.some((a) => a.test(spec)),
          `src/cli/${f}.ts imports ${spec}`,
        );
      }
    }
  });
});
