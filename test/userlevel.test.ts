// Skills and packs 8: user-level data per chat. In a chat that allows it, the group checks let identifiers
// and raw log lines through and still block contact details and secrets; the ACL setting is the owner's
// and never applies to a group with outside members.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";
import { userLevelState, userLevelToolsAllowed } from "../src/core/acl/userlevel.ts";
import { aclSchema } from "../src/core/config/schema.ts";
import { writeAcl } from "../src/core/config/write.ts";
import { openRegistry, upsertGroup } from "../src/core/registry/index.ts";
import { builtinIdentifiers, checkGroupText } from "../src/core/replychecks/checks.ts";
import { LARK_ADAPTERS } from "./support/modules.ts";

const ACL = `owner: { id: 'lark:owner', tenantId: 'lark:t1' }
chats:
  - { id: 'lark:oc_war', kind: oncall, mode: active, answer: everyone }
  - { id: 'lark:oc_ext', kind: team, mode: mention, answer: everyone, allowExternalMembers: true }
`;

const ctx = (userLevel: boolean, read: (h: string) => boolean = () => false) => ({
  read,
  overlapLines: 2,
  overlapMinChars: 8,
  identifiers: builtinIdentifiers(["lark"]),
  secrets: ["s3cr3t-value-123"],
  userLevel,
});

describe("skills and packs 8: user-level data per chat", () => {
  it("the checks pass IDs and raw log lines there, never emails, phone numbers, secrets or code blocks", () => {
    const ids = "user 7301234567890123 in conv lark:oc_9x2 failed (device 6789012345678)";
    assert.equal(checkGroupText(ids, ctx(false)).ok, false);
    assert.equal(checkGroupText(ids, ctx(true)).ok, true);
    const logs = "2026-11-15 rpc timeout user=7301234567890123\n2026-11-15 rpc timeout user=7301234567890124";
    assert.equal(
      checkGroupText(
        logs,
        ctx(false, () => true),
      ).ok,
      false,
      "lines quoted from tool output",
    );
    assert.equal(
      checkGroupText(
        logs,
        ctx(true, () => true),
      ).ok,
      true,
    );
    for (const blocked of [
      "mail alice@example.com about it",
      "call +65 9123 4567 now",
      "the key is s3cr3t-value-123",
      "```\nlog\n```",
    ])
      assert.equal(checkGroupText(blocked, ctx(true)).ok, false, blocked);
  });

  it("the ACL setting: on and off by the owner, refused for a group with outside members", () => {
    const file = join(mkdtempSync(join(tmpdir(), "fushi-ul-")), "acl.yaml");
    writeFileSync(file, ACL);
    assert.equal(
      writeAcl(file, { op: "user_level", chatId: "lark:oc_war", on: true }, LARK_ADAPTERS).changed,
      true,
    );
    assert.match(readFileSync(file, "utf8"), /userLevel: allowed/);
    assert.throws(
      () => writeAcl(file, { op: "user_level", chatId: "lark:oc_ext", on: true }, LARK_ADAPTERS),
      /never allowed in a group with outside members/,
    );
    assert.throws(
      () => writeAcl(file, { op: "user_level", chatId: "lark:oc_nope", on: true }, LARK_ADAPTERS),
      /allow` it first/,
    );
    const acl = aclSchema(LARK_ADAPTERS).parse(parse(readFileSync(file, "utf8")));
    const db = openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-ul-db-")), "registry", "fushi.sqlite"));
    assert.deepEqual(userLevelState(db, acl, "lark:oc_war"), { allowed: true, why: "owner" });
    upsertGroup(db, { chatId: "lark:oc_war", status: "allowed", outsideMembers: 2, at: new Date() });
    assert.deepEqual(userLevelState(db, acl, "lark:oc_war"), { allowed: false, blocked: "outside-members" });
    assert.deepEqual(userLevelState(db, acl, "lark:oc_other"), { allowed: false });
    assert.equal(
      writeAcl(file, { op: "user_level", chatId: "lark:oc_war", on: false }, LARK_ADAPTERS).changed,
      true,
    );
    assert.doesNotMatch(readFileSync(file, "utf8"), /userLevel/);
  });
  it("owner decision 2026-12-18: the user-level tools in every allowed group without outside members, apart from the replies' switch", () => {
    const acl = aclSchema(LARK_ADAPTERS).parse(
      parse(`owner: { id: 'lark:owner', tenantId: 'lark:t1' }
chats:
  - { id: 'lark:oc_team', kind: team, mode: mention, answer: everyone }
  - { id: 'lark:oc_war', kind: oncall, mode: active, answer: everyone }
  - { id: 'lark:oc_post', kind: team, mode: post_only }
  - { id: 'lark:oc_ext', kind: team, mode: mention, answer: everyone, allowExternalMembers: true }
`),
    );
    const db = openRegistry(join(mkdtempSync(join(tmpdir(), "fushi-ul-db-")), "registry", "fushi.sqlite"));
    assert.equal(userLevelToolsAllowed(db, acl, "lark:oc_team"), true);
    assert.equal(userLevelState(db, acl, "lark:oc_team").allowed, false, "the replies' switch stays off");
    assert.equal(userLevelToolsAllowed(db, acl, "lark:oc_war"), true);
    assert.equal(userLevelToolsAllowed(db, acl, "lark:oc_post"), false, "post_only: no session there");
    assert.equal(userLevelToolsAllowed(db, acl, "lark:oc_ext"), false, "outside members allowed: never");
    assert.equal(userLevelToolsAllowed(db, acl, "lark:oc_other"), false, "not an allowed group");
    upsertGroup(db, { chatId: "lark:oc_team", status: "allowed", outsideMembers: 1, at: new Date() });
    assert.equal(userLevelToolsAllowed(db, acl, "lark:oc_team"), false, "an outside member joined: never");
  });
});
