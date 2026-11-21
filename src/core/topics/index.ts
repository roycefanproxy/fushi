// T11: minimal topics (walkthrough docs/m0/walkthroughs/topics.md): the append-only log with two entry
// classes, kinds, linking by keys and shared incident rooms, merges and relations, the lifecycle. The Linker is
// the only code that creates, links, merges or relates; the model may only suggest, through a card.
export {
  keyWords,
  linkIntent,
  parseOwnerLine,
  relateIntent,
  type ToolAnswer,
  TopicLinker,
  type TopicLinkerOptions,
  type TopicMessage,
  type TopicPrep,
  type TopicsConfig,
  type TopicToolCtx,
  topicRequest,
  unlinkIntent,
} from "./linker.ts";
export {
  type AlertInput,
  type AlertKeys,
  type AlertSourceSpec,
  declaredTopicPolicy,
  type IncidentRoomKeys,
  type IncidentRoomShare,
  incidentRoomKeys,
  NEVER_KEY_FIELDS,
  ruleAnchor,
  type TopicPolicy,
  TopicPolicyError,
  type TopicPolicySpec,
} from "./policy.ts";
export * as topicStore from "./store.ts";
