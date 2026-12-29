import assert from "node:assert/strict";
import test from "node:test";
import { GuestEmailStartError, sendGuestSetupEmail } from "../components/onboarding/guest-owner-draft.ts";

const input = { email: "owner@synthetic.invalid", draftId: "10000000-0000-4000-8000-000000000001", requestKey: "20000000-0000-4000-8000-000000000001" };
test("email continuation sends one bounded exact request without business data or authorization injection", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  await sendGuestSetupEmail(input, undefined, async (url, init) => { calls.push({ url: String(url), init }); return Response.json({ status: "email_sent" }); });
  assert.equal(calls.length, 1); assert.equal(calls[0].url, "/auth/setup/email");
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), input);
  assert.equal(calls[0].init?.credentials, "same-origin"); assert.equal(calls[0].init?.redirect, "error"); assert.equal(new Headers(calls[0].init?.headers).has("authorization"), false);
  assert.ok(calls[0].init?.signal);
  let invalidCalls = 0;
  await assert.rejects(sendGuestSetupEmail({ ...input, email: `${"a".repeat(240)}@synthetic.invalid` }, undefined, async () => { invalidCalls++; return Response.json({ status: "email_sent" }); }), value => value instanceof GuestEmailStartError && value.status === 422);
  assert.equal(invalidCalls, 0, "Overlong email must be rejected before contacting the route.");
});
test("complete fixed errors, lost transport and malformed success fail closed without retry or secret reflection", async () => {
  for (const [status, error] of [[403, "origin_denied"], [422, "invalid_request"], [409, "session_changed"], [503, "email_unavailable"], [503, "email_failed"], [429, "email_limited"]] as const) {
    let calls = 0;
    await assert.rejects(sendGuestSetupEmail(input, undefined, async () => { calls++; return Response.json({ error }, { status, headers: { "Retry-After": "9999" } }); }), value => value instanceof GuestEmailStartError && value.status === status && (status !== 429 || value.retryAfterSeconds === 900));
    assert.equal(calls, 1);
  }
  for (const response of [Response.json({ status: "email_sent", connected: true }), Response.json({ status: "sent" }), new Response("x".repeat(4097)), new Response("{partial"), Response.json({ error: "PRIVATE_SECRET" }, { status: 403 })]) {
    let calls = 0; await assert.rejects(sendGuestSetupEmail(input, undefined, async () => { calls++; return response; }), value => value instanceof GuestEmailStartError && value.status === 503 && !value.message.includes("PRIVATE_SECRET")); assert.equal(calls, 1);
  }
  let calls = 0; await assert.rejects(sendGuestSetupEmail(input, undefined, async () => { calls++; throw new Error("PRIVATE_SECRET"); }), value => value instanceof GuestEmailStartError && value.status === 503 && !value.message.includes("PRIVATE_SECRET")); assert.equal(calls, 1);
});
