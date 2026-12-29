import assert from "node:assert/strict";
import test from "node:test";
import { assertNeutralEmailReceipt, assertNeutralOnboardingTarget, classifyNeutralOnboardingRequest, neutralOwnerIdentity, observeNeutralEmailStart, type NeutralObservedRequest, type NeutralObservedResponse, type NeutralObserverPage } from "../scripts/neutral-onboarding-browser-scenarios.mjs";

const target = { appUrl: "http://127.0.0.1:3000", supabaseUrl: "http://127.0.0.1:54321", inbucketUrl: "http://127.0.0.1:54324", artifacts: "/tmp/github-neutral/artifacts" };
const fixture = { prefix: "owner-browser-123456abcdef", partnerId: "11111111-1111-4111-8111-111111111111", packageId: "22222222-2222-4222-8222-222222222222" };
const env = { CI: "true", GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted", GITHUB_ENV: "/tmp/github-neutral/env", RUNNER_TEMP: "/tmp/github-neutral", OWNER_BROWSER_CONFIRMATION: "owner-browser-disposable", NEXT_PUBLIC_SUPABASE_URL: target.supabaseUrl };

test("neutral acceptance requires the exact hosted disposable target, run prefix and bounded artifact scope", () => {
  assertNeutralOnboardingTarget(target, fixture, env);
  for (const changed of [{ ...env, CI: "false" }, { ...env, GITHUB_ACTIONS: "false" }, { ...env, RUNNER_ENVIRONMENT: "self-hosted" }, { ...env, OWNER_BROWSER_CONFIRMATION: "" }, { ...env, NORTHSTAR_DEV_AUTO_LOGIN: "true" }]) assert.throws(() => assertNeutralOnboardingTarget(target, fixture, changed));
  for (const changed of [{ ...target, appUrl: "https://live.invalid" }, { ...target, appUrl: "http://127.0.0.1:3100" }, { ...target, supabaseUrl: "https://live.supabase.co" }, { ...target, inbucketUrl: "https://mail.invalid" }, { ...target, artifacts: "/tmp/unrelated" }]) assert.throws(() => assertNeutralOnboardingTarget(changed, fixture, env));
  assert.throws(() => assertNeutralOnboardingTarget(target, { ...fixture, prefix: "production-owner" }, env));
  assert.throws(() => assertNeutralOnboardingTarget(target, { ...fixture, partnerId: "not-a-scoped-id" }, env));
  let inspected = false;
  const unopened = new Proxy({}, { get() { inspected = true; throw new Error("No target access before the CI gate"); } });
  assert.throws(() => assertNeutralOnboardingTarget(unopened, fixture, {}), /disposable GitHub-hosted/);
  assert.equal(inspected, false);
});

test("additional synthetic identities are deterministic, separate from the primary owners and cannot target a real email domain", () => {
  const desktop = neutralOwnerIdentity(fixture, "desktop"), phone = neutralOwnerIdentity(fixture, "phone");
  assert.equal(desktop.email, `${fixture.prefix}-neutral-desktop@example.test`); assert.equal(phone.email, `${fixture.prefix}-neutral-phone@example.test`);
  assert.equal(desktop.label, "neutral-desktop"); assert.equal(phone.label, "neutral-phone"); assert.notEqual(desktop.name, phone.name);
  assert.throws(() => neutralOwnerIdentity({ ...fixture, prefix: "human-owner" }, "desktop"));
});

test("anonymous basics and Apps cannot perform identity/API writes; only deliberate email and normal Auth verification are admitted", () => {
  const classify = (path: string, method: string, mode: string, origin = target.appUrl) => classifyNeutralOnboardingRequest(target, origin + path, method, mode);
  assert.equal(classify("/start", "GET", "public"), "public_read");
  assert.equal(classify("/_next/static/chunk.js", "GET", "public"), "public_read");
  assert.equal(classify("/auth/setup/email", "POST", "public"), "forbidden");
  assert.equal(classify("/auth/setup/email", "POST", "email"), "email");
  assert.equal(classify("/api/connections", "GET", "public"), "forbidden");
  assert.equal(classify("/auth/v1/token", "POST", "email", target.supabaseUrl), "forbidden");
  assert.equal(classify("/auth/v1/token", "POST", "verification", target.supabaseUrl), "verified_auth");
  assert.equal(classify("/auth/v1/user", "GET", "private", target.supabaseUrl), "verified_auth");
  assert.equal(classify("/auth/google/start", "POST", "private"), "google");
  assert.equal(classify("/auth/google%2fstart", "GET", "private"), "invalid");
  assert.equal(classify("/api/connections", "POST", "private"), "forbidden");
  assert.equal(classify("/api/business/onboarding", "POST", "private"), "workspace_write");
  assert.equal(classify("/api/assistant", "POST", "private"), "forbidden");
  assert.equal(classify("/auth/v1/verify", "GET", "verification", "https://google.invalid"), "external");
});

test("email receipt validation preserves non200 failure and rejects partial or private responses without serializing body values", () => {
  assertNeutralEmailReceipt(200, { status: "email_sent" });
  assert.throws(() => assertNeutralEmailReceipt(403, { error: "sensitive-cookie-value" }), (error: unknown) => error instanceof assert.AssertionError && error.actual === 403 && !error.message.includes("sensitive-cookie-value"));
  for (const body of [{}, { status: "email_sent", email: "private@invalid.test" }, { status: "connected" }, null]) assert.throws(() => assertNeutralEmailReceipt(200, body));
});

test("an explicit email click binds only its newly observed exact request and requires the complete JSON receipt", async () => {
  const expected = { email: "synthetic@example.test", draftId: fixture.partnerId, requestKey: fixture.packageId };
  let listener: ((request: NeutralObservedRequest) => void) | undefined, predicate: ((response: NeutralObservedResponse) => boolean) | undefined, detached = 0, jsonReads = 0;
  let done: (response: NeutralObservedResponse) => void = () => {};
  const pending = new Promise<NeutralObservedResponse>(resolve => { done = resolve; });
  const page: NeutralObserverPage = { on: (_event, callback) => { listener = callback; }, off: () => { detached++; listener = undefined; }, waitForResponse: callback => { predicate = callback; return pending; } };
  const request = (body: unknown, url = `${target.appUrl}/auth/setup/email`, method = "POST"): NeutralObservedRequest => ({ url: () => url, method: () => method, postDataJSON: () => body });
  const response = (request: NeutralObservedRequest, status = 200): NeutralObservedResponse => ({ request: () => request, status: () => status, json: async () => { jsonReads++; return { status: "email_sent" }; } });
  const old = request(expected), current = request(expected);
  await observeNeutralEmailStart(page, target, expected, async () => {
    assert.equal(predicate!(response(old)), false);
    const wrong = request({ ...expected, email: "someone-else@example.test" }); listener!(wrong); assert.equal(predicate!(response(wrong)), false);
    const extra = request({ ...expected, actorId: fixture.partnerId }); listener!(extra); assert.equal(predicate!(response(extra)), false);
    const foreign = request(expected, "https://other.invalid/auth/setup/email"); listener!(foreign); assert.equal(predicate!(response(foreign)), false);
    listener!(current); assert.equal(predicate!(response(current)), true); done(response(current));
  });
  assert.equal(detached, 1); assert.equal(jsonReads, 1);
  await assert.rejects(observeNeutralEmailStart({ ...page, waitForResponse: async () => response(current, 403) }, target, expected, async () => {}), (error: unknown) => error instanceof assert.AssertionError && error.actual === 403);
  assert.equal(detached, 2); assert.equal(jsonReads, 1, "A403 is not retried or replaced by a body diagnostic.");
  await assert.rejects(observeNeutralEmailStart({ ...page, waitForResponse: async () => ({ ...response(current), json: async () => { throw new Error("private-token-value"); } }) }, target, expected, async () => {}), /receipt JSON could not be confirmed/);
  assert.equal(detached, 3);
});
