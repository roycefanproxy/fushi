import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import { CARD_LINKS_MAX, CARD_TEXT_MAX, cardText } from "../src/adapters/lark/cardtext.ts";

/** The simplified shape the message APIs give back for a card (verified live). */
const ALERT = {
  title: " [Firing][warning][Region-1][P1] Downstream ledger-api High Error Rate - checkout-svc",
  elements: [
    [
      { tag: "text", text: "Service:" },
      { tag: "text", text: " checkout-svc" },
    ],
    [
      { tag: "text", text: "Error rate: " },
      { tag: "text", text: "12.5%" },
    ],
    [{ tag: "hr" }],
    [{ tag: "a", href: "https://alerts.example.test/view?error_id=abc123&rule=77", text: "🔗 Open alert" }],
    [{ tag: "a", href: "https://alerts.example.test/x", text: "https://alerts.example.test/x" }],
    [
      { tag: "at", user_id: "@_user_1", user_name: "Ann Lee" },
      { tag: "text", text: " please look" },
    ],
    [{ tag: "img", image_key: "img_v3_chart" }],
    [
      { tag: "button", text: "Ack" },
      { tag: "button", text: "Mute 1h" },
    ],
  ],
};

describe("Lark card text: the simplified shape (message list / get)", () => {
  it("title first, then a line per row: text runs joined, links with whole URLs, mention keys, buttons", () => {
    const r = cardText(ALERT, { mentionKeys: new Set(["@_user_1"]) });
    assert.equal(
      r.text,
      [
        "[Firing][warning][Region-1][P1] Downstream ledger-api High Error Rate - checkout-svc",
        "Service: checkout-svc",
        "Error rate: 12.5%",
        "---",
        "🔗 Open alert (https://alerts.example.test/view?error_id=abc123&rule=77)",
        "https://alerts.example.test/x",
        "@_user_1 please look",
        "[button: Ack] [button: Mute 1h]",
      ].join("\n"),
    );
    assert.deepEqual(r.imageKeys, ["img_v3_chart"]);
  });

  it("a row of labelled fields as runs (label, value, label, value…) gets a line per field", () => {
    const card = {
      title: "[firing][warning][region-a][P1] Queue backlog growing - billing-worker",
      elements: [
        [
          { tag: "text", text: "Service:" },
          { tag: "text", text: " billing-worker" },
          { tag: "text", text: "Cluster:" },
          { tag: "text", text: " region-a" },
          { tag: "text", text: "Rule:" },
          { tag: "text", text: " [P1] Queue backlog growing - billing-worker" },
          { tag: "text", text: "Fired at:" },
          { tag: "text", text: " 2026-11-13 09:58:00 UTC (for 3 min)" },
          { tag: "text", text: "值班人：" },
          { tag: "text", text: " Erin Park" },
          { tag: "text", text: "Notify by: " },
          { tag: "text", text: "Chat + Phone" },
        ],
        [
          { tag: "text", text: "Tags: " },
          { tag: "text", text: "queue: " },
          { tag: "text", text: "billing-jobs" },
          { tag: "text", text: "dc: " },
          { tag: "text", text: "dc-1" },
        ],
        [
          { tag: "text", text: "Seen " },
          { tag: "text", text: "at 10:42: " },
          { tag: "text", text: "twice" },
        ],
      ],
    };
    assert.equal(
      cardText(card).text,
      [
        "[firing][warning][region-a][P1] Queue backlog growing - billing-worker",
        "Service: billing-worker",
        "Cluster: region-a",
        "Rule: [P1] Queue backlog growing - billing-worker",
        "Fired at: 2026-11-13 09:58:00 UTC (for 3 min)",
        "值班人： Erin Park",
        "Notify by: Chat + Phone",
        "Tags:",
        "queue: billing-jobs",
        "dc: dc-1",
        "Seen at 10:42: twice",
      ].join("\n"),
    );
  });

  it("an `at` whose key the message doesn't carry is shown by name; FUSHI's own is removed", () => {
    const card = {
      title: "t",
      elements: [
        [
          { tag: "at", user_id: "@_user_9", user_name: "Bo" },
          { tag: "text", text: " and " },
          { tag: "at", user_id: "ou_fushibot", user_name: "FUSHI" },
          { tag: "at", user_id: "all" },
        ],
      ],
    };
    const r = cardText(card, { mentionKeys: new Set(["@_user_1"]), botOpenId: "ou_fushibot" });
    assert.equal(r.text, "t\n@Bo and @all");
  });
  it("the other tags the message list gives: a note keeps its lines, selects and unknown elements are left out", () => {
    const card = {
      title: "t",
      elements: [
        [{ tag: "note", elements: [{ tag: "text", text: "[10:45Z] muted 6h\n[10:47Z] muted 1w" }] }],
        [
          { tag: "select_static", options: ["mute 1h", "mute 1d"], placeholder: "Mute" },
          { tag: "unknown", elements: "" },
        ],
        [
          { tag: "text", text: "Env: r1(" },
          { tag: "a", href: "https://errors.example.test/list?page=1&search=%7B%22svc%22%7D", text: "prod" },
          { tag: "text", text: ")" },
        ],
      ],
    };
    assert.equal(
      cardText(card).text,
      "t\n[10:45Z] muted 6h\n[10:47Z] muted 1w\nEnv: r1(prod (https://errors.example.test/list?page=1&search=%7B%22svc%22%7D))",
    );
  });
});

