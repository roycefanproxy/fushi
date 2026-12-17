// A fake GitHub on node:http for the upgrade tests (no test ever reaches the network): the REST calls an
// upgrade makes, answered from a real local git repo, and codeload's tarball made by `git archive` the way
// GitHub makes it (a `<owner>-<name>-<sha7>/` top folder). Two servers, so the API's redirect to codeload
// crosses origins as it does on GitHub. The release list has one GitHub Release per `v*` tag, published,
// unless `releases` (or `releaseOf`) says otherwise: none, a draft or a pre-release; drafts are listed only
// to a caller with a token, as GitHub lists them only to one that can push; `releases/latest` is the
// highest published one not marked pre-release, or 404. Switches: `archive` serves a
// hand-made tar (makeTar) instead, `redirectTo` sends the tarball elsewhere, `tarballStatus` answers the
// tarball with that status, `huge` serves a tarball of that many bytes, `down` closes every connection.
// `requests` lists every API request (method and path), codeload's apart; `authorized` counts those with a
// token. Given the test, `start` ties the servers to it (see there).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { spawnProcess } from "../../src/core/process/spawn.ts";

async function gitOut(dir: string, args: string[], binary = false) {
  const r = await spawnProcess(["git", "-C", dir, ...args], {
    env: { kind: "allowlist" },
    set: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    secrets: new Map(),
    timeoutMs: 30_000,
    capture: { bytes: 64 * 1024 * 1024, ...(binary ? { binary: true } : {}) },
  });
  return { ok: r.exitCode === 0, text: r.stdout.text, bytes: r.stdout.bytes ?? Buffer.alloc(0) };
}

/** A tag's GitHub Release: `{}` is published; null is none. */
export interface FakeRelease {
  draft?: boolean;
  prerelease?: boolean;
}

export class FakeGitHub {
  readonly repo: string;
  readonly dir: string;
  readonly requests: string[] = [];
  /** How many API requests carried a token (an Authorization header). */
  authorized = 0;
  readonly downloads: string[] = [];
  api = "";
  codeload = "";
  /** A plain tar served (gzipped) in place of the real archive: a crafted one (makeTar). */
  archive: Buffer | undefined;
  /** The tarball's redirect goes here instead of codeload. */
  redirectTo: string | undefined;
  /** A tarball of this many bytes instead of the real one; `noLength` leaves out its Content-Length. */
  huge: { bytes: number; noLength?: boolean } | undefined;
  /** Every connection is closed unanswered. */
  down = false;
  /** The tarball endpoint answers with this status (and GitHub's JSON error) instead of its redirect. */
  tarballStatus: number | undefined;
  /** API requests without a token get GitHub's rate-limit answer (403, remaining 0), as on a shared address. */
  rateLimitAnonymous = false;
  /** Each tag's Release where it differs from `releaseOf`'s. */
  readonly releases = new Map<string, FakeRelease | null>();
  /** A tag's Release when `releases` doesn't name it: by default, a published one. */
  releaseOf: (tag: string) => FakeRelease | null = () => ({});
  readonly #servers: Server[] = [];

  private constructor(dir: string, repo: string) {
    this.dir = dir;
    this.repo = repo;
  }

  /**
   * Serves the git repo at `dir` as GitHub's `repo` (`owner/name`). With `t`, the servers close when that
   * test ends, by its `after` and its `signal`, and none starts once it has ended. A test past its timeout
   * goes on running (node:test only marks it failed), and an `after` it adds then never runs: a server it
   * started would keep the file's process alive until something killed it.
   */
  static async start(
    dir: string,
    repo = "owner/fushi",
    t?: Pick<TestContext, "after" | "signal">,
  ): Promise<FakeGitHub> {
    t?.signal.throwIfAborted();
    const g = new FakeGitHub(dir, repo);
    g.api = await g.#listen((req, res) => g.#api(req, res));
    g.codeload = await g.#listen((req, res) => g.#codeload(req, res));
    if (t) {
      t.after(() => g.close());
      if (t.signal.aborted) {
        await g.close();
        t.signal.throwIfAborted();
      }
      t.signal.addEventListener("abort", () => void g.close(), { once: true });
    }
    return g;
  }

