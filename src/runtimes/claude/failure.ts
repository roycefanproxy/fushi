// What a failed Claude turn tells the chat and the owner (T20: the runtime port's `failure`): the API error
// kind the CLI reported and the error text, read for the account problems the owner must fix and for a
// usage limit.
import { USAGE_LIMIT_ERROR_PREFIXES } from "@anthropic-ai/claude-agent-sdk";
import type { FailureReport } from "../../core/runtime/port.ts";

/**
 * What a failed turn tells the chat and the owner: the account problems the owner must fix get their own
 * words (a login, billing or account hold), everything else the general line. Group chats hear only that
 * FUSHI can't answer right now; the owner's DM hears the fix.
 */
export function classifyFailure(
  apiError: string | undefined,
  text: string,
): Omit<FailureReport, "usageLimit"> {
  const groupLine =
    "I can't answer right now: FUSHI has a problem the owner needs to fix. They've been told.";
  const login =
    apiError === "authentication_failed" ||
    apiError === "oauth_org_not_allowed" ||
    /not logged in|please run \/login|invalid api key|oauth token (has )?expired/i.test(text);
  if (login) {
    const fix =
      "FUSHI's Claude login is missing or expired, so I can't answer. Fix: in a terminal run `CLAUDE_CONFIG_DIR=~/.fushi/claude claude`, then `/login`; no restart needed.";
    return { kind: "login", ownerLine: fix, groupLine, ownerNotice: fix };
  }
  if (
    apiError === "billing_error" ||
    apiError === "account_on_hold" ||
    apiError === "verification_required"
  ) {
    const fix = `FUSHI's Claude account has a problem (${apiError}): ${text.slice(0, 200)}`;
    return { kind: apiError, ownerLine: fix, groupLine, ownerNotice: fix };
  }
  return {
    kind: "error",
    ownerLine: `I hit an error and stopped here: ${text.slice(0, 200)}`,
    groupLine: "I hit an error and stopped here.",
  };
}

/** The port's `failure`: `classifyFailure` and whether the text names a usage limit. */
export function claudeFailure(apiError: string | undefined, text: string): FailureReport {
  return {
    ...classifyFailure(apiError, text),
    usageLimit: USAGE_LIMIT_ERROR_PREFIXES.some((p) => text.includes(p)),
  };
}
