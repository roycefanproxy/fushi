// What sessions get of the knowledge library (T14): `knowledge_search` and `knowledge_read` for a session,
// filtered by its profile and chat in fushid's code, audited as `tool.call` rows like the manifest runner's
// (`dataClass: docs`), and the privileged-read marks they leave (./marks.ts). Owner sessions see every doc;
// a group session sees group-safe docs and the restricted docs whose audience names its chat's handle,
// never in a chat with members from outside your organisation; coding sessions get no knowledge tools.
import type { AuditLog } from "../audit/index.ts";
import type { Acl } from "../config/schema.ts";
import { TOOL_AUDIT_KIND } from "../manifests/run.ts";
import { type ProfileDef, profileDef } from "../sessions/profile-registry.ts";
import type { Doc } from "./doc.ts";
import type { Library, Viewer } from "./library.ts";
import { type KnowledgeMarks, type Mark, marksVisibleTo, postApprovalReason } from "./marks.ts";

export interface KnowledgeAccessOptions {
  library: () => Library;
  marks: KnowledgeMarks;
  audit: Pick<AuditLog, "write">;
  acl: () => Acl;
  /** Members from outside your organisation the membership check last saw in a group (the `groups` registry). */
  outsideMembers?: (chatId: string) => number;
  /**
   * §2.8, knowledge read from registered repos: the library sessions read (`from` docs read, repos' own
   * docs, the owner's overrides), its refresh before a search or read, and the docs served.
   */
  refs?: {
    library(base: Library): Library;
    refresh(base: Library): Promise<void>;
    served(docs: readonly Doc[]): void;
  };
}

export interface ToolText {
  text: string;
  isError: boolean;
}

export class KnowledgeAccess {
  readonly #o: KnowledgeAccessOptions;

  constructor(o: KnowledgeAccessOptions) {
    this.#o = o;
  }

  get marks(): KnowledgeMarks {
    return this.#o.marks;
  }

  /** The library as sessions read it. */
  library(): Library {
    const base = this.#o.library();
    return this.#o.refs ? this.#o.refs.library(base) : base;
  }

  /** Before a search or read: docs read from repos whose commit moved are read again (§2.8). */
  async prepare(): Promise<void> {
    try {
      await this.#o.refs?.refresh(this.#o.library());
    } catch {}
  }

  /** The chat's ACL handle, if it has one. */
  handleOf(chatId: string): string | undefined {
    return this.#o.acl().chats.find((c) => c.id === chatId)?.handle;
  }

