// T5: Lark adapter: long-connection intake, identity, capabilities, quote-reply/thread posting, membership,
// cards, reactions and stickers. Platform IDs stay inside this folder.
import type { AdapterModule, AdapterStore, ConnectionLink, EventSink } from "../../core/adapter/contract.ts";
import type { Secrets } from "../../core/secrets/file.ts";
import { LarkAdapter } from "./adapter.ts";
import { larkInit } from "./init.ts";
import { LARK_APP_ID, type LarkLog, type LarkSdk, realLarkSdk } from "./sdk.ts";

export {
  ACK_EMOJI,
  LARK_CAPABILITIES,
  LarkAdapter,
  type LarkAdapterOptions,
  REACT_EMOJI,
} from "./adapter.ts";

import { LARK_PREFIX } from "./ids.ts";

export { LARK_PREFIX, toInternal, toPlatform } from "./ids.ts";
export { type LarkClient, type LarkConnection, type LarkHandlers, type LarkSdk, realLarkSdk } from "./sdk.ts";

/**
 * Secrets the Lark adapter needs before fushid starts it; until they are set, fushid runs a limited start.
 * Both live in the owner-only secrets file. `LARK_DOMAIN` (`feishu`, `lark` or an https base URL) is optional.
 */
export const LARK_REQUIRED_SECRETS: readonly string[] = ["LARK_APP_ID", "LARK_APP_SECRET"];

/** The SDK's own credential variables (`LARK_APP_*`, `FEISHU_APP_*`): never passed to a child process. */
export const LARK_SECRET_ENV: readonly RegExp[] = [/^FEISHU_APP_/i, /^LARK_APP_/i];

export interface CreateLarkAdapter {
  secrets: Secrets;
  store: AdapterStore;
  sink: EventSink;
  link?: ConnectionLink;
  log?: (message: string) => void;
  /** For tests: the SDK to use instead of the real one. */
  sdk?: LarkSdk;
}

/** The adapter from the secrets file; throws (without a secret value) when the app ID is malformed. */
export function createLarkAdapter(c: CreateLarkAdapter): LarkAdapter {
  const appId = c.secrets.get("LARK_APP_ID") ?? "";
  const appSecret = c.secrets.get("LARK_APP_SECRET") ?? "";
  if (!LARK_APP_ID.test(appId)) throw new Error("LARK_APP_ID must look like cli_ plus 16 hex digits");
  if (appSecret === "") throw new Error("LARK_APP_SECRET is empty");
  const log: LarkLog = (level, message) => c.log?.(`lark sdk ${level}: ${message}`);
  const domain = c.secrets.get("LARK_DOMAIN");
  const sdk = c.sdk ?? realLarkSdk({ appId, appSecret, ...(domain ? { domain } : {}) }, log);
  return new LarkAdapter({
    appId,
    sdk,
    store: c.store,
    sink: c.sink,
    ...(c.link ? { link: c.link } : {}),
    ...(c.log ? { log: c.log } : {}),
  });
}

/** The Lark adapter as a module of fushid's static module map (src/daemon/modules.ts); tests may pass an SDK. */
export function larkAdapterModule(o: { sdk?: LarkSdk } = {}): AdapterModule {
  const sdk = o.sdk;
  return {
    name: LARK_PREFIX,
    requiredSecrets: LARK_REQUIRED_SECRETS,
    secretEnvPatterns: LARK_SECRET_ENV,
    init: larkInit(sdk ? { sdk: () => sdk } : {}),
    create: (c) =>
      createLarkAdapter({
        secrets: c.secrets,
        store: c.store,
        sink: c.sink,
        link: c.link,
        log: c.log,
        ...(o.sdk ? { sdk: o.sdk } : {}),
      }),
  };
}

export const larkModule: AdapterModule = larkAdapterModule();
