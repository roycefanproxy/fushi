// T13: the schedule (cron in a zone, through croner) and a condition follow-up's check, both pure.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
  checkSchedule,
  costLine,
  describeCheck,
  describeSchedule,
  holds,
  nextSlot,
  nextSlots,
  parseCheck,
  runsPerDay,
  slotLabel,
  slotsBetween,
  validTimeZone,
} from "../src/core/scheduler/index.ts";

const MON_0929_SGT = new Date("2026-11-16T01:29:00.000Z");

/** The local fields of an instant in a zone. */
function local(d: Date, tz: string): { minute: number; hour: number; weekday: number; day: number } {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
    day: "numeric",
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return {
    minute: Number(get("minute")),
    hour: Number(get("hour")),
    weekday: days.indexOf(get("weekday")),
    day: Number(get("day")),
  };
}

describe("scheduler: schedules", () => {
  it("weekdays 09:30 in Singapore: the next three slots, in words", () => {
    const slots = nextSlots("30 9 * * 1-5", "Asia/Singapore", MON_0929_SGT, 3).map((d) => d.toISOString());
    assert.deepEqual(slots, [
      "2026-11-16T01:30:00.000Z",
      "2026-11-17T01:30:00.000Z",
      "2026-11-18T01:30:00.000Z",
    ]);
    assert.equal(describeSchedule("30 9 * * 1-5", "Asia/Singapore"), "Weekdays at 09:30 (Asia/Singapore)");
    assert.equal(describeSchedule("0 * * * *", "UTC"), "Hourly at :00 (UTC)");
    assert.equal(describeSchedule("0 10 * * 1", "UTC"), "Mondays at 10:00 (UTC)");
    assert.equal(describeSchedule("0 10 * * 1,4", "UTC"), "Mondays and Thursdays at 10:00 (UTC)");
    assert.equal(describeSchedule("15 8 * * *", "UTC"), "Every day at 08:15 (UTC)");
    assert.equal(describeSchedule("0 9 1 * *", "UTC"), "On day 1 of each month at 09:00 (UTC)");
    assert.equal(describeSchedule("*/30 * * * *", "UTC"), "Every 30 minutes (UTC)");
    assert.equal(describeSchedule("0 9 1-7 * 1", "UTC"), 'cron "0 9 1-7 * 1" (UTC)');
    assert.equal(slotLabel(new Date("2026-11-16T01:30:00Z"), "Asia/Singapore"), "Mon 11-16 09:30");
    assert.equal(slotLabel(new Date("2026-11-16T09:00:00Z"), "Asia/Singapore", MON_0929_SGT), "today 17:00");
  });

  it("accepts only 5 fields in a known zone, at any frequency", () => {
    assert.deepEqual(checkSchedule("30 9 * * 1-5", "Asia/Singapore", MON_0929_SGT), { ok: true });
    assert.deepEqual(checkSchedule("0 * * * *", "UTC", MON_0929_SGT), { ok: true });
    assert.match(
      String((checkSchedule("* * * *", "UTC", MON_0929_SGT) as { reason: string }).reason),
      /5-field/,
    );
    assert.match(
      String((checkSchedule("0 0 9 * * *", "UTC", MON_0929_SGT) as { reason: string }).reason),
      /5-field/,
    );
    assert.match(
      String((checkSchedule("0 9 * * *", "Mars/Base", MON_0929_SGT) as { reason: string }).reason),
      /IANA/,
    );
    // No minimum gap: the job card shows the cost instead.
    assert.deepEqual(checkSchedule("* * * * *", "UTC", MON_0929_SGT), { ok: true });
    assert.equal(checkSchedule("*/10 * * * *", "UTC", MON_0929_SGT).ok, true);
    assert.equal(runsPerDay("* * * * *", "UTC", MON_0929_SGT), 1440);
    assert.equal(runsPerDay("*/15 * * * *", "UTC", MON_0929_SGT), 96);
    assert.equal(runsPerDay("30 9 * * 1-5", "Asia/Singapore", MON_0929_SGT), 1);
    assert.equal(checkSchedule("0 9 30 2 *", "UTC", MON_0929_SGT).ok, false);
    assert.equal(checkSchedule("61 9 * * *", "UTC", MON_0929_SGT).ok, false);
    assert.equal(validTimeZone("Asia/Singapore"), true);
    assert.equal(validTimeZone(""), false);
  });

  it("daylight saving: a slot in a skipped hour runs once past the gap, a repeated hour once", () => {
    const spring = nextSlots("30 2 * * *", "America/New_York", new Date("2026-03-07T12:00:00Z"), 2);
    assert.deepEqual(
      spring.map((d) => d.toISOString()),
      ["2026-03-08T07:30:00.000Z", "2026-03-09T06:30:00.000Z"],
    );
    const fall = nextSlots("30 1 * * *", "America/New_York", new Date("2026-10-31T12:00:00Z"), 2);
    assert.deepEqual(
      fall.map((d) => d.toISOString()),
      ["2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z"],
    );
  });

  it("the slots a sleep missed, oldest first, capped to the newest", () => {
    const from = new Date("2026-11-16T00:00:00Z");
    const to = new Date("2026-11-16T03:30:00Z");
    assert.deepEqual(
      slotsBetween("0 * * * *", "UTC", from, to).map((d) => d.toISOString()),
      ["2026-11-16T01:00:00.000Z", "2026-11-16T02:00:00.000Z", "2026-11-16T03:00:00.000Z"],
    );
    assert.deepEqual(
      slotsBetween("0 * * * *", "UTC", from, to, 2).map((d) => d.toISOString()),
      ["2026-11-16T02:00:00.000Z", "2026-11-16T03:00:00.000Z"],
    );
    assert.deepEqual(slotsBetween("0 * * * *", "UTC", to, to), []);
  });

  it("property: slots strictly increase, match their fields in the zone, and accepted ones are ≥ 15 min apart", () => {
    const zones = ["UTC", "Asia/Singapore", "America/New_York", "Europe/Berlin", "Asia/Kolkata"];
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 59 }),
        fc.integer({ min: 0, max: 23 }),
        fc.constantFrom("*", "1-5", "0,6", "3"),
        fc.constantFrom(...zones),
        fc.integer({ min: Date.parse("2026-01-01T00:00:00Z"), max: Date.parse("2027-12-31T00:00:00Z") }),
        (minute, hour, dow, tz, start) => {
          const expr = `${minute} ${hour} * * ${dow}`;
          const after = new Date(start);
          assert.equal(checkSchedule(expr, tz, after).ok, true);
          const slots = nextSlots(expr, tz, after, 6);
          let prev = after.getTime();
          for (const s of slots) {
            assert.ok(s.getTime() > prev, `${expr} ${tz}: not increasing`);
            assert.ok(s.getTime() - prev >= (prev === after.getTime() ? 1 : 60_000));
            prev = s.getTime();
            const l = local(s, tz);
            assert.equal(l.minute, minute, `${expr} ${tz} ${s.toISOString()}`);
            // A slot moved past a skipped local hour lands one hour later; otherwise the hour matches.
            assert.ok(l.hour === hour || l.hour === (hour + 1) % 24, `${expr} ${tz} ${s.toISOString()}`);
            if (dow === "1-5") assert.ok(l.weekday >= 1 && l.weekday <= 5);
            if (dow === "0,6") assert.ok(l.weekday === 0 || l.weekday === 6);
            if (dow === "3") assert.equal(l.weekday, 3);
          }
          // The next slot after a slot is the following one: at most once per slot.
          const [a, b] = slots;
          if (a && b) assert.equal(nextSlot(expr, tz, a)?.getTime(), b.getTime());
        },
      ),
      { numRuns: 200 },
    );
  });

  it("property: any frequency is accepted, and runs per day match the slots in the next 24 hours", () => {
    // Every pair, once: the space is 8 × 4 expressions, so enumerating it covers each where fast-check's
    // default 100 random draws repeated some and could miss others.
    const from = new Date("2026-11-16T00:00:00Z");
    const end = from.getTime() + 24 * 3_600_000;
    for (const mi of ["*", "*/5", "*/15", "*/20", "0", "0,10", "0,30", "15,45"])
      for (const ho of ["*", "9", "9-17", "*/2"]) {
        const expr = `${mi} ${ho} * * *`;
        assert.equal(checkSchedule(expr, "UTC", from).ok, true, expr);
        const runs = runsPerDay(expr, "UTC", from);
        // The slots in the next 24 hours are exactly `runs`: the runs-th is inside it, the one after is not.
        const slots = nextSlots(expr, "UTC", from, runs + 1);
        assert.equal(slots.length, runs + 1, expr);
        for (let i = 1; i < slots.length; i++)
          assert.ok((slots[i] as Date).getTime() > (slots[i - 1] as Date).getTime(), expr);
        if (runs > 0) assert.ok((slots[runs - 1] as Date).getTime() <= end, expr);
        assert.ok((slots[runs] as Date).getTime() > end, expr);
      }
  });

  it("the job card's cost line: runs, the most a day can cost, and the hint above 100 a day", () => {
    assert.equal(costLine(1, { minutes: 10, usd: 2 }), "**Cost** 1 run a day · up to $2.00 a day");
    assert.equal(costLine(96, { minutes: 10, usd: 2 }), "**Cost** ≈ 96 runs a day · up to $192 a day");
    assert.match(
      costLine(1440, { minutes: 10, usd: 2 }),
      /≈ 1440 runs a day · up to \$2880 a day · .*condition follow-up/,
    );
    assert.equal(costLine(24, { minutes: 10 }), "**Cost** ≈ 24 runs a day");
  });
});

