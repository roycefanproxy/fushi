// `fushi eval lint` (T17, docs/m0/walkthroughs/evals.md §1a step 2): a case's recordings read under the
// current manifests, read-only: how many the Matcher may serve, and why the rest won't be (an artifact,
// `stale` because the argv doesn't parse under the current tools.yaml, without a tool, `serve: false`,
// user-level), the window they hold, how many are coarse, and what the case itself still lacks.
import type { ResolvedRepo } from "../config/schema.ts";
import type { ToolSpec } from "../manifests/schema.ts";
import type { CaseFile } from "./case.ts";
import { loadRecordings, type Recording, type Unserved } from "./recordings.ts";
import type { EvalStore } from "./store.ts";
import { isoWithOffset } from "./window.ts";

export interface LintResult {
  caseId: string;
  status: "draft" | "ready" | "invalid";
  recordings: number;
  usable: number;
  unserved: Partial<Record<Unserved, number>>;
  coarse: number;
  window?: { start: string; end: string };
  /** What will keep the case out of a run or weaken it, one line each. */
  problems: string[];
  /** Each unserved recording and why. */
  details: string[];
  /** The one-line summary `fushi eval lint` prints. */
  line: string;
}

const WORDS: Record<Unserved, string> = {
  artifact: "artifact",
  stale: "stale (argv doesn't parse under the current tools.yaml)",
  no_tool: "without a tool",
  serve_false: "serve: false",
  user_level: "user-level (never served)",
  unreadable: "unreadable",
};

const offsetOf = (at: string | undefined): number => {
  const m = /([+-])(\d{2}):(\d{2})$/.exec(at ?? "");
  if (!m) return 0;
  const v = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === "-" ? -v : v;
};

/** One case, read-only. */
export function lintCase(
  store: EvalStore,
  caseId: string,
  tools: readonly ToolSpec[],
  repos: readonly ResolvedRepo[],
): LintResult {
  let c: CaseFile;
  try {
    c = store.readCase(caseId);
  } catch (err) {
    const why = (err as Error).message.slice(0, 300);
    return {
      caseId,
      status: "invalid",
      recordings: 0,
      usable: 0,
      unserved: {},
      coarse: 0,
      problems: [why],
      details: [],
      line: `${caseId} · case.yaml doesn't validate: ${why}`,
    };
  }
  const problems: string[] = [];
  if (c.status === "draft") problems.push("draft: no truth yet, so a run skips it");
  const dir = store.caseRecordingsDir(c);
  if (!c.recordings) problems.push("no `recordings` folder named: every typed-tool call will be a gap");
  const recs: Recording[] = dir ? loadRecordings(dir, tools, { repos }) : [];
  if (dir && recs.length === 0) problems.push(`no recordings in ${c.recordings}`);
  for (const [name, v] of Object.entries(c.variants)) {
    v.messages.forEach((m, i) => {
      if (m.from === "alert" && m.chat === "dm")
        problems.push(`${name} message ${i + 1}: an alert in the DM is never heard (alerts post in groups)`);
      if (
        m.chat !== "dm" &&
        c.chats[m.chat]?.mode === "mention" &&
        m.from !== "alert" &&
        !m.mentions?.includes("fushi")
      )
        problems.push(`${name} message ${i + 1}: a mention-mode chat without @fushi is never answered`);
    });
    if (!v.expect || v.expect.length === 0)
      problems.push(`${name}: no \`expect\` lines, so routing isn't graded`);
  }
  const unserved: Partial<Record<Unserved, number>> = {};
  const details: string[] = [];
  for (const r of recs)
    if (r.unserved) {
      unserved[r.unserved] = (unserved[r.unserved] ?? 0) + 1;
      details.push(`${r.file}: ${WORDS[r.unserved]}${r.why ? ` (${r.why})` : ""}`);
    }
  const usable = recs.filter((r) => !r.unserved);
  const coarse = usable.filter((r) => r.coarse).length;
  const windows = usable.flatMap((r) => (r.window ? [r.window] : []));
  const offset = offsetOf(Object.values(c.variants)[0]?.messages[0]?.at);
  const window =
    windows.length > 0
      ? {
          start: isoWithOffset(new Date(Math.min(...windows.map((w) => w.start))), offset),
          end: isoWithOffset(new Date(Math.max(...windows.map((w) => w.end))), offset),
        }
      : undefined;
  const parts = [`${usable.length} usable`];
  for (const [k, n] of Object.entries(unserved)) parts.push(`${n} ${WORDS[k as Unserved]}`);
  const hm = (iso: string) => iso.slice(11, 16);
  const line = [
    `${caseId} · ${recs.length} recordings: ${parts.join(", ")}`,
    window
      ? `window ${window.start.slice(0, 10) === window.end.slice(0, 10) ? `${hm(window.start)}–${hm(window.end)}` : `${window.start.slice(0, 16)}–${window.end.slice(0, 16)}`}`
      : "no window",
    `coarse: ${coarse === 0 ? "no" : `${coarse} recording${coarse === 1 ? "" : "s"}`}`,
  ].join(" · ");
  return {
    caseId,
    status: c.status,
    recordings: recs.length,
    usable: usable.length,
    unserved,
    coarse,
    ...(window ? { window } : {}),
    problems,
    details,
    line,
  };
}
