// A pack's policy (T14, walkthrough knowledge.md §2.7): `policy.yaml` declares how to read the cards its
// organisation's alert sources post (keys from the title, labelled fields, tags and link parameters; which keys
// make one incident; which fields are people), incident-room groups an alert source shares, exact-ID
// patterns for routing, and extra person-identifying patterns for the reply checks. Data, checked at load:
// a bad policy refuses its pack. The core's card reader turns a card into text first (title on the first line,
// then `Label: value` rows, links with whole URLs); the policy reads only that text, and only from
// allowlisted alert sources. Pure.
import { z } from "zod";
import type { AnchorPatternSpec } from "../routing/anchors.ts";

const NAME = /^[a-z][a-z0-9-]{0,63}$/;
const KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const LABEL = /^[^:：\n]{1,60}$/u;
const PARAM = /^[A-Za-z0-9_.-]{1,60}$/;
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const DURATION = /^([1-9][0-9]{0,4})([mhd])$/;
const KIND = /^[a-z][a-z0-9_-]{0,31}$/;

/** A regex source a policy may hold: compiles with `u`, at most 500 characters, never matches "". */
const Regex = z
  .string()
  .min(1)
  .max(500)
  .refine((src) => {
    try {
      return !new RegExp(`^(?:${src})$`, "u").test("");
    } catch {
      return false;
    }
  }, "a regex that compiles (u flag) and doesn't match the empty string");

/** The names of a regex source's named groups. */
export function groupNames(src: string): string[] {
  return [...src.matchAll(/\(\?<([A-Za-z][A-Za-z0-9_]*)>/g)].map((m) => m[1] as string);
}

export function durationMs(d: string): number | undefined {
  const m = DURATION.exec(d);
  if (!m) return undefined;
  const n = Number(m[1]);
  return n * (m[2] === "m" ? 60_000 : m[2] === "h" ? 3_600_000 : 86_400_000);
}

const AlertSource = z
  .object({
    name: z.string().regex(NAME, "lowercase letters, digits and dashes"),
    title: Regex,
    fields: z
      .record(z.string().regex(LABEL, "a field label"), z.string().regex(KEY, "a key name"))
      .default({}),
    tags: z.record(z.string().regex(PARAM, "a tag name"), z.string().regex(KEY, "a key name")).default({}),
    ids: z
      .record(
        z.string().regex(KEY, "a key name"),
        z
          .object({
            param: z.string().regex(PARAM, "a URL query parameter"),
            host: z.string().regex(HOST, "a host name").optional(),
          })
          .strict(),
      )
      .default({}),
    resolved_when: Regex.optional(),
    incident: z
      .object({
        same: z.array(z.string().regex(KEY)).min(1).max(8),
        window: z.string().regex(DURATION, "a duration such as 30m, 6h or 1d").optional(),
      })
      .strict()
      .optional(),
    person_fields: z.array(z.string().regex(LABEL, "a field label")).max(20).default([]),
  })
  .strict()
  .superRefine((s, ctx) => {
    const keys = new Set([
      ...groupNames(s.title),
      ...Object.values(s.fields),
      ...Object.values(s.tags),
      ...Object.keys(s.ids),
    ]);
    // T11 Q9: an incident key holds the rule or a link ID; service, region, people and the like never key.
    if (s.incident && !s.incident.same.some((k) => k === "rule" || Object.hasOwn(s.ids, k)))
      ctx.addIssue({
        code: "custom",
        path: ["incident", "same"],
        message: "an incident key must contain rule or one of the ids keys",
      });
    for (const [i, k] of (s.incident?.same ?? []).entries())
      if (!keys.has(k))
        ctx.addIssue({
          code: "custom",
          path: ["incident", "same", i],
          message: `key "${k}" comes from no title group, field, tag or id`,
        });
  });

const IncidentRoom = z
  .object({
    shared_by: z.enum(["alert_source", "anyone"]).default("alert_source"),
    name: Regex,
  })
  .strict();

/** The most incident-room patterns a policy declares, its old key's entries included. */
const INCIDENT_ROOMS_MAX = 20;

export const PolicyFile = z
  .object({
    id_patterns: z
      .array(
        z
          .object({ name: z.string().regex(KIND, "lowercase letters, digits, _ and -"), regex: Regex })
          .strict(),
      )
      .max(50)
      .default([]),
    person_patterns: z
      .array(z.object({ name: z.string().min(1).max(80), regex: Regex }).strict())
      .max(50)
      .default([]),
    alert_sources: z
      .array(AlertSource)
      .max(50)
      .refine((a) => new Set(a.map((x) => x.name)).size === a.length, "alert source names must be unique")
      .default([]),
    /** Groups an alert source shares for one incident: each a name pattern whose named groups are keys. */
    incident_rooms: z.array(IncidentRoom).max(INCIDENT_ROOMS_MAX).default([]),
    /**
     * Deprecated (the old name of `incident_rooms`): still accepted, so a pack written for it loads (and a
     * rollback to a release that knew only this name still loads a pack that keeps it), and merged after
     * `incident_rooms` at load, at most INCIDENT_ROOMS_MAX together; the pack loader logs it once. Read
     * `incident_rooms`, never this.
     */
    war_rooms: z.array(IncidentRoom).max(INCIDENT_ROOMS_MAX).optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (p.incident_rooms.length + (p.war_rooms?.length ?? 0) > INCIDENT_ROOMS_MAX)
      ctx.addIssue({
        code: "custom",
        path: ["incident_rooms"],
        message: `at most ${INCIDENT_ROOMS_MAX} incident rooms in incident_rooms and its old name, war_rooms, together`,
      });
  })
  .transform(({ war_rooms, ...p }) =>
    war_rooms === undefined ? p : { ...p, incident_rooms: [...p.incident_rooms, ...war_rooms] },
  );
export type PolicyFile = z.infer<typeof PolicyFile>;

/** Whether a raw policy.yaml uses the old key `war_rooms` (read as `incident_rooms`). */
export function usesOldRoomsKey(raw: unknown): boolean {
  return typeof raw === "object" && raw !== null && Object.hasOwn(raw, "war_rooms");
}

/** A message as the policy reads it. */
export interface PolicyEvent {
  text: string;
  contentType?: string;
  /** The sender is an allowlisted alert source in that chat. */
  fromAlertSource: boolean;
  /** For a `shared_chat` message: the group shared. */
  sharedChat?: { chatId: string; name?: string };
}

export interface AlertKeys {
  /** The `alert_sources` entry that matched. */
  source: string;
  pack: string;
  keys: Record<string, string>;
  /** `<source>/<value>/<value>…` from `incident.same`; absent when the policy names no incident keys. */
  incidentKey?: string;
  /** The incident's window from its latest alert, in milliseconds; absent: no time limit. */
  windowMs?: number;
  resolved: boolean;
  /** The `ids` keys found, each also an exact anchor. */
  ids: Record<string, string>;
  /** Values of the `person_fields`: never repeated in a reply. */
  persons: string[];
}

export interface IncidentRoom {
  chatId: string;
  name: string;
  keys: Record<string, string>;
}

const MAX_VALUE = 200;
const cap = (v: string) => v.trim().slice(0, MAX_VALUE);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const FIELD_LINE = /^\s*([^:：\n]{1,60}?)\s*[:：]\s*(.+?)\s*$/u;
const URL_RE = /https?:\/\/[^\s)\]>"'`]+/giu;