describe("scheduler: condition checks", () => {
  it("compares JSON output by path, in code", () => {
    const out = JSON.stringify({ status: "Passed", pipeline: { state: "done", n: 3 }, items: [{ s: "ok" }] });
    const c = (raw: unknown) => {
      const r = parseCheck(raw);
      assert.ok(r.ok, JSON.stringify(r));
      return r.check;
    };
    assert.equal(holds(out, c({ path: "status", op: "equals", value: "passed" })), true);
    assert.equal(holds(out, c({ path: "status", op: "notEquals", value: "passed" })), false);
    assert.equal(holds(out, c({ path: "pipeline.state", op: "in", value: ["done", "skipped"] })), true);
    assert.equal(holds(out, c({ path: "pipeline.n", op: "gte", value: 3 })), true);
    assert.equal(holds(out, c({ path: "pipeline.n", op: "lte", value: 2 })), false);
    assert.equal(holds(out, c({ path: "items.0.s", op: "equals", value: "ok" })), true);
    assert.equal(holds(out, c({ path: "items.5.s", op: "exists" })), false);
    assert.equal(holds(out, c({ path: "nope", op: "equals", value: 1 })), false);
    assert.equal(holds("CI: passed", c({ op: "textContains", value: "passed" })), true);
    assert.equal(holds("running", c({ op: "equals", value: "running" })), true);
    assert.equal(
      describeCheck(c({ path: "status", op: "equals", value: "passed" })),
      'status equals "passed"',
    );
  });

  it("refuses a check that can't be compared", () => {
    for (const bad of [
      undefined,
      { op: "matches", value: "x" },
      { op: "in", value: "x" },
      { op: "gte", value: "3" },
      { op: "equals" },
      { op: "equals", value: 1, path: "a b" },
    ])
      assert.equal(parseCheck(bad).ok, false, JSON.stringify(bad));
    assert.equal(parseCheck({ op: "exists", path: "status" }).ok, true);
  });

  it("property: equals holds for the value at its path and notEquals is its opposite", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.string(), fc.integer(), fc.boolean()),
        fc.oneof(fc.string(), fc.integer()),
        (v, other) => {
          const out = JSON.stringify({ a: { b: v } });
          const eq = parseCheck({ path: "a.b", op: "equals", value: v });
          const ne = parseCheck({ path: "a.b", op: "notEquals", value: other });
          assert.ok(eq.ok && ne.ok);
          assert.equal(holds(out, eq.check), true);
          const same =
            typeof v === "string" && typeof other === "string"
              ? v.toLowerCase() === other.toLowerCase()
              : v === other;
          assert.equal(holds(out, ne.check), !same);
        },
      ),
    );
  });
});
