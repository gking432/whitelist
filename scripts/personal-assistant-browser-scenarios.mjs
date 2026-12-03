// Genuine-cookie, disposable hosted-CI acceptance. No auth writes, provider,
// model, billing, voice or assistant conversation is created by this module.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assertFoundationHttpScope, collectFoundationHttpRace, readFoundationHttpJson } from "./owner-foundation-conflict-http.mjs";
import { withOwnerBrowserDeadline } from "./owner-workspace-browser-scenarios.mjs";
import { onboardingApi, observeOnboardingPost } from "./owner-onboarding-browser-scenarios.mjs";

const path = "/api/business/personal-assistant";
const labels = { muse: "Muse", chatgpt_dot: "ChatGPT Dot", grok: "Grok", other: "Another assistant", workstation: "Workstation assistant (ours)" };
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const keys = (value, expected) => object(value) && Object.keys(value).sort().join(",") === [...expected].sort().join(",");
const same = (value, expected, message) => assert.ok(isDeepStrictEqual(value, expected), message);
export const personalAssistantScopeHeader = (owner) => ({ "X-Workstation-Scope": `${owner.userId}:${owner.clientId}` });
export function assertPersonalAssistantSnapshot(value) {
  assert.ok(keys(value, ["version", "preferences", "connection", "available", "canEdit"]) && value.version === 1 && value.available === true && value.canEdit === true, "A complete personal assistant snapshot is required.");
  const p = value.preferences, c = value.connection;
  assert.ok((keys(p, ["answer", "assistant", "revision"]) || keys(p, ["answer", "assistant", "connectIntent", "revision"])) && ["unanswered", "yes", "no", "skipped"].includes(p.answer) && Number.isSafeInteger(p.revision) && p.revision >= 0, "The saved assistant preference must be complete and versioned.");
  assert.ok(p.answer === "yes" ? ["muse", "chatgpt_dot", "grok", "other"].includes(p.assistant) : p.answer === "no" ? [null, "workstation"].includes(p.assistant) : p.assistant === null, "Assistant selection must match the explicit answer.");
  const intent = p.connectIntent === undefined ? "unanswered" : p.connectIntent;
  assert.ok(["unanswered", "yes", "not_now", "skipped"].includes(intent) && (p.answer === "yes" || intent === "unanswered"), "A connection intent must match the explicit external-assistant choice; it grants no access.");
  const state = p.assistant === "workstation" ? "setup_needed" : p.assistant ? "unavailable" : "not_selected";
  assert.ok(keys(c, ["state", "label", "detail", "canChat"]) && c.state === state && c.label === (labels[p.assistant] || "Personal assistant") && c.canChat === false && typeof c.detail === "string" && c.detail.length > 0 && c.detail.length <= 1000, "An unavailable or unconfigured assistant must never claim working chat.");
  return { ...value, preferences: { ...p, connectIntent: intent } };
}
export async function personalAssistantApi(context, target, owner, body, { expected = [200], phase = async () => {}, operation = "personal assistant", origin = target.appUrl, scope = owner } = {}) {
  const response = await readFoundationHttpJson(() => body === undefined
    ? context.request.get(`${target.appUrl}${path}`, { headers: personalAssistantScopeHeader(scope), timeout: 15000 })
    : context.request.post(`${target.appUrl}${path}`, { headers: { Origin: origin, ...personalAssistantScopeHeader(scope) }, data: body, timeout: 15000 }), { expected, phase, operation });
  if (response.status === 200) response.body = assertPersonalAssistantSnapshot(response.body);
  else assert.ok(keys(response.body, ["error"]) && typeof response.body.error === "string" && response.body.error.length <= 1000, "Denied personal preference requests must return a bounded public error.");
  return response;
}
export async function assertSavedPersonalAssistant(context, target, owner, expected, phase = async () => {}) {
  const response = await personalAssistantApi(context, target, owner, undefined, { phase, operation: "personal assistant saved choice GET" });
  same(response.body.preferences, expected, "The current genuine session must read its own persisted assistant choice.");
}
export async function personalAssistantRpc(target, token, name, body, expected, request = fetch, profile) {
  assert.ok(["get_owner_personal_assistant", "save_owner_personal_assistant", "personal_assistant"].includes(name), "Only the bounded preference RPC probes are permitted.");
  const response = await request(`${target.supabaseUrl}/rest/v1/rpc/${name}`, { method: "POST", headers: { apikey: target.anonKey, Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(profile ? { "Content-Profile": profile } : {}) }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(10000) });
  assert.ok(expected.includes(response.status), `Personal preference RPC must return its expected status; received ${response.status}.`);
  const value = await withOwnerBrowserDeadline("personal preference RPC JSON", () => response.json(), 10000);
  if (response.status === 200) {
    assert.ok(keys(value, ["preferences", "available", "canEdit"]) && value.available === true && value.canEdit === true, "The user-scoped RPC must return a complete stored snapshot.");
    assertPersonalAssistantSnapshot({ version: 1, ...value, connection: { state: value.preferences.assistant === "workstation" ? "setup_needed" : value.preferences.assistant ? "unavailable" : "not_selected", label: labels[value.preferences.assistant] || "Personal assistant", detail: "Stored preference only.", canChat: false } });
  } else assert.ok(object(value) && typeof value.code === "string", "A denied RPC must supply a complete PostgREST error.");
  return { status: response.status, body: value };
}
export async function assertPersonalAssistantDenied({ context, target, owner, token, phase = async () => {}, request = fetch }) {
  await personalAssistantApi(context, target, owner, undefined, { expected: [403], phase, operation: "inaccessible assistant GET" });
  await personalAssistantApi(context, target, owner, { key: randomUUID(), revision: 0, settings: { answer: "skipped", assistant: null } }, { expected: [403], phase, operation: "inaccessible assistant POST" });
  for (const [name, body] of [["get_owner_personal_assistant", { p_client: owner.clientId }], ["save_owner_personal_assistant", { p_client: owner.clientId, p_key: randomUUID(), p_revision: 0, p_settings: { answer: "skipped", assistant: null } }]]) await personalAssistantRpc(target, token, name, body, [401, 403], request);
}
// Observe only new requests initiated after this listener was installed. A
// successful response from a previous save cannot satisfy a later UI click.
export async function observePersonalAssistantSave(page, appUrl, action) {
  const current = new WeakSet();
  const record = (request) => { if (request.url() === `${appUrl}${path}` && request.method() === "POST") current.add(request); };
  page.on("request", record);
  try {
    const pending = page.waitForResponse((response) => current.has(response.request()), { timeout: 15000 });
    // Attach a rejection handler immediately, including when the UI click fails.
    pending.catch(() => {});
    await action();
    const response = await pending;
    assert.equal(response.status(), 200, "The clicked assistant preference save must actually succeed.");
    const value = assertPersonalAssistantSnapshot(await withOwnerBrowserDeadline("assistant UI receipt", () => response.json(), 10000));
    return value;
  } finally { page.off("request", record); }
}
async function stored(admin, fixture, owner) {
  const read = await admin.from("owner_personal_assistant_preferences").select("settings,revision,request_key,request_revision,request_has_connect_intent").eq("partner_id", fixture.partnerId).eq("client_id", owner.clientId).eq("user_id", owner.userId).maybeSingle();
  assert.equal(read.error, null, "The exact scoped private preference evidence must be readable by the acceptance administrator."); return read.data;
}
async function assertStored(admin, fixture, owner, snapshot) {
  const row = await stored(admin, fixture, owner); assert.ok(row && row.revision === snapshot.preferences.revision && row.request_revision === row.revision - 1, "A successful UI/API save must have its actual durable revision.");
  assertStoredPersonalAssistantSettings(row.settings, snapshot.preferences);
}
export function assertStoredPersonalAssistantSettings(settings, preferences) {
  assert.ok(keys(settings, ["answer", "assistant"]) || keys(settings, ["answer", "assistant", "connectIntent"]), "Stored preferences contain only the allowlisted private settings.");
  same({ ...settings, connectIntent: settings.connectIntent === undefined ? "unanswered" : settings.connectIntent },
    { answer: preferences.answer, assistant: preferences.assistant, connectIntent: preferences.connectIntent }, "The stored scoped preference and intent must equal the actual response.");
}
async function effectState(admin, fixture, owners) {
  const result = {};
  for (const owner of owners) {
    const scoped = {};
    for (const table of ["agent_team_settings", "integration_connections", "action_jobs", "agent_work_items", "integration_sync_jobs", "ai_call_usage", "usage_events", "voice_usage_events"]) {
      const read = await admin.from(table).select("*").eq("partner_id", fixture.partnerId).eq("client_id", owner.clientId).order(table === "agent_team_settings" ? "client_id" : table === "voice_usage_events" ? "call_session_id" : "id").limit(101);
      assert.ok(!read.error && read.data.length <= 100, "Execution, connection and accounting evidence must be complete within its disposable fixture bound."); scoped[table] = read.data;
    }
    const budgets = await admin.from("ai_daily_token_budgets").select("scope_key,day,committed_tokens").in("scope_key", [`client:${owner.clientId}`, `partner:${fixture.partnerId}`]).order("scope_key").order("day").limit(101);
    assert.ok(!budgets.error && budgets.data.length <= 100, "AI accounting evidence must remain bounded and readable."); scoped.budgets = budgets.data;
    result[owner.label] = scoped;
  }
  return result;
}
async function launcher(page) {
  const root = page.locator("[data-personal-assistant-launcher]");
  if (!await root.evaluate((node) => node.open)) await root.locator("summary").click();
  const panel = page.locator("[data-personal-assistant-panel]"); await panel.waitFor({ state: "visible" });
  assert.equal(await panel.locator("textarea,[contenteditable=true],input:not([type=radio]):not([type=checkbox])").count(), 0, "Preference setup must not present a working chat composer.");
  return panel;
}
export async function assertDisplayedPersonalAssistant(page, expected) {
  const panel = await launcher(page);
  await panel.locator("form[data-personal-assistant-form][aria-busy=false]").waitFor();
  const label = labels[expected.assistant] || (expected.answer === "skipped" ? "Skipped for now" : expected.answer === "no" ? "No personal assistant selected" : "Not selected");
  await panel.locator("[data-personal-assistant-selected]").waitFor({ state: "visible" });
  await page.waitForFunction((expectedLabel) => document.querySelector("[data-personal-assistant-selected]")?.textContent?.trim() === expectedLabel, label, { timeout: 15000 });
  assert.equal((await panel.locator("[data-personal-assistant-selected]").innerText()).trim(), label, "The displayed private assistant must be the current actor's actual saved choice.");
  const status = expected.assistant === "workstation" ? "Setup needed" : expected.assistant ? "Integration unavailable" : "Not selected";
  assert.equal((await panel.locator("[data-personal-assistant-status]").innerText()).trim(), status);
  if (expected.answer === "yes") assert.equal(await panel.locator("[data-personal-assistant-connect-intent]").getAttribute("data-personal-assistant-connect-intent"), expected.connectIntent, "Re-login and account switching must display the actual private connection intent.");
  await panel.getByRole("button", { name: "Close personal assistant", exact: true }).click();
}
async function saveUi(page, target, container, reset = false) {
  const value = await observePersonalAssistantSave(page, target.appUrl, () => container.getByRole("button", { name: reset ? "Reset assistant preference" : "Save assistant preference", exact: true }).click());
  await container.getByRole("status").filter({ hasText: reset ? "Assistant preference reset." : "Assistant preference saved." }).waitFor();
  await container.locator("form[data-personal-assistant-form][aria-busy=false]").waitFor(); return value;
}
export function assertWizardAssistantSkip(before, after, snapshot) {
  assertPersonalAssistantSnapshot(before); assertPersonalAssistantSnapshot(after);
  same(after.preferences, before.preferences, "Skipping the wizard must retain the exact existing private preference, including its revision.");
  assert.ok(snapshot?.progress?.step === "review" && snapshot.progress.skipped?.includes("assistant"), "The real saved progress must record the optional skip instead of manufacturing a private preference.");
}
async function wizardStep(page, step) {
  const panel = page.locator(`[data-business-onboarding][data-onboarding-step="${step}"]`);
  await panel.locator('[data-question-screen][aria-busy="false"]').waitFor({ state: "visible" }); return panel;
}
async function wizardCommand(page, target, from, to, label, command) {
  const panel = await wizardStep(page, from);
  await observeOnboardingPost(page, target.appUrl, command, () => panel.getByRole("button", { name: label, exact: true }).click());
  return wizardStep(page, to);
}
async function visitWizardAssistant(owner, target, phase) {
  // Presentation navigation uses the same real scoped owner API. It does not
  // write a business fact, context review or action permission.
  const scopeKey = `${owner.userId}:${owner.clientId}`;
  const current = (await onboardingApi(owner.context, target, scopeKey, undefined, { phase, operation: "assistant wizard current progress" })).body;
  await onboardingApi(owner.context, target, scopeKey, { action: "navigate", step: "assistant", key: randomUUID(), revision: current.progress.revision }, { phase, operation: "assistant wizard revisit optional question" });
  await owner.page.goto(`${target.appUrl}/client/onboarding`);
  const panel = await wizardStep(owner.page, "assistant");
  assert.equal(await owner.page.locator("[data-personal-assistant-launcher],nav,aside").count(), 0, "The exact onboarding question must stay free of workspace and assistant chrome.");
  return panel;
}
async function chooseWizardAssistant(owner, target, assistant, phase, intent = "yes", screenshot) {
  const { page } = owner;
  let panel = await wizardStep(page, "assistant"); await panel.getByRole("radio", { name: "Yes", exact: true }).check();
  panel = await wizardCommand(page, target, "assistant", "assistant_choice", "Next", { action: "navigate", step: "assistant_choice" });
  await panel.getByRole("radio", { name: labels[assistant], exact: true }).check();
  await observePersonalAssistantSave(page, target.appUrl, () => panel.getByRole("button", { name: "Next", exact: true }).click());
  panel = await wizardStep(page, "assistant_connect");
  await panel.getByRole("heading", { name: "Do you want to connect it to this app?", exact: true }).waitFor();
  if (screenshot) await screenshot(page, target, `${owner.label}-personal-assistant-connect-question`);
  if (intent !== "skipped") await panel.getByRole("radio", { name: intent === "yes" ? "Yes" : "Not now", exact: true }).check();
  const value = await observePersonalAssistantSave(page, target.appUrl, () => panel.getByRole("button", { name: intent === "skipped" ? "Skip for now" : "Next", exact: true }).click());
  const review = await wizardStep(page, "review");
  await review.getByText(value.connection.detail, { exact: true }).waitFor({ state: "visible" });
  assert.equal(value.preferences.connectIntent, intent, "The separate connection answer must be saved without establishing a provider connection.");
  assert.equal(value.connection.state, "unavailable"); assert.equal(value.connection.canChat, false);
  const progress = (await onboardingApi(owner.context, target, `${owner.userId}:${owner.clientId}`, undefined, { phase, operation: "assistant wizard consumed saved choice" })).body;
  assert.equal(progress.progress.step, "review");
  same(value.preferences, (await personalAssistantApi(owner.context, target, owner, undefined, { phase, operation: "assistant wizard saved private choice" })).body.preferences, "The new question must consume the actual saved preference before moving on.");
  return value;
}
async function finishAssistantWizard(owner, target, report) {
  const { page } = owner;
  const panel = await wizardCommand(page, target, "review", "permissions", "Skip for now", { action: "skip", step: "review" });
  if (owner.label === "desktop") {
    // The old card's Edit details control is now this genuine permissions
    // detail escape. Keep the report's historical field, with current proof.
    const edit = panel.getByRole("link", { name: "Review permissions in detail", exact: true });
    await edit.scrollIntoViewIfNeeded();
    assert.equal(await edit.evaluate((node) => { const r = node.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return r.top >= 0 && r.bottom <= innerHeight && (hit === node || node.contains(hit)); }), true, "The real onboarding permissions detail link must remain visible and unobscured.");
    assert.equal(await edit.getAttribute("href"), "/client/onboarding/details"); report.desktopOnboardingEditUnobscured = true;
  }
  await panel.getByRole("radio", { name: "Keep current permissions", exact: true }).check();
  await wizardCommand(page, target, "permissions", "done", "Finish setup", { action: "navigate", step: "done" });
  await page.getByRole("button", { name: "Open workspace", exact: true }).click(); await page.waitForURL(url => url.pathname === "/client");
}
export function assertAssistantContentClearance({ viewport, content, dock, summary, target, unobscured }) {
  const valid = (rect) => rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width > 0 && rect.height > 0;
  assert.ok(viewport && Number.isFinite(viewport.width) && Number.isFinite(viewport.height) && viewport.width > 0 && viewport.height > 0 && [content, dock, summary].every(valid), "Phone assistant clearance requires real viewport, content, dock and summary geometry.");
  const right = (rect) => rect.x + rect.width, bottom = (rect) => rect.y + rect.height;
  const within = (inner, outer) => inner.x >= outer.x - 0.5 && inner.y >= outer.y - 0.5 && right(inner) <= right(outer) + 0.5 && bottom(inner) <= bottom(outer) + 0.5;
  const screen = { x: 0, y: 0, ...viewport };
  assert.ok(within(content, screen) && within(dock, screen) && within(summary, dock), "The phone content and assistant dock must fit the actual screen.");
  assert.ok(bottom(content) <= dock.y + 0.5 && bottom(content) <= summary.y + 0.5, "The phone scroll-content region must end above the assistant dock; a floating launcher over content is not acceptable.");
  if (target !== undefined) {
    assert.ok(valid(target) && within(target, content) && bottom(target) <= dock.y + 0.5, "The complete payment/refund amount must be inside the visible content region above the dock.");
    assert.equal(unobscured, true, "The actual payment/refund amount must pass browser hit-testing without any covering surface.");
  }
}
async function phoneClearance(page, target) {
  const geometry = { viewport: page.viewportSize(), content: await page.locator("[data-personal-assistant-viewport]").boundingBox(), dock: await page.locator("[data-personal-assistant-dock]").boundingBox(), summary: await page.locator("[data-personal-assistant-launcher] summary").boundingBox() };
  if (target) {
    geometry.target = await target.boundingBox();
    geometry.unobscured = await target.evaluate((node) => {
      const rect = node.getBoundingClientRect(), inset = Math.min(2, rect.width / 4, rect.height / 4);
      const points = [[rect.left + rect.width / 2, rect.top + rect.height / 2], [rect.left + inset, rect.top + inset], [rect.right - inset, rect.top + inset], [rect.left + inset, rect.bottom - inset], [rect.right - inset, rect.bottom - inset]];
      return points.every(([x, y]) => { const top = document.elementFromPoint(x, y); return top === node || node.contains(top); });
    });
  }
  assertAssistantContentClearance(geometry);
}
export async function assertPersonalAssistantGeometry(page) {
  const viewport = page.viewportSize(); assert.ok(viewport, "The real browser viewport must be explicit.");
  const summary = await page.locator("[data-personal-assistant-launcher] summary").boundingBox();
  assert.ok(summary && summary.width >= 44 && summary.height >= 44 && summary.x >= 0 && summary.y >= 0 && summary.x + summary.width <= viewport.width && summary.y + summary.height <= viewport.height, "The launcher must be visible, unclipped and touch accessible.");
  const panel = await page.locator("[data-personal-assistant-panel]").boundingBox();
  assert.ok(panel && panel.x >= 0 && panel.y >= 0 && panel.x + panel.width <= viewport.width && panel.y + panel.height <= viewport.height, "The open assistant preference panel must fit the actual viewport.");
  if (viewport.width < 1024) await phoneClearance(page);
  const nav = page.getByRole("navigation", { name: "Simple business navigation", exact: true });
  if (await nav.count()) { const box = await nav.boundingBox(); assert.ok(!box || summary.y + summary.height <= box.y || summary.y >= box.y + box.height, "The assistant launcher must not cover the mobile bottom navigation."); }
}
export async function assertPhoneMoneyReadable(page, target, screenshot) {
  await page.goto(`${target.appUrl}/client/money`); await page.getByRole("heading", { name: "Money", exact: true }).waitFor();
  const assistant = page.locator("[data-personal-assistant-launcher]");
  if (await assistant.evaluate((node) => node.open)) await assistant.getByRole("button", { name: "Close personal assistant", exact: true }).click();
  // These are the existing queued Stripe fixture amounts, not new business
  // records or a claim about a real payment or bank balance.
  const payments = page.getByRole("region", { name: "Recent payment records", exact: true });
  const amount = payments.getByText("$12.50", { exact: true }), refund = payments.getByText("Refunded $1.00", { exact: true });
  await refund.scrollIntoViewIfNeeded();
  await phoneClearance(page, amount); await phoneClearance(page, refund);
  await screenshot(page, target, "phone-personal-assistant-money-readable");
}
export async function assertMobileAssistantTabReset(page) {
  const panel = page.locator("[data-personal-assistant-panel]");
  await panel.getByRole("button", { name: "Close personal assistant", exact: true }).click();
  const nav = page.getByRole("navigation", { name: "Simple business navigation", exact: true });
  const apps = nav.getByRole("button", { name: "Apps", exact: true }); await apps.click();
  await page.waitForFunction(() => document.querySelector('nav[aria-label="Simple business navigation"] button[aria-current="page"]')?.textContent?.trim() === "Apps");
  const scroller = page.locator("[data-personal-assistant-viewport]");
  const previous = await scroller.evaluate((node) => { node.scrollTop = node.scrollHeight; return node.scrollTop; });
  assert.ok(previous > 0, "The existing imported Apps list must genuinely scroll before testing the mobile tab reset.");
  // Tap the same active tab: the content retains its height, so a shorter new
  // tab cannot accidentally pass by clamping a previously nonzero scrollTop.
  await apps.click();
  await page.waitForFunction(() => document.querySelector("[data-personal-assistant-viewport]")?.scrollTop === 0);
  assert.equal(await scroller.evaluate((node) => node.scrollTop), 0, "A real mobile tab click must reset the actual assistant content scroller.");
  await nav.getByRole("button", { name: "Recent", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('nav[aria-label="Simple business navigation"] button[aria-current="page"]')?.textContent?.trim() === "Recent");
}
export async function runPersonalAssistantBrowserScenarios({ admin, fixture, owners, target, readSession, verifySession, screenshot, phase = async () => {}, onProgress = async () => {}, env = process.env, request = fetch }) {
  assertFoundationHttpScope({ fixture, owners, target, env });
  const report = { version: 1, status: "in_progress", activeStep: null, checks: [], fixtureCleanup: "not_started", retainedPreferencesForRelogin: true, modelCalls: false, providerWrites: false, legacyPreferenceCompatibility: false, connectIntentDoesNotGrantAccess: false, desktopOnboardingEditUnobscured: false, phoneContentClearance: false, phoneMoneyUnobscured: false, phoneTabScrollReset: false, owners: [], limitations: ["Private preferences and connection intent with unavailable/setup-needed launchers only; no actual assistant conversation, welcome transmission, OAuth connection, voice, model or billing operation.", "Private-schema HTTP rejection proves the schema is not exposed; public wrappers are exercised with the genuine signed-in user's JWT.", "The legacy preference row and call-surface collision check are labelled synthetic compatibility/presentation fixtures, not a real integration or live call.", "Temporary membership/role fixtures are cleaned here; primary private preferences remain for re-login and are removed by the runner's exact business/user cleanup."] };
  const temporaryMemberships = [], roleRestores = [];
  const publish = () => onProgress({ ...report, checks: report.checks.map((check) => ({ ...check })), owners: report.owners.map((owner) => ({ ...owner })), limitations: [...report.limitations] });
  const stage = async (key, action) => {
    report.activeStep = key; await phase(`personal assistant: ${key}`); await publish();
    try { await withOwnerBrowserDeadline(`personal assistant ${key}`, action, 120000); report.checks.push({ key, status: "passed" }); report.activeStep = null; await publish(); }
    catch (error) { report.status = "failed"; report.checks.push({ key, status: "failed" }); await publish().catch(() => {}); throw error; }
  };
  let failure;
  try {
    const before = await effectState(admin, fixture, owners);
    for (const owner of owners) {
      const other = owners.find((candidate) => candidate.userId !== owner.userId), call = (body, options = {}) => personalAssistantApi(owner.context, target, owner, body, { phase, ...options });
      let token;
      await stage(`${owner.label}: optional scoped preference without setup effects`, async () => {
        token = await readSession(owner.context, target); await verifySession(target, token, owner.userId);
        const initial = (await call()).body; same(initial.preferences, { answer: "unanswered", assistant: null, connectIntent: "unanswered", revision: 0 }, "Creating and using a workspace must not require or manufacture an assistant preference.");
        assert.equal(await stored(admin, fixture, owner), null);
        await personalAssistantRpc(target, token, "get_owner_personal_assistant", { p_client: other.clientId }, [403], request);
      });
      await stage(`${owner.label}: skip save reload and explicit assistant choices`, async () => {
        const page = owner.page, beforeSkip = (await call()).body;
        await visitWizardAssistant(owner, target, phase);
        await screenshot(page, target, `${owner.label}-personal-assistant-onboarding`);
        await wizardCommand(page, target, "assistant", "review", "Skip for now", { action: "skip", step: "assistant" });
        await page.reload(); await wizardStep(page, "review");
        const progress = (await onboardingApi(owner.context, target, `${owner.userId}:${owner.clientId}`, undefined, { phase, operation: "assistant skipped question survives reload" })).body;
        assertWizardAssistantSkip(beforeSkip, (await call()).body, progress);
        await wizardCommand(page, target, "review", "assistant", "Back", { action: "navigate", step: "assistant" });
        assert.equal(await page.getByRole("radio", { name: "Yes", exact: true }).isChecked(), false);
        assert.equal(await page.getByRole("radio", { name: "No", exact: true }).isChecked(), false);
        await page.getByRole("radio", { name: "No", exact: true }).check();
        await screenshot(page, target, `${owner.label}-personal-assistant-no-choice`);
        const no = await observePersonalAssistantSave(page, target.appUrl, () => page.getByRole("button", { name: "Next", exact: true }).click());
        same(no.preferences, { answer: "no", assistant: null, connectIntent: "unanswered", revision: 1 }, "No must save no assistant and cannot force our assistant or a connection request.");
        await wizardStep(page, "review"); await assertStored(admin, fixture, owner, no);
        await page.reload(); await wizardStep(page, "review");
        await assertSavedPersonalAssistant(owner.context, target, owner, no.preferences, phase);
        await wizardCommand(page, target, "review", "assistant", "Back", { action: "navigate", step: "assistant" });
        let value = await chooseWizardAssistant(owner, target, owner.label === "desktop" ? "muse" : "grok", phase, owner.label === "desktop" ? "not_now" : "skipped", screenshot); await assertStored(admin, fixture, owner, value);
        if (owner.label === "desktop") {
          await wizardCommand(page, target, "review", "assistant", "Back", { action: "navigate", step: "assistant" });
          value = await chooseWizardAssistant(owner, target, "muse", phase, "yes"); await assertStored(admin, fixture, owner, value);
          await screenshot(page, target, "desktop-personal-assistant-connect-request-saved");
        }
        await finishAssistantWizard(owner, target, report);
        let panel = await launcher(page); await panel.getByText("Integration unavailable", { exact: true }).waitFor(); await panel.getByText(labels[value.preferences.assistant], { exact: true }).first().waitFor();
        const connectionChoice = panel.locator("[data-personal-assistant-connect-choice]");
        await connectionChoice.getByRole("radio", { name: "Yes", exact: true }).check(); value = await saveUi(page, target, panel);
        assert.equal(value.preferences.connectIntent, "yes"); assert.equal(value.connection.state, "unavailable"); assert.equal(value.connection.canChat, false); await assertStored(admin, fixture, owner, value);
        await page.reload(); panel = await launcher(page); await assertSavedPersonalAssistant(owner.context, target, owner, value.preferences, phase);
        assert.equal(await panel.locator("[data-personal-assistant-connect-intent]").getAttribute("data-personal-assistant-connect-intent"), "yes");
        await panel.evaluate((node) => { node.scrollTop = 0; });
        await assertPersonalAssistantGeometry(page); await screenshot(page, target, `${owner.label}-personal-assistant-launcher`);
        // Wizard Skip deliberately preserves an existing choice. The launcher
        // still supports explicitly saving "Skipped for now" as a preference;
        // retain that separate save/reload proof from the original 14 groups.
        await panel.locator('input[type="radio"][value="skipped"]').check(); value = await saveUi(page, target, panel);
        assert.equal(value.preferences.answer, "skipped"); await assertStored(admin, fixture, owner, value);
        await page.reload(); panel = await launcher(page); await page.waitForFunction(() => document.querySelector("[data-personal-assistant-selected]")?.textContent?.trim() === "Skipped for now");
        await assertSavedPersonalAssistant(owner.context, target, owner, value.preferences, phase);
        value = await saveUi(page, target, panel, true); assert.equal(value.preferences.answer, "unanswered"); await assertStored(admin, fixture, owner, value);
        await panel.getByRole("radio", { name: "No", exact: true }).check(); await panel.getByRole("checkbox", { name: "Prefer the Workstation assistant", exact: true }).check(); value = await saveUi(page, target, panel);
        assert.equal(value.connection.state, "setup_needed"); await panel.getByText("Setup needed", { exact: true }).waitFor(); await assertStored(admin, fixture, owner, value);
        await panel.evaluate((node) => { node.scrollTop = 0; });
        await screenshot(page, target, `${owner.label}-personal-assistant-ours-status`);
        // A DOM-only visible call surface exercises collision handling without
        // invoking any voice state, media permission or backend call.
        await page.evaluate(() => { const overlay = document.createElement("div"); overlay.dataset.personalAssistantCallFixture = "synthetic-presentation-only"; overlay.className = "fixed z-[80]"; overlay.style.cssText = "position:fixed;width:20px;height:20px;bottom:0;right:0;z-index:80"; document.body.append(overlay); });
        try { await page.waitForFunction(() => document.querySelector("[data-personal-assistant-launcher]")?.hidden === true); }
        finally { await page.evaluate(() => document.querySelector("[data-personal-assistant-call-fixture]")?.remove()); }
        await page.locator("[data-personal-assistant-launcher]").waitFor({ state: "visible" }); panel = await launcher(page);
        if (owner.label === "phone") {
          await panel.getByRole("button", { name: "Close personal assistant", exact: true }).click(); await page.goto(`${target.appUrl}/client/mobile`); await launcher(page); await assertPersonalAssistantGeometry(page);
          await assertMobileAssistantTabReset(page); report.phoneTabScrollReset = true;
          await assertPhoneMoneyReadable(page, target, screenshot);
          report.phoneContentClearance = true; report.phoneMoneyUnobscured = true;
        }
      });
      await stage(`${owner.label}: actual compare-and-swap exact replay and stale tab denial`, async () => {
        const current = (await call()).body, settings = [{ answer: "yes", assistant: "muse", connectIntent: "yes" }, { answer: "yes", assistant: "grok", connectIntent: "not_now" }];
        const commands = settings.map((value) => ({ key: randomUUID(), revision: current.preferences.revision, settings: value }));
        const race = await collectFoundationHttpRace(commands.map((command) => () => call(command, { expected: [200, 409], operation: "personal assistant concurrent save" })));
        same(race.map((value) => value.status).sort(), [200, 409], "Exactly one real HTTP save must win the same revision.");
        const index = race.findIndex((value) => value.status === 200), won = race[index].body; assert.equal(won.preferences.revision, current.preferences.revision + 1); await assertStored(admin, fixture, owner, won);
        same((await call(commands[index])).body, won, "The exact latest-key retry must return its original saved snapshot.");
        await call({ ...commands[index], settings: commands[1 - index].settings }, { expected: [409], operation: "changed same key" });
        await call({ ...commands[index], settings: { ...commands[index].settings, connectIntent: won.preferences.connectIntent === "yes" ? "not_now" : "yes" } }, { expected: [409], operation: "changed intent with same key" });
        for (const invalid of [{ answer: "no", assistant: null, connectIntent: "yes" }, { answer: "skipped", assistant: null, connectIntent: "not_now" }, { answer: "yes", assistant: "muse", connectIntent: "connected" }])
          await call({ key: randomUUID(), revision: won.preferences.revision, settings: invalid }, { expected: [400], operation: "invalid intent cannot authorize a connection" });
        await call({ key: randomUUID(), revision: won.preferences.revision, settings: { answer: "skipped", assistant: null } }, { expected: [403], origin: "https://foreign.invalid", operation: "foreign origin" });
        for (const extra of [{ actorId: other.userId }, { clientId: other.clientId }]) await call({ key: randomUUID(), revision: won.preferences.revision, settings: { answer: "skipped", assistant: null }, ...extra }, { expected: [400], operation: "supplied actor or client denied" });
        for (const scope of [{ ...owner, userId: other.userId }, { ...owner, clientId: other.clientId }]) {
          await call(undefined, { scope, expected: [403], operation: "stale displayed scope GET" });
          await call({ key: randomUUID(), revision: won.preferences.revision, settings: { answer: "skipped", assistant: null } }, { scope, expected: [403], operation: "stale displayed scope POST" });
        }
        await assertSavedPersonalAssistant(owner.context, target, owner, won.preferences, phase);
      });
      await stage(`${owner.label}: private table and private schema unavailable to browser JWT`, async () => {
        const url = `${target.supabaseUrl}/rest/v1/owner_personal_assistant_preferences?user_id=eq.${owner.userId}&client_id=eq.${owner.clientId}`;
        for (const method of ["GET", "POST", "PATCH", "DELETE"]) {
          const response = await request(url, { method, headers: { apikey: target.anonKey, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify({ user_id: owner.userId, client_id: owner.clientId, partner_id: fixture.partnerId, settings: { answer: "no", assistant: null }, revision: 1, request_revision: 0, request_key: randomUUID() }) } : method === "PATCH" ? { body: JSON.stringify({ settings: { answer: "no", assistant: null } }) } : {}), redirect: "error", signal: AbortSignal.timeout(10000) });
          assert.equal(response.status, 403, "The browser JWT must have no direct preference table privilege.");
        }
        const denied = await personalAssistantRpc(target, token, "personal_assistant", { p_client: owner.clientId }, [406], request, "owner_onboarding");
        assert.equal(denied.body.code, "PGRST106", "Private helpers must remain outside the exposed Data API schemas.");
      });
      await stage(`${owner.label}: viewer and revoked membership cannot read or save`, async () => {
        const membership = await admin.from("memberships").select("role,status").eq("id", owner.membershipId).eq("user_id", owner.userId).eq("client_id", owner.clientId).eq("partner_id", fixture.partnerId).single(); assert.equal(membership.error, null);
        const restore = { owner, value: membership.data }; roleRestores.push(restore);
        const original = await stored(admin, fixture, owner);
        try {
          for (const changed of [{ role: "client_viewer" }, { role: membership.data.role, status: "disabled" }]) {
            const update = await admin.from("memberships").update(changed).eq("id", owner.membershipId).eq("user_id", owner.userId).eq("client_id", owner.clientId).eq("partner_id", fixture.partnerId); assert.equal(update.error, null);
            await assertPersonalAssistantDenied({ context: owner.context, target, owner, token, phase, request });
          }
        } finally { const restored = await admin.from("memberships").update(restore.value).eq("id", owner.membershipId).eq("user_id", owner.userId).eq("client_id", owner.clientId).eq("partner_id", fixture.partnerId); assert.equal(restored.error, null); }
        same(await stored(admin, fixture, owner), original, "Denied membership or role requests must preserve the saved private row.");
      });
      await stage(`${owner.label}: explicit final choice retained for re-login`, async () => {
        await visitWizardAssistant(owner, target, phase);
        const value = await chooseWizardAssistant(owner, target, owner.label === "desktop" ? "muse" : "grok", phase);
        await finishAssistantWizard(owner, target, report);
        owner.personalAssistantPreferences = value.preferences; await assertStored(admin, fixture, owner, value); report.owners.push({ label: owner.label, preferences: value.preferences });
      });
    }
    await stage("shared business membership keeps each actor's private choice separate", async () => {
      const [first, second] = owners, token = await readSession(second.context, target); await verifySession(target, token, second.userId);
      const entry = { id: randomUUID(), userId: second.userId, clientId: first.clientId }; temporaryMemberships.push(entry);
      const added = await admin.from("memberships").insert({ id: entry.id, user_id: entry.userId, client_id: entry.clientId, partner_id: fixture.partnerId, role: "client_manager", status: "active" }); assert.equal(added.error, null);
      const empty = await personalAssistantRpc(target, token, "get_owner_personal_assistant", { p_client: first.clientId }, [200], request); assert.equal(empty.body.preferences.revision, 0);
      // A clearly synthetic pre-migration shape: this temporary secondary
      // actor row intentionally omits intent. Reads and exact old-key replay
      // must normalize it without inventing consent or rewriting the row.
      const legacyKey = randomUUID(), legacySettings = { answer: "yes", assistant: "chatgpt_dot" };
      const legacyOwner = { ...second, clientId: first.clientId };
      const inserted = await admin.from("owner_personal_assistant_preferences").insert({ user_id: second.userId, client_id: first.clientId, partner_id: fixture.partnerId, settings: legacySettings, revision: 1, request_key: legacyKey, request_revision: 0 }); assert.equal(inserted.error, null, "The labelled legacy compatibility row must use the real private table constraints.");
      const originalLegacy = await stored(admin, fixture, legacyOwner);
      const legacyRead = await personalAssistantRpc(target, token, "get_owner_personal_assistant", { p_client: first.clientId }, [200], request);
      same(legacyRead.body.preferences, { ...legacySettings, connectIntent: "unanswered", revision: 1 }, "Legacy omission must remain unanswered, never consent.");
      const legacyCommand = { p_client: first.clientId, p_key: legacyKey, p_revision: 0, p_settings: legacySettings };
      same((await personalAssistantRpc(target, token, "save_owner_personal_assistant", legacyCommand, [200], request)).body, legacyRead.body, "The exact legacy latest-key replay must preserve its response.");
      await personalAssistantRpc(target, token, "save_owner_personal_assistant", { ...legacyCommand, p_settings: { ...legacySettings, connectIntent: "unanswered" } }, [409], request);
      same(await stored(admin, fixture, legacyOwner), originalLegacy, "Legacy reads/replay and changed-envelope denial cannot rewrite the private row.");
      report.legacyPreferenceCompatibility = true;
      const saved = await personalAssistantRpc(target, token, "save_owner_personal_assistant", { p_client: first.clientId, p_key: randomUUID(), p_revision: 1, p_settings: { answer: "yes", assistant: "chatgpt_dot", connectIntent: "yes" } }, [200], request); assert.equal(saved.body.preferences.revision, 2);
      await assertStored(admin, fixture, { ...second, clientId: first.clientId }, { preferences: saved.body.preferences });
      await assertSavedPersonalAssistant(first.context, target, first, first.personalAssistantPreferences, phase);
      // Remove the extra membership before using the second owner's normal
      // primary-business API context again. No primary context is switched.
      const removed = await admin.from("memberships").delete().eq("id", entry.id).eq("user_id", entry.userId).eq("client_id", entry.clientId).eq("partner_id", fixture.partnerId); assert.equal(removed.error, null);
      await personalAssistantRpc(target, token, "get_owner_personal_assistant", { p_client: first.clientId }, [403], request);
      await assertSavedPersonalAssistant(second.context, target, second, second.personalAssistantPreferences, phase);
    });
    await stage("preferences leave authority connections queues and model accounting unchanged", async () => { same(await effectState(admin, fixture, owners), before, "Assistant preference and connection-intent decisions must not change authority, connections, work, jobs, model/voice usage or budgets."); report.connectIntentDoesNotGrantAccess = true; });
    report.status = "passed";
  } catch (error) { failure = error; report.status = "failed"; }
  finally {
    report.fixtureCleanup = "running"; await publish().catch(() => {});
    try {
      for (const restore of roleRestores) { const result = await admin.from("memberships").update(restore.value).eq("id", restore.owner.membershipId).eq("user_id", restore.owner.userId).eq("client_id", restore.owner.clientId).eq("partner_id", fixture.partnerId); assert.equal(result.error, null, "Temporary role fixtures must restore the exact original scoped membership."); }
      for (const entry of temporaryMemberships) {
        const removed = await admin.from("memberships").delete().eq("id", entry.id).eq("user_id", entry.userId).eq("client_id", entry.clientId).eq("partner_id", fixture.partnerId); assert.equal(removed.error, null);
        const cleared = await admin.from("owner_personal_assistant_preferences").delete().eq("user_id", entry.userId).eq("client_id", entry.clientId).eq("partner_id", fixture.partnerId); assert.equal(cleared.error, null);
        for (const [table, column, id] of [["memberships", "id", entry.id], ["owner_personal_assistant_preferences", "user_id", entry.userId]]) { const remaining = await admin.from(table).select(column, { count: "exact", head: true }).eq(column, id).eq("client_id", entry.clientId).eq("partner_id", fixture.partnerId); assert.ok(!remaining.error && remaining.count === 0, "Exact temporary actor fixtures must be removed."); }
      }
      report.fixtureCleanup = "complete";
    } catch (error) { report.fixtureCleanup = "failed"; report.status = "failed"; failure ||= error; }
    try { await publish(); } catch (error) { failure ||= error; report.status = "failed"; }
  }
  if (failure) throw failure;
  return report;
}