/** A card's `Label: value` rows, first occurrence of each label (case-insensitive). */
export function cardFields(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/).slice(1)) {
    const m = FIELD_LINE.exec(line);
    if (!m) continue;
    const label = (m[1] as string).trim().toLowerCase();
    if (!out.has(label)) out.set(label, cap(m[2] as string));
  }
  return out;
}

/** People named in a person field: split on commas and the like, `@` taken off. */
export function personValues(value: string): string[] {
  return value
    .split(/[,，、;；/|]|\s{2,}/u)
    .map((v) => v.trim().replace(/^@+/, "").trim())
    .filter((v) => v.length >= 2 && !/^@?_user_\d+$/.test(v));
}

interface CompiledSource {
  pack: string;
  spec: z.infer<typeof AlertSource>;
  title: RegExp;
  resolved?: RegExp;
  tags: Array<{ key: string; re: RegExp }>;
  windowMs?: number;
}

/** The loaded packs' policies, merged in load order. */
export class Policy {
  readonly #sources: CompiledSource[] = [];
  readonly #incidentRooms: Array<{ pack: string; sharedBy: "alert_source" | "anyone"; name: RegExp }> = [];
  readonly #ids: AnchorPatternSpec[] = [];
  readonly #persons: Array<{ name: string; regex: RegExp }> = [];

