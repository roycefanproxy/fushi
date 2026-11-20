// Field paths into a parsed YAML or JSON file: the service index's `services.name` (knowledge walkthrough
// §2.8) and an enum argument's `aliases` (skills walkthrough §4c). A path is `.`-separated keys, each
// optionally followed by `[]` (every item of that list); a path may open with `[]` alone when the file
// itself is a list. Pure.

/** A field path: `resources[].name`, `groups[].members[]`, `[].name`. */
export const FIELD_PATH = /^(?:\[\]|[A-Za-z0-9_-]+(?:\[\])?)(?:\.[A-Za-z0-9_-]+(?:\[\])?)*$/;

/** The values at a field path such as `resources[].name` (`[]`: every item of a list). */
export function valuesAt(data: unknown, fieldPath: string): unknown[] {
  let cur: unknown[] = [data];
  for (const seg of fieldPath.split(".")) {
    const each = seg.endsWith("[]");
    const key = each ? seg.slice(0, -2) : seg;
    const next: unknown[] = [];
    for (const v of cur) {
      if (key === "") {
        // A leading `[]`: the file is a list.
        if (Array.isArray(v)) next.push(...v);
        continue;
      }
      if (v === null || typeof v !== "object" || Array.isArray(v)) continue;
      if (!Object.hasOwn(v, key)) continue;
      const x = (v as Record<string, unknown>)[key];
      if (each) {
        if (Array.isArray(x)) next.push(...x);
      } else if (x !== undefined) next.push(x);
    }
    cur = next;
  }
  return cur;
}
