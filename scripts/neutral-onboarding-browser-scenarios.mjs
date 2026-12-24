// Additional disposable-CI owners only. Identity, provisioning and saved setup
// use the real UI/GoTrue path. No auth injection or provider transport fixture.
import assert from "node:assert/strict";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { assertHostedCi } from "./ci-bootstrap-customer-journey-db.mjs";
import { readCreatedOwner } from "./owner-browser-fixtures.mjs";
import { onboardingApi, observeOnboardingPost } from "./owner-onboarding-browser-scenarios.mjs";
import { withOwnerBrowserDeadline } from "./owner-workspace-browser-scenarios.mjs";
import { assertPublicReviewRect } from "./public-review-browser-scenarios.mjs";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const object = value => !!value && typeof value === "object" && !Array.isArray(value);
function loopback(value, port) {
  let url; try { url = new URL(value); } catch { throw new Error("Neutral onboarding requires the explicit disposable loopback origins."); }
  assert.ok(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash && (!port || url.port === port), "Neutral onboarding requires the explicit disposable loopback origins.");
  return url.origin;
}
export function assertNeutralOnboardingTarget(target, fixture, env = process.env) {
  assertHostedCi(env);
  assert.equal(env.OWNER_BROWSER_CONFIRMATION, "owner-browser-disposable", "Neutral onboarding requires explicit disposable-owner confirmation.");
  assert.ok(env.NORTHSTAR_DEV_AUTO_LOGIN !== "true" && env.NEXT_PUBLIC_DEV_AUTO_LOGIN !== "true", "Neutral onboarding forbids development authentication bypasses.");
  assert.ok(object(target) && object(fixture), "Use the current disposable target and fixture.");
  assert.equal(loopback(target.appUrl, "3000"), loopback(env.OWNER_BROWSER_APP_URL || "http://127.0.0.1:3000", "3000"));
  assert.equal(loopback(target.supabaseUrl), loopback(env.NEXT_PUBLIC_SUPABASE_URL));
  loopback(target.inbucketUrl);
  assert.ok(typeof env.RUNNER_TEMP === "string" && isAbsolute(env.RUNNER_TEMP) && typeof target.artifacts === "string" && isAbsolute(target.artifacts) && resolve(target.artifacts).startsWith(resolve(env.RUNNER_TEMP) + sep), "Neutral evidence must stay under the disposable runner directory.");
  assert.ok(/^owner-browser-[a-f0-9]{12}$/.test(fixture.prefix) && uuid.test(fixture.partnerId) && uuid.test(fixture.packageId), "Only this run's synthetic owner fixture is allowed.");
}
export function neutralOwnerIdentity(fixture, view) {
  assert.ok(object(fixture) && /^owner-browser-[a-f0-9]{12}$/.test(fixture.prefix) && ["desktop", "phone"].includes(view), "Use an exact disposable neutral owner identity.");
  return { label: `neutral-${view}`, email: `${fixture.prefix}-neutral-${view}@example.test`, name: `${fixture.prefix} neutral ${view}`, marker: `${fixture.prefix}-neutral-${view}-source` };
}
export function classifyNeutralOnboardingRequest(target, value, method, mode) {
  let url; try { url = new URL(value); } catch { return "invalid"; }
  if (url.username || url.password || /%(?:2f|5c|25)/i.test(url.pathname) || !["public", "email", "verification", "private"].includes(mode)) return "invalid";
  if (url.origin !== target.appUrl && url.origin !== target.supabaseUrl) return "external";
  if (/^\/auth\/google(?:\/|$)/.test(url.pathname)) return "google";
  if (url.origin === target.supabaseUrl) return ["verification", "private"].includes(mode) &&
    (/^\/auth\/v1\/(?:verify|user|\.well-known\/jwks\.json)$/.test(url.pathname) && method === "GET" || url.pathname === "/auth/v1/token" && method === "POST") ? "verified_auth" : "forbidden";
  if (url.pathname === "/auth/setup/email" && method === "POST") return mode === "email" ? "email" : "forbidden";
  if (["public", "email"].includes(mode)) return /^(GET|HEAD)$/.test(method) && !/^\/(?:api|auth|client|partner|control)(?:\/|$)/.test(url.pathname) ? "public_read" : "forbidden";
  if (/^(GET|HEAD)$/.test(method)) return "workspace_read";
  return mode === "private" && method === "POST" && ["/start", "/api/business/onboarding", "/api/business/context", "/api/business/workspace-preferences"].includes(url.pathname) ? "workspace_write" : "forbidden";
}
export function assertNeutralEmailReceipt(status, body) {
  assert.equal(status, 200, "The explicit neutral email request must actually return HTTP200.");
  assert.ok(object(body) && Object.keys(body).length === 1 && body.status === "email_sent", "The neutral email endpoint must return its complete generic receipt.");
}
export async function observeNeutralEmailStart(page, target, expected, action) {
  const requests = new WeakSet();
  const record = request => {
    try {
      const body = request.postDataJSON();
      if (request.url() === `${target.appUrl}/auth/setup/email` && request.method() === "POST" && object(body) && Object.keys(body).length === 3 && ["email", "draftId", "requestKey"].every(key => body[key] === expected[key])) requests.add(request);
    } catch { /* No unrelated or partial request can establish this receipt. */ }
  };
  page.on("request", record);
  try {
    const waiting = page.waitForResponse(response => requests.has(response.request()), { timeout: 20000 }); void waiting.catch(() => {});
    await action();
    const response = await waiting;
    const status = response.status();
    assert.equal(status, 200, "The explicit neutral email request must actually return HTTP200.");
    let body;
    try { body = await withOwnerBrowserDeadline("neutral email complete JSON", () => response.json(), 5000); }
    catch { throw new Error("The neutral email receipt JSON could not be confirmed."); }
    assertNeutralEmailReceipt(status, body);
  } finally { page.off("request", record); }
}
async function nativeGeometry(page, control) {
  await control.scrollIntoViewIfNeeded();
  const rect = await control.boundingBox();
  const clear = await control.evaluate(node => { const box = node.getBoundingClientRect(), hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2); return !!hit && (node === hit || node.contains(hit)); });
  assertPublicReviewRect(rect, page.viewportSize(), clear);
}
async function guestStep(page, step) {
  const panel = page.locator(`[data-guest-owner-form][data-guest-step="${step}"]`);
  await panel.locator('[data-question-screen][aria-busy="false"]').waitFor({ state: "visible" });
  assert.equal(await page.locator("nav,aside,[data-personal-assistant-launcher],[data-live-call-overlay]").count(), 0, "The public questions must remain free of private workspace chrome.");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 2), false, "Neutral questions must fit the phone and desktop width.");
  return panel;
}
async function draftIdentity(page) {
  const value = await page.evaluate(() => { const raw = sessionStorage.getItem("workstation:guest-owner:v1"); if (!raw || raw.length > 16384) return null; try { const draft = JSON.parse(raw); return { draftId: draft.draftId, requestKey: draft.requestKey }; } catch { return null; } });
  assert.ok(object(value) && uuid.test(value.draftId) && uuid.test(value.requestKey), "The actual local draft must retain its original bounded identifiers.");
  return value;
}
async function privateStep(page, step) {
  const panel = page.locator(`[data-business-onboarding][data-onboarding-step="${step}"]`);
  await panel.locator('[data-question-screen][aria-busy="false"]').waitFor({ state: "visible" });
  return panel;
}
async function count(admin, table, predicates) {
  let query = admin.from(table).select("id", { count: "exact", head: true });
  for (const [key, value] of Object.entries(predicates)) query = query.eq(key, value);
  const result = await query;
  assert.ok(!result.error && Number.isSafeInteger(result.count), "The scoped disposable row count must be available.");
  return result.count;
}
async function noEffects(admin, fixture, owner) {
  for (const table of ["integration_connections", "approval_items", "action_jobs", "agent_work_items", "integration_sync_jobs", "ai_call_usage", "usage_events"]) {
    assert.equal(await count(admin, table, { partner_id: fixture.partnerId, client_id: owner.clientId }), 0, "Neutral setup must not create provider accounts, approvals, execution work or recorded model usage.");
  }
}