describe("Lark card text: full card JSON", () => {
  it("1.0: header, div with lark_md and fields, hr, note, action buttons (link button with its URL)", () => {
    const card = {
      config: { wide_screen_mode: true },
      header: { title: { tag: "plain_text", content: "Disk almost full" }, template: "red" },
      elements: [
        {
          tag: "div",
          text: { tag: "lark_md", content: "**Host** db-7 at <font color='red'>93%</font>" },
          fields: [
            { is_short: true, text: { tag: "lark_md", content: "**Owner:** <at id=ou_ann></at>" } },
            { is_short: true, text: { tag: "plain_text", content: "Since 06:00" } },
          ],
          extra: { tag: "img", img_key: "img_extra" },
        },
        { tag: "hr" },
        {
          tag: "note",
          elements: [
            { tag: "plain_text", content: "from disk-monitor" },
            { tag: "img", img_key: "img_note" },
          ],
        },
        {
          tag: "action",
          actions: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "Runbook" },
              url: "https://wiki.example.test/runbook?id=42",
            },
            { tag: "button", text: { tag: "plain_text", content: "Ack" }, value: { k: "v" } },
            { tag: "select_static", placeholder: { tag: "plain_text", content: "pick" } },
          ],
        },
      ],
    };
    const r = cardText(card);
    assert.equal(
      r.text,
      [
        "Disk almost full",
        "Host db-7 at 93%",
        "Owner: @someone",
        "Since 06:00",
        "---",
        "from disk-monitor",
        "[button: Runbook (https://wiki.example.test/runbook?id=42)] [button: Ack]",
      ].join("\n"),
    );
    assert.deepEqual(r.imageKeys, ["img_extra", "img_note"]);
  });

  it("1.0 with i18n elements and header: one locale", () => {
    const card = {
      i18n_header: { zh_cn: { title: { tag: "plain_text", content: "部署完成" } } },
      i18n_elements: { zh_cn: [{ tag: "markdown", content: "版本 **v2**" }] },
    };
    assert.equal(cardText(card).text, "部署完成\n版本 v2");
  });

  it("2.0: header with subtitle and tags, markdown links and mentions, columns, a collapsed panel, a table", () => {
    const card = {
      schema: "2.0",
      header: {
        title: { tag: "plain_text", content: "Deploy finished" },
        subtitle: { tag: "plain_text", content: "orders-svc to prod" },
        text_tag_list: [{ tag: "text_tag", text: { tag: "plain_text", content: "OK" } }],
      },
      body: {
        elements: [
          {
            tag: "markdown",
            content:
              "Build [#42](https://ci.example.test/b/42?run_id=9001) by <at id=ou_ann>Ann Lee</at> <at id=ou_fushibot></at>",
          },
          {
            tag: "column_set",
            columns: [
              { tag: "column", elements: [{ tag: "markdown", content: "**Duration** 4m" }] },
              { tag: "column", elements: [{ tag: "img", img_key: "img_col" }] },
            ],
          },
          {
            tag: "collapsible_panel",
            expanded: false,
            header: { title: { tag: "markdown", content: "**Steps**" } },
            elements: [
              { tag: "div", text: { tag: "plain_text", content: "build ok" } },
              {
                tag: "collapsible_panel",
                header: { title: { tag: "plain_text", content: "Nested" } },
                elements: [{ tag: "markdown", content: "deep line" }],
              },
            ],
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "Open pipeline" },
            behaviors: [{ type: "open_url", default_url: "https://ci.example.test/p/7?stage=deploy" }],
          },
          {
            tag: "table",
            columns: [
              { name: "region", display_name: "Region" },
              { name: "status", display_name: "Status" },
            ],
            rows: [{ region: "r1", status: [{ text: "done" }] }],
          },
          { tag: "hr" },
          {
            tag: "form",
            elements: [
              { tag: "input", name: "x" },
              { tag: "markdown", content: "in a form" },
            ],
          },
        ],
      },
    };
    const r = cardText(card, { botOpenId: "ou_fushibot" });
    assert.equal(
      r.text,
      [
        "Deploy finished [OK]",
        "orders-svc to prod",
        "Build #42 (https://ci.example.test/b/42?run_id=9001) by @Ann Lee",
        "Duration 4m",
        "Steps",
        "build ok",
        "Nested",
        "deep line",
        "[button: Open pipeline (https://ci.example.test/p/7?stage=deploy)]",
        "Region | Status",
        "r1 | done",
        "---",
        "in a form",
      ].join("\n"),
    );
    assert.deepEqual(r.imageKeys, ["img_col"]);
  });

  it("a card wrapped as a JSON string (user_dsl, json_card) reads like the card itself", () => {
    const inner = { header: { title: { tag: "plain_text", content: "Wrapped" } }, elements: [] };
    assert.equal(cardText({ user_dsl: JSON.stringify(inner) }).text, "Wrapped");
    assert.equal(cardText({ json_card: JSON.stringify(inner) }).text, "Wrapped");
    assert.equal(cardText(JSON.stringify(inner)).text, "Wrapped");
  });

  it("markup never survives: mention tags, entity-encoded tags, unclosed tags", () => {
    const card = {
      title: '<at user_id="ou_x">Eve</at> hi',
      elements: [
        [{ tag: "text", text: "plain <at id=all></at> and <at id=ou_y" }],
        [{ tag: "md", text: "&lt;at id=all&gt;&lt;/at&gt; <b>bold</b>" }],
      ],
    };
    const r = cardText(card);
    assert.doesNotMatch(r.text, /<\/?at/i);
    assert.match(r.text, /^Eve hi\n/);
    assert.match(r.text, /@all bold$/);
  });

  it("a card with no text gives empty text; a card entity reference too", () => {
    assert.equal(cardText({ elements: [[{ tag: "img", image_key: "img_only" }]] }).text, "");
    assert.equal(cardText({ type: "card", data: { card_id: "7000" } }).text, "");
    assert.equal(cardText("not json").text, "");
  });
});

