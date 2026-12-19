import assert from "node:assert/strict";
import test from "node:test";
import { keepEmailTabDraft, readEmailTabDraft, clearEmailTabDraft } from "../components/onboarding/email-tab-draft.ts";
import { newGuestOwnerDraft } from "../components/onboarding/guest-owner-draft.ts";

const now = 1800000000000;
const draft = { ...newGuestOwnerDraft("10000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000001", now, "UTC"), step: 4 as const, values: { name: "Business answers", description: "Owner supplied business description.", timezone: "UTC" } };
const key = "workstation:email-setup-draft:v1";
function memory() { const items = new Map<string, string>(); return { items, getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value); }, removeItem: (key: string) => { items.delete(key); } }; }
test("same-browser new-tab draft requires the exact verified handoff IDs and expires after20minutes", () => {
  const store = memory(); keepEmailTabDraft(store, draft, ["microsoft_365"], now);
  const value = readEmailTabDraft(store, draft, now); assert.deepEqual(value?.draft.values, draft.values); assert.deepEqual(value?.providers, ["microsoft_365"]);
  const other = { ...draft, requestKey: draft.draftId };
  assert.equal(readEmailTabDraft(store, other, now), null); clearEmailTabDraft(store, other, now); assert.ok(store.items.has(key));
  assert.equal(readEmailTabDraft(store, draft, now + 1200000), null);
  keepEmailTabDraft(store, draft, [], now); clearEmailTabDraft(store, draft, now); assert.equal(store.items.has(key), false);
});
test("malformed, extra authority fields, invented apps and invalid answers cannot become a recovered draft", () => {
  const store = memory();
  for (const providers of [["invented"], ["hubspot", "hubspot"]]) { keepEmailTabDraft(store, draft, providers as never[], now); assert.equal(readEmailTabDraft(store, draft, now), null); }
  for (const value of [{ draft, providers: [], connected: true }, { draft: { ...draft, values: { ...draft.values, timezone: "Invented/Place" } }, providers: [] }, { draft: { ...draft, expiresAt: now + 1200001 }, providers: [] }]) {
    store.setItem(key, JSON.stringify(value)); assert.equal(readEmailTabDraft(store, draft, now), null);
  }
  assert.equal(readEmailTabDraft(undefined, draft, now), null);
});