export async function runNeutralOnboardingBrowserScenarios({ browser, admin, fixture, target, mailboxMessages, mailboxLink, readSession, verifySession, screenshot, registerOwner, phase = async () => {}, onProgress = async () => {}, env = process.env }) {
  assertNeutralOnboardingTarget(target, fixture, env);
  const report = { version: 1, status: "in_progress", activeStep: null, checks: [], screenshots: [], views: {}, cleanup: "not_started", registeredOwners: 0,
    googleAuthorizationProved: false, liveProviderAuthorizationProved: false, providerWrites: false, modelCalls: false,
    limits: ["Additional synthetic owners use real email PKCE, current-session proof and actual workspace provisioning on the existing isolated CI backend; no Google consent is claimed.", "App selections are tab-local intent, never provider connection/permission evidence. Microsoft remains genuinely unavailable in this configured test environment.", "Network counters observe browser requests; scoped database counts check recorded effects. They are not a server-wide egress trace.", "This module closes its own contexts. The runner finally removes all registered synthetic identities, businesses and their mailboxes."] };
  const contexts = [], owners = []; let failure;
  const publish = async () => {
    const path = join(target.artifacts, "neutral-onboarding-report.json");
    await withOwnerBrowserDeadline("neutral evidence checkpoint", async () => { await writeFile(`${path}.tmp`, JSON.stringify(report, null, 2)); await rename(`${path}.tmp`, path); await onProgress(structuredClone(report)); }, 5000);
  };
  const stage = async (key, action) => {
    report.activeStep = key; await phase(`neutral onboarding: ${key}`); await publish();
    try { await withOwnerBrowserDeadline(`neutral ${key}`, action, 120000); report.checks.push({ key, status: "passed" }); report.activeStep = null; await publish(); }
    catch (error) { report.status = "failed"; report.checks.push({ key, status: "failed" }); await publish().catch(() => {}); throw error; }
  };
  const capture = async (page, name) => { await screenshot(page, target, name); report.screenshots.push(`${name}.png`); };
  await mkdir(target.artifacts, { recursive: true });
  try {
    const catalog = await admin.from("partners").select("id,slug,is_test_account,status").eq("id", fixture.partnerId).single();
    assert.ok(!catalog.error && catalog.data.slug === fixture.prefix && catalog.data.is_test_account === true && catalog.data.status === "active", "Neutral owners require this exact synthetic operator, never a new real operator.");
    for (const view of ["desktop", "phone"]) {
      const owner = neutralOwnerIdentity(fixture, view); registerOwner(owner); owners.push(owner); report.registeredOwners++;
    }
    for (const [index, owner] of owners.entries()) {
      const view = index === 0 ? "desktop" : "phone", viewport = view === "desktop" ? { width: 1280, height: 900 } : { width: 390, height: 844 };
      const context = await withOwnerBrowserDeadline("neutral fresh context", () => browser.newContext({ viewport, isMobile: view === "phone", hasTouch: view === "phone", locale: "en-US", timezoneId: "America/Chicago", serviceWorkers: "block" }), 15000);
      contexts.push(context); Object.assign(owner, { context }); context.setDefaultTimeout(20000); context.setDefaultNavigationTimeout(30000);
      const network = { public_read: 0, email: 0, verified_auth: 0, workspace_read: 0, workspace_write: 0, google: 0, external: 0, forbidden: 0, invalid: 0, pageErrors: 0 };
      let mode = "public"; const observed = new WeakMap();
      const classify = request => { if (!observed.has(request)) { const kind = classifyNeutralOnboardingRequest(target, request.url(), request.method(), mode); observed.set(request, kind); network[kind]++; } return observed.get(request); };
      context.on("request", classify);
      await context.route("**/*", async route => { const kind = classify(route.request()); if (["external", "forbidden", "invalid", "google"].includes(kind)) await route.abort(); else await route.continue(); });
      assert.equal((await context.cookies()).length, 0, "Each neutral owner starts in a genuinely empty browser context.");
      let page = await context.newPage(); Object.assign(owner, { page }); page.on("pageerror", () => { network.pageErrors++; });
      const safe = () => { for (const key of ["google", "external", "forbidden", "invalid", "pageErrors"]) assert.equal(network[key], 0, "Neutral setup must not contact Google, provider/model endpoints or an unexpected browser target."); };
      report.views[view] = { viewport, network, selectedProvider: view === "desktop" ? "microsoft_365" : null, localBeforeIdentity: false, freshEmailSession: false, preCreateBusinessRows: null, preCreateReceiptRows: null, createdOnce: false, finished: false, sourceConnections: 0 };
      const state = report.views[view], description = "Synthetic neutral email setup: project planning and customer coordination.";
      let identity;
      await stage(`${view}: local basics and timezone survive Back and refresh`, async () => {
        await page.goto(`${target.appUrl}/start`); let panel = await guestStep(page, 0);
        await panel.getByRole("textbox", { name: "Business name", exact: true }).fill(owner.name); await panel.getByRole("button", { name: "Next", exact: true }).click();
        panel = await guestStep(page, 1); await panel.getByRole("textbox", { name: "Business description", exact: true }).fill(description); await panel.getByRole("button", { name: "Next", exact: true }).click();
        panel = await guestStep(page, 2); const timezone = panel.getByRole("combobox", { name: "Timezone", exact: true });
        assert.equal(await timezone.evaluate(node => node.tagName), "SELECT"); assert.equal(await timezone.inputValue(), "America/Chicago"); await timezone.selectOption("America/Los_Angeles"); identity = await draftIdentity(page);
        await panel.getByRole("button", { name: "Back", exact: true }).click(); await page.getByRole("button", { name: "Next", exact: true }).click(); await page.reload(); panel = await guestStep(page, 2);
        assert.equal(await panel.getByRole("combobox", { name: "Timezone", exact: true }).inputValue(), "America/Los_Angeles"); assert.deepEqual(await draftIdentity(page), identity);
        await panel.getByRole("combobox", { name: "Timezone", exact: true }).selectOption("America/Chicago"); await panel.getByRole("button", { name: "Next", exact: true }).click(); safe();
      });
      await stage(`${view}: choose supported apps or skip before any identity request`, async () => {
        const panel = await guestStep(page, 3); await panel.getByRole("heading", { name: "Which apps does your business use?", exact: true }).waitFor();
        assert.equal(await page.locator('input[type="email"]').count(), 0);
        if (view === "desktop") {
          const choice = panel.locator("label").filter({ hasText: "Outlook & Microsoft Calendar" });
          await choice.getByRole("checkbox", { name: /Outlook & Microsoft Calendar/ }).check();
          await choice.getByText("Connection setup needed", { exact: true }).waitFor();
        }
        await capture(page, `neutral-${view}-apps-before-auth`);
        const next = panel.getByRole("button", { name: view === "desktop" ? "Continue setup" : "Skip for now", exact: true }); await nativeGeometry(page, next); await next.click();
        await guestStep(page, 4); safe(); assert.equal(network.email, 0); assert.equal(network.verified_auth, 0); assert.equal(network.workspace_write, 0); state.localBeforeIdentity = true;
      });
      await stage(`${view}: explicit email sends one real PKCE verification link`, async () => {
        const panel = await guestStep(page, 4); await panel.getByRole("heading", { name: "Where should we save your workspace?", exact: true }).waitFor();
        const priorIds = (await mailboxMessages(target, owner.email)).map(value => value.id);
        await panel.getByRole("textbox", { name: "Email address", exact: true }).fill(owner.email); mode = "email";
        const button = panel.getByRole("button", { name: "Email me a verification link", exact: true }); await nativeGeometry(page, button);
        await observeNeutralEmailStart(page, target, { ...identity, email: owner.email }, () => button.click());
        await panel.getByText("Check your email and open the verification link in this browser to continue setup.", { exact: true }).waitFor();
        assert.equal(await button.isDisabled(), true); assert.equal(network.email, 1); safe(); await capture(page, `neutral-${view}-email-pending`);
        mode = "verification"; const link = await mailboxLink(target, owner.email, priorIds, "/client/onboarding");
        if (view === "desktop") await page.evaluate(() => sessionStorage.clear());
        page = await context.newPage(); Object.assign(owner, { page }); page.on("pageerror", () => { network.pageErrors++; });
        await page.goto(`${target.appUrl}/start`);
        assert.equal(await page.evaluate(() => sessionStorage.getItem("workstation:guest-owner:v1")), null, "Email must resume safely in a new tab without an opener-cloned draft.");
        await page.goto(link);
      });
      await stage(`${view}: fresh real email identity returns the original read-only confirmation`, async () => {
        const panel = page.locator('[data-workspace-handoff="create"]'); await panel.getByRole("heading", { name: "Create your workspace?", exact: true }).waitFor();
        assert.equal(await panel.locator('input[name="identityProvider"]').inputValue(), "email");
        assert.equal(await panel.getByRole("textbox").count(), 0, "Sign-in must not ask for the same business answers again.");
        await panel.getByText(owner.name, { exact: true }).waitFor(); await panel.getByText(description, { exact: true }).waitFor(); await panel.getByText("America/Chicago", { exact: true }).waitFor();
        await phase(`${owner.label}: read the normal email session and verify current actor`);
        const token = await readSession(context, target), verified = await verifySession(target, token);
        assert.ok(uuid.test(verified.userId) && uuid.test(verified.sessionId)); owner.userId = verified.userId;
        const users = await admin.auth.admin.listUsers({ page: 1, perPage: 100 }); assert.ok(!users.error && users.data.users.filter(value => value.email === owner.email && value.id === owner.userId).length === 1);
        state.freshEmailSession = true; state.preCreateBusinessRows = await count(admin, "client_businesses", { partner_id: fixture.partnerId, name: owner.name });
        state.preCreateReceiptRows = await count(admin, "first_owner_workspaces", { user_id: owner.userId }); assert.equal(state.preCreateBusinessRows, 0); assert.equal(state.preCreateReceiptRows, 0);
        safe(); await capture(page, `neutral-${view}-email-confirmation`); mode = "private";
      });
      await stage(`${view}: explicit creation saves once and resumes the selected app intent`, async () => {
        const button = page.locator('[data-workspace-handoff="create"]').getByRole("button", { name: "Create workspace", exact: true }); await nativeGeometry(page, button); await button.click();
        await page.waitForURL(url => url.origin === target.appUrl && url.pathname === "/client/onboarding"); const panel = await privateStep(page, "connections");
        const created = await readCreatedOwner(admin, fixture, owner); assert.equal(created.userId, owner.userId); Object.assign(owner, created);
        assert.equal(await count(admin, "client_businesses", { partner_id: fixture.partnerId, name: owner.name }), 1); assert.equal(await count(admin, "first_owner_workspaces", { user_id: owner.userId }), 1);
        const receipt = await admin.from("first_owner_workspaces").select("business").eq("user_id", owner.userId).eq("partner_id", fixture.partnerId).eq("client_id", owner.clientId).single();
        assert.ok(!receipt.error && receipt.data?.business?.name === owner.name && receipt.data.business.description === description && receipt.data.business.timezone === "America/Chicago", "The actual creation receipt must preserve the exact reviewed business answers and timezone.");
        const saved = await onboardingApi(context, target, `${owner.userId}:${owner.clientId}`); assert.equal(saved.body.answers.description, description); assert.equal(saved.body.progress.step, "connections");
        const intent = panel.locator("[data-onboarding-app-intent]");
        if (view === "desktop") assert.equal(await intent.getAttribute("data-onboarding-app-intent"), "microsoft_365"); else assert.equal(await intent.count(), 0);
        await noEffects(admin, fixture, owner); safe(); state.createdOnce = true; await capture(page, `neutral-${view}-private-connections`);
      });
      await stage(`${view}: finish optional setup without connecting apps or enabling agents`, async () => {
        const scope = `${owner.userId}:${owner.clientId}`;
        const advance = async (from, to, label, command) => { const panel = await privateStep(page, from); const button = panel.getByRole("button", { name: label, exact: true }); await nativeGeometry(page, button); await observeOnboardingPost(page, target.appUrl, command, () => button.click()); await privateStep(page, to); await onboardingApi(context, target, scope); };
        await advance("connections", "assistant", "Skip for now", { action: "skip", step: "connections" });
        await advance("assistant", "review", "Skip for now", { action: "skip", step: "assistant" });
        await page.getByRole("checkbox", { name: "I confirm these known facts.", exact: true }).check();
        await advance("review", "permissions", "Confirm known facts", { action: "navigate", step: "permissions" });
        await page.getByRole("radio", { name: "Keep current permissions", exact: true }).check();
        await advance("permissions", "done", "Finish setup", { action: "navigate", step: "done" });
        await page.getByText("Your answers are saved. Your current permissions are unchanged.", { exact: true }).waitFor(); await capture(page, `neutral-${view}-finished`);
        await page.getByRole("button", { name: "Open workspace", exact: true }).click(); await page.waitForURL(url => url.origin === target.appUrl && url.pathname === "/client");
        const persisted = await readCreatedOwner(admin, fixture, owner); assert.equal(persisted.clientId, owner.clientId); assert.equal(persisted.receiptId, owner.receiptId); await noEffects(admin, fixture, owner); safe(); state.finished = true;
      });
    }
    await stage("both genuine owners reject the other scope without exposing saved facts", async () => {
      for (const owner of owners) {
        const other = owners.find(value => value !== owner);
        const denied = await onboardingApi(owner.context, target, `${other.userId}:${other.clientId}`, undefined, { expected: [403], operation: "neutral other-owner scope denial", phase });
        assert.ok(object(denied.body) && typeof denied.body.error === "string" && !Object.hasOwn(denied.body, "answers"));
        await noEffects(admin, fixture, owner);
      }
    });
    report.status = "passed";
  } catch (error) { failure = error; report.status = "failed"; }
  finally {
    report.cleanup = "running"; await publish().catch(error => { failure ??= error; report.status = "failed"; });
    for (const context of contexts.reverse()) {
      try { await withOwnerBrowserDeadline("neutral context cleanup", () => context.close(), 10000); }
      catch (error) { failure ??= error; report.status = "failed"; report.cleanup = "failed"; }
    }
    if (report.cleanup !== "failed") report.cleanup = "complete";
    await publish().catch(error => { failure ??= error; report.status = "failed"; });
  }
  if (failure) throw failure;
  return report;
}
