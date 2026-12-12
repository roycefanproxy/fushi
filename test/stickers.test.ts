// Sticker understanding and the owner's sticker notes (src/core/stickers): frame picking on synthetic
// frames, the ffmpeg and sips calls (spawn helper stand-in), one description per sticker shared across
// chats, the owner's real-person card (owner-only clicks; Save, Not a real person, Skip; suggestions that
// never save anything by themselves), the send rule case by case, and how a session reads a sticker.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { FakeAdapter, fakeId as f } from "../src/adapters/fake/index.ts";
import type { CardActionEvent, OutboundMessage } from "../src/core/adapter/contract.ts";
import { sandboxedRunner } from "../src/core/adapter/imagetool.ts";
import { Intake, unwiredHandlers } from "../src/core/adapter/intake.ts";
import { ChatOut } from "../src/core/adapter/membership.ts";
import { OwnerDm } from "../src/core/adapter/owner.ts";
import { RegistryAdapterStore } from "../src/core/adapter/store.ts";
import { AuditLog } from "../src/core/audit/index.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import type { SpawnOptions, SpawnResult } from "../src/core/process/spawn.ts";
import {
  getCardToken,
  recordStickerSighting,
  type StickerAudience,
  saveStickerNote,
  stickerNote,
} from "../src/core/registry/index.ts";
import { renderTurn } from "../src/core/sessions/prompt.ts";
import {
  type DescribeReply,
  STICKER_INSTRUCTIONS,
  validateDescription,
} from "../src/core/stickers/describe.ts";
import {
  decodeArgs,
  FIRST_FRAME_NOTE,
  FRAMES_TIMEOUT_MS,
  findFfmpeg,
  gridLayout,
  looksAnimated,
  meanAbsDiff,
  PROBE_EDGE,
  pickFrames,
  renderArgs,
  StickerFrames,
  selectExpr,
} from "../src/core/stickers/frames.ts";
import { COLLEAGUE_PHOTO, STICKER_UNREADABLE, StickerLibrary } from "../src/core/stickers/library.ts";
import { stickerAudience } from "../src/core/stickers/rule.ts";
import { SdkStickerModel, STICKER_MODEL, stickerModelOptions } from "../src/runtimes/claude/index.ts";
import { png } from "./support/images.ts";
import { LARK_NEVER } from "./support/modules.ts";
import { migratedRegistry } from "./support/registry.ts";
import { cardsFor } from "./support/stickers.ts";

const HOME = "home";
const acl = aclSchema(["fake"]).parse({
  owner: { id: f("owner"), tenantId: f(HOME) },
  chats: [
    { id: f("team"), answer: "everyone", mode: "mention" },
    { id: f("mixed"), answer: "everyone", mode: "mention", allowExternalMembers: true },
  ],
  alertSources: [],
});

// ─── frames ──────────────────────────────────────────────────────────────────

const frame = (value: number) => new Uint8Array(PROBE_EDGE * PROBE_EDGE).fill(value);

describe("sticker frames: picking", () => {
  it("a still sticker, or one whose frames never change, is its first frame", () => {
    assert.deepEqual(pickFrames([]), []);
    assert.deepEqual(pickFrames([frame(10)]), [0]);
    assert.deepEqual(pickFrames([frame(10), frame(10), frame(10)]), [0]);
  });

  it("picks at equal steps of the motion, plus the first and last frames", () => {
    // Steady motion: each frame 10 brighter than the one before; 19 frames, so 9 steps land evenly.
    const frames = Array.from({ length: 19 }, (_, i) => frame(i * 10));
    // Nine budgets: eight boundaries plus the first and last frames are ten, thinned to the grid's nine.
    assert.deepEqual(pickFrames(frames), [0, 2, 4, 6, 10, 12, 14, 16, 18]);
    // With eight budgets the picks fit as they are, evenly spaced.
    const picks = pickFrames(frames, { steps: 8 });
    assert.equal(picks.length, 9);
    assert.equal(picks[0], 0);
    assert.equal(picks.at(-1), 18);
    const gaps = picks.slice(1).map((p, i) => p - (picks[i] as number));
    assert.ok(Math.max(...gaps) - Math.min(...gaps) <= 1, `gaps ${gaps}`);
  });

  it("follows the motion, not the clock: a burst late in a mostly still animation gets the picks", () => {
    // 60 still frames, then 10 frames of fast change.
    const frames = [
      ...Array.from({ length: 60 }, () => frame(0)),
      ...Array.from({ length: 10 }, (_, i) => frame((i + 1) * 20)),
    ];
    const picks = pickFrames(frames);
    assert.equal(picks[0], 0);
    assert.ok(
      picks.slice(1).every((p) => p >= 60),
      `picks after the first sit in the burst: ${picks}`,
    );
  });

  it("drops a pick that barely differs from the pick before it", () => {
    // The motion is all one big jump, then tiny flicker: the flicker's picks are dropped.
    const frames = [frame(0), frame(200), frame(201), frame(200), frame(201), frame(202)];
    const picks = pickFrames(frames);
    assert.deepEqual(picks, [0, 1]);
    assert.ok(meanAbsDiff(frame(200), frame(202)) < 3);
  });

  it("thins to at most nine, keeping the first and the last", () => {
    const frames = Array.from({ length: 50 }, (_, i) => frame((i * 37) % 256));
    const picks = pickFrames(frames, { steps: 20 });
    assert.ok(picks.length <= 9);
    assert.equal(picks[0], 0);
    assert.equal(picks.at(-1), 49);
    assert.deepEqual(
      [...picks].sort((a, b) => a - b),
      picks,
    );
  });

  it("lays tiles out in rows of up to three", () => {
    assert.deepEqual(gridLayout(1), { cols: 1, rows: 1 });
    assert.deepEqual(gridLayout(3), { cols: 3, rows: 1 });
    assert.deepEqual(gridLayout(4), { cols: 2, rows: 2 });
    assert.deepEqual(gridLayout(6), { cols: 3, rows: 2 });
    assert.deepEqual(gridLayout(9), { cols: 3, rows: 3 });
  });

  it("tells animated WebP from a still one by its header", () => {
    const webp = (flags: number) => {
      const b = Buffer.alloc(40);
      b.write("RIFF", 0, "latin1");
      b.write("WEBPVP8X", 8, "latin1");
      b[20] = flags;
      return b;
    };
    assert.equal(looksAnimated(webp(0x02), "image/webp"), true);
    assert.equal(looksAnimated(webp(0x10), "image/webp"), false);
    assert.equal(looksAnimated(png(10, 10), "image/png"), false);
  });
});

/** A WebP header with the animation flag (enough for the signature and `looksAnimated`). */
function animatedWebp(): Buffer {
  const b = Buffer.alloc(64);
  b.write("RIFF", 0, "latin1");
  b.write("WEBPVP8X", 8, "latin1");
  b[20] = 0x02;
  return b;
}

interface SpawnCall {
  argv: string[];
  inputMode: number;
  dirMode: number;
}

/**
 * A spawn helper stand-in for ffmpeg and sips: the decode step writes `frames` grey frames where its last
 * argument points, the render and sips steps write a small PNG.
 */
