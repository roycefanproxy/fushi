// What topics read from the pack's policy (T11 walkthrough §2.3; T14 owns `policy.yaml` and its loader):
// exact IDs in a message's text, and, for an allowlisted alert source's message, its incident keys, the
// link IDs in its fields (a stack link's `error_id`), its rule and whether it says it is resolved. The core
// consumes only this port; T14's typed policy plugs in here. `declaredTopicPolicy` is the built-in
// implementation from declared patterns (and the fake the tests use).
//
// Keys are exact: an incident key is the policy's named fields, every one present, joined; it matches only
// within its window of its last sighting. A key must contain `rule` or a link ID (Q9): service, cluster,
// region, priority and people never key, alone or together, and the declaration is refused when it tries.
import type { Anchor } from "../registry/index.ts";
import { type AnchorPattern, compileAnchorPatterns, extractAnchors } from "../routing/anchors.ts";

export interface AlertInput {
  /** The alert source's internal ID. */
  sourceId: string;
  chatId: string;
  /** The message's text (a card read as text). */
  text: string;
}

export interface AlertKeys {
  /** Exact IDs: the pack's ID patterns in the text and link IDs from the alert's fields. */
  ids: Anchor[];
  /** Incident keys (`incident:<values>`), each with its window. */
  keys: Anchor[];
  /** The alert's rule, where the policy extracts one: a shared incident room is matched by it. */
  rule?: string;
  /** How long the rule (and this source's incident key) stays the same incident. */
  windowMs?: number;
  /** The alert says it is resolved. */
  resolved: boolean;
}

/** A group an alert source shared, read by the policy's incident-room name patterns. */
export interface IncidentRoomShare {
  /** The shared group's internal ID. */
  chatId: string;
  /** Its name. */
  name: string;
}

/**
 * What an incident room's name says: its named groups, the rule among them (often cut short, then a
 * prefix).
 */
export interface IncidentRoomKeys {
  rule?: string;
  keys: Record<string, string>;
}

export interface TopicPolicy {
  /** Exact IDs in any message's text (MR, pull-request and issue links; the pack's ID patterns). */
  idAnchors(text: string): Anchor[];
  /** An alert source's message: its keys and IDs. Only called for allowlisted alert sources' messages. */
  alertKeys(alert: AlertInput): AlertKeys;
  /**
   * A group an alert source shared: the keys its name carries, by the policy's incident-room patterns;
   * undefined when no pattern matches (or the policy declares none), and the Linker then matches the whole
   * name.
   */
  incidentRoom?(share: IncidentRoomShare): IncidentRoomKeys | undefined;
}

/** One alert source's extraction, as a pack declares it (T14's `policy.yaml` carries the same). */
export interface AlertSourceSpec {
  /** The alert source's internal ID, or `*` for any alert source. */
  source: string;
  /** Field name → a regex over the text whose first group (or whole match) is the value. */
  fields: Record<string, string>;
  /** Fields whose values are exact IDs (`<field>:<value>` anchors), such as `error_id`. */
  linkIds?: string[];
  /** The "same incident" key: these fields, all present, within the window. */
  key?: { fields: string[]; windowMinutes: number };
  /** A regex: the alert says it is resolved. */
  resolved?: string;
}

export interface TopicPolicySpec {
  /** Declared ID patterns (alert, incident, ticket, trace …) for every message. */
  patterns?: readonly { kind: string; pattern: string; ignoreCase?: boolean }[];
  alertSources?: readonly AlertSourceSpec[];
  /** Incident-room name patterns: regexes whose named groups (`rule`, `region` …) are the room's keys. */
  incidentRooms?: readonly string[];
}

export class TopicPolicyError extends Error {}

/** Fields that never make a key on their own or together (Q9). */
export const NEVER_KEY_FIELDS = new Set([
  "service",
  "to_service",
  "cluster",
  "region",
  "priority",
  "oncall",
  "assignee",
  "instance",
  "commit",
]);

const FIELD = /^[a-z][a-z0-9_]{0,31}$/;
const DEFAULT_WINDOW_MS = 6 * 60 * 60 * 1000;

interface CompiledSource {
  source: string;
  fields: Array<{ name: string; re: RegExp }>;
  linkIds: string[];
  key?: { fields: string[]; windowMs: number };
  resolved?: RegExp;
}

