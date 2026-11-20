// The inbound ACL decision with its audit row (T3): every decision writes exactly one row. `decide` stays
// pure; this wrapper is the one place inbound events are decided. If the row can't be written this
// throws, and the caller drops the event: nothing is allowed without its audit row.
import type { AuditLog } from "../audit/index.ts";
import type { Acl } from "../config/schema.ts";
import { type Decision, decide, type InboundEvent, isGroupPeopleCommand, isHelpCommand } from "./decide.ts";

export const ACL_AUDIT_KIND = "acl.decision";

/**
 * `extra`: refs about how the event arrived (`via: "poll"`: read from the history by the alert poll), added
 * to the row as they are.
 */
export function decideAndAudit(
  event: InboundEvent,
  acl: Acl,
  audit: AuditLog,
  extra?: Record<string, unknown>,
): Decision {
  const decision = decide(event, acl);
  const refs: Record<string, unknown> =
    event.channel === "console"
      ? { channel: "console", peerIsOwner: event.peerIsOwner }
      : {
          channel: "chat",
          chatId: event.chatId,
          chatKind: event.chatKind,
          senderKind: event.senderKind,
          tenantId: event.tenantId,
          mentionsBot: event.mentionsBot,
          chatHasExternalMembers: event.chatHasExternalMembers,
        };
  if (extra) Object.assign(refs, extra);
  if (decision.kind === "drop") refs.cannedReply = decision.cannedReply;
  else {
    refs.profile = decision.profile;
    refs.outsideContent = decision.outsideContent;
    refs.canCommand = decision.canCommand;
    refs.groupKind = decision.groupKind;
  }
  audit.write({
    actor: event.channel === "console" ? "console" : event.senderId,
    kind: ACL_AUDIT_KIND,
    decision: decision.kind,
    reason: auditReason(decision, event.channel === "chat" ? event.text : ""),
    refs,
  });
  return decision;
}

function auditReason(decision: Decision, text: string): string {
  if (decision.kind === "drop") return decision.reason;
  if (decision.kind === "alert") return "alert-source";
  // In a group only the owner's `/fushi stop`, `/fushi help`, `/fushi person` and `/fushi allow` reach the
  // command parser.
  if (decision.profile === "group" && decision.canCommand) {
    const people = isGroupPeopleCommand(text);
    return people ? `owner-${people}` : isHelpCommand(text) ? "owner-help" : "owner-stop";
  }
  return `profile:${decision.profile}`;
}