function fakeTools(o: { frames?: Uint8Array[]; decodeExit?: number } = {}) {
  const calls: SpawnCall[] = [];
  const wrappers: string[][] = [];
  const spawn = async (wrapped: readonly string[], _o: SpawnOptions): Promise<SpawnResult> => {
    // Under the image tool's sandbox (`sandbox-exec -p <profile> …`): the tool's own argv after it.
    const sandboxed = wrapped[0] === "/usr/bin/sandbox-exec";
    if (sandboxed) wrappers.push(wrapped.slice(0, 3));
    const argv = sandboxed ? wrapped.slice(3) : wrapped;
    const input = argv[argv.indexOf("-i") + 1] ?? argv[argv.indexOf("--out") - 1] ?? "";
    calls.push({
      argv: [...argv],
      inputMode: statSync(input).mode & 0o777,
      dirMode: statSync(dirname(input)).mode & 0o777,
    });
    const out = argv.at(-1) as string;
    let code = 0;
    if (argv.includes("rawvideo")) {
      code = o.decodeExit ?? 0;
      if (code === 0) writeFileSync(out, Buffer.concat((o.frames ?? []).map((x) => Buffer.from(x))));
    } else writeFileSync(out, png(608, 608));
    const stream = { text: "", truncated: false, lines: 0, totalLines: 0, totalBytes: 0 };
    return {
      stdout: stream,
      stderr: stream,
      exitCode: code,
      signal: null,
      timedOut: false,
      aborted: false,
      durationMs: 1,
    };
  };
  // The image tool's sandboxed runner, as fushid makes it, with this stand-in and a fixed user temp folder.
  const run = sandboxedRunner({
    secrets: () => new Map(),
    platform: "darwin",
    spawn,
    userTempDir: async () => "/private/var/folders/zz/test/T",
  });
  return { calls, wrappers, spawn, run };
}