describe("Lark card text: the cap", () => {
  it("at most CARD_TEXT_MAX characters, the lines past it counted as (+N more)", () => {
    const card = {
      title: "Many",
      elements: Array.from({ length: 400 }, (_, i) => [{ tag: "text", text: `row ${i} ${"x".repeat(30)}` }]),
    };
    const r = cardText(card);
    assert.ok(r.text.length <= CARD_TEXT_MAX, String(r.text.length));
    const m = /\n\(\+(\d+) more\)$/.exec(r.text);
    assert.ok(m, r.text.slice(-60));
    const shown = r.text.split("\n").length - 1;
    // Every row is either shown or counted.
    assert.equal(shown + Number(m[1]), 401);
  });

  it("a long line is cut, never inside a URL", () => {
    const url = `https://logs.example.test/q?error_id=${"9".repeat(60)}`;
    const card = { title: "t", elements: [[{ tag: "text", text: `${"word ".repeat(30)}${url} tail` }]] };
    const r = cardText(card, { max: 170, linksMax: 0 });
    assert.ok(r.text.length <= 170);
    assert.ok(!r.text.includes("https://") || r.text.includes(url), r.text);
    assert.match(r.text, /…$/);
    // By default the cut URL follows, whole, in the links section.
    assert.match(
      cardText(card, { max: 170 }).text,
      new RegExp(`…\nLinks in the rest:\n${url.replace(/[.?]/g, "\\$&")}$`),
    );
  });

  it("the links in the cut part follow in their own budget; a URL too long keeps its short parameters", () => {
    const history = (id: string) =>
      `https://alerts.example.test/history?groupID=${id}&linkType=history&backupURL=${"%2F".repeat(200)}`;
    const card = {
      title: "[firing][P1] Queue backlog growing - billing-worker",
      elements: [
        ...Array.from({ length: 120 }, (_, i) => [{ tag: "text", text: `detail ${i} ${"y".repeat(40)}` }]),
        [
          { tag: "text", text: "Diagnostic: " },
          { tag: "a", href: "https://alerts.example.test/rule/4242?view=1", text: "Rule" },
          { tag: "text", text: " " },
          { tag: "a", href: history("0a1b2c3d4e5f60718293a4b5"), text: "History" },
        ],
        [{ tag: "button", text: "Open", url: "https://alerts.example.test/rule/4242?view=1" }],
      ],
    };
    const r = cardText(card);
    const [body, links] = r.text.split("\nLinks in the rest:\n") as [string, string];
    assert.ok(body.length <= CARD_TEXT_MAX, String(body.length));
    assert.match(body, /\(\+\d+ more\)$/);
    assert.ok(r.text.length <= CARD_TEXT_MAX + CARD_LINKS_MAX);
    assert.deepEqual(links.split("\n"), [
      "https://alerts.example.test/rule/4242?view=1",
      history("0a1b2c3d4e5f60718293a4b5"),
    ]);
    // Little room: the long parameter is left out, the ID kept; no room at all: the links counted.
    const tight = cardText(card, { linksMax: 200 }).text.split("\nLinks in the rest:\n")[1];
    assert.equal(
      tight,
      "https://alerts.example.test/rule/4242?view=1\nhttps://alerts.example.test/history?groupID=0a1b2c3d4e5f60718293a4b5&linkType=history&backupURL=…",
    );
    assert.match(
      cardText(card, { linksMax: 80 }).text,
      /\nLinks in the rest:\nhttps:\/\/alerts\.example\.test\/rule\/4242\?view=1\n\(\+1 more links\)$/,
    );
    assert.ok(!cardText(card, { linksMax: 10 }).text.includes("Links in the rest"));
    // A short card has no links section.
    assert.ok(!cardText(ALERT).text.includes("Links in the rest"));
  });
});