  async close(): Promise<void> {
    await Promise.all(
      this.#servers.map(
        (s) =>
          new Promise<void>((r) => {
            s.closeAllConnections();
            s.close(() => r());
          }),
      ),
    );
  }

  /** The API requests whose path starts with `/repos/<repo>/<prefix>`. */
  count(prefix: string): number {
    return this.requests.filter((r) => r.startsWith(`GET /repos/${this.repo}/${prefix}`)).length;
  }

  async #listen(handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<string> {
    const s = createServer((req, res) => {
      if (this.down) {
        req.socket.destroy();
        return;
      }
      handle(req, res).catch((err: unknown) => {
        res.writeHead(500);
        res.end(String(err));
      });
    });
    this.#servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }

  #json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  }

  async #api(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.api);
    this.requests.push(`${req.method} ${url.pathname}`);
    if (req.headers.authorization !== undefined) this.authorized++;
    if (this.rateLimitAnonymous && req.headers.authorization === undefined)
      return this.#json(
        res,
        403,
        { message: "API rate limit exceeded" },
        {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
        },
      );
    const base = `/repos/${this.repo}/`;
    if (!url.pathname.startsWith(base)) return this.#json(res, 404, { message: "Not Found" });
    const rest = url.pathname.slice(base.length);
    const refm = rest.match(/^git\/matching-refs\/tags\/(.*)$/);
    if (refm) {
      const m = refm;
      const r = await gitOut(this.dir, [
        "for-each-ref",
        "--format=%(refname) %(objectname) %(objecttype)",
        `refs/tags/${m[1]}*`,
      ]);
      const refs = r.text
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const [ref, sha, type] = l.split(" ");
          return { ref, object: { sha, type } };
        });
      return this.#json(res, 200, refs);
    }
    const tagm = rest.match(/^git\/tags\/([0-9a-f]{40})$/);
    if (tagm) {
      const m = tagm;
      const r = await gitOut(this.dir, ["cat-file", "tag", m[1] as string]);
      if (!r.ok) return this.#json(res, 404, { message: "Not Found" });
      const [head, ...body] = r.text.split("\n\n");
      const field = (k: string) =>
        head
          ?.split("\n")
          .find((l) => l.startsWith(`${k} `))
          ?.slice(k.length + 1);
      const tagger = field("tagger")?.match(/(\d+) ([+-]\d{4})$/);
      return this.#json(res, 200, {
        sha: m[1],
        tag: field("tag"),
        message: body.join("\n\n"),
        tagger: { date: tagger ? new Date(Number(tagger[1]) * 1000).toISOString() : "" },
        object: { sha: field("object"), type: field("type") },
      });
    }
    const comparem = rest.match(/^compare\/([^.]+)\.\.\.(.+)$/);
    if (comparem) {
      const m = comparem;
      const rev = async (x: string) =>
        (await gitOut(this.dir, ["rev-parse", "--verify", "--quiet", `${x}^{commit}`])).text.trim();
      const [b, h] = [await rev(m[1] as string), await rev(m[2] as string)];
      if (!b || !h) return this.#json(res, 404, { message: "Not Found" });
      const anc = async (x: string, y: string) =>
        (await gitOut(this.dir, ["merge-base", "--is-ancestor", x, y])).ok;
      const status =
        b === h ? "identical" : (await anc(b, h)) ? "ahead" : (await anc(h, b)) ? "behind" : "diverged";
      const log = await gitOut(this.dir, ["log", "--reverse", "--format=%H%x1f%P%x1f%s", `${b}..${h}`]);
      const commits = log.text
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const [sha, parents, subject] = l.split("\u001f");
          return {
            sha,
            parents: (parents ?? "")
              .split(" ")
              .filter(Boolean)
              .map((p) => ({ sha: p })),
            commit: { message: `${subject}\n\nbody` },
          };
        });
      const per = Number(url.searchParams.get("per_page") ?? "250");
      return this.#json(res, 200, { status, total_commits: commits.length, commits: commits.slice(0, per) });
    }
    if (rest === "releases" || rest === "releases/latest") {
      // Newest first, as GitHub lists them (here: by tag, highest first).
      const r = await gitOut(this.dir, ["tag", "-l", "--sort=-version:refname", "v*"]);
      const authed = req.headers.authorization !== undefined;
      const list = r.text
        .split("\n")
        .filter(Boolean)
        .map((tag) => ({ tag, rel: this.releases.has(tag) ? this.releases.get(tag) : this.releaseOf(tag) }))
        .filter((x): x is { tag: string; rel: FakeRelease } => !!x.rel && (authed || !x.rel.draft))
        .map((x, i) => ({
          id: 1000 + i,
          tag_name: x.tag,
          name: x.tag,
          draft: x.rel.draft === true,
          prerelease: x.rel.prerelease === true,
        }));
      if (rest === "releases/latest") {
        // GitHub's latest: the newest published Release that isn't a pre-release; 404 when there's none.
        const latest = list.find((x) => !x.draft && !x.prerelease);
        return latest ? this.#json(res, 200, latest) : this.#json(res, 404, { message: "Not Found" });
      }
      const per = Number(url.searchParams.get("per_page") ?? "30");
      return this.#json(res, 200, list.slice(0, per));
    }
    const tarm = rest.match(/^tarball\/([0-9a-f]{40})$/);
    if (tarm) {
      const m = tarm;
      if (this.tarballStatus !== undefined)
        return this.#json(res, this.tarballStatus, { message: `answered ${this.tarballStatus}` });
      // Like api.github.com (checked against it, 2026-11-18): the tarball endpoint answers 415 to an Accept
      // it can't serve as JSON or raw, `application/octet-stream` among them, and redirects otherwise.
      const accept = String(req.headers.accept ?? "*/*");
      if (!/(^|,)\s*(\*\/\*|application\/(\*|json|vnd\.github[^,]*))\s*(;|,|$)/.test(accept))
        return this.#json(res, 415, { message: `Unsupported 'Accept' header: '${accept}'` });
      res.writeHead(302, {
        location: this.redirectTo ?? `${this.codeload}/${this.repo}/legacy.tar.gz/${m[1]}`,
      });
      res.end();
      return;
    }
    this.#json(res, 404, { message: "Not Found" });
  }

  async #codeload(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.codeload);
    this.downloads.push(url.pathname);
    if (req.headers.authorization) {
      res.writeHead(400);
      res.end("a token sent to codeload");
      return;
    }
    const m = url.pathname.match(/^\/([^/]+)\/([^/]+)\/legacy\.tar\.gz\/([0-9a-f]{40})$/);
    if (!m || `${m[1]}/${m[2]}` !== this.repo) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (this.huge) {
      res.writeHead(200, {
        "content-type": "application/x-gzip",
        ...(this.huge.noLength ? {} : { "content-length": String(this.huge.bytes) }),
      });
      const chunk = Buffer.alloc(1024 * 1024);
      let left = this.huge.bytes;
      const write = () => {
        while (left > 0) {
          const n = Math.min(left, chunk.length);
          left -= n;
          if (!res.write(chunk.subarray(0, n))) {
            res.once("drain", write);
            return;
          }
        }
        res.end();
      };
      res.on("error", () => undefined);
      write();
      return;
    }
    const sha = m[3] as string;
    const prefix = `${m[1]}-${m[2]}-${sha.slice(0, 7)}/`;
    const r = await gitOut(this.dir, ["archive", "--format=tar", `--prefix=${prefix}`, sha], true);
    const tar = this.archive ?? r.bytes;
    res.writeHead(200, { "content-type": "application/x-gzip" });
    res.end(gzipSync(tar));
  }
}

