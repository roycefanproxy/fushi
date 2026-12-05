// The hostname guard (docs/design/genericity.md, PR 13): no file in the public tree names a host outside an
// allowlist. Placeholders are always fine: the reserved names (`.example`, `.test`, `.invalid`,
// `.localhost`, `.local`, `.internal`, `.arpa`, the `.corp` stand-in) and example.com, .org and .net; so are
// the public services and docs FUSHI talks to or cites, listed below with their subdomains, and the chat
// adapter's own API hosts in the adapter and its tests. Anything else is a host this tree shouldn't carry:
// an installation's own hosts belong in its gitignored `docs/internal/` or in a pack outside this repo. Unlike the private-vocabulary guard (test/public-vocab.test.ts) this one needs
// no secret, so it runs everywhere.
//
// Found: the host of any `scheme://` link and of any `name@host` (an address, an scp-style git remote), and
// a bare dotted name under .com, .net, .org, .cn, .ai or .cloud (other endings only in links: `ctx.io` is
// code more often than a host). IP literals aren't hosts here.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { baseUrl, sdkDomain } from "../src/adapters/lark/sdk.ts";
import { spawnProcess } from "../src/core/process/spawn.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Public hosts this tree may name, each with its subdomains. */
const PUBLIC = [
  // What FUSHI talks to: the model provider, the chat platform, the code hosts, package registries.
  "anthropic.com",
  "claude.ai",
  "claude.com",
  "larksuite.com",
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "codeberg.org",
  "npmjs.org",
  "npmjs.com",
  "yarnpkg.com",
  "pypi.org",
  "rubygems.org",
  "golang.org",
  "go.dev",
  // Standards, licences and fonts the files cite or load.
  "apache.org",
  "apple.com",
  "w3.org",
  "json-schema.org",
  "googleapis.com",
  "gstatic.com",
  // The design's references: other agent harnesses, their docs, papers.
  "arxiv.org",
  "chatgpt.com",
  "cognition.com",
  "cursor.com",
  "goose-docs.ai",
  "incident.io",
  "langchain.com",
  "letta.com",
  "microsoft.com",
  "openai.com",
  "openai.github.io",
  "openclaw.ai",
  "researchr.org",
  "simonwillison.net",
  "slack.dev",
  // Test inputs that need a real ending: link defanging (`evil.com`, `evil.xn--p1ai` for a punycode one,
  // `evil.md` for one a file name has too), suffix matching (`badexample.com` against example.com), a
  // credentialed host outside the reserved names.
  "evil.com",
  "evil.xn--p1ai",
  "evil.md",
  "badexample.com",
  "example.biz",
];

const RESERVED =
  /(?:^|\.)(?:example|test|invalid|localhost|local|internal|arpa|corp)$|(?:^|\.)example\.(?:com|org|net)$/;
const LABEL = `[a-z0-9](?:[a-z0-9-]*[a-z0-9])?`;
const HOST = String.raw`(?:${LABEL}\.)+[a-z][a-z0-9-]*[a-z0-9]`;
const FINDERS = [
  new RegExp(String.raw`\b[a-z][a-z0-9+.-]*://(?:[^\s/@"'\`<>()]*@)?(${HOST})`, "gi"),
  new RegExp(`[a-z0-9._%+-]@(${HOST})`, "gi"),
  new RegExp(String.raw`(?<![\w.@/-])((?:${LABEL}\.)+(?:com|net|org|cn|ai|cloud))(?![\w-])`, "gi"),
];

/** The hosts a text names, lowercased, without the trailing dot. */
function hostsIn(text: string): string[] {
  const out = new Set<string>();
  for (const re of FINDERS)
    for (const m of text.matchAll(re)) {
      const h = (m[1] as string).toLowerCase().replace(/\.$/, "");
      if (!/^[\d.]+$/.test(h)) out.add(h);
    }
  return [...out];
}

/** The chat adapter's own API hosts, as its SDK names them: allowed in the adapter and its tests only. */
const ADAPTER_HOSTS = {
  paths: ["src/adapters/lark/", "test/lark-"],
  // The SDK's default domain and its "lark" one.
  hosts: [sdkDomain(undefined), sdkDomain("lark")].map((d) => new URL(baseUrl(d)).hostname),
};

/** Whether a host may appear in the public tree, in the file at `path`. */
function hostAllowed(host: string, path = ""): boolean {
  if (ADAPTER_HOSTS.paths.some((p) => path.startsWith(p)) && ADAPTER_HOSTS.hosts.includes(host)) return true;
  return RESERVED.test(host) || PUBLIC.some((d) => host === d || host.endsWith(`.${d}`));
}

describe("public hosts (the hostname guard)", () => {
  it("finds a link's host, an address's, a bare name's; leaves code and placeholders alone", () => {
    assert.deepEqual(
      hostsIn(
        "see https://wiki.acme-intra.net/x, mail ops@acme-mail.com, git@git.acme-code.org:a/b, and build.acme.cn",
      ).sort(),
      ["acme-mail.com", "build.acme.cn", "git.acme-code.org", "wiki.acme-intra.net"],
    );
    assert.deepEqual(hostsIn("ctx.io.read(); a.b.app; react@18.3.1; http://127.0.0.1:8080/"), []);
    for (const h of ["wiki.acme-intra.net", "acme.com", "api.github.com.evil.net"])
      assert.ok(!hostAllowed(h), h);
    for (const h of [
      "api.github.com",
      "code.corp.example",
      "x.example.com",
      "ci.example.test",
      "nas.home.arpa",
    ])
      assert.ok(hostAllowed(h), h);
  });

  it("no file in the tree names a host outside the allowlist", async () => {
    const r = await spawnProcess(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      env: { kind: "allowlist" },
      secrets: new Map(),
      cwd: ROOT,
      timeoutMs: 30_000,
      capture: { bytes: 64 * 1024 * 1024 },
    });
    assert.equal(r.exitCode, 0, "git ls-files failed");
    const found: string[] = [];
    for (const path of new Set(r.stdout.text.split("\0").filter((p) => p !== ""))) {
      // This file's own examples of what the guard catches.
      if (path === "test/public-hosts.test.ts") continue;
      const full = join(ROOT, path);
      if (!existsSync(full)) continue;
      let buf: Buffer;
      try {
        buf = readFileSync(full);
      } catch {
        continue;
      }
      if (buf.subarray(0, 8192).includes(0)) continue;
      buf
        .toString("utf8")
        .split("\n")
        .forEach((line, i) => {
          for (const h of hostsIn(line)) if (!hostAllowed(h, path)) found.push(`${path}:${i + 1} ${h}`);
        });
    }
    assert.deepEqual(found, [], `hosts outside the allowlist:\n${found.join("\n")}`);
  });
});