  constructor(files: ReadonlyArray<{ pack: string; policy: PolicyFile }> = []) {
    for (const { pack, policy } of files) {
      for (const spec of policy.alert_sources) {
        const windowMs = spec.incident?.window ? durationMs(spec.incident.window) : undefined;
        this.#sources.push({
          pack,
          spec,
          title: new RegExp(spec.title, "u"),
          ...(spec.resolved_when ? { resolved: new RegExp(spec.resolved_when, "u") } : {}),
          tags: Object.entries(spec.tags).map(([tag, key]) => ({
            key,
            re: new RegExp(`(?:^|[\\s,;|(\\[{])${escapeRe(tag)}\\s*[=:：]\\s*([^\\s,;|)\\]}]+)`, "u"),
          })),
          ...(windowMs !== undefined ? { windowMs } : {}),
        });
      }
      for (const w of policy.incident_rooms)
        this.#incidentRooms.push({ pack, sharedBy: w.shared_by, name: new RegExp(w.name, "u") });
      for (const p of policy.id_patterns) this.#ids.push({ kind: p.name, pattern: p.regex });
      for (const p of policy.person_patterns)
        this.#persons.push({ name: p.name, regex: new RegExp(p.regex, "u") });
    }
  }

  get alertSourceCount(): number {
    return this.#sources.length;
  }

  get incidentRoomCount(): number {
    return this.#incidentRooms.length;
  }

  /** The keys of an alert source's card, or undefined when it isn't one or no `alert_sources` entry matches. */
  alertKeys(e: PolicyEvent): AlertKeys | undefined {
    if (!e.fromAlertSource || e.contentType === "shared_chat") return undefined;
    const title = (e.text.split(/\r?\n/, 1)[0] ?? "").trim();
    if (title === "") return undefined;
    for (const s of this.#sources) {
      const m = s.title.exec(title);
      if (!m) continue;
      const keys: Record<string, string> = {};
      for (const [k, v] of Object.entries(m.groups ?? {})) if (v !== undefined) keys[k] = cap(v);
      const fields = cardFields(e.text);
      for (const [label, key] of Object.entries(s.spec.fields)) {
        const v = fields.get(label.toLowerCase());
        if (v !== undefined && keys[key] === undefined) keys[key] = v;
      }
      for (const t of s.tags) {
        const v = t.re.exec(e.text)?.[1];
        if (v !== undefined && keys[t.key] === undefined) keys[t.key] = cap(v);
      }
      const ids: Record<string, string> = {};
      const urls = [...e.text.matchAll(URL_RE)].map((u) => u[0]);
      for (const [key, want] of Object.entries(s.spec.ids)) {
        for (const raw of urls) {
          let url: URL;
          try {
            url = new URL(raw);
          } catch {
            continue;
          }
          const host = url.hostname.toLowerCase();
          if (want.host && host !== want.host && !host.endsWith(`.${want.host}`)) continue;
          const v = url.searchParams.get(want.param);
          if (v) {
            ids[key] = cap(v);
            break;
          }
        }
        if (ids[key] !== undefined && keys[key] === undefined) keys[key] = ids[key] as string;
      }
      const persons = new Set<string>();
      for (const label of s.spec.person_fields) {
        const v = fields.get(label.toLowerCase());
        if (v !== undefined) for (const p of personValues(v)) persons.add(p);
      }
      const same = s.spec.incident?.same ?? [];
      const values = same.map((k) => keys[k]);
      const incidentKey =
        same.length > 0 && values.every((v) => v !== undefined && v !== "")
          ? [s.spec.name, ...(values as string[])].join("/")
          : undefined;
      return {
        source: s.spec.name,
        pack: s.pack,
        keys,
        ...(incidentKey !== undefined ? { incidentKey } : {}),
        ...(s.windowMs !== undefined ? { windowMs: s.windowMs } : {}),
        resolved: s.resolved?.test(title) ?? false,
        ids,
        persons: [...persons],
      };
    }
    return undefined;
  }

  /** An incident-room group shared into a chat, or undefined. */
  incidentRoom(e: PolicyEvent): IncidentRoom | undefined {
    if (e.contentType !== "shared_chat" || !e.sharedChat) return undefined;
    const name = e.sharedChat.name?.trim() ?? "";
    if (name === "") return undefined;
    for (const w of this.#incidentRooms) {
      if (w.sharedBy === "alert_source" && !e.fromAlertSource) continue;
      const m = w.name.exec(name);
      if (!m) continue;
      const keys: Record<string, string> = {};
      for (const [k, v] of Object.entries(m.groups ?? {})) if (v !== undefined) keys[k] = cap(v);
      return { chatId: e.sharedChat.chatId, name, keys };
    }
    return undefined;
  }

  /** The `id_patterns` found in a text, in order, each once. */
  idAnchors(text: string): Array<{ pattern: string; value: string }> {
    const out: Array<{ pattern: string; value: string }> = [];
    const seen = new Set<string>();
    for (const p of this.#ids) {
      for (const m of text.matchAll(new RegExp(p.pattern, "gu"))) {
        const key = `${p.kind}\u0000${m[0]}`;
        if (m[0] === "" || seen.has(key)) continue;
        seen.add(key);
        out.push({ pattern: p.kind, value: m[0] });
      }
    }
    return out;
  }

  /** `id_patterns` as routing's anchor pattern specs (compiled by `compileAnchorPatterns`). */
  anchorSpecs(): AnchorPatternSpec[] {
    return [...this.#ids];
  }

  /** The extra person-identifying patterns, for the reply checks. */
  personPatterns(): Array<{ name: string; regex: RegExp }> {
    return this.#persons.map((p) => ({ name: `a ${p.name}`, regex: p.regex }));
  }

  /**
   * Routing anchors for an alert source's card (T6): the incident key and each `ids` value, exact. Empty
   * for anything else.
   */
  alertAnchors(e: PolicyEvent): Array<{ anchor: string; kind: string }> {
    const k = this.alertKeys(e);
    if (!k) return [];
    const out: Array<{ anchor: string; kind: string }> = [];
    if (k.incidentKey) out.push({ anchor: `incident:${k.incidentKey}`.slice(0, 300), kind: "incident" });
    for (const [key, v] of Object.entries(k.ids))
      out.push({ anchor: `alert-id:${key}=${v}`.slice(0, 300), kind: "alert-id" });
    return out;
  }
}
