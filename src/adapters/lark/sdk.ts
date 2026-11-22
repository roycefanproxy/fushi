// The part of the official Lark SDK (`@larksuiteoapi/node-sdk`) the adapter uses, typed from the SDK's own
// declarations so a wrong API name fails the typecheck. Tests pass objects of these shapes instead of the
// real client and long connection; the real ones are made only by `realLarkSdk`.
import * as lark from "@larksuiteoapi/node-sdk";

type V1 = lark.Client["im"]["v1"];
type CardKit = lark.Client["cardkit"]["v1"];
type Contact = lark.Client["contact"]["v3"];

/** The REST calls the adapter makes. */
export interface LarkClient {
  im: {
    v1: {
      message: Pick<V1["message"], "create" | "reply" | "update" | "patch" | "get" | "list" | "delete">;
      messageReaction: Pick<V1["messageReaction"], "create" | "delete">;
      pin: Pick<V1["pin"], "create" | "delete" | "list">;
      chat: Pick<V1["chat"], "get" | "list">;
      chatTopNotice: Pick<V1["chatTopNotice"], "putTopNotice">;
      chatMembers: Pick<V1["chatMembers"], "get" | "isInChat" | "delete">;
      /** An image a message carries (`readAttachment`). */
      messageResource: Pick<V1["messageResource"], "get">;
    };
  };
  /** The people directory: a person's name (`lookupPerson`), inside the app's contact range. */
  contact: {
    v3: {
      user: Pick<Contact["user"], "get">;
    };
  };
  /** CardKit: the progress card's card entity, streamed into, switched off and collapsed. */
  cardkit: {
    v1: {
      card: Pick<CardKit["card"], "create" | "settings" | "update">;
      cardElement: Pick<CardKit["cardElement"], "content">;
    };
  };
  request: lark.Client["request"];
}

/** Handlers keyed by event type, as `EventDispatcher.register` takes them. */
export type LarkHandlers = Record<string, (data: unknown) => unknown>;

export interface LarkConnectionCallbacks {
  onReady: () => void;
  onError: (err: Error) => void;
  onReconnecting: () => void;
  onReconnected: () => void;
}

/** What the SDK says about its long connection (`WSClient.getConnectionStatus`). */
export interface LarkConnectionStatus {
  /** The socket is open. */
  connected: boolean;
  /** An attempt (pull config, then the handshake) is running now, not waiting for its next try. */
  attempting: boolean;
}

/** One long connection (`WSClient`) with its dispatcher. */
export interface LarkConnection {
  /** Starts connecting and returns at once (the SDK reports through the callbacks). */
  start(): Promise<void>;
  /** Closes it for good: an attempt still in flight discards whatever it opens. */
  close(): void;
  status?(): LarkConnectionStatus;
}

export interface LarkSdk {
  client: LarkClient;
  /**
   * Makes a fresh long connection; the adapter makes a new one (after closing the old) when it reconnects
   * itself: on a wake, when the network is back, on its backoff, and after the SDK gives up.
   */
  connect(handlers: LarkHandlers, callbacks: LarkConnectionCallbacks): LarkConnection;
  /** Whether the platform's endpoint answers at all (any HTTP status); cheap, a few seconds at most. */
  reachable?(): Promise<boolean>;
  /**
   * Forgets the client's cached access token, so the next call fetches a new one. The adapter calls it when
   * Lark refuses the token as invalid or expired; the SDK itself keeps a token until its own expiry time.
   */
  dropToken?(): void;
}

export interface LarkCredentials {
  appId: string;
  appSecret: string;
  /** `feishu` (the SDK default), `lark`, or an `https://` base URL. */
  domain?: string;
}

/** The SDK's log lines, minus event payloads (the SDK logs them at debug level). */
export type LarkLog = (level: "error" | "warn", message: string) => void;

export function sdkDomain(domain: string | undefined): lark.Domain | string {
  if (domain === undefined || domain === "" || domain === "feishu") return lark.Domain.Feishu;
  if (domain === "lark") return lark.Domain.Lark;
  if (/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(domain)) return domain;
  throw new Error("LARK_DOMAIN must be feishu, lark or an https:// base URL");
}

