// A condition follow-up's check (T13): the manifest tool's output compared in code with the check the
// session set, never by the model. Pure.
import type { ConditionCheck } from "../registry/index.ts";

export type CheckParse = { ok: true; check: ConditionCheck } | { ok: false; reason: string };

const OPS: ReadonlySet<ConditionCheck["op"]> = new Set([
  "equals",
  "notEquals",
  "in",
  "contains",
  "exists",
  "gte",
  "lte",
  "textContains",
]);

/** The check as the session sent it, validated: an operator, a path, and a value that fits the operator. */
export function parseCheck(raw: unknown): CheckParse {
  if (typeof raw !== "object" || raw === null) return { ok: false, reason: "check: an object" };
  const c = raw as { path?: unknown; op?: unknown; value?: unknown };
  if (typeof c.op !== "string" || !OPS.has(c.op as ConditionCheck["op"]))
    return { ok: false, reason: `check.op: one of ${[...OPS].join(", ")}` };
  const op = c.op as ConditionCheck["op"];
  if (
    c.path !== undefined &&
    (typeof c.path !== "string" || c.path.length > 200 || !/^[\w.-]*$/.test(c.path))
  )
    return { ok: false, reason: "check.path: a dot path of names and indexes (`status`, `items.0.state`)" };
  if (op === "in" && !Array.isArray(c.value)) return { ok: false, reason: "check.value: a list for `in`" };
  if ((op === "gte" || op === "lte") && typeof c.value !== "number")
    return { ok: false, reason: `check.value: a number for \`${op}\`` };
  if (op === "textContains" && typeof c.value !== "string")
    return { ok: false, reason: "check.value: the text to find, for `textContains`" };
  if (op !== "exists" && c.value === undefined)
    return { ok: false, reason: "check.value: what to compare with" };
  if (JSON.stringify(c.value ?? null).length > 2000)
    return { ok: false, reason: "check.value: at most 2000 characters" };
  return {
    ok: true,
    check: {
      op,
      ...(typeof c.path === "string" && c.path !== "" ? { path: c.path } : {}),
      ...(c.value !== undefined ? { value: c.value } : {}),
    },
  };
}

/** Whether the output satisfies the check: JSON output by path; `textContains` on the raw text. */
export function holds(output: string, check: ConditionCheck): boolean {
  if (check.op === "textContains") return typeof check.value === "string" && output.includes(check.value);
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    // Not JSON: only the whole text can be compared.
    parsed = output.trim();
  }
  const found = at(parsed, check.path);
  if (check.op === "exists") return found.present && found.value !== null;
  if (!found.present) return false;
  const v = found.value;
  switch (check.op) {
    case "equals":
      return same(v, check.value);
    case "notEquals":
      return !same(v, check.value);
    case "in":
      return Array.isArray(check.value) && check.value.some((x) => same(v, x));
    case "contains":
      if (typeof v === "string") return typeof check.value === "string" && v.includes(check.value);
      if (Array.isArray(v)) return v.some((x) => same(x, check.value));
      return false;
    case "gte":
      return typeof v === "number" && typeof check.value === "number" && v >= check.value;
    case "lte":
      return typeof v === "number" && typeof check.value === "number" && v <= check.value;
  }
  return false;
}

/** `status equals "passed"`: the check in words, for cards, lists and turns. */
export function describeCheck(check: ConditionCheck): string {
  const what = check.path ?? "the output";
  const v = JSON.stringify(check.value);
  switch (check.op) {
    case "exists":
      return `${what} exists`;
    case "notEquals":
      return `${what} is not ${v}`;
    case "in":
      return `${what} is one of ${v}`;
    case "gte":
      return `${what} ≥ ${v}`;
    case "lte":
      return `${what} ≤ ${v}`;
    case "textContains":
      return `the output contains ${v}`;
    default:
      return `${what} ${check.op} ${v}`;
  }
}

function at(value: unknown, path: string | undefined): { present: boolean; value?: unknown } {
  if (path === undefined || path === "") return { present: true, value };
  let cur: unknown = value;
  for (const key of path.split(".")) {
    if (cur === null || typeof cur !== "object") return { present: false };
    if (Array.isArray(cur)) {
      const i = Number(key);
      if (!Number.isInteger(i) || i < 0 || i >= cur.length) return { present: false };
      cur = cur[i];
    } else {
      if (!Object.hasOwn(cur, key)) return { present: false };
      cur = (cur as Record<string, unknown>)[key];
    }
  }
  return { present: true, value: cur };
}

function same(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() === b.toLowerCase();
  return JSON.stringify(a) === JSON.stringify(b);
}
