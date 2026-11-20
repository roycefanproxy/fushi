// The progress card's sanitised tool labels (T9 progress card): table tests for `describeToolCall` and
// `sanitizeShell`, and properties that no card built from tool calls ever carries an argument.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import { progressCard, progressSummaryCard } from "../src/adapters/lark/cards.ts";
import { ProgressCard } from "../src/core/adapter/stream.ts";
import {
  BOOKKEEPING_TOOLS,
  describeToolCall,
  isBookkeeping,
  LABEL_MAX,
  sanitizeShell,
} from "../src/core/sessions/activity.ts";
import { activityLine, progressStep } from "../src/core/sessions/stream.ts";
import { ManualClock } from "./support/clock.ts";

describe("sanitizeShell", () => {
  const table: Array<[string, string]> = [
    // program and subcommand, never arguments
    ["git log --oneline -20", "git log"],
    ["git show 3f2a9c1d", "git show"],
    ["git show 3f2a9c1d4e5b6a7c8d9e0f1a2b3c4d5e6f7a8b9c", "git show"],
    ["git -C /Users/me/secret/repo log", "git log"],
    ["git --no-pager diff HEAD~1 -- src/a.ts", "git diff"],
    ['git commit -m "fix the salary export"', "git commit"],
    ["git -x weird log", "git"],
    ["git deadbeef1", "git"],
    ["git '/tmp/x'", "git"],
    ["pnpm test", "pnpm test"],
    ["pnpm --filter @scope/pkg test", "pnpm test"],
    ["pnpm run build:prod", "pnpm run"],
    ["npm install left-pad@1.3.0", "npm install"],
    ["go test ./src/... -run TestSalary", "go test"],
    ["docker run --rm -v /srv/data:/data img:1", "docker run"],
    ["kubectl -n payroll get pods", "kubectl get"],
    ["kubectl --context=prod-eu logs deploy/x", "kubectl logs"],
    ["gh pr view 1234 --json title", "gh pr"],
    ["gh -R owner/repo issue list", "gh issue"],
    ["make -C /srv/app build", "make build"],
    // single-word programs
    ["rg -n 'password' /etc", "rg"],
    ["ls -la ~/private", "ls"],
    ["cat /secret/payroll.csv", "cat"],
    ["curl -H 'Authorization: Bearer abc' https://internal.example/api?id=42", "curl"],
    ["echo hello world", "echo"],
    ["unknownprog --flag value /a/b", "unknownprog"],
    // pipelines and compound commands
    ["git log | rg fix", "git log | rg"],
    ["cd /Users/me/repo && pnpm test", "cd && pnpm test"],
    ["ls /a; cat /b", "ls; cat"],
    ["make || echo failed", "make || echo"],
    ["sleep 5 & wait", "sleep & wait"],
    ['echo "a | b; c && d" | wc -l', "echo | wc"],
    ["a | b | c | d | e | f", "a | b | c | d …"],
    ["(cd /x && make)", "cd && make"],
    ["git log 2>&1 | head -5 > /tmp/out.txt", "git log | head"],
    // prefixes and wrappers
    ["FOO=bar cmd --x", "cmd"],
    ['API_TOKEN="s3cr3t value" NODE_ENV=prod pnpm test', "pnpm test"],
    ["sudo apt-get install -y nginx", "sudo apt-get install"],
    ["sudo -u postgres psql -c 'select 1'", "sudo psql"],
    ["env -u HOME FOO=1 node script.js", "node"],
    ["timeout 30 pnpm test", "pnpm test"],
    ["nohup /srv/bin/worker --id 7 &", "script"],
    ["nice -n 10 rg x", "rg"],
    // shells and interpreters: the inline-code flag, never the code
    ["bash -c 'rm -rf /srv/data/payroll'", "bash -c"],
    ['sh -ec "cat /etc/shadow"', "sh -c"],
    ["zsh -lc 'git log'", "zsh -c"],
    ["bash /srv/scripts/deploy.sh prod", "bash"],
    ["python3 -c 'print(open(\"/x\").read())'", "python3 -c"],
    ["python -m pytest -k salary", "python -m pytest"],
    ["python -m http.server 8000", "python -m"],
    ["node -e 'console.log(process.env)'", "node -e"],
    ["node --test test/a.test.ts", "node"],
    // paths as programs, substitutions, heredocs, comments, control flow
    ["/usr/bin/git status", "git status"],
    ["./scripts/release-payroll.sh --now", "script"],
    ["$(which git) log", "Bash"],
    ["echo $(cat /secret) `whoami`", "echo"],
    ["cat <<EOF > /tmp/notes.txt\nsalary table for alice\nrm -rf /\nEOF\nls", "cat; ls"],
    ["cat <<'END'\nsecret line\nEND", "cat"],
    ["ls # list the /secret folder", "ls"],
    ['for f in /secret/*.csv; do wc -l "$f"; done', "wc"],
    ["if [ -f /x ]; then echo yes; fi", "echo"],
    ['while read line; do echo "$line"; done < /secret/list', "read; echo"],
    // nothing parseable
    ["", "Bash"],
    ["   ", "Bash"],
    ["'/a b/c'", "Bash"],
    ['"unterminated', "Bash"],
    ["[ -f /x ]", "Bash"],
  ];
  for (const [command, label] of table) {
    it(`${JSON.stringify(command).slice(0, 60)} → ${label}`, () => {
      assert.equal(sanitizeShell(command), label);
    });
  }
});

