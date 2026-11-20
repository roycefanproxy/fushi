// Lark IDs ↔ internal IDs (T5). People are named by `union_id`, chats by the chat ID, tenants by the tenant
// key, messages and threads by their own IDs; each becomes `lark:<id>`. Only this adapter maps them back.
export const LARK_PREFIX = "lark";

const PLATFORM_ID = /^[A-Za-z0-9_\-./=+]{1,200}$/;

export class LarkIdError extends Error {
  override name = "LarkIdError";
}

/** `lark:<id>`; throws on an empty or odd platform ID, so nothing malformed reaches the core. */
export function toInternal(platformId: string): string {
  if (!PLATFORM_ID.test(platformId)) throw new LarkIdError("unexpected Lark ID shape");
  return `${LARK_PREFIX}:${platformId}`;
}

/** `undefined` for a missing ID. */
export function toInternalOpt(platformId: string | undefined | null): string | undefined {
  return platformId ? toInternal(platformId) : undefined;
}

/** The platform ID inside `lark:<id>`; throws for an ID of another adapter or a bad shape. */
export function toPlatform(internalId: string): string {
  const prefix = `${LARK_PREFIX}:`;
  if (!internalId.startsWith(prefix)) throw new LarkIdError("not a Lark internal ID");
  const id = internalId.slice(prefix.length);
  if (!PLATFORM_ID.test(id)) throw new LarkIdError("unexpected Lark ID shape");
  return id;
}

export function isLarkId(internalId: string): boolean {
  try {
    toPlatform(internalId);
    return true;
  } catch {
    return false;
  }
}