/** One entry of a hand-made tar: a file (with content), a folder, a symbolic or hard link, or a FIFO. */
export interface TarEntry {
  name: string;
  type?: "file" | "dir" | "symlink" | "hardlink" | "fifo";
  content?: string;
  link?: string;
  /** Octal file mode (default 0o755 for dirs, 0o644 for files). */
  mode?: number;
}

/** A plain ustar archive of `entries`, for archives GitHub would never send. */
export function makeTar(entries: readonly TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  const flag = { file: "0", dir: "5", symlink: "2", hardlink: "1", fifo: "6" };
  for (const e of entries) {
    const body = Buffer.from(e.content ?? "");
    const h = Buffer.alloc(512);
    const put = (off: number, len: number, v: string) => h.write(v.slice(0, len), off, len, "utf8");
    const oct = (n: number, len: number) => `${n.toString(8).padStart(len - 1, "0")}\0`;
    put(0, 100, e.name);
    put(100, 8, oct(e.mode ?? (e.type === "dir" ? 0o755 : 0o644), 8));
    put(108, 8, oct(0, 8));
    put(116, 8, oct(0, 8));
    put(124, 12, oct(body.length, 12));
    put(136, 12, oct(0, 12));
    h.fill(0x20, 148, 156);
    put(156, 1, flag[e.type ?? "file"]);
    put(157, 100, e.link ?? "");
    put(257, 6, "ustar\0");
    put(263, 2, "00");
    let sum = 0;
    for (const b of h) sum += b;
    put(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
