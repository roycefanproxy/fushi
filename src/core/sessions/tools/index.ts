// Every chat tool, in the one order a session is served them (../tools.ts): its tool list goes into the
// session's options as it is, so a new tool takes its place here and the order of the others stays.
import * as asks from "./asks.ts";
import * as chat from "./chat.ts";
import * as coding from "./coding.ts";
import * as config from "./config.ts";
import type { ChatTool } from "./define.ts";
import * as jobs from "./jobs.ts";
import * as knowledge from "./knowledge.ts";
import * as memory from "./memory.ts";
import * as packs from "./packs.ts";
import * as people from "./people.ts";
import * as replies from "./replies.ts";
import * as research from "./research.ts";
import * as session from "./session.ts";
import * as skills from "./skills.ts";
import * as stickers from "./stickers.ts";
import * as topics from "./topics.ts";
import * as workspace from "./workspace.ts";

export const CHAT_TOOLS: readonly ChatTool[] = [
  replies.reply,
  replies.postToGroup,
  replies.groupsList,
  memory.remember,
  people.personInfo,
  people.whoIs,
  memory.recall,
  memory.forget,
  memory.undo,
  stickers.stickerUpdate,
  memory.tidy,
  session.sessionNote,
  chat.chatHistory,
  chat.viewImage,
  research.research,
  replies.sendImage,
  session.misrouted,
  asks.askOwner,
  asks.brief,
  coding.draftMr,
  coding.pushBranch,
  coding.updateMr,
  coding.requestSetup,
  coding.runChecks,
  coding.commit,
  coding.repoStatus,
  topics.topicRead,
  topics.topicAdd,
  topics.suggestTopic,
  topics.suggestTopicLink,
  topics.topicsList,
  topics.topicLink,
  topics.topicUnlink,
  topics.topicRelate,
  workspace.workspaceRequest,
  workspace.workspace,
  workspace.workspaceFetch,
  skills.skillsList,
  skills.skillsRequest,
  config.configRequest,
  packs.packRequest,
  jobs.jobDraft,
  jobs.followUp,
  jobs.followUpCancel,
  jobs.jobResult,
  knowledge.knowledgeSearch,
  knowledge.knowledgeRead,
  knowledge.serviceLookup,
];

/** The chat tools by name. */
export const CHAT_TOOL_BY_NAME: ReadonlyMap<string, ChatTool> = new Map(CHAT_TOOLS.map((t) => [t.name, t]));