describe("describeToolCall", () => {
  const table: Array<[string, unknown, string | undefined]> = [
    ["Read", { file_path: "/Users/me/secret/payroll.csv" }, "Read file"],
    ["Edit", { file_path: "/a/b.ts", old_string: "x", new_string: "y" }, "Edit file"],
    ["Write", { file_path: "/a/b.ts", content: "secret" }, "Write file"],
    ["NotebookEdit", { notebook_path: "/a/b.ipynb" }, "Edit notebook"],
    ["Grep", { pattern: "password", path: "/etc" }, "Grep"],
    ["Glob", { pattern: "**/*.pem" }, "Glob"],
    ["WebSearch", { query: "alice salary 2026" }, "Web search"],
    ["WebFetch", { url: "https://internal.example/doc?id=42&token=abc" }, "Web fetch"],
    ["Bash", { command: "git log -5 /secret" }, "git log"],
    ["Bash", {}, "Bash"],
    ["Bash", "not an object", "Bash"],
    ["Agent", { subagent_type: "Explore", prompt: "find the salary table" }, "Subagent: Explore"],
    ["Task", { subagent_type: "general-purpose", description: "x" }, "Subagent: general-purpose"],
    ["Agent", { subagent_type: "/etc/passwd" }, "Subagent"],
    ["Agent", { prompt: "x" }, "Subagent"],
    ["mcp__fushi__code_search", { q: "salary" }, "code_search"],
    ["mcp__fushi__acme_stats", { query: "sum(x{id=42})" }, "acme_stats"],
    ["mcp__fushi__remember", { text: "alice's phone" }, "remember"],
    ["mcp__docs__fetch", { id: "secret-doc" }, "docs/fetch"],
    ["mcp__fushi__reply", { text: "the answer" }, undefined],
    ["TodoWrite", { todos: [{ content: "secret" }] }, "TodoWrite"],
    ["Skill", { skill: "secret-skill" }, "Skill"],
    ["weird tool name with spaces", {}, "tool"],
  ];
  for (const [tool, input, label] of table) {
    it(`${tool} → ${label ?? "no step"}`, () => {
      assert.equal(describeToolCall(tool, input)?.label, label);
    });
  }

  it("activity line and step agree", () => {
    assert.equal(activityLine("Bash", { command: "git log | rg x" }), "git log | rg…");
    assert.equal(activityLine("Read", { file_path: "/a/README.md" }), "Read file…");
    assert.equal(activityLine("mcp__fushi__reply", { text: "x" }), "writing the answer…");
    assert.deepEqual(progressStep("Bash", { command: "git log | rg x" }), {
      step: { label: "git log | rg" },
      tally: { verb: "ran", one: "command", many: "commands" },
    });
  });
});

// ─── properties ─────────────────────────────────────────────────────────────────────────────────────

/** A secret-looking token: never a plain lowercase word, so it can't pass as a subcommand. */
const secret = fc
  .tuple(
    fc.constantFrom("/", "https://", "~/", "./", "--key=", "#", "@", "0x", "ID-", '"', "'"),
    fc.stringMatching(/^[A-Za-z0-9]{4,10}$/),
  )
  .map(([prefix, body]) => ({ prefix, marker: `ZQX${body}` }));

const argument = secret.map(({ prefix, marker }) => {
  switch (prefix) {
    case "/":
      return { raw: `/srv/${marker}/data.csv`, marker };
    case "https://":
      return { raw: `https://${marker}.example/p?token=${marker}`, marker };
    case "~/":
      return { raw: `~/${marker}`, marker };
    case "./":
      return { raw: `./${marker}.sh`, marker };
    case "--key=":
      return { raw: `--key=${marker}`, marker };
    case "#":
      return { raw: `#${marker}`, marker };
    case "@":
      return { raw: `@scope/${marker}`, marker };
    case "0x":
      return { raw: `${"a".repeat(3)}${marker.length}f${marker}`, marker };
    case "ID-":
      return { raw: `ID-${marker}`, marker };
    case '"':
      return { raw: `"${marker} with spaces | and; ops"`, marker };
    default:
      return { raw: `'${marker} && rm -rf /'`, marker };
  }
});