describe("sticker frames: ffmpeg and sips (spawn helper mocked)", () => {
  const secrets = () => new Map([["LARK_APP_SECRET", "s3cr3t"]]);
  const tmp = () => join(mkdtempSync(join(tmpdir(), "fushi-frames-")), "run", "tmp", "fushi");

  it("decodes at 48×48 grey, then tiles the picked frames into one PNG; temp files private and gone", async () => {
    const frames = Array.from({ length: 19 }, (_, i) => frame(i * 10));
    const tools = fakeTools({ frames });
    const dir = tmp();
    const sf = new StickerFrames({
      tmpDir: dir,
      secrets,
      ffmpeg: "/opt/homebrew/bin/ffmpeg",
      spawn: tools.spawn,
      run: tools.run,
    });
    const r = await sf.image(animatedWebp());
    assert.ok(r.ok);
    assert.equal(r.mediaType, "image/png");
    assert.equal(r.animated, true);
    assert.equal(r.frameCount, 19);
    const picks = pickFrames(frames);
    assert.deepEqual(r.frames, picks);
    assert.equal(tools.calls.length, 2);
    const [decode, render] = tools.calls as [SpawnCall, SpawnCall];
    const input = decode.argv[decode.argv.indexOf("-i") + 1] as string;
    assert.deepEqual(
      decode.argv,
      decodeArgs("/opt/homebrew/bin/ffmpeg", input, decode.argv.at(-1) as string),
    );
    assert.deepEqual(decode.argv.slice(0, 5), [
      "/opt/homebrew/bin/ffmpeg",
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
    ]);
    assert.ok(decode.argv.includes("scale=48:48,format=gray"));
    assert.deepEqual(
      decode.argv.slice(decode.argv.indexOf("-fps_mode"), decode.argv.indexOf("-fps_mode") + 2),
      ["-fps_mode", "passthrough"],
    );
    const vf = render.argv[render.argv.indexOf("-vf") + 1] as string;
    const { cols, rows } = gridLayout(picks.length);
    assert.equal(
      vf,
      `select='${selectExpr(picks)}',scale=200:200,tile=${cols}x${rows}:padding=4:color=white`,
    );
    assert.match(selectExpr([0, 5]), /^eq\(n\\,0\)\+eq\(n\\,5\)$/);
    assert.deepEqual(
      render.argv.slice(render.argv.indexOf("-fps_mode"), render.argv.indexOf("-fps_mode") + 4),
      ["-fps_mode", "vfr", "-frames:v", "1"],
    );
    assert.deepEqual(
      render.argv,
      renderArgs("/opt/homebrew/bin/ffmpeg", input, render.argv.at(-1) as string, picks),
    );
    for (const c of tools.calls) {
      assert.equal(c.inputMode, 0o600);
      assert.equal(c.dirMode, 0o700);
    }
    // Other people's stickers decode only in the image tool's sandbox: no network, writes only in the
    // call's folder, the home's file contents unreadable.
    assert.equal(tools.wrappers.length, 2);
    for (const [exe, flag, profile] of tools.wrappers) {
      assert.deepEqual([exe, flag], ["/usr/bin/sandbox-exec", "-p"]);
      assert.match(profile ?? "", /\(deny network\*\)/);
      assert.match(profile ?? "", /\(deny file-write\*\)/);
      assert.match(profile ?? "", /\(deny file-read-data \(subpath "[^"]+"\)/);
    }
    assert.equal(existsSync(dirname(input)), false, "the temp folder is deleted after");
  });

  it("a one-frame animation is the sticker as it is: no render", async () => {
    const tools = fakeTools({ frames: [frame(5)] });
    const sf = new StickerFrames({
      tmpDir: tmp(),
      secrets,
      ffmpeg: "/x/ffmpeg",
      spawn: tools.spawn,
      run: tools.run,
    });
    const bytes = animatedWebp();
    const r = await sf.image(bytes);
    assert.ok(r.ok);
    assert.equal(r.animated, false);
    assert.equal(r.mediaType, "image/webp");
    assert.deepEqual(r.bytes, bytes);
    assert.equal(tools.calls.length, 1);
  });

  it("[mac] without ffmpeg an animated sticker is its first frame by sips, noted as such", {
    skip: !existsSync("/usr/bin/sips") && "sips is macOS's",
  }, async () => {
    const tools = fakeTools();
    const sf = new StickerFrames({
      tmpDir: tmp(),
      secrets,
      spawn: tools.spawn,
      run: tools.run,
      platform: "darwin",
    });
    const r = await sf.image(animatedWebp());
    assert.ok(r.ok);
    assert.equal(r.note, FIRST_FRAME_NOTE);
    assert.equal(r.animated, true);
    assert.equal(tools.calls.length, 1);
    const argv = tools.calls[0]?.argv ?? [];
    assert.deepEqual(argv.slice(0, 4), ["/usr/bin/sips", "-s", "format", "png"]);
    assert.equal(argv.at(-2), "--out");
  });

  it("with no sandbox (not macOS) no tool runs on an animated sticker: it isn't shown (fail closed)", async () => {
    const tools = fakeTools({ frames: [frame(1), frame(80)] });
    const sf = new StickerFrames({
      tmpDir: tmp(),
      secrets,
      ffmpeg: "/x/ffmpeg",
      spawn: tools.spawn,
      platform: "linux",
    });
    const r = await sf.image(animatedWebp());
    assert.equal(r.ok, false);
    assert.equal(tools.calls.length, 0, "neither ffmpeg nor sips ran unsandboxed");
  });

  it("[mac] the first frame and the frames grid come out of the real sips and ffmpeg in the sandbox, which reads no home file and reaches no network", {
    skip: !existsSync("/usr/bin/sandbox-exec") && "Seatbelt is macOS's",
  }, async () => {
    const run = sandboxedRunner({ secrets, platform: "darwin", timeoutMs: FRAMES_TIMEOUT_MS });
    const gif = animatedGif(32, 32, [
      [255, 0, 0],
      [0, 0, 255],
    ]);
    // No ffmpeg: the first frame by sips.
    const first = await new StickerFrames({ tmpDir: tmp(), secrets, run, platform: "darwin" }).image(gif);
    assert.ok(first.ok, first.ok ? "" : first.reason);
    assert.equal(first.note, FIRST_FRAME_NOTE);
    assert.equal(first.mediaType, "image/png");
    const ffmpeg = findFfmpeg();
    if (ffmpeg) {
      const grid = await new StickerFrames({ tmpDir: tmp(), secrets, run, ffmpeg }).image(gif);
      assert.ok(grid.ok, grid.ok ? "" : grid.reason);
      assert.equal(grid.frameCount, 2);
      assert.equal(grid.mediaType, "image/png");
    }
    // The same runner: the home's files unreadable, no network, no write outside the call's folder.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "fushi-frames-sbx-")));
    const home = realpathSync(homedir());
    const probe = join(home, `.fushi-frames-probe-${process.pid}`);
    writeFileSync(probe, "private");
    try {
      const cat = await run(["/bin/cat", probe], dir);
      assert.ok(cat && cat.exitCode !== 0 && !cat.stdout.text.includes("private"), "no home file read");
      if (ffmpeg) {
        const ff = await run([ffmpeg, "-hide_banner", "-nostdin", "-i", probe, "-f", "null", "-"], dir);
        assert.ok(ff && ff.exitCode !== 0, "ffmpeg reads no home file either");
      }
      const curl = await run(["/usr/bin/curl", "-sS", "-m", "5", "https://example.com"], dir);
      assert.ok(curl && curl.exitCode !== 0, "no network");
      const touch = await run(["/usr/bin/touch", join(home, `.fushi-frames-w-${process.pid}`)], dir);
      assert.ok(touch && touch.exitCode !== 0);
      assert.ok(!existsSync(join(home, `.fushi-frames-w-${process.pid}`)), "no write outside its folder");
    } finally {
      rmSync(probe, { force: true });
    }
  });

  it("[mac] ffmpeg failing to decode falls back the same way; a still sticker needs no tool at all", {
    skip: !existsSync("/usr/bin/sips") && "sips is macOS's",
  }, async () => {
    const tools = fakeTools({ decodeExit: 1 });
    const sf = new StickerFrames({
      tmpDir: tmp(),
      secrets,
      ffmpeg: "/x/ffmpeg",
      spawn: tools.spawn,
      run: tools.run,
      platform: "darwin",
    });
    const r = await sf.image(animatedWebp());
    assert.ok(r.ok);
    assert.equal(r.note, FIRST_FRAME_NOTE);
    assert.equal(tools.calls.at(-1)?.argv[0], "/usr/bin/sips");
    const still = fakeTools();
    const r2 = await new StickerFrames({ tmpDir: tmp(), secrets, spawn: still.spawn, run: still.run }).image(
      png(100, 100),
    );
    assert.ok(r2.ok);
    assert.equal(r2.animated, false);
    assert.equal(still.calls.length, 0);
    const bad = await new StickerFrames({ tmpDir: tmp(), secrets }).image(Buffer.from("%PDF-1.7"));
    assert.equal(bad.ok, false);
    const elsewhere = await new StickerFrames({ tmpDir: tmp(), secrets, platform: "linux" }).image(
      animatedWebp(),
    );
    assert.equal(elsewhere.ok, false);
  });
});

describe("sticker description output", () => {
  it("is exactly a description, a caption and the real-person flag; never asks who anyone is", () => {
    assert.deepEqual(
      validateDescription({ description: " a cat  waves ", caption: "", real_person: false }),
      {
        description: "a cat waves",
        caption: "",
        realPerson: false,
      },
    );
    assert.equal(validateDescription({ description: "", caption: "", real_person: false }), undefined);
    assert.equal(validateDescription({ description: "x", caption: "", real_person: "no" }), undefined);
    assert.equal(
      validateDescription({ description: "x", caption: "", real_person: true, who: "Bob" }),
      undefined,
    );
    assert.match(STICKER_INSTRUCTIONS, /Never name, guess or hint at who a real person is/);
  });
});

describe("sticker describing model (Agent SDK mocked)", () => {
  it("one plain query: the image then a line, on the router's host options with Haiku and the schema", async () => {
    const seen: Array<{ messages: unknown[]; options: Record<string, unknown> }> = [];
    const model = new SdkStickerModel({
      options: () =>
        stickerModelOptions({
          secrets: new Map(),
          never: LARK_NEVER,
          claudeConfigDir: "/tmp/claude",
          baseEnv: { PATH: "/usr/bin" },
        }),
      cwd: "/tmp/router",
      query: (p) => {
        const record = {
          messages: [] as unknown[],
          options: p.options as unknown as Record<string, unknown>,
        };
        seen.push(record);
        const it = (async function* () {
          for await (const m of p.prompt) record.messages.push(m);
          yield {
            type: "result",
            subtype: "success",
            result: "",
            structured_output: { description: "a cat nods", caption: "", real_person: false },
          };
        })();
        return Object.assign(it, { close: () => {} }) as never;
      },
    });
    const r = await model.describe({
      image: { mediaType: "image/png", data: "AAAA" },
      animated: true,
      timeoutMs: 5_000,
    });
    assert.ok(r.ok);
    assert.deepEqual(r.output, { description: "a cat nods", caption: "", real_person: false });
    const call = seen[0];
    assert.ok(call);
    assert.equal(call.options.model, STICKER_MODEL);
    assert.equal(STICKER_MODEL, "claude-haiku-5-5");
    assert.deepEqual(call.options.tools, []);
    assert.equal(call.options.persistSession, false);
    assert.equal(call.options.cwd, "/tmp/router");
    assert.deepEqual((call.options.outputFormat as { type: string }).type, "json_schema");
    const content = (call.messages[0] as { message: { content: Array<{ type: string; source?: unknown }> } })
      .message.content;
    assert.deepEqual(
      content.map((c) => c.type),
      ["image", "text"],
    );
    assert.deepEqual(content[0]?.source, { type: "base64", media_type: "image/png", data: "AAAA" });
  });
});

// ─── the library ───────────────────────────────────────────────────────────────

interface ModelCall {
  mediaType: string;
  animated: boolean;
}

function setup(
  o: { reply?: Record<string, unknown> | ((n: number) => DescribeReply); framesFail?: boolean } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "fushi-stickers-"));
  const db = migratedRegistry(join(root, "registry", "fushi.sqlite"));
  const adapter = new FakeAdapter({ store: new RegistryAdapterStore(db), sink: () => {} });
  adapter.addGroup("team", { name: "IM team", members: { owner: HOME, bob: HOME, carol: HOME } });
  adapter.addGroup("mixed", { members: { owner: HOME, bob: HOME, eve: "elsewhere" } });
  adapter.addDm("dm-owner", "owner", HOME);
  adapter.addDm("dm-dave", "dave", HOME);
  adapter.directory.set("bob", { name: "Bob Li" });
  adapter.directory.set("owner", { name: "Owen" });
  adapter.directory.set("dave", { name: "Dave" });
  const audit = new AuditLog(db);
  const chatOut = new ChatOut({ adapter: () => adapter, acl: () => acl });
  const ownerDm = new OwnerDm({ db, adapter: () => adapter, out: chatOut, acl: () => acl });
  const modelCalls: ModelCall[] = [];
  const model = {
    describe: async (i: { image: { mediaType: string }; animated: boolean }): Promise<DescribeReply> => {
      modelCalls.push({ mediaType: i.image.mediaType, animated: i.animated });
      if (typeof o.reply === "function") return o.reply(modelCalls.length);
      return {
        ok: true,
        output: o.reply ?? { description: "a cartoon cat nods: agreement", caption: "", real_person: false },
        ms: 5,
      };
    },
  };
  let framesCalls = 0;
  const frames = {
    image: async () => {
      framesCalls++;
      return o.framesFail
        ? { ok: false as const, reason: "the frames could not be rendered" }
        : {
            ok: true as const,
            bytes: png(608, 608),
            mediaType: "image/png" as const,
            animated: true,
            frames: [0, 4, 8],
            frameCount: 9,
          };
    },
  };
  let n = 0;
  const lib = new StickerLibrary({
    db,
    audit,
    adapter: () => adapter,
    frames,
    model,
    owner: ownerDm,
    out: chatOut,
    ownerId: () => acl.owner.id,
    ownerTenant: () => acl.owner.tenantId,
    chatName: async (chatId) =>
      chatId === f("team") ? "IM team" : chatId === f("dm-owner") ? "your DM" : undefined,
    // FUSHI's groups with nobody from outside, by name (as fushid offers them).
    groups: async () =>
      [...adapter.chats.entries()]
        .filter(
          ([, c]) =>
            c.kind === "group" &&
            c.botIsMember &&
            !c.external &&
            [...c.members.values()].every((t) => t === HOME),
        )
        .map(([id, c]) => ({ chatId: f(id), name: c.name })),
    newId: () => `stk_card_${++n}`,
  });
  let msg = 0;
  /** Someone sends sticker `key` in `chat`: posted on the platform, its sighting recorded. */
  const send = (key: string, chat: string, sender: string, tenant = HOME) => {
    const id = `m${++msg}`;
    adapter.stickerBytes.set(key, png(300, 300));
    adapter.postWhileDown({ id, chat, sender, tenant, sticker: key });
    recordStickerSighting(db, {
      stickerId: f(key),
      chatId: f(chat),
      messageId: f(id),
      sender: f(sender),
      at: new Date(Date.UTC(2026, 10, 13, 10, msg)),
    });
    return { ref: f(key), chatId: f(chat), messageId: f(id) };
  };
  const audits = (kind: string) =>
    (
      db
        .prepare("SELECT actor, decision, reason, refs FROM audit WHERE kind = ? ORDER BY audit_id")
        .all(kind) as Array<{
        actor: string;
        decision: string;
        reason: string | null;
        refs: string;
      }>
    ).map((r) => ({ ...r, refs: JSON.parse(r.refs) as Record<string, unknown> }));
  return { db, adapter, lib, modelCalls, framesCalls: () => framesCalls, send, audits, chatOut, ownerDm };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle() {
  for (let i = 0; i < 20; i++) await tick();
}

describe("sticker library: describing", () => {
  it("describes a sticker once, on its first sighting, and reuses it in every chat after", async () => {
    const s = setup();
    const a = s.send("stk_cat", "team", "bob");
    s.lib.sighted(a);
    await settle();
    assert.equal(s.modelCalls.length, 1);
    assert.deepEqual(s.modelCalls[0], { mediaType: "image/png", animated: true });
    assert.equal(s.adapter.stickerReads.length, 1);
    const note = stickerNote(s.db, a.ref);
    assert.equal(note?.description, "a cartoon cat nods: agreement");
    assert.equal(note?.showsPerson, false);
    // The same sticker again, in another chat: no read, no model call.
    const b = s.send("stk_cat", "mixed", "eve", "elsewhere");
    s.lib.sighted(b);
    await settle();
    const shown = await s.lib.render([a.ref], f("mixed"));
    assert.equal(s.modelCalls.length, 1);
    assert.equal(s.adapter.stickerReads.length, 1);
    assert.equal(shown.get(a.ref), `[sticker: a cartoon cat nods: agreement · ref=${a.ref}]`);
    // Audited with counts and flags, never the description or where it was seen.
    const [row] = s.audits("sticker.describe");
    assert.equal(row?.decision, "described");
    assert.equal(row?.refs.realPerson, false);
    assert.equal(JSON.stringify(row?.refs).includes("cartoon"), false);
  });

  it("the intake records each sighting and starts the first one's description", async () => {
    const s = setup();
    const intake = new Intake({
      db: s.db,
      audit: new AuditLog(s.db),
      acl: () => acl,
      adapter: () => s.adapter,
      ...unwiredHandlers(() => {}),
      stickers: { sighted: (x) => s.lib.sighted(x), click: () => {} },
    });
    s.adapter.stickerBytes.set("stk_cat", png(300, 300));
    for (const id of ["i1", "i2"]) {
      const e = s.adapter.postWhileDown({
        id,
        chat: "dm-owner",
        sender: "owner",
        tenant: HOME,
        sticker: "stk_cat",
      });
      await intake.handle(e);
      await settle();
    }
    assert.equal(s.modelCalls.length, 1);
    assert.equal(stickerNote(s.db, f("stk_cat"))?.description, "a cartoon cat nods: agreement");
  });

  it("concurrent askers share one description", async () => {
    const s = setup();
    const a = s.send("stk_cat", "team", "bob");
    const [x, y] = await Promise.all([s.lib.render([a.ref], a.chatId), s.lib.render([a.ref], a.chatId)]);
    assert.equal(x.get(a.ref), y.get(a.ref));
    assert.equal(s.modelCalls.length, 1);
  });

  it("a failure reads as could-not-be-read and never throws; it is tried again later, at most three times", async () => {
    const s = setup({ reply: () => ({ ok: false, reason: "timeout", ms: 30_000 }) });
    const a = s.send("stk_cat", "team", "bob");
    assert.equal((await s.lib.render([a.ref], a.chatId)).get(a.ref), STICKER_UNREADABLE);
    assert.equal((await s.lib.render([a.ref], a.chatId)).get(a.ref), STICKER_UNREADABLE);
    assert.equal((await s.lib.render([a.ref], a.chatId)).get(a.ref), STICKER_UNREADABLE);
    assert.equal((await s.lib.render([a.ref], a.chatId)).get(a.ref), STICKER_UNREADABLE);
    assert.equal(s.modelCalls.length, 3);
    assert.equal(stickerNote(s.db, a.ref)?.describeFailures, 3);
    const unreadable = setup({ framesFail: true });
    const b = unreadable.send("stk_x", "team", "bob");
    assert.equal((await unreadable.lib.render([b.ref], b.chatId)).get(b.ref), STICKER_UNREADABLE);
    assert.equal(unreadable.modelCalls.length, 0);
    const failedRead = setup();
    failedRead.adapter.failStickerReads = true;
    const c = failedRead.send("stk_y", "team", "bob");
    assert.equal((await failedRead.lib.render([c.ref], c.chatId)).get(c.ref), STICKER_UNREADABLE);
    // Output that doesn't validate is a failure too.
    const odd = setup({ reply: { description: "x", caption: "", real_person: true, name: "Bob" } });
    const d = odd.send("stk_z", "team", "bob");
    assert.equal((await odd.lib.render([d.ref], d.chatId)).get(d.ref), STICKER_UNREADABLE);
  });

  it("expands sticker placeholders inside text (a quote, a chat_history read)", async () => {
    const s = setup();
    const a = s.send("stk_cat", "team", "bob");
    const text = await s.lib.expand(
      `[m1 · person A] [sticker ref=${a.ref}] and [sticker ref=fake:unknown]`,
      a.chatId,
    );
    assert.equal(
      text,
      `[m1 · person A] [sticker: a cartoon cat nods: agreement · ref=${a.ref}] and ${STICKER_UNREADABLE}`,
    );
  });
});

const PERSON = {
  description: "a man gives a thumbs up, grinning: approval",
  caption: "Bob says LGTM",
  real_person: true,
};

describe("sticker library: the owner's real-person card", () => {
  it("one card in the owner's DM: the sticker, then the card with suggestions; nothing is labelled by them", async () => {
    const s = setup({ reply: PERSON });
    const a = s.send("stk_bob", "team", "bob");
    s.lib.sighted(a);
    await settle();
    const dm = s.adapter.sent.filter((x) => x.to === "owner");
    assert.deepEqual(
      dm.map((x) => x.message.form),
      ["sticker", "sticker_card"],
    );
    const c = dm[1]?.message as Extract<OutboundMessage, { form: "sticker_card" }>;
    assert.equal(c.title, "A sticker shows a real person");
    assert.equal(c.askPerson, true);
    assert.deepEqual(c.suggestions, [
      'Text in the sticker: "Bob says LGTM"',
      "First sent by Bob Li in IM team",
    ]);
    // Prefilled from the first sender, for the owner to confirm.
    assert.deepEqual(c.prefill, { name: "Bob Li", person: f("bob") });
    assert.deepEqual(c.candidates, [f("bob"), f("owner")]);
    assert.deepEqual(
      c.buttons.map((b) => b.choice),
      ["save", "not_person", "skip"],
    );
    // The suggestions set nothing.
    const note = stickerNote(s.db, a.ref);
    assert.equal(note?.personState, "unlabelled");
    assert.equal(note?.personId, undefined);
    assert.equal(note?.personName, undefined);
    // Once per sticker: describing it elsewhere or seeing it again sends no second card.
    s.lib.sighted(s.send("stk_bob", "team", "carol"));
    await settle();
    assert.equal(cardsFor(s.adapter).length, 1);
  });

  it("suggests the owner's label on another sticker with the same caption, ahead of the first sender", async () => {
    const s = setup({ reply: PERSON });
    const old = s.send("stk_bob_old", "team", "carol");
    s.db
      .prepare(
        "UPDATE stickers SET description = 'x', caption = 'Bob  says lgtm', shows_person = 1 WHERE sticker_id = ?",
      )
      .run(old.ref);
    saveStickerNote(s.db, old.ref, {
      person: { id: f("bob"), name: "Bob Li" },
      by: acl.owner.id,
      at: new Date(),
    });
    const a = s.send("stk_bob", "team", "carol");
    s.adapter.directory.set("carol", { name: "Carol" });
    s.lib.sighted(a);
    await settle();
    const c = cardsFor(s.adapter)[0];
    assert.ok(c);
    assert.ok(c.suggestions.includes("You labelled another sticker with the same text: Bob Li"));
    assert.ok(c.suggestions.includes("First sent by Carol in IM team"));
    assert.deepEqual(c.prefill, { name: "Bob Li", person: f("bob") });
    assert.equal(stickerNote(s.db, a.ref)?.personState, "unlabelled");
  });

  it("names nobody it can't: no directory name, the first sender stays unnamed (and the owner is 'you')", async () => {
    const s = setup({ reply: PERSON });
    s.adapter.contactState = { state: "denied", missingScopes: ["contact:user.base:readonly"] };
    s.lib.sighted(s.send("stk_bob", "team", "bob"));
    await settle();
    assert.ok(
      cardsFor(s.adapter)[0]?.suggestions.includes("First sent by someone FUSHI can't name in IM team"),
    );
    const t = setup({ reply: PERSON });
    t.lib.sighted(t.send("stk_me", "dm-owner", "owner"));
    await settle();
    assert.ok(cardsFor(t.adapter)[0]?.suggestions.includes("First sent by you in your DM"));
    assert.deepEqual(cardsFor(t.adapter)[0]?.prefill, {});
  });

  /** The card's click through the intake, as the platform delivers it. */
  function clickVia(s: ReturnType<typeof setup>) {
    const handlers = unwiredHandlers(() => {});
    const intake = new Intake({
      db: s.db,
      audit: new AuditLog(s.db),
      acl: () => acl,
      adapter: () => s.adapter,
      ...handlers,
      stickers: { sighted: (x) => s.lib.sighted(x), click: (i) => void s.lib.click(i) },
    });
    let n = 0;
    return async (
      choice: string,
      o: { by?: string; input?: CardActionEvent["input"] } = {},
    ): Promise<string> => {
      const sent = s.adapter.sent.filter((x) => x.message.form === "sticker_card" && x.op !== "edit").at(-1);
      assert.ok(sent);
      const m = sent.message as Extract<OutboundMessage, { form: "sticker_card" }>;
      const r = await intake.handle({
        type: "card_action",
        dedupId: f(`click-${++n}`),
        receivedAt: new Date().toISOString(),
        chatId: f(sent.chat),
        messageId: f(sent.messageId),
        actorId: o.by ?? acl.owner.id,
        tenantId: acl.owner.tenantId,
        value: { ...m.token, choice },
        ...(o.input ? { input: o.input } : {}),
      });
      await settle();
      return r;
    };
  }

  it("only the owner's click counts; Save stores the person (named and placed by the directory) and the explanation", async () => {
    const s = setup({ reply: PERSON });
    const a = s.send("stk_bob", "team", "bob");
    s.lib.sighted(a);
    await settle();
    const click = clickVia(s);
    assert.equal(
      await click("save", { by: f("bob"), input: { text: { name: "Mallory" }, people: {} } }),
      "ignored",
    );
    assert.equal(stickerNote(s.db, a.ref)?.personState, "unlabelled");
    const outcome = await click("save", {
      input: {
        text: { name: "Bob Li", explanation: "  our  LGTM, for a clean deploy " },
        people: { person: f("bob") },
      },
    });
    assert.equal(outcome, "accepted");
    const note = stickerNote(s.db, a.ref);
    assert.equal(note?.personState, "labelled");
    assert.equal(note?.personId, f("bob"));
    assert.equal(note?.personName, "Bob Li");
    assert.equal(note?.explanation, "our LGTM, for a clean deploy");
    assert.equal(note?.notedBy, acl.owner.id);
    const edit = s.adapter.sent.at(-1);
    assert.equal(edit?.op, "edit");
    assert.ok(edit);
    assert.equal(
      (edit.message as Extract<OutboundMessage, { form: "sticker_card" }>).resolved,
      "Saved: shows Bob Li · note saved",
    );
    const [audit] = s.audits("sticker.note");
    assert.equal(audit?.decision, "saved");
    assert.equal(audit?.actor, acl.owner.id);
    assert.deepEqual(
      { named: audit?.refs.named, explained: audit?.refs.explained, groups: audit?.refs.audienceGroups },
      { named: true, explained: true, groups: 0 },
    );
    // Single use: a second click is rejected by the token.
    assert.equal(await click("skip"), "rejected");
    assert.equal(stickerNote(s.db, a.ref)?.personState, "labelled");
  });

  it("Save with only a typed name labels by name; Save with nothing named keeps it unlabelled", async () => {
    const s = setup({ reply: PERSON });
    const a = s.send("stk_bob", "team", "bob");
    s.lib.sighted(a);
    await settle();
    await clickVia(s)("save", { input: { text: { name: "Bobby", explanation: "" }, people: {} } });
    const note = stickerNote(s.db, a.ref);
    assert.equal(note?.personState, "labelled");
    assert.equal(note?.personName, "Bobby");
    assert.equal(note?.personId, undefined);
    const t = setup({ reply: PERSON });
    const b = t.send("stk_bob", "team", "bob");
    t.lib.sighted(b);
    await settle();
    await clickVia(t)("save", { input: { text: { name: " ", explanation: "a wink" }, people: {} } });
    assert.equal(stickerNote(t.db, b.ref)?.personState, "unlabelled");
    assert.equal(stickerNote(t.db, b.ref)?.explanation, "a wink");
  });

  it("Not a real person clears it; Skip saves nothing", async () => {
    const s = setup({ reply: PERSON });
    const a = s.send("stk_bob", "team", "bob");
    s.lib.sighted(a);
    await settle();
    await clickVia(s)("not_person");
    assert.equal(stickerNote(s.db, a.ref)?.personState, "not_person");
    assert.equal(s.audits("sticker.note")[0]?.decision, "not_person");
    const t = setup({ reply: PERSON });
    const b = t.send("stk_bob", "team", "bob");
    t.lib.sighted(b);
    await settle();
    await clickVia(t)("skip");
    const note = stickerNote(t.db, b.ref);
    assert.equal(note?.personState, "skipped");
    assert.equal(note?.personId, undefined);
    assert.equal(note?.explanation, undefined);
    assert.equal(t.audits("sticker.note")[0]?.decision, "skipped");
  });

  it("/fushi sticker on a sticker in the owner's DM opens the same card for any sticker", async () => {
    const s = setup();
    const a = s.send("stk_cat", "dm-owner", "owner");
    assert.equal(await s.lib.ownerCommand({ chatId: f("dm-owner"), parentId: a.messageId }), undefined);
    const c = cardsFor(s.adapter)[0];
    assert.equal(c?.title, "A note on this sticker");
    assert.equal(c?.askPerson, false);
    assert.deepEqual(
      c?.buttons.map((b) => b.choice),
      ["save", "skip"],
    );
    await clickVia(s)("save", {
      input: { text: { explanation: "means ship it" }, people: { person: f("bob") } },
    });
    const note = stickerNote(s.db, a.ref);
    assert.equal(note?.explanation, "means ship it");
    // A card that didn't ask about a person never labels one.
    assert.equal(note?.personState, "unlabelled");
    assert.equal(note?.personId, undefined);
    assert.match((await s.lib.render([a.ref], f("team"))).get(a.ref) ?? "", /owner's note: "means ship it"/);
    assert.match((await s.lib.ownerCommand({ chatId: f("dm-owner") })) ?? "", /Reply `\/fushi sticker`/);
    const text = s.adapter.postWhileDown({
      id: "t1",
      chat: "dm-owner",
      sender: "owner",
      tenant: HOME,
      text: "hi",
    });
    assert.match(
      (await s.lib.ownerCommand({ chatId: f("dm-owner"), parentId: text.messageId })) ?? "",
      /isn't a sticker/,
    );
  });

  it("a card that isn't sent, refused or thrown, is a failed card: audited, its token dead, nothing thrown", async () => {
    const s = setup();
    const a = s.send("stk_cat", "dm-owner", "owner");
    const open = () => s.lib.ownerCommand({ chatId: f("dm-owner"), parentId: a.messageId });
    s.adapter.failSends.add("sticker_card");
    assert.equal(await open(), "The sticker card couldn't be sent.");
    s.adapter.failSends.delete("sticker_card");
    s.ownerDm.sendCard = async (build) => {
      build(f("dm-owner"));
      throw new Error("send blew up");
    };
    assert.equal(await open(), "The sticker card couldn't be sent.");
    assert.deepEqual(
      s.audits("sticker.card").map((r) => [r.actor, r.decision, r.reason]),
      [
        ["fushid", "failed", "failed: send timed out"],
        ["fushid", "failed", "send blew up"],
      ],
    );
    // The tokens the two cards carried no longer redeem (a card that reached the chat anyway is dead).
    const tokens = s.db
      .prepare("SELECT expires_at FROM card_tokens WHERE purpose = 'sticker'")
      .all() as Array<{
      expires_at: string;
    }>;
    assert.ok(tokens.length >= 2);
    for (const t of tokens) assert.ok(Date.parse(t.expires_at) <= Date.now(), t.expires_at);
  });

  it("offers 'Also OK to send in / to': FUSHI's groups without outsiders, and the people it can pick", async () => {
    const s = setup({ reply: PERSON });
    s.lib.sighted(s.send("stk_bob", "team", "bob"));
    await settle();
    const c = cardsFor(s.adapter)[0];
    assert.deepEqual(c?.audience, {
      groups: [{ chatId: f("team"), name: "IM team" }],
      people: [f("bob"), f("owner")],
      allowed: { groups: [], people: [] },
    });
    // A card that doesn't ask about a person has no audience either.
    const t = setup();
    const a = t.send("stk_cat", "dm-owner", "owner");
    await t.lib.ownerCommand({ chatId: f("dm-owner"), parentId: a.messageId });
    assert.equal(cardsFor(t.adapter)[0]?.audience, undefined);
  });

  it("Save stores the audience: offered groups, people picked, typed names resolved through member lists", async () => {
    const s = setup({ reply: PERSON });
    s.adapter.addGroup("ads", { name: "Ads", members: { owner: HOME, dave: HOME, alex1: HOME } });
    s.adapter.addGroup("ops", { name: "Ops", members: { owner: HOME, alex2: HOME, sam: HOME } });
    for (const [id, name] of [
      ["dave", "Dave"],
      ["alex1", "Alex"],
      ["alex2", "Alex"],
      ["sam", "Sam  Wu"],
      ["bob", "Bob Li"],
    ])
      s.adapter.memberNames.set(id as string, name as string);
    const a = s.send("stk_bob", "team", "bob");
    s.lib.sighted(a);
    await settle();
    const click = clickVia(s);
    await click("save", {
      input: {
        text: {
          name: "Bob Li",
          names_also: "sam wu, alex, Alex (Ads), Zed; Nobody (Nowhere)",
        },
        people: { person: f("bob") },
        lists: { groups_also: [f("ops"), f("mixed"), f("unknown")], people_also: [f("dave")] },
      },
    });
    const note = stickerNote(s.db, a.ref);
    assert.equal(note?.personState, "labelled");
    // The outsider group and one the card never offered are dropped.
    assert.deepEqual(note?.audience, {
      groups: [f("ops")],
      people: [
        { id: f("dave"), name: "Dave" },
        { id: f("sam"), name: "Sam Wu" },
        { id: f("alex1"), name: "Alex" },
      ],
    });
    const last = s.adapter.sent.at(-1);
    assert.equal(last?.op, "edit");
    const resolved = (last?.message as Extract<OutboundMessage, { form: "sticker_card" }> | undefined)
      ?.resolved;
    assert.equal(
      resolved,
      'Saved: shows Bob Li · also OK in Ops; to Dave, Sam Wu, Alex · not added: "alex" (2 people by that name: type it as "alex (Ads)" or "alex (Ops)"); "Zed" (nobody by that name in FUSHI\'s groups); "Nobody (Nowhere)" (no group FUSHI is in is called that). Reply `/fushi sticker` to the sticker to fix it',
    );
    const audit = s.audits("sticker.note").at(-1);
    assert.deepEqual(
      [audit?.refs.audienceGroups, audit?.refs.audiencePeople, audit?.refs.audienceUnresolved],
      [1, 3, 3],
    );
    // The rule follows it: the audience group and a DM with an audience person.
    s.adapter.addDm("dm-sam", "sam", HOME);
    assert.equal(await s.lib.sendRefusal(a.ref, f("ops")), undefined);
    assert.equal(await s.lib.sendRefusal(a.ref, f("dm-sam")), undefined);
    assert.match((await s.lib.sendRefusal(a.ref, f("ads"))) ?? "", /isn't in this group/);

    // Reopened with `/fushi sticker`: the card shows what is allowed now.
    const again = s.send("stk_bob", "dm-owner", "owner");
    assert.equal(await s.lib.ownerCommand({ chatId: f("dm-owner"), parentId: again.messageId }), undefined);
    const reopened = cardsFor(s.adapter).at(-1);
    assert.deepEqual(reopened?.audience?.allowed, note?.audience);
    assert.deepEqual(reopened?.audience?.people, [f("bob"), f("owner"), f("dave"), f("sam"), f("alex1")]);
    // Saved again with a stored person's own name (ambiguous to a lookup): they are kept as they were;
    // a name or group left out is no longer allowed.
    await click("save", {
      input: {
        text: { name: "Bob Li", names_also: "Alex" },
        people: { person: f("bob") },
        lists: { groups_also: [], people_also: [f("dave")] },
      },
    });
    assert.deepEqual(stickerNote(s.db, a.ref)?.audience, {
      groups: [],
      people: [
        { id: f("dave"), name: "Dave" },
        { id: f("alex1"), name: "Alex" },
      ],
    });
    // Saved with everything cleared: nothing beyond the person's own chats; Not a real person clears it too.
    await s.lib.ownerCommand({ chatId: f("dm-owner"), parentId: again.messageId });
    await click("save", { input: { text: { name: "Bob Li" }, people: { person: f("bob") } } });
    assert.equal(stickerNote(s.db, a.ref)?.audience, undefined);
  });

  it("the card token is a sticker token bound to the card message", async () => {
    const s = setup({ reply: PERSON });
    s.lib.sighted(s.send("stk_bob", "team", "bob"));
    await settle();
    const sent = s.adapter.sent.find((x) => x.message.form === "sticker_card");
    const m = sent?.message as Extract<OutboundMessage, { form: "sticker_card" }>;
    const t = getCardToken(s.db, m.token.nonce);
    assert.equal(t?.purpose, "sticker");
    assert.equal(t?.messageId, f(sent?.messageId ?? ""));
    assert.deepEqual(t?.choices, ["save", "not_person", "skip"]);
  });
});

// ─── the send rule and rendering ───────────────────────────────────────────────

async function labelled(
  s: ReturnType<typeof setup>,
  o: { personId?: string; name?: string; audience?: StickerAudience } = {},
) {
  const a = s.send("stk_bob", "team", "bob");
  await s.lib.describe(a.ref, a);
  saveStickerNote(s.db, a.ref, {
    person: {
      ...(o.personId === undefined ? { id: f("bob") } : o.personId === "" ? {} : { id: o.personId }),
      name: o.name ?? "Bob Li",
    },
    ...(o.audience ? { audience: o.audience } : {}),
    explanation: "our LGTM",
    by: acl.owner.id,
    at: new Date(),
  });
  return a.ref;
}

describe("sticker send rule", () => {
  const deps = (s: ReturnType<typeof setup>) => ({
    adapter: () => s.adapter,
    ownerTenant: () => acl.owner.tenantId,
  });
  const check = async (s: ReturnType<typeof setup>, ref: string, chat: string) => {
    const note = stickerNote(s.db, ref);
    assert.ok(note);
    return stickerAudience(note, f(chat), deps(s));
  };

  it("a sticker not looked at yet is never sent; one with no person goes anywhere the other rules allow", async () => {
    const s = setup();
    const a = s.send("stk_cat", "team", "bob");
    assert.deepEqual(await check(s, a.ref, "team"), {
      ok: false,
      reason: "that sticker hasn't been looked at yet: it might show a real person",
    });
    await s.lib.describe(a.ref, a);
    assert.deepEqual(await check(s, a.ref, "team"), { ok: true });
    assert.deepEqual(await check(s, a.ref, "mixed"), { ok: true });
    assert.deepEqual(await check(s, a.ref, "dm-dave"), { ok: true });
  });

  it("unlabelled or skipped: never, anywhere; marked not a person: like any sticker", async () => {
    const s = setup({ reply: PERSON });
    const a = s.send("stk_bob", "team", "bob");
    await s.lib.describe(a.ref, a);
    for (const chat of ["team", "dm-owner", "mixed"])
      assert.deepEqual(await check(s, a.ref, chat), {
        ok: false,
        reason: "it shows a real person the owner hasn't labelled: it is never sent",
      });
    s.db.prepare("UPDATE stickers SET person_state = 'skipped' WHERE sticker_id = ?").run(a.ref);
    assert.equal((await check(s, a.ref, "team")).ok, false);
    s.db.prepare("UPDATE stickers SET person_state = 'not_person' WHERE sticker_id = ?").run(a.ref);
    assert.deepEqual(await check(s, a.ref, "mixed"), { ok: true });
  });

  it("labelled: a group the person is a member of; not a group without them", async () => {
    const s = setup({ reply: PERSON });
    const ref = await labelled(s);
    assert.deepEqual(await check(s, ref, "team"), { ok: true });
    s.adapter.addGroup("other", { members: { owner: HOME, carol: HOME } });
    assert.deepEqual(await check(s, ref, "other"), {
      ok: false,
      reason: "it shows a real person who isn't in this group",
    });
  });

  it("a group with people from outside your organisation is refused, even one the person is in or the owner allowed", async () => {
    const s = setup({ reply: PERSON });
    const ref = await labelled(s, { audience: { groups: [f("mixed")], people: [] } });
    assert.deepEqual(await check(s, ref, "mixed"), {
      ok: false,
      reason: "it shows a real person and this group has people from outside your organisation",
    });
    // The platform marking the group as shared with other companies counts the same.
    s.adapter.addGroup("shared", { members: { owner: HOME, bob: HOME }, external: true });
    assert.equal((await check(s, ref, "shared")).ok, false);
  });

  it("labelled: a DM with the person; a DM with anyone else is refused (no department rule)", async () => {
    const s = setup({ reply: PERSON });
    const ref = await labelled(s);
    s.adapter.addDm("dm-bob", "bob", HOME);
    s.adapter.personLookups.length = 0;
    assert.deepEqual(await check(s, ref, "dm-bob"), { ok: true });
    const other = {
      ok: false,
      reason: "it shows a real person and this DM is with someone the owner hasn't allowed",
    };
    assert.deepEqual(await check(s, ref, "dm-dave"), other);
    // The owner too, unless they allowed themselves; the directory is never asked.
    assert.deepEqual(await check(s, ref, "dm-owner"), other);
    assert.deepEqual(s.adapter.personLookups, []);
  });

  it("an audience group: allowed although the person isn't in it, even when labelled by name only", async () => {
    const s = setup({ reply: PERSON });
    s.adapter.addGroup("other", { members: { owner: HOME, carol: HOME } });
    const ref = await labelled(s, { audience: { groups: [f("other")], people: [] } });
    assert.deepEqual(await check(s, ref, "other"), { ok: true });
    assert.deepEqual(await check(s, ref, "team"), { ok: true });
    const t = setup({ reply: PERSON });
    t.adapter.addGroup("other", { members: { owner: HOME, carol: HOME } });
    const byName = await labelled(t, { personId: "", audience: { groups: [f("other")], people: [] } });
    assert.deepEqual(await check(t, byName, "other"), { ok: true });
  });

  it("an audience person: a DM with them is allowed, a DM with anyone else still isn't", async () => {
    const s = setup({ reply: PERSON });
    const ref = await labelled(s, { audience: { groups: [], people: [{ id: f("dave"), name: "Dave" }] } });
    assert.deepEqual(await check(s, ref, "dm-dave"), { ok: true });
    assert.equal((await check(s, ref, "dm-owner")).ok, false);
    // An audience person allows DMs only: not a group they're in without the labelled person.
    s.adapter.addGroup("daves", { members: { owner: HOME, dave: HOME } });
    assert.deepEqual(await check(s, ref, "daves"), {
      ok: false,
      reason: "it shows a real person who isn't in this group",
    });
  });

  it("anything that can't be checked refuses", async () => {
    const s = setup({ reply: PERSON });
    const ref = await labelled(s, { audience: { groups: [f("team")], people: [] } });
    // The member lookup fails, even for an audience group.
    s.adapter.failLookups.add("team");
    assert.deepEqual(await check(s, ref, "team"), {
      ok: false,
      reason: "this chat's members couldn't be checked",
    });
    // Labelled by name only, in a group the owner didn't allow: membership can't decide.
    const t = setup({ reply: PERSON });
    const byName = await labelled(t, { personId: "" });
    assert.deepEqual(await check(t, byName, "team"), {
      ok: false,
      reason: "it shows a real person labelled by name only: their membership can't be checked",
    });
    assert.equal((await check(t, byName, "dm-owner")).ok, false);
    // FUSHI not in the group; no adapter at all.
    const u = setup({ reply: PERSON });
    const r = await labelled(u, { audience: { groups: [f("team")], people: [] } });
    const team = u.adapter.chats.get("team");
    assert.ok(team);
    team.botIsMember = false;
    assert.deepEqual(await check(u, r, "team"), { ok: false, reason: "FUSHI isn't in this group" });
    const note = stickerNote(u.db, r);
    assert.ok(note);
    assert.deepEqual(
      await stickerAudience(note, f("team"), { adapter: () => undefined, ownerTenant: () => HOME }),
      { ok: false, reason: "the chat platform is not connected" },
    );
  });

  it("is what the library tells the reply path", async () => {
    const s = setup({ reply: PERSON });
    const ref = await labelled(s);
    assert.equal(await s.lib.sendRefusal(ref, f("team")), undefined);
    assert.match((await s.lib.sendRefusal(ref, f("mixed"))) ?? "", /outside your organisation/);
    assert.equal(await s.lib.sendRefusal(f("nope"), f("team")), "that sticker isn't in the sticker library");
  });
});

describe("sticker rendering for sessions", () => {
  it("names the person only where the send rule allows; elsewhere a colleague's photo, the caption hidden", async () => {
    const s = setup({ reply: PERSON });
    s.adapter.addGroup("other", { members: { owner: HOME, carol: HOME } });
    const ref = await labelled(s, { audience: { groups: [f("other")], people: [{ id: f("dave") }] } });
    const named = `[sticker: a man gives a thumbs up, grinning: approval; shows Bob Li; caption "Bob says LGTM"; owner's note: "our LGTM" · ref=${ref}]`;
    const hidden = `[sticker: a man gives a thumbs up, grinning: approval; ${COLLEAGUE_PHOTO}; owner's note: "our LGTM" · ref=${ref}]`;
    for (const chat of ["team", "other", "dm-dave"])
      assert.equal((await s.lib.render([ref], f(chat))).get(ref), named, chat);
    for (const chat of ["mixed", "dm-owner"]) {
      const line = (await s.lib.render([ref], f(chat))).get(ref);
      assert.equal(line, hidden, chat);
      assert.equal(line?.includes("Bob"), false);
    }
  });

  it("an unlabelled person is a colleague's photo everywhere; brackets in any text can't close the line", async () => {
    const s = setup({ reply: { ...PERSON, description: "a man [waves] <b>hi</b>" } });
    const a = s.send("stk_bob", "team", "bob");
    const line = (await s.lib.render([a.ref], f("team"))).get(a.ref) ?? "";
    assert.equal(line, `[sticker: a man waves b hi /b; ${COLLEAGUE_PHOTO} · ref=${a.ref}]`);
  });
});

describe("sticker lines in a session's turn", () => {
  it("the turn's own sticker and any quoted one read as the library's line; without it, the placeholder", () => {
    const turn = {
      dedupId: "d1",
      chatId: f("team"),
      chatKind: "group" as const,
      sender: f("bob"),
      senderIsOwner: false,
      text: "",
      sticker: f("stk_cat"),
      quoteChain: [
        {
          messageId: f("m0"),
          from: "person" as const,
          sender: f("carol"),
          text: `[sticker ref=${f("stk_dog")}]`,
        },
      ],
      receivedAt: "2026-11-13T10:00:00.000Z",
    };
    const media = new Map([
      [f("stk_cat"), `[sticker: a cat nods · ref=${f("stk_cat")}]`],
      [f("stk_dog"), `[sticker: a dog waves · ref=${f("stk_dog")}]`],
    ]);
    const text = renderTurn([turn], { dial: "light", media });
    assert.match(text, /\[sticker: a cat nods · ref=fake:stk_cat\]/);
    assert.match(text, /\[sticker: a dog waves · ref=fake:stk_dog\]/);
    assert.equal(text.includes("[sticker ref="), false);
    const bare = renderTurn([turn], { dial: "light" });
    assert.match(bare, /\[sticker ref=fake:stk_cat\]/);
  });
});

/**
 * An animated GIF of `width` × `height`, one solid frame per colour (a two-colour table each), its LZW data
 * a clear code before every pixel, so no table entry is ever made: decodable by any GIF reader.
 */
function animatedGif(width: number, height: number, colours: Array<[number, number, number]>): Buffer {
  const parts: Buffer[] = [Buffer.from("GIF89a", "latin1")];
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  parts.push(lsd);
  // NETSCAPE2.0: loop forever.
  parts.push(Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from("NETSCAPE2.0", "latin1"), 3, 1, 0, 0, 0]));
  for (const [r, g, b] of colours) {
    parts.push(Buffer.from([0x21, 0xf9, 4, 0x04, 10, 0, 0, 0]));
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(width, 5);
    desc.writeUInt16LE(height, 7);
    desc[9] = 0x80; // a local colour table of 2 entries
    parts.push(desc, Buffer.from([r, g, b, 0, 0, 0]));
    // Minimum code size 2: clear = 4, end = 5, codes 3 bits wide while the table stays empty.
    const codes: number[] = [];
    for (let i = 0; i < width * height; i++) codes.push(4, 0);
    codes.push(5);
    const bytes: number[] = [];
    let acc = 0;
    let bits = 0;
    for (const c of codes) {
      acc |= c << bits;
      bits += 3;
      while (bits >= 8) {
        bytes.push(acc & 0xff);
        acc >>= 8;
        bits -= 8;
      }
    }
    if (bits > 0) bytes.push(acc & 0xff);
    parts.push(Buffer.from([2]));
    for (let i = 0; i < bytes.length; i += 255) {
      const block = bytes.slice(i, i + 255);
      parts.push(Buffer.from([block.length, ...block]));
    }
    parts.push(Buffer.from([0]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}