function compile(spec: AlertSourceSpec, i: number): CompiledSource {
  const fields = Object.entries(spec.fields).map(([name, pattern]) => {
    if (!FIELD.test(name)) throw new TopicPolicyError(`alert source ${i}: bad field name "${name}"`);
    try {
      return { name, re: new RegExp(pattern, "u") };
    } catch (err) {
      throw new TopicPolicyError(`alert source ${i}: field ${name}: ${(err as Error).message}`);
    }
  });
  const names = new Set(fields.map((f) => f.name));
  const linkIds = spec.linkIds ?? [];
  for (const l of linkIds)
    if (!names.has(l)) throw new TopicPolicyError(`alert source ${i}: link ID ${l} is not a field`);
  let key: CompiledSource["key"];
  if (spec.key) {
    for (const f of spec.key.fields)
      if (!names.has(f)) throw new TopicPolicyError(`alert source ${i}: key field ${f} is not a field`);
    if (!spec.key.fields.some((f) => f === "rule" || linkIds.includes(f)))
      throw new TopicPolicyError(
        `alert source ${i}: an incident key must contain rule or a link ID (service, cluster, region, priority and people never key)`,
      );
    if (!(spec.key.windowMinutes > 0 && spec.key.windowMinutes <= 7 * 24 * 60))
      throw new TopicPolicyError(`alert source ${i}: the key's window must be 1 minute to 7 days`);
    key = { fields: [...spec.key.fields], windowMs: spec.key.windowMinutes * 60_000 };
  }
  let resolved: RegExp | undefined;
  if (spec.resolved !== undefined) {
    try {
      resolved = new RegExp(spec.resolved, "iu");
    } catch (err) {
      throw new TopicPolicyError(`alert source ${i}: resolved: ${(err as Error).message}`);
    }
  }
  return { source: spec.source, fields, linkIds, ...(key ? { key } : {}), ...(resolved ? { resolved } : {}) };
}

const clean = (v: string) => v.replace(/\s+/g, " ").trim();

/** The built-in policy from declared patterns and alert-source extractions, validated up front. */
export function declaredTopicPolicy(spec: TopicPolicySpec = {}): TopicPolicy {
  const patterns: AnchorPattern[] = compileAnchorPatterns(spec.patterns ?? []);
  const sources = (spec.alertSources ?? []).map(compile);
  const rooms = (spec.incidentRooms ?? []).map((src, i) => {
    try {
      return new RegExp(src, "u");
    } catch (err) {
      throw new TopicPolicyError(`incident room ${i}: ${(err as Error).message}`);
    }
  });
  const idAnchors = (text: string) => extractAnchors(text, patterns);
  return {
    idAnchors,
    incidentRoom(share: IncidentRoomShare): IncidentRoomKeys | undefined {
      for (const re of rooms) {
        const m = re.exec(share.name.trim());
        if (m) return incidentRoomKeys(m.groups ?? {});
      }
      return undefined;
    },
    alertKeys(a: AlertInput): AlertKeys {
      const ids = idAnchors(a.text);
      const src = sources.find((s) => s.source === a.sourceId) ?? sources.find((s) => s.source === "*");
      if (!src) return { ids, keys: [], resolved: false };
      const values = new Map<string, string>();
      for (const f of src.fields) {
        const m = f.re.exec(a.text);
        const v = m ? clean(m[1] ?? m[0]) : "";
        if (v !== "") values.set(f.name, v);
      }
      const seen = new Set(ids.map((x) => x.anchor));
      for (const l of src.linkIds) {
        const v = values.get(l);
        const anchor = v === undefined ? undefined : `${l}:${v}`.slice(0, 300);
        if (anchor && !seen.has(anchor)) {
          seen.add(anchor);
          ids.push({ anchor, kind: l });
        }
      }
      const keys: Anchor[] = [];
      const windowMs = src.key?.windowMs ?? DEFAULT_WINDOW_MS;
      if (src.key?.fields.every((f) => values.has(f)))
        keys.push({
          anchor: `incident:${src.key.fields.map((f) => values.get(f)).join("|")}`.slice(0, 300),
          kind: "incident",
          windowMs,
        });
      const rule = values.get("rule");
      return {
        ids,
        keys,
        ...(rule ? { rule } : {}),
        windowMs,
        resolved: src.resolved?.test(a.text) ?? false,
      };
    },
  };
}

/** An incident room's keys from its name pattern's named groups (blank ones left out). */
export function incidentRoomKeys(groups: Readonly<Record<string, string | undefined>>): IncidentRoomKeys {
  const keys: Record<string, string> = {};
  for (const [k, v] of Object.entries(groups)) if (v !== undefined && clean(v) !== "") keys[k] = clean(v);
  return { ...(keys.rule !== undefined ? { rule: keys.rule } : {}), keys };
}

/** The anchor a rule is matched by inside its chat (a shared incident room named after it; never across chats). */
export function ruleAnchor(rule: string, windowMs: number): Anchor {
  return { anchor: `rule:${clean(rule)}`.slice(0, 300), kind: "rule", windowMs };
}

/** Kinds that never link chats: message links (pointers) and rules (matched inside their own chat only). */
export const NON_LINKING_KINDS = new Set(["message", "rule"]);

/** Kinds whose automatic topic is a project; everything else makes an incident. */
export const PROJECT_KINDS = new Set(["mr", "issue"]);

export { DEFAULT_WINDOW_MS };