const program = fc.constantFrom(
  "git log",
  "git",
  "pnpm test",
  "rg",
  "ls",
  "cat",
  "bash -c",
  "python3 -c",
  "sudo apt-get install",
  "FOO=bar node",
  "timeout 5 make",
  "kubectl -n",
  "docker run",
  "unknownprog",
);
const operator = fc.constantFrom(" | ", " && ", " || ", "; ", "\n", " 2>&1 | ", " > ");

const command = fc
  .array(fc.tuple(program, fc.array(argument, { minLength: 1, maxLength: 3 })), {
    minLength: 1,
    maxLength: 5,
  })
  .chain((segs) =>
    fc.array(operator, { minLength: segs.length, maxLength: segs.length }).map((ops) => ({
      text: segs
        .map(([p, args], i) => `${p} ${args.map((a) => a.raw).join(" ")}${i < segs.length - 1 ? ops[i] : ""}`)
        .join(""),
      markers: segs.flatMap(([, args]) => args.map((a) => a.marker)),
    })),
  );

const toolCall = fc.oneof(
  command.map((c) => ({ tool: "Bash", input: { command: c.text } as unknown, markers: c.markers })),
  fc
    .tuple(
      fc.constantFrom(
        "Read",
        "Edit",
        "Write",
        "Grep",
        "Glob",
        "WebSearch",
        "WebFetch",
        "Agent",
        "mcp__fushi__code_search",
        "mcp__fushi__remember",
        "mcp__docs__fetch",
        "Skill",
        "SomeNewTool",
      ),
      argument,
    )
    .map(([tool, a]) => ({
      tool,
      input: {
        file_path: a.raw,
        path: a.raw,
        pattern: a.raw,
        query: a.raw,
        url: a.raw,
        prompt: a.raw,
        description: a.raw,
        q: a.raw,
        text: a.raw,
        skill: a.raw,
        id: a.raw,
      } as unknown,
      markers: [a.marker],
    })),
);

describe("sanitised labels: properties", () => {
  it("a shell command's label never holds an argument and stays short", () => {
    fc.assert(
      fc.property(command, (c) => {
        const label = sanitizeShell(c.text);
        assert.ok(label.length <= LABEL_MAX, label);
        assert.doesNotMatch(label, /ZQX|\/|=|"|'|https?:|~|@|#/, `${JSON.stringify(c.text)} → ${label}`);
      }),
      { numRuns: 500 },
    );
  });

  it("any string at all gives a label of program words only", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (s) => {
        const label = sanitizeShell(s);
        assert.match(label, /^[A-Za-z0-9._+ :|&;…-]*$/, `${JSON.stringify(s)} → ${label}`);
      }),
      { numRuns: 1000 },
    );
  });

  it("no card (live or collapsed) ever contains a path or argument from a tool input", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(toolCall, { minLength: 1, maxLength: 25 }), async (calls) => {
        const clock = new ManualClock();
        const cards: string[] = [];
        const card = new ProgressCard({
          afterMs: 0,
          now: () => clock.now,
          setTimer: clock.setTimer,
          clearTimer: clock.clearTimer,
          target: {
            open: async (view) => {
              cards.push(JSON.stringify(progressCard(view)));
              return { chatId: "fake:c", messageId: "fake:p", ref: "r" };
            },
            update: async (_h, view) => {
              cards.push(JSON.stringify(progressCard(view)));
              return true;
            },
            close: async (_h, summary) => {
              cards.push(JSON.stringify(progressSummaryCard(summary)));
              return { ok: true };
            },
          },
        });
        await clock.advance(5_000);
        for (const c of calls) {
          const s = progressStep(c.tool, c.input);
          if (s) card.step(s.step, s.tally);
          else card.activity(activityLine(c.tool, c.input));
          await clock.advance(600);
        }
        await card.close("done");
        assert.ok(cards.length >= 2);
        for (const json of cards) assert.doesNotMatch(json, /ZQX/, json);
      }),
      { numRuns: 200 },
    );
  });
});

describe("bookkeeping tools", () => {
  it("are FUSHI's own notes, memory, sticker notes and scheduling, the todo list and tool search; real work is not", () => {
    assert.deepEqual([...BOOKKEEPING_TOOLS].sort(), [
      "TodoWrite",
      "ToolSearch",
      "mcp__fushi__follow_up",
      "mcp__fushi__follow_up_cancel",
      "mcp__fushi__forget",
      "mcp__fushi__job_draft",
      "mcp__fushi__job_result",
      "mcp__fushi__misrouted",
      "mcp__fushi__recall",
      "mcp__fushi__remember",
      "mcp__fushi__session_note",
      "mcp__fushi__sticker_update",
      "mcp__fushi__suggest_topic",
      "mcp__fushi__suggest_topic_link",
      "mcp__fushi__tidy",
      "mcp__fushi__topic_add",
      "mcp__fushi__topic_read",
      "mcp__fushi__undo",
    ]);
    for (const t of ["Read", "Bash", "Agent", "mcp__fushi__code_search", "mcp__fushi__reply", "WebFetch"])
      assert.equal(isBookkeeping(t), false, t);
  });
});
