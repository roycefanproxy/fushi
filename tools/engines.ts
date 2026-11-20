// Does a Node version satisfy a package.json `engines.node` range? (upgrade walkthrough §1e 2″, G15).
// tools/deploy-live.sh runs it before building a slot: `node tools/engines.ts <range> [version]` exits 0 when
// the version (default: this node's) satisfies the range, 1 when it doesn't, 2 when the range can't be read.
// Supported: `>=`, `>`, `<`, `<=`, `=` or a bare version; comparators separated by spaces are ANDed, `||`
// ORs the sets; a partial version means its missing parts are 0 (`26.11` is `26.11.0`); `*`, `x` or an
// empty set match anything.

type Version = [number, number, number];

const COMPARATOR = /^(>=|<=|>|<|=)?v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-[0-9A-Za-z.-]+)?$/;

function parseVersion(text: string): Version | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return 0;
}

/** True or false when the range can be read; undefined when it can't. */
export function satisfies(version: string, range: string): boolean | undefined {
  const v = parseVersion(version);
  if (!v) return undefined;
  let any = false;
  for (const set of range.split("||")) {
    // `>= 26` is `>=26`.
    const tokens = set
      .trim()
      .replace(/(>=|<=|>|<|=)\s+/g, "$1")
      .split(/\s+/)
      .filter((t) => t !== "" && t !== "*" && t.toLowerCase() !== "x");
    let all = true;
    for (const t of tokens) {
      const m = COMPARATOR.exec(t);
      if (!m) return undefined;
      const want: Version = [Number(m[2]), Number(m[3] ?? 0), Number(m[4] ?? 0)];
      const c = compare(v, want);
      const ok =
        m[1] === ">="
          ? c >= 0
          : m[1] === ">"
            ? c > 0
            : m[1] === "<"
              ? c < 0
              : m[1] === "<="
                ? c <= 0
                : c === 0;
      if (!ok) all = false;
    }
    if (all) any = true;
  }
  return any;
}

if (import.meta.main) {
  const [range, version = process.versions.node] = process.argv.slice(2);
  const ok = range === undefined ? undefined : satisfies(version, range);
  process.exitCode = ok === undefined ? 2 : ok ? 0 : 1;
}
