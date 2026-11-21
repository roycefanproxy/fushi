// The loaded packs' policy behind T11's `TopicPolicy` port (T14 Q3): the one place routing and the topic
// Linker read a message's anchors from. `idAnchors`: the core's links and the packs' `id_patterns`.
// `alertKeys`: for an allowlisted alert source's card, the `alert_sources` entry's incident key (with its
// window), its `ids` as exact anchors, its rule and whether it is resolved; the card's person fields are
// kept on the way (never repeated in a reply, Q8). `incidentRoom`: a group an alert source shared, read by
// the packs' `incident_rooms` name patterns (its rule and the other named groups).
import { compileAnchorPatterns, extractAnchors } from "../routing/anchors.ts";
import {
  type AlertInput,
  type AlertKeys,
  DEFAULT_WINDOW_MS,
  type IncidentRoomKeys,
  type IncidentRoomShare,
  incidentRoomKeys,
  type TopicPolicy,
} from "../topics/policy.ts";
import type { AlertPersons } from "./persons.ts";
import type { Policy } from "./policy.ts";

export function packTopicPolicy(policy: Policy, o: { persons?: AlertPersons } = {}): TopicPolicy {
  const patterns = compileAnchorPatterns(policy.anchorSpecs());
  const idAnchors = (text: string) => extractAnchors(text, patterns);
  return {
    idAnchors,
    incidentRoom(share: IncidentRoomShare): IncidentRoomKeys | undefined {
      const w = policy.incidentRoom({
        text: "",
        contentType: "shared_chat",
        fromAlertSource: true,
        sharedChat: { chatId: share.chatId, name: share.name },
      });
      return w ? incidentRoomKeys(w.keys) : undefined;
    },
    alertKeys(a: AlertInput): AlertKeys {
      const ids = idAnchors(a.text);
      const k = policy.alertKeys({ text: a.text, fromAlertSource: true });
      if (!k) return { ids, keys: [], resolved: false };
      o.persons?.add(k.persons);
      const seen = new Set(ids.map((x) => x.anchor));
      for (const [key, value] of Object.entries(k.ids)) {
        const anchor = `${key}:${value}`.slice(0, 300);
        if (seen.has(anchor)) continue;
        seen.add(anchor);
        ids.push({ anchor, kind: key });
      }
      const windowMs = k.windowMs ?? DEFAULT_WINDOW_MS;
      const rule = k.keys.rule;
      return {
        ids,
        keys: k.incidentKey
          ? [{ anchor: `incident:${k.incidentKey}`.slice(0, 300), kind: "incident", windowMs }]
          : [],
        ...(rule ? { rule } : {}),
        windowMs,
        resolved: k.resolved,
      };
    },
  };
}
