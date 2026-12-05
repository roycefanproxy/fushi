// fushid's check at start that launchd will start it again (src/daemon/launchagent.ts): any program can ask
// launchd to disable the owner's jobs, from inside the runner's sandbox too, and a disabled LaunchAgent
// wouldn't start fushid after the next login. A fake `launchctl print-disabled`, in the format macOS 26
// prints, and the older one.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryNotices } from "../src/core/audit/once.ts";
import { checkLaunchAgent, DISABLED_SLOT, disabledIn } from "../src/daemon/launchagent.ts";

const listing = (state: string) =>
  `\tdisabled services = {\n\t\t"com.example.other" => disabled\n\t\t"fushi.fushid.main" => ${state}\n\t}\n`;

describe("fushid tells the owner when its LaunchAgent is disabled", () => {
  it("reads launchd's listing: disabled, enabled, not listed", () => {
    assert.equal(disabledIn(listing("disabled"), "fushi.fushid.main"), true);
    assert.equal(disabledIn(listing("true"), "fushi.fushid.main"), true, "older macOS");
    assert.equal(disabledIn(listing("enabled"), "fushi.fushid.main"), false);
    assert.equal(disabledIn(listing("false"), "fushi.fushid.main"), false);
    assert.equal(disabledIn(listing("disabled"), "fushi.fushid.other"), undefined);
    assert.equal(disabledIn(listing("disabled"), "com.example"), undefined, "a whole label only");
  });

  it("tells once while it stays disabled, again after it was enabled; says nothing when it can't tell", async () => {
    const told: string[] = [];
    const logged: string[] = [];
    const once = memoryNotices();
    let state = "disabled";
    let code: number | null = 0;
    const check = () =>
      checkLaunchAgent({
        persona: "main",
        uid: 501,
        once,
        tell: (t) => told.push(t),
        log: (m) => logged.push(m),
        printDisabled: async (uid) => {
          assert.equal(uid, 501);
          return { code, stdout: listing(state) };
        },
      });
    assert.equal(await check(), true);
    assert.equal(told.length, 1);
    assert.match(told[0] ?? "", /fushi\.fushid\.main is disabled/);
    assert.match(told[0] ?? "", /`launchctl enable gui\/501\/fushi\.fushid\.main`/);
    assert.equal(await check(), true);
    assert.equal(told.length, 1, "not again while it stays disabled");
    state = "enabled";
    assert.equal(await check(), false);
    state = "disabled";
    await check();
    assert.equal(told.length, 2, "again after it was enabled");
    code = 1;
    assert.equal(await check(), undefined);
    assert.equal(told.length, 2);
    assert.match(logged.at(-1) ?? "", /didn't say/);
    assert.equal(DISABLED_SLOT, "launchagent-disabled");
  });
});
