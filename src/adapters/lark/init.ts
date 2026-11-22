// The Lark adapter's part of `fushi init` (genericity §5.2): how to make the app in the developer console,
// what goes in the secrets file (the app ID shown as typed, the app secret hidden, the optional domain), the
// permissions FUSHI uses, and one read-only call that checks the credentials: the bot's own info, which
// sends nothing and changes nothing.
import type { AdapterInit, AdapterSetting, CredentialCheck } from "../../core/adapter/contract.ts";
import {
  formatSdkLog,
  LARK_APP_ID,
  type LarkCredentials,
  type LarkSdk,
  realLarkSdk,
  sdkDomain,
} from "./sdk.ts";

/** The events the adapter subscribes to over the long connection (adapter.ts registers these). */
export const LARK_EVENTS: readonly string[] = [
  "im.message.receive_v1",
  "im.message.message_read_v1",
  "im.message.reaction.created_v1",
  "im.message.reaction.deleted_v1",
  "im.chat.member.bot.added_v1",
  "im.chat.member.bot.deleted_v1",
  "im.chat.member.user.added_v1",
  "im.chat.member.user.deleted_v1",
  "im.chat.access_event.bot_p2p_chat_entered_v1",
  "application.bot.menu_v6",
  "card.action.trigger",
];

const SETTINGS: readonly AdapterSetting[] = [
  {
    name: "LARK_APP_ID",
    label: "App ID (cli_ and 16 hex digits)",
    hidden: false,
    check: (v) => (LARK_APP_ID.test(v) ? undefined : "an app ID looks like cli_ plus 16 hex digits"),
  },
  {
    name: "LARK_APP_SECRET",
    label: "App secret",
    hidden: true,
    check: (v) => (v.length >= 8 ? undefined : "too short for an app secret"),
  },
  {
    name: "LARK_DOMAIN",
    label: "Domain (feishu, lark or an https:// base URL)",
    hidden: false,
    optional: true,
    emptyMeans: "feishu, the SDK's default",
    check: (v) => {
      try {
        sdkDomain(v);
        return undefined;
      } catch (err) {
        return (err as Error).message;
      }
    },
  },
];

/** The Lark module's `init`; tests pass the SDK to use instead of the real one. */
export function larkInit(o: { sdk?: (creds: LarkCredentials) => LarkSdk } = {}): AdapterInit {
  return {
    title: "Lark",
    guide: () => [
      "In the platform's developer console, create a custom app for your organisation (one per persona).",
      "Turn on its bot capability.",
      "Events and callbacks: choose the long connection (no public URL needed), then add these events:",
      `  ${LARK_EVENTS.join(", ")}.`,
      "Add the permissions those events and messaging as the bot need (the console suggests them), plus the ones below.",
      "Publish a version of the app and have it approved, so the bot can be found and messaged.",
      "Copy the app ID and the app secret from the app's credentials page.",
    ],
    scopes: () => [
      { name: "im:resource", why: "to send images (charts, diagrams) to you" },
      {
        name: "contact:user.base:readonly",
        why: "optional: people's names in replies and cards, inside the app's contact range",
      },
    ],
    settings: () => SETTINGS,
    verify: (values, v) => verifyLark(values, v.timeoutMs, o.sdk),
  };
}

/** The bot's info (`GET /open-apis/bot/v3/info`): read only; its name, or why it failed (secrets redacted). */
async function verifyLark(
  values: ReadonlyMap<string, string>,
  timeoutMs: number,
  make: ((creds: LarkCredentials) => LarkSdk) | undefined,
): Promise<CredentialCheck> {
  const appId = values.get("LARK_APP_ID") ?? "";
  const appSecret = values.get("LARK_APP_SECRET") ?? "";
  const domain = values.get("LARK_DOMAIN");
  const creds: LarkCredentials = { appId, appSecret, ...(domain ? { domain } : {}) };
  const secrets = [appSecret].filter((s) => s !== "");
  let sdk: LarkSdk;
  try {
    sdk = make ? make(creds) : realLarkSdk(creds, () => {});
  } catch (err) {
    return { ok: false, reason: redact((err as Error).message, secrets) };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<CredentialCheck>((resolve) => {
    timer = setTimeout(
      () => resolve({ ok: false, reason: `no answer within ${Math.round(timeoutMs / 1000)} s` }),
      timeoutMs,
    );
  });
  const call = (async (): Promise<CredentialCheck> => {
    try {
      const r = (await sdk.client.request({ url: "/open-apis/bot/v3/info", method: "GET" })) as {
        code?: number;
        msg?: string;
        bot?: { app_name?: string; open_id?: string };
      };
      if (typeof r?.code === "number" && r.code !== 0)
        return {
          ok: false,
          reason: redact(`Lark code ${r.code}${r.msg ? ` (${String(r.msg).slice(0, 120)})` : ""}`, secrets),
        };
      if (!r?.bot?.open_id) return { ok: false, reason: "no bot identity: turn on the app's bot capability" };
      return { ok: true, ...(r.bot.app_name ? { bot: r.bot.app_name } : {}) };
    } catch (err) {
      return { ok: false, reason: formatSdkLog([err], secrets) };
    }
  })();
  try {
    return await Promise.race([call, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function redact(text: string, secrets: readonly string[]): string {
  return secrets.reduce((t, s) => t.split(s).join("[redacted]"), text);
}