/** The real client and long connection. Makes no network call until used. */
export function realLarkSdk(creds: LarkCredentials, log: LarkLog): LarkSdk {
  const domain = sdkDomain(creds.domain);
  const logger = sdkLogger(log, [creds.appSecret]);
  const tokens = new TokenCache();
  const client = new lark.Client({
    appId: creds.appId,
    appSecret: creds.appSecret,
    domain,
    // This client's own token cache, which `dropToken` empties (the SDK's default one is process-wide).
    cache: tokens,
    logger,
    loggerLevel: lark.LoggerLevel.warn,
    // The SDK's own default client (its interceptors answer with the body, as HttpInstance says), with a
    // timeout.
    httpInstance: withRequestTimeout(
      lark.defaultHttpInstance as unknown as lark.HttpInstance,
      LARK_REQUEST_TIMEOUT_MS,
    ),
  });
  return {
    client,
    connect(handlers, callbacks) {
      const dispatcher = new lark.EventDispatcher({ logger, loggerLevel: lark.LoggerLevel.warn }).register(
        handlers as lark.EventHandles,
      );
      const ws = new lark.WSClient({
        appId: creds.appId,
        appSecret: creds.appSecret,
        domain,
        logger,
        loggerLevel: lark.LoggerLevel.warn,
        autoReconnect: true,
        handshakeTimeoutMs: 15_000,
        wsConfig: { pingTimeout: 30 },
        source: "fushi",
        ...callbacks,
      });
      return {
        start: () => ws.start({ eventDispatcher: dispatcher }),
        close: () => ws.close({ force: true }),
        status: () => {
          const st = ws.getConnectionStatus();
          // Each try stamps `lastConnectTime`; a failed one schedules the next (`nextConnectTime`, later).
          const last = st.lastConnectTime ?? 0;
          const next = st.nextConnectTime ?? 0;
          return {
            connected: st.state === "connected",
            attempting: st.state !== "connected" && last > 0 && last >= next,
          };
        },
      };
    },
    reachable: () => reachable(baseUrl(domain)),
    dropToken: () => tokens.clear(),
  };
}

/** A cache key as the SDK passes it (its own symbol for the token). */
type CacheKey = Parameters<lark.Cache["get"]>[0];

/**
 * The SDK's token cache (the access token, by key and namespace, until the expiry time the SDK sets), with
 * `clear`. It holds only what the SDK puts in it and never logs a value.
 */
export class TokenCache implements lark.Cache {
  readonly #values = new Map<string, { value: unknown; expiresAt: number | undefined }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  async get(key: CacheKey, options?: { namespace?: string }): Promise<unknown> {
    const k = cacheKey(key, options?.namespace);
    const hit = this.#values.get(k);
    if (!hit) return undefined;
    if (hit.expiresAt !== undefined && hit.expiresAt <= this.#now()) {
      this.#values.delete(k);
      return undefined;
    }
    return hit.value;
  }

  async set(
    key: CacheKey,
    value: unknown,
    expire?: number,
    options?: { namespace?: string },
  ): Promise<boolean> {
    this.#values.set(cacheKey(key, options?.namespace), { value, expiresAt: expire || undefined });
    return true;
  }

  /** Forgets everything, so the SDK fetches a new token on its next call. */
  clear(): void {
    this.#values.clear();
  }
}

function cacheKey(key: CacheKey, namespace: string | undefined): string {
  return `${namespace ?? ""}\u0000${String(key)}`;
}

/** The base URL the SDK talks to for a domain (as the SDK's own `formatDomain` maps it). */
export function baseUrl(domain: lark.Domain | string): string {
  if (domain === lark.Domain.Feishu) return "https://open.feishu.cn";
  if (domain === lark.Domain.Lark) return "https://open.larksuite.com";
  return String(domain);
}

/**
 * Each REST call's timeout: for the connection, then for silence on the socket (data still arriving, an
 * image download say, isn't cut). The SDK's own HTTP client sets none, so a call made while the network
 * was gone (just after a wake) waited for the OS to give up, `read ETIMEDOUT`, holding whatever waited on it.
 */
export const LARK_REQUEST_TIMEOUT_MS = 30_000;

/** `http` with `timeoutMs` on every request that doesn't set its own. */
export function withRequestTimeout(http: lark.HttpInstance, timeoutMs: number): lark.HttpInstance {
  const opts = <D>(o?: lark.HttpRequestOptions<D>): lark.HttpRequestOptions<D> => ({
    timeout: timeoutMs,
    ...o,
  });
  return {
    request: (o) => http.request(opts(o)),
    get: (url, o) => http.get(url, opts(o)),
    delete: (url, o) => http.delete(url, opts(o)),
    head: (url, o) => http.head(url, opts(o)),
    options: (url, o) => http.options(url, opts(o)),
    post: (url, data, o) => http.post(url, data, opts(o)),
    put: (url, data, o) => http.put(url, data, opts(o)),
    patch: (url, data, o) => http.patch(url, data, opts(o)),
  };
}

