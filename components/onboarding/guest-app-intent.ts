import { OWNER_PROVIDERS, type OwnerProvider } from "../../lib/connections/types.ts";
import { firstOwnerUuid } from "../../lib/auth/first-owner-rules.ts";

export const GUEST_APP_INTENT_KEY = "workstation:guest-app-intent:v1";
const ttl = 2 * 60 * 60 * 1000;
type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Ids = { draftId: string; requestKey: string };
export type GuestAppIntent = Ids & { version: 1; providers: OwnerProvider[]; expiresAt: number };
export type ScopedGuestAppIntent = GuestAppIntent & { scopeKey: string };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: Record<string, unknown>, names: string[]) => Object.keys(v).sort().join(",") === names.sort().join(",");
const validIds = (ids: Ids) => object(ids) && firstOwnerUuid(ids.draftId) && firstOwnerUuid(ids.requestKey);
const validScope = (value: string) => typeof value === "string" && value.split(":").length === 2 && value.split(":").every(firstOwnerUuid);
const scopedKey = (scope: string) => `${GUEST_APP_INTENT_KEY}:${scope}`;
function parse(raw: string | null, now: number, scopeKey?: string): GuestAppIntent | ScopedGuestAppIntent | null {
  try {
    if (!raw || raw.length > 2048 || !Number.isSafeInteger(now)) return null;
    const value: unknown = JSON.parse(raw);
    if (!object(value) || !exact(value, ["version", "draftId", "requestKey", "providers", "expiresAt", ...(scopeKey ? ["scopeKey"] : [])]) || value.version !== 1 ||
      !firstOwnerUuid(value.draftId) || !firstOwnerUuid(value.requestKey) || !Array.isArray(value.providers) || value.providers.length > OWNER_PROVIDERS.length ||
      value.providers.some(key => !(OWNER_PROVIDERS as readonly unknown[]).includes(key)) || new Set(value.providers).size !== value.providers.length ||
      !Number.isSafeInteger(value.expiresAt) || Number(value.expiresAt) <= now || Number(value.expiresAt) > now + ttl ||
      scopeKey && value.scopeKey !== scopeKey) return null;
    return value as GuestAppIntent | ScopedGuestAppIntent;
  } catch { return null; }
}
/** Tab-local preferences only. No account, provider grant or business fact. */
export function readGuestAppIntent(storage: StorageLike | undefined, ids: Ids, now = Date.now()): GuestAppIntent | null {
  if (!storage || !validIds(ids)) return null;
  try { const value = parse(storage.getItem(GUEST_APP_INTENT_KEY), now); return value?.draftId === ids.draftId && value.requestKey === ids.requestKey ? value : null; } catch { return null; }
}
export function writeGuestAppIntent(storage: StorageLike | undefined, intent: Ids & { providers: readonly OwnerProvider[] }, now = Date.now()): boolean {
  if (!storage || !validIds(intent) || !exact(intent, ["draftId", "requestKey", "providers"]) || !Array.isArray(intent.providers)) return false;
  const value = { version: 1, draftId: intent.draftId, requestKey: intent.requestKey, providers: [...intent.providers], expiresAt: now + ttl };
  const raw = JSON.stringify(value); if (!parse(raw, now)) return false;
  try { storage.setItem(GUEST_APP_INTENT_KEY, raw); return true; } catch { return false; }
}
export function clearGuestAppIntent(storage: StorageLike | undefined, ids: Ids, now = Date.now()): boolean {
  if (!storage || !readGuestAppIntent(storage, ids, now)) return false;
  try { storage.removeItem(GUEST_APP_INTENT_KEY); return true; } catch { return false; }
}
export function readScopedGuestAppIntent(storage: StorageLike | undefined, scopeKey: string, now = Date.now()): ScopedGuestAppIntent | null {
  if (!storage || !validScope(scopeKey)) return null;
  try { return parse(storage.getItem(scopedKey(scopeKey)), now, scopeKey) as ScopedGuestAppIntent | null; } catch { return null; }
}
/** Call only after a freshly verified server result supplies this exact scope. */
export function bindGuestAppIntent(storage: StorageLike | undefined, ids: Ids, scopeKey: string, now = Date.now()): boolean {
  if (!storage || !validIds(ids) || !validScope(scopeKey)) return false;
  const value = readGuestAppIntent(storage, ids, now);
  if (!value) { const prior = readScopedGuestAppIntent(storage, scopeKey, now); return prior?.draftId === ids.draftId && prior.requestKey === ids.requestKey; }
  try {
    storage.setItem(scopedKey(scopeKey), JSON.stringify({ ...value, scopeKey }));
    return clearGuestAppIntent(storage, ids, now);
  } catch { return false; }
}

/** Recover the app list only after the verified email handoff supplies the scope. */
export function bindEmailTabAppIntent(storage: StorageLike | undefined, ids: Ids, scopeKey: string, providers: OwnerProvider[], now = Date.now()): boolean {
  if (!storage || !validIds(ids) || !validScope(scopeKey)) return false;
  const raw = JSON.stringify({ version: 1, draftId: ids.draftId, requestKey: ids.requestKey, providers, expiresAt: now + ttl, scopeKey });
  if (!parse(raw, now, scopeKey)) return false;
  try { storage.setItem(scopedKey(scopeKey), raw); return true; } catch { return false; }
}
