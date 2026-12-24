import assert from "node:assert/strict";
import test from "node:test";
import { GUEST_APP_INTENT_KEY, bindGuestAppIntent, clearGuestAppIntent, readGuestAppIntent, readScopedGuestAppIntent, writeGuestAppIntent } from "../components/onboarding/guest-app-intent.ts";

const ids = { draftId: "10000000-0000-4000-8000-000000000001", requestKey: "20000000-0000-4000-8000-000000000001" };
const scope = "30000000-0000-4000-8000-000000000001:40000000-0000-4000-8000-000000000001", other = "50000000-0000-4000-8000-000000000001:40000000-0000-4000-8000-000000000001", now = 1_800_000_000_000;
function memory() { const items = new Map<string, string>(), touched: string[] = []; return { items, touched, getItem(key: string) { touched.push(key); return items.get(key) ?? null; }, setItem(key: string, value: string) { touched.push(key); items.set(key, value); }, removeItem(key: string) { touched.push(key); items.delete(key); } }; }

test("optional app intent persists only unique real provider keys under the exact guest IDs", () => {
  const store = memory();
  assert.equal(writeGuestAppIntent(store, { ...ids, providers: ["hubspot", "stripe"] }, now), true);
  assert.deepEqual(readGuestAppIntent(store, ids, now)?.providers, ["hubspot", "stripe"]);
  assert.equal(readGuestAppIntent(store, { ...ids, requestKey: ids.draftId }, now), null);
  assert.equal(writeGuestAppIntent(store, { ...ids, providers: ["stripe"], connected: true } as Parameters<typeof writeGuestAppIntent>[1], now), false);
  for (const providers of [["hubspot", "hubspot"], ["invented"], ["hubspot", "stripe", "google_workspace", "microsoft_365", "generic_inbound_webhook", "hubspot"]])
    assert.equal(writeGuestAppIntent(store, { ...ids, providers } as Parameters<typeof writeGuestAppIntent>[1], now), false);
  assert.ok(store.touched.every(key => key === GUEST_APP_INTENT_KEY));
  assert.equal(writeGuestAppIntent(store, { ...ids, providers: [] }, now), true); assert.deepEqual(readGuestAppIntent(store, ids, now)?.providers, []);
});

test("a confirmed scope binds once, never reuses the guest intent for another actor, and keeps other private drafts", () => {
  const store = memory(); store.items.set("unrelated-private-draft", "kept");
  writeGuestAppIntent(store, { ...ids, providers: ["google_workspace"] }, now);
  assert.equal(bindGuestAppIntent(store, ids, "invalid", now), false);
  assert.equal(bindGuestAppIntent(store, ids, scope, now), true); assert.equal(readGuestAppIntent(store, ids, now), null);
  assert.deepEqual(readScopedGuestAppIntent(store, scope, now)?.providers, ["google_workspace"]);
  assert.equal(readScopedGuestAppIntent(store, other, now), null); assert.equal(bindGuestAppIntent(store, ids, other, now), false);
  assert.equal(bindGuestAppIntent(store, ids, scope, now), true, "Confirmed replay may reuse only the exact existing binding.");
  assert.equal(store.items.get("unrelated-private-draft"), "kept"); assert.equal(store.touched.includes("unrelated-private-draft"), false);
});

test("malformed, expired and authority-bearing intent cannot become a scoped reminder", () => {
  const store = memory(), base = { version: 1, ...ids, providers: ["stripe"], expiresAt: now + 7200000 };
  for (const value of [{ ...base, version: 2 }, { ...base, connected: true }, { ...base, email: "private@synthetic.invalid" }, { ...base, expiresAt: now }, { ...base, expiresAt: now + 7200001 }, { ...base, providers: ["stripe", "stripe"] }, { ...base, providers: "stripe" }]) {
    store.items.set(GUEST_APP_INTENT_KEY, JSON.stringify(value));
    assert.equal(readGuestAppIntent(store, ids, now), null); assert.equal(bindGuestAppIntent(store, ids, scope, now), false);
  }
  writeGuestAppIntent(store, { ...ids, providers: ["stripe"] }, now); assert.equal(readGuestAppIntent(store, ids, now + 7200000), null);
});

test("storage failure and a newer guest draft cannot silently discard choices", () => {
  const store = memory(); writeGuestAppIntent(store, { ...ids, providers: ["hubspot"] }, now);
  const blocked = { getItem: store.getItem, setItem() { throw new Error("quota"); }, removeItem: store.removeItem };
  assert.equal(bindGuestAppIntent(blocked, ids, scope, now), false); assert.deepEqual(readGuestAppIntent(store, ids, now)?.providers, ["hubspot"]);
  const next = { ...ids, draftId: "60000000-0000-4000-8000-000000000001" }; writeGuestAppIntent(store, { ...next, providers: ["stripe"] }, now);
  assert.equal(clearGuestAppIntent(store, ids, now), false); assert.deepEqual(readGuestAppIntent(store, next, now)?.providers, ["stripe"]);
});
