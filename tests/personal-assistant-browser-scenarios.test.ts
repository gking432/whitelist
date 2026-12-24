import assert from "node:assert/strict";
import test from "node:test";
import { assertAssistantContentClearance, assertPersonalAssistantSnapshot, assertStoredPersonalAssistantSettings, assertWizardAssistantSkip, observePersonalAssistantSave, personalAssistantApi, personalAssistantRpc, personalAssistantScopeHeader, runPersonalAssistantBrowserScenarios, type AssistantBrowserContext, type AssistantObservedRequest, type AssistantObservedResponse } from "../scripts/personal-assistant-browser-scenarios.mjs";

const snapshot = { version: 1, preferences: { answer: "yes", assistant: "muse", connectIntent: "unanswered", revision: 3 }, connection: { state: "unavailable", label: "Muse", detail: "Preference saved; connection unavailable.", canChat: false }, available: true, canEdit: true };
const owner = { userId: "synthetic-user", clientId: "synthetic-business" }, target = { appUrl: "http://127.0.0.1:3000", supabaseUrl: "http://127.0.0.1:54321", anonKey: "synthetic-public-key" };
test("assistant acceptance requires complete versioned preferences and never promotes unavailable status to working chat", () => {
  assertPersonalAssistantSnapshot(snapshot);
  for (const value of [{ ...snapshot, connected: true }, { ...snapshot, preferences: { ...snapshot.preferences, revision: -1 } }, { ...snapshot, preferences: { answer: "no", assistant: "muse", revision: 1 } }, { ...snapshot, connection: { ...snapshot.connection, canChat: true } }, { ...snapshot, connection: { ...snapshot.connection, state: "setup_needed" } }, { ...snapshot, connection: { ...snapshot.connection, label: "Other account" } }, { ...snapshot, connection: { ...snapshot.connection, detail: "x".repeat(1001) } }]) assert.throws(() => assertPersonalAssistantSnapshot(value));
  assertPersonalAssistantSnapshot({ ...snapshot, preferences: { answer: "no", assistant: "workstation", revision: 4 }, connection: { ...snapshot.connection, state: "setup_needed", label: "Workstation assistant (ours)" } });
});
test("connection intent is private only: legacy omission normalizes, all explicit answers retain unavailable status", () => {
  const legacy = { ...snapshot, preferences: { answer: "yes", assistant: "muse", revision: 3 } }, original = structuredClone(legacy);
  assert.deepEqual(assertPersonalAssistantSnapshot(legacy), snapshot);
  assert.deepEqual(legacy, original, "Normalizing a read cannot modify the supplied legacy evidence.");
  for (const connectIntent of ["unanswered", "yes", "not_now", "skipped"]) {
    const parsed = assertPersonalAssistantSnapshot({ ...snapshot, preferences: { ...snapshot.preferences, connectIntent } });
    assert.equal(parsed.preferences.connectIntent, connectIntent); assert.equal(parsed.connection.state, "unavailable"); assert.equal(parsed.connection.canChat, false);
  }
  for (const preferences of [
    { ...snapshot.preferences, connectIntent: null }, { ...snapshot.preferences, connectIntent: "connected" },
    { answer: "no", assistant: null, revision: 3, connectIntent: "yes" },
    { answer: "no", assistant: "workstation", revision: 3, connectIntent: "not_now" },
    { answer: "skipped", assistant: null, revision: 3, connectIntent: "skipped" },
    { ...snapshot.preferences, providerGrant: true },
  ]) assert.throws(() => assertPersonalAssistantSnapshot({ ...snapshot, preferences }));
  assert.throws(() => assertPersonalAssistantSnapshot({ ...snapshot, preferences: { ...snapshot.preferences, connectIntent: "yes" }, connection: { ...snapshot.connection, state: "connected", canChat: true } }));
});
test("durable preference evidence accepts old settings without rewriting and rejects lost intent or hidden authority", () => {
  const preferences = assertPersonalAssistantSnapshot(snapshot).preferences;
  const legacy = { answer: "yes", assistant: "muse" }, original = structuredClone(legacy);
  assertStoredPersonalAssistantSettings(legacy, preferences); assert.deepEqual(legacy, original);
  assertStoredPersonalAssistantSettings({ ...legacy, connectIntent: "yes" }, { ...preferences, connectIntent: "yes" });
  for (const settings of [{ ...legacy, connectIntent: "not_now" }, { ...legacy, connectIntent: null }, { ...legacy, connected: true }])
    assert.throws(() => assertStoredPersonalAssistantSettings(settings, { ...preferences, connectIntent: "yes" }));
  assert.throws(() => assertStoredPersonalAssistantSettings(legacy, { ...preferences, connectIntent: "yes" }), /must equal the actual response/);
});
test("new wizard Skip retains the exact existing private choice and records only real presentation progress", () => {
  const skipped = { progress: { step: "review", skipped: ["assistant"] } };
  assertWizardAssistantSkip(snapshot, structuredClone(snapshot), skipped);
  for (const after of [{ ...snapshot, preferences: { ...snapshot.preferences, revision: 4 } }, { ...snapshot, preferences: { answer: "skipped", assistant: null, revision: 4 }, connection: { ...snapshot.connection, state: "not_selected", label: "Personal assistant" } }]) assert.throws(() => assertWizardAssistantSkip(snapshot, after, skipped), /retain the exact existing private preference/);
  for (const progress of [{ progress: { step: "assistant", skipped: ["assistant"] } }, { progress: { step: "review", skipped: [] } }, {}]) assert.throws(() => assertWizardAssistantSkip(snapshot, snapshot, progress), /record the optional skip/);
});
test("assistant HTTP uses genuine cookie context once, with explicit current rendered scope and complete JSON", async () => {
  const calls: { method: string; url: string; options: unknown }[] = [];
  const context = { request: {
    get: async (url: string, options: unknown) => { calls.push({ method: "GET", url, options }); return { status: () => 200, json: async () => snapshot }; },
    post: async (url: string, options: unknown) => { calls.push({ method: "POST", url, options }); return { status: () => 409, json: async () => ({ error: "Reload the saved preference." }) }; },
  } } as unknown as AssistantBrowserContext;
  await personalAssistantApi(context, target, owner);
  await personalAssistantApi(context, target, owner, { key: "synthetic", revision: 3, settings: { answer: "skipped", assistant: null } }, { expected: [409] });
  assert.equal(calls.length, 2); assert.equal(calls[0].url, `${target.appUrl}/api/business/personal-assistant`);
  assert.deepEqual(calls[0].options, { headers: personalAssistantScopeHeader(owner), timeout: 15000 });
  const post = calls[1].options as { headers: Record<string, string> }; assert.equal(post.headers.Origin, target.appUrl); assert.equal(post.headers.Authorization, undefined); assert.equal(post.headers["X-Workstation-Scope"], "synthetic-user:synthetic-business");
  let attempts = 0;
  const failing = { request: { get: async () => { attempts++; return { status: () => 200, json: async () => { throw new Error("private body"); } }; } } } as unknown as AssistantBrowserContext;
  await assert.rejects(personalAssistantApi(failing, target, owner), /complete JSON unavailable/); assert.equal(attempts, 1);
});
test("a personal assistant click cannot consume an old or unrelated HTTP response and always removes its listener", async () => {
  let listener: ((request: AssistantObservedRequest) => void) | undefined, predicate: ((response: AssistantObservedResponse) => boolean) | undefined;
  let resolve: (response: AssistantObservedResponse) => void = () => {}; let removed = 0;
  const pending = new Promise<AssistantObservedResponse>((done) => { resolve = done; });
  const page = { on: (_event: "request", callback: (request: AssistantObservedRequest) => void) => { listener = callback; }, off: () => { removed++; listener = undefined; }, waitForResponse: (check: (response: AssistantObservedResponse) => boolean) => { predicate = check; return pending; } };
  const request = (url: string, method = "POST") => ({ url: () => url, method: () => method });
  const response = (request: AssistantObservedRequest, status = 200) => ({ request: () => request, status: () => status, json: async () => snapshot });
  const prior = request(`${target.appUrl}/api/business/personal-assistant`), current = request(`${target.appUrl}/api/business/personal-assistant`);
  const result = observePersonalAssistantSave(page, target.appUrl, async () => {
    assert.equal(predicate!(response(prior)), false);
    listener!(request(`${target.appUrl}/api/business/other`)); listener!(request(`${target.appUrl}/api/business/personal-assistant`, "GET"));
    assert.equal(predicate!(response(current)), false); listener!(current); assert.equal(predicate!(response(current)), true); resolve(response(current));
  });
  assert.deepEqual(await result, snapshot); assert.equal(removed, 1);
  await assert.rejects(observePersonalAssistantSave({ ...page, waitForResponse: async () => response(current, 409) }, target.appUrl, async () => {}), /actually succeed/); assert.equal(removed, 2);
});
test("RPC proof uses only the captured JWT at the fixed backend and fails a partial success without replay", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => { calls.push({ url: String(url), init }); return new Response(JSON.stringify({ preferences: snapshot.preferences, available: true, canEdit: true }), { status: 200 }); }) as typeof fetch;
  await personalAssistantRpc(target, "captured-normal-cookie-token", "get_owner_personal_assistant", { p_client: owner.clientId }, [200], request);
  assert.equal(calls.length, 1); assert.equal(calls[0].url, `${target.supabaseUrl}/rest/v1/rpc/get_owner_personal_assistant`);
  assert.equal((calls[0].init!.headers as Record<string, string>).Authorization, "Bearer captured-normal-cookie-token"); assert.equal(calls[0].init!.redirect, "error");
  let attempts = 0; await assert.rejects(personalAssistantRpc(target, "captured", "save_owner_personal_assistant", {}, [200], (async () => { attempts++; return Response.json({ preferences: snapshot.preferences }); }) as typeof fetch), /complete stored snapshot/); assert.equal(attempts, 1);
});
test("personal assistant acceptance refuses non-hosted targets before auth, database or network access", async () => {
  let touched = false;
  await assert.rejects(runPersonalAssistantBrowserScenarios({ env: {}, readSession: async () => { touched = true; return ""; } } as unknown as Parameters<typeof runPersonalAssistantBrowserScenarios>[0]), /disposable GitHub-hosted/);
  assert.equal(touched, false);
});
test("phone clearance rejects the actual floating-over-content regression even without a bottom-navigation collision", () => {
  const docked = { viewport: { width: 390, height: 844 }, content: { x: 0, y: 0, width: 390, height: 768 }, dock: { x: 0, y: 768, width: 390, height: 76 }, summary: { x: 206, y: 780, width: 168, height: 44 } };
  assertAssistantContentClearance(docked);
  // The earlier launcher and even its panel fit the screen, and there is no
  // fixed nav here. Content still runs behind the launcher: that must fail.
  assert.throws(() => assertAssistantContentClearance({ ...docked, content: { ...docked.content, height: 844 } }), /scroll-content region must end above/);
  assert.throws(() => assertAssistantContentClearance({ ...docked, dock: null }), /real viewport, content, dock/);
  assert.throws(() => assertAssistantContentClearance({ ...docked, summary: { ...docked.summary, x: 360 } }), /fit the actual screen/);
});
test("phone Money proof requires whole visible amounts plus hit-testing, not just a matching text node", () => {
  const geometry = { viewport: { width: 390, height: 844 }, content: { x: 0, y: 64, width: 390, height: 704 }, dock: { x: 0, y: 768, width: 390, height: 76 }, summary: { x: 206, y: 780, width: 168, height: 44 }, target: { x: 270, y: 720, width: 90, height: 24 }, unobscured: true };
  assertAssistantContentClearance(geometry);
  assert.throws(() => assertAssistantContentClearance({ ...geometry, target: { ...geometry.target, y: 756 } }), /complete payment\/refund amount/);
  assert.throws(() => assertAssistantContentClearance({ ...geometry, target: { ...geometry.target, y: 45 } }), /complete payment\/refund amount/);
  assert.throws(() => assertAssistantContentClearance({ ...geometry, unobscured: false }), /hit-testing/);
  assert.throws(() => assertAssistantContentClearance({ ...geometry, unobscured: undefined }), /hit-testing/);
});