/** How long the reachability check waits for an answer. */
export const REACHABLE_TIMEOUT_MS = 3_000;

/**
 * A HEAD request to the platform's base URL (no credentials, no body): any HTTP answer means DNS, TCP and
 * TLS work again; a network error or the timeout means not yet.
 */
export async function reachable(baseUrl: string, timeoutMs = REACHABLE_TIMEOUT_MS): Promise<boolean> {
  try {
    const r = await fetch(baseUrl, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await r.body?.cancel().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

function sdkLogger(log: LarkLog, secrets: readonly string[]): lark.Logger {
  return {
    error: (...msg) => log("error", formatSdkLog(msg, secrets)),
    warn: (...msg) => log("warn", formatSdkLog(msg, secrets)),
    info: () => {},
    debug: () => {},
    trace: () => {},
  };
}

/** Fields of an SDK log argument worth printing: what failed and the platform's code and message. */
const LOG_FIELDS = ["message", "status", "statusText", "method", "url", "code", "msg", "log_id"] as const;
/** Access tokens the SDK might echo (`t-…`, `u-…`, a bearer header). */
const TOKENS = /\b(?:[tu]-[A-Za-z0-9_-]{16,}|Bearer\s+\S+)/g;

/**
 * One line from an SDK log call. The SDK passes its arguments as one array, and its request errors as
 * objects (`{message, config, request, response}`, then the response body); this prints the messages, the
 * HTTP status, the method and API path (no query) and the platform's `code`/`msg`/`log_id`, and leaves out
 * request bodies, params and headers (message text, card content, IDs in queries). Known secret values and
 * access tokens are redacted; the line is capped at 500 characters.
 */
export function formatSdkLog(args: readonly unknown[], secrets: readonly string[] = []): string {
  const parts: string[] = [];
  const walk = (v: unknown, depth: number): void => {
    if (v === null || v === undefined || depth > 5) return;
    if (typeof v === "string") {
      if (v.trim() !== "") parts.push(v.trim());
      return;
    }
    if (typeof v === "number" || typeof v === "boolean") {
      parts.push(String(v));
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    if (typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    const fields: string[] = [];
    for (const k of LOG_FIELDS) {
      const x = o[k];
      if (typeof x !== "string" && typeof x !== "number") continue;
      if (k === "message") {
        if (String(x).trim() !== "") parts.push(String(x).trim());
        continue;
      }
      fields.push(`${k}=${k === "url" ? String(x).split("?")[0] : String(x)}`);
    }
    if (typeof o.path === "string" && typeof o.url !== "string") fields.push(`path=${o.path.split("?")[0]}`);
    if (fields.length > 0) parts.push(fields.join(" "));
    // Nested parts of an HTTP error; a request's body (`config.data`) and params are never read.
    for (const k of ["config", "request", "response", "error"] as const) {
      const x = o[k];
      if (x && typeof x === "object") walk(k === "response" || k === "error" ? x : pickUrl(x), depth + 1);
    }
    // An HTTP response's body: its code and message (its own `data`, the API's payload, is never read).
    if (typeof o.status === "number" && o.data && typeof o.data === "object") {
      const d = o.data as Record<string, unknown>;
      walk({ code: d.code, msg: d.msg, error: d.error }, depth + 1);
    }
  };
  for (const a of args) walk(a, 0);
  let line = parts.join(" · ");
  for (const secret of secrets) if (secret.length >= 4) line = line.split(secret).join("[redacted]");
  line = line.replace(TOKENS, "[redacted]");
  return line.length > 500 ? `${line.slice(0, 499)}…` : line || "(no details)";
}

/** A request's (or its config's) method and path, nothing else. */
function pickUrl(config: object): { method?: unknown; url?: unknown; path?: unknown } {
  const c = config as { method?: unknown; url?: unknown; path?: unknown };
  return { method: c.method, url: c.url, path: c.path };
}

/** Lark app IDs look like `cli_` plus 16 hex digits; the SDK silently refuses anything else. */
export const LARK_APP_ID = /^cli_[0-9a-fA-F]{16}$/;
