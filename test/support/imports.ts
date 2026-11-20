// A small TypeScript import scanner for the import-cycle test: finds every module specifier a file names
// (`import`, `import type`, `export … from`, side-effect `import "x"`, `import("x")`), skipping comments,
// strings, template literals and regex literals, then builds the graph of relative imports between the
// files under one directory and finds its cycles.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

type Token = { kind: "word" | "string" | "punct"; value: string };

/** Characters after which a `/` starts a regex literal rather than a division. */
const BEFORE_REGEX = new Set("( , = : [ ! & | ? { } ; + - * % < > ~ ^".split(" "));
const KEYWORDS_BEFORE_REGEX = new Set("return typeof case do else in of void yield".split(" "));

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const regexAllowed = () => {
    const prev = tokens.at(-1);
    if (!prev) return true;
    if (prev.kind === "punct") return BEFORE_REGEX.has(prev.value);
    if (prev.kind === "word") return KEYWORDS_BEFORE_REGEX.has(prev.value);
    return false;
  };
  // A template literal from its opening backtick; `${…}` bodies are tokenized as code (and dropped).
  const skipTemplate = () => {
    i++;
    while (i < src.length) {
      const c = src[i];
      if (c === "\\") i += 2;
      else if (c === "`") {
        i++;
        return;
      } else if (c === "$" && src[i + 1] === "{") {
        i += 2;
        let depth = 1;
        while (i < src.length && depth > 0) {
          const d = src[i];
          if (d === "{") depth++;
          else if (d === "}") depth--;
          else if (d === "`") {
            skipTemplate();
            continue;
          } else if (d === '"' || d === "'") {
            readString();
            continue;
          }
          i++;
        }
      } else i++;
    }
  };
  const readString = (): string => {
    const quote = src[i];
    let out = "";
    i++;
    while (i < src.length && src[i] !== quote) {
      if (src[i] === "\\") {
        out += src[i + 1] ?? "";
        i += 2;
      } else out += src[i++];
    }
    i++;
    return out;
  };
  while (i < src.length) {
    const c = src[i] as string;
    const next = src[i + 1];
    if (/\s/.test(c)) i++;
    else if (c === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '"' || c === "'") tokens.push({ kind: "string", value: readString() });
    else if (c === "`") {
      skipTemplate();
      tokens.push({ kind: "punct", value: "`" });
    } else if (c === "/" && regexAllowed()) {
      i++;
      let inClass = false;
      while (i < src.length && (inClass || src[i] !== "/") && src[i] !== "\n") {
        if (src[i] === "\\") i++;
        else if (src[i] === "[") inClass = true;
        else if (src[i] === "]") inClass = false;
        i++;
      }
      i++;
      while (i < src.length && /[a-z]/i.test(src[i] as string)) i++;
      tokens.push({ kind: "punct", value: "/regex/" });
    } else if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[\w$]/.test(src[j] as string)) j++;
      tokens.push({ kind: "word", value: src.slice(i, j) });
      i = j;
    } else {
      tokens.push({ kind: "punct", value: c });
      i++;
    }
  }
  return tokens;
}