  viewer(profile: Viewer["profile"], chatId: string): Viewer {
    const entry = this.#o.acl().chats.find((c) => c.id === chatId);
    const outside = entry?.allowExternalMembers === true || (this.#o.outsideMembers?.(chatId) ?? 0) > 0;
    return {
      profile,
      chatId,
      ...(entry?.handle ? { handle: entry.handle } : {}),
      // Outside members limit only a profile that sees its chat's audience's docs (a group).
      // (and any reach but `all` and `none`, which outside members don't change).
      outsideMembers: outsideLimits(profileDef(profile).knowledge) ? outside : false,
    };
  }

  /** Whether the session gets the knowledge tools: there is a doc it may see. */
  offered(profile: Viewer["profile"], chatId: string): boolean {
    if (profileDef(profile).knowledge !== "all" && profileDef(profile).knowledge !== "audience") return false;
    return this.library().visibleCount(this.viewer(profile, chatId)) > 0;
  }

  search(sessionId: string, profile: Viewer["profile"], chatId: string, args: unknown): ToolText {
    const a = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
    const v = this.viewer(profile, chatId);
    const r = this.library().search(a.query, a.limit, v);
    if (!r.ok) {
      this.#audit(sessionId, "knowledge_search", "refused", r.reason, {
        chat: chatId,
        argNames: Object.keys(a),
      });
      return { text: `refused: ${r.reason}`, isError: true };
    }
    this.#audit(sessionId, "knowledge_search", "ok", undefined, {
      chat: chatId,
      args: { query: String(a.query).slice(0, 200) },
      docs: r.docs.map((d) => d.id),
    });
    this.#mark(sessionId, r.docs, "search");
    this.#o.refs?.served(r.docs);
    return { text: r.text, isError: false };
  }

  read(sessionId: string, profile: Viewer["profile"], chatId: string, args: unknown): ToolText {
    const a = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
    const v = this.viewer(profile, chatId);
    const r = this.library().read(a.doc, a.startLine, a.endLine, v);
    if (!r.ok) {
      const notFound = r.reason.startsWith("No doc ");
      this.#audit(sessionId, "knowledge_read", "refused", notFound ? "not-found" : r.reason, {
        chat: chatId,
        ...(notFound ? { args: { doc: String(a.doc).slice(0, 200) } } : { argNames: Object.keys(a) }),
      });
      return { text: notFound ? r.reason : `refused: ${r.reason}`, isError: true };
    }
    this.#audit(sessionId, "knowledge_read", "ok", undefined, {
      chat: chatId,
      args: { doc: String(a.doc).slice(0, 200) },
      docs: r.doc ? [r.doc.id] : [],
    });
    if (r.doc) {
      this.#mark(sessionId, [r.doc], "read");
      this.#o.refs?.served([r.doc]);
    }
    return { text: r.text, isError: false };
  }

  /** Why a `post_to_group` from this session into `chatId` needs the owner's approval, or undefined. */
  postApproval(sessionId: string, chatId: string): string | undefined {
    return postApprovalReason(this.#o.marks.of(sessionId), this.handleOf(chatId));
  }

  /** The session card's line about the marks, or undefined when unmarked. */
  cardLine(sessionId: string): string | undefined {
    const marks = this.#o.marks.of(sessionId);
    if (marks.length === 0) return undefined;
    const owner = marks.filter((m) => m.class === "owner-only");
    const what =
      owner.length > 0
        ? `owner-only knowledge (${owner[0]?.docId})`
        : `restricted knowledge (${marks[0]?.docId})`;
    return owner.length > 0
      ? `Read ${what}: posts to groups need the owner's tap.`
      : `Read ${what}: posts to groups outside ${[...new Set(marks.flatMap((m) => m.audience))].join(", ")} need the owner's tap.`;
  }

  inheritEpisode(sessionId: string, episodeId: string): void {
    const added = this.#o.marks.inheritEpisode(sessionId, episodeId);
    if (added.length > 0) this.#markAudit(sessionId, added);
  }

  /** What a marked session wrote carries its marks. */
  carry(sessionId: string, target: string): void {
    this.#o.marks.carry(sessionId, target);
  }

  /** A session read something: it gets the marks that thing carries. */
  readCarried(sessionId: string, target: string): void {
    const added = this.#o.marks.readCarried(sessionId, target);
    if (added.length > 0) this.#markAudit(sessionId, added);
  }

  /** Whether a reader in this chat may see something that carries marks (a people note to a group). */
  carriedVisible(target: string, profile: Viewer["profile"], chatId: string): boolean {
    const marks = this.#o.marks.carried(target);
    return marks.length === 0 || marksVisibleTo(marks, this.viewer(profile, chatId));
  }

  #mark(sessionId: string, docs: Parameters<KnowledgeMarks["record"]>[1], via: string): void {
    const added = this.#o.marks.record(sessionId, docs, via);
    if (added.length > 0) this.#markAudit(sessionId, added);
  }

  #markAudit(sessionId: string, added: readonly Mark[]): void {
    this.#o.audit.write({
      actor: sessionId,
      kind: "knowledge.mark",
      decision: "marked",
      refs: { docs: added.map((m) => ({ doc: m.docId, class: m.class, via: m.via })) },
    });
  }

  #audit(
    sessionId: string,
    tool: string,
    decision: string,
    reason: string | undefined,
    refs: Record<string, unknown>,
  ) {
    this.#o.audit.write({
      actor: sessionId,
      kind: TOOL_AUDIT_KIND,
      decision,
      ...(reason ? { reason } : {}),
      refs: { tool, dataClass: "docs", ...refs },
    });
  }
}

/** Whether outside members in its chat limit what a reach sees: `audience`, and a reach this doesn't know. */
function outsideLimits(reach: ProfileDef["knowledge"]): boolean {
  switch (reach) {
    case "all":
    case "none":
      return false;
    case "audience":
      return true;
    default: {
      const _unknown: never = reach;
      return true;
    }
  }
}
