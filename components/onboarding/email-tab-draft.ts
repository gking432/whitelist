import { firstOwnerUuid } from "../../lib/auth/first-owner-rules.ts";
import { OWNER_PROVIDERS, type OwnerProvider } from "../../lib/connections/types.ts";
import { guestOwnerDraftErrors, parseGuestOwnerDraft, type GuestOwnerDraft, type GuestOwnerStorage } from "./guest-owner-draft.ts";

const key = "workstation:email-setup-draft:v1";
const lifetime = 20 * 60 * 1000;
type DraftIds = Pick<GuestOwnerDraft, "draftId" | "requestKey">;

function read(storage: GuestOwnerStorage | undefined, now: number) {
  try {
    const raw = storage?.getItem(key);
    if (!raw || raw.length > 17000) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).sort().join(",") !== "draft,providers") return null;
    const draft = parseGuestOwnerDraft(JSON.stringify(parsed.draft) ?? null, now);
    const providers = parsed.providers;
    const validProviders = Array.isArray(providers) && providers.length <= OWNER_PROVIDERS.length && new Set(providers).size === providers.length && providers.every(item => (OWNER_PROVIDERS as readonly unknown[]).includes(item));
    if (!draft || draft.step !== 4 || draft.expiresAt > now + lifetime || !validProviders || Object.keys(guestOwnerDraftErrors(draft)).length) {
      storage?.removeItem(key);
      return null;
    }
    return { draft, providers: providers as OwnerProvider[] };
  } catch { return null; }
}

// A same-browser email link often opens a new tab. Only a verified handoff
// with the exact draft IDs is allowed to use this short-lived copy.
export function keepEmailTabDraft(storage: GuestOwnerStorage | undefined, draft: GuestOwnerDraft, providers: OwnerProvider[], now = Date.now()) {
  try {
    storage?.setItem(key, JSON.stringify({ draft: { ...draft, expiresAt: now + lifetime }, providers }));
  } catch {}
}

export function readEmailTabDraft(storage: GuestOwnerStorage | undefined, ids: DraftIds, now = Date.now()) {
  if (!firstOwnerUuid(ids.draftId) || !firstOwnerUuid(ids.requestKey)) return null;
  const value = read(storage, now);
  return value?.draft.draftId === ids.draftId && value.draft.requestKey === ids.requestKey ? value : null;
}

export function clearEmailTabDraft(storage: GuestOwnerStorage | undefined, ids: DraftIds, now = Date.now()) {
  if (!readEmailTabDraft(storage, ids, now)) return;
  try { storage?.removeItem(key); } catch {}
}