/** Every module specifier the source imports or re-exports from, type-only ones included. */
export function importSpecifiers(src: string): string[] {
  const t = tokenize(src);
  const out: string[] = [];
  const at = (k: number) => t[k];
  const isWord = (k: number, w: string) => at(k)?.kind === "word" && at(k)?.value === w;
  const isPunct = (k: number, p: string) => at(k)?.kind === "punct" && at(k)?.value === p;
  // From k, the string after the next `from` before the statement ends.
  const fromClause = (k: number): string | undefined => {
    for (let j = k; j < t.length; j++) {
      if (isPunct(j, ";")) return undefined;
      if (isWord(j, "from") && at(j + 1)?.kind === "string") return at(j + 1)?.value;
    }
    return undefined;
  };
  for (let k = 0; k < t.length; k++) {
    const prev = at(k - 1);
    // `x.import` or `{ import: … }` are properties, not imports.
    if (prev && prev.kind === "punct" && prev.value === ".") continue;
    if (isWord(k, "import")) {
      const n = at(k + 1);
      if (n?.kind === "string") out.push(n.value);
      else if (isPunct(k + 1, "(")) {
        const s = at(k + 2);
        if (s?.kind === "string") out.push(s.value);
      } else if (!isPunct(k + 1, ".") && !isPunct(k + 1, ":")) {
        const s = fromClause(k + 1);
        if (s !== undefined) out.push(s);
      }
    } else if (isWord(k, "export")) {
      let j = k + 1;
      if (isWord(j, "type")) j++;
      if (isPunct(j, "*") || isPunct(j, "{")) {
        const s = fromClause(j);
        if (s !== undefined) out.push(s);
      }
    }
  }
  return out;
}

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(p);
  }
  return out.sort();
}

function resolveRelative(from: string, spec: string): string | undefined {
  const base = resolve(dirname(from), spec);
  const candidates = [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, join(base, "index.ts")];
  return candidates.find((c) => c.endsWith(".ts") && existsSync(c) && statSync(c).isFile());
}

export interface ImportGraph {
  /** Files relative to the root, each with the files it imports, both relative to the root. */
  edges: Map<string, string[]>;
  /** Relative `.ts`-looking specifiers that resolve to no file: a scanner or resolution bug. */
  unresolved: string[];
}

/** The relative imports between the `.ts` files under `root`. Imports leaving `root` are left out. */
export function importGraph(root: string): ImportGraph {
  const edges = new Map<string, string[]>();
  const unresolved: string[] = [];
  for (const file of tsFiles(root)) {
    const targets = new Set<string>();
    for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
      if (!spec.startsWith(".")) continue;
      const target = resolveRelative(file, spec);
      if (!target) {
        if (!/\.(json|css|md)$/.test(spec)) unresolved.push(`${relative(root, file)}: ${spec}`);
        continue;
      }
      const rel = relative(root, target);
      if (!rel.startsWith("..")) targets.add(rel);
    }
    edges.set(relative(root, file), [...targets].sort());
  }
  return { edges, unresolved };
}

/**
 * One cycle per strongly connected component that has one, as a path that starts and ends at the same
 * file (`a.ts → b.ts → a.ts`).
 */
export function findCycles(edges: Map<string, string[]>): string[][] {
  // Tarjan's strongly connected components.
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];
  const visit = (v: string) => {
    idx.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of edges.get(v) ?? []) {
      if (!idx.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v) as number, low.get(w) as number));
      } else if (onStack.has(w)) low.set(v, Math.min(low.get(v) as number, idx.get(w) as number));
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = stack.pop() as string;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      components.push(comp);
    }
  };
  for (const v of [...edges.keys()].sort()) if (!idx.has(v)) visit(v);

  const cycles: string[][] = [];
  for (const comp of components) {
    const members = new Set(comp);
    const start = [...comp].sort()[0] as string;
    if (comp.length === 1 && !(edges.get(start) ?? []).includes(start)) continue;
    // The shortest way back to `start` inside the component.
    const prevOf = new Map<string, string>();
    const queue = [start];
    let found = false;
    while (queue.length > 0 && !found) {
      const v = queue.shift() as string;
      for (const w of edges.get(v) ?? []) {
        if (!members.has(w)) continue;
        if (w === start) {
          prevOf.set(start, v);
          found = true;
          break;
        }
        if (!prevOf.has(w)) {
          prevOf.set(w, v);
          queue.push(w);
        }
      }
    }
    const path = [start];
    for (let v = prevOf.get(start) as string; v !== start; v = prevOf.get(v) as string) path.unshift(v);
    path.unshift(start);
    cycles.push(path);
  }
  return cycles;
}