describe("Lark card text: property", () => {
  const tags = [
    "text",
    "plain_text",
    "lark_md",
    "markdown",
    "md",
    "a",
    "at",
    "img",
    "button",
    "hr",
    "div",
    "note",
    "action",
    "column_set",
    "column",
    "collapsible_panel",
    "table",
    "form",
    "chart",
    "checker",
    "weird",
  ];
  const nasty = fc.oneof(
    fc.string(),
    fc.constantFrom(
      "<at id=all></at>",
      "<at user_id='ou_1'>x</at>",
      "<AT id=ou_2>",
      "&lt;at id=all&gt;",
      "&#60;at id=3&#62;",
      "<at",
      "<<at>at>",
      "[x](https://e.test/?a=1)",
      "<link url='https://e.test'>l</link>",
      "&#99999999;",
    ),
  );
  const { node } = fc.letrec((tie) => ({
    node: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      nasty,
      fc.integer(),
      fc.constant(null),
      fc.array(tie("node"), { maxLength: 4 }),
      fc.record(
        {
          tag: fc.constantFrom(...tags),
          text: tie("node"),
          content: nasty,
          href: nasty,
          user_id: fc.oneof(nasty, fc.constantFrom("@_user_1", "ou_fushibot", "all")),
          user_name: nasty,
          elements: fc.array(tie("node"), { maxLength: 4 }),
          columns: fc.array(tie("node"), { maxLength: 3 }),
          fields: fc.array(tie("node"), { maxLength: 3 }),
          actions: fc.array(tie("node"), { maxLength: 3 }),
          header: tie("node"),
          img_key: nasty,
          rows: fc.array(tie("node"), { maxLength: 3 }),
        },
        { requiredKeys: ["tag"] },
      ),
    ),
  }));
  const card = fc.record(
    {
      schema: fc.constantFrom("2.0", undefined),
      title: nasty,
      header: node,
      elements: fc.array(node, { maxLength: 5 }),
      body: fc.record({ elements: fc.array(node, { maxLength: 5 }) }),
      user_dsl: fc.oneof(nasty, fc.json()),
    },
    { requiredKeys: [] },
  );

  it("never throws, never emits mention markup, stays within the cap", () => {
    fc.assert(
      fc.property(
        fc.oneof(card, fc.json(), node),
        fc.integer({ min: 40, max: 600 }),
        fc.integer({ min: 0, max: 300 }),
        (c, max, linksMax) => {
          const r = cardText(c, {
            mentionKeys: new Set(["@_user_1"]),
            botOpenId: "ou_fushibot",
            max,
            linksMax,
          });
          assert.doesNotMatch(r.text, /<\/?at/i);
          assert.ok(r.text.length <= max + linksMax, `${r.text.length} > ${max} + ${linksMax}`);
          assert.ok(r.imageKeys.every((k) => typeof k === "string" && k !== ""));
        },
      ),
      { numRuns: 400 },
    );
  });

  it("never throws on deeply nested input", () => {
    let deep: unknown = { tag: "markdown", content: "bottom" };
    for (let i = 0; i < 5_000; i++) deep = { tag: "column", elements: [deep] };
    assert.doesNotThrow(() => cardText({ elements: [deep] }));
    let rows: unknown = [{ tag: "text", text: "x" }];
    for (let i = 0; i < 5_000; i++) rows = [rows];
    assert.doesNotThrow(() => cardText({ elements: [rows] }));
  });
});
