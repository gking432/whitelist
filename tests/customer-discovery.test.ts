import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { discoveryInput, discoverCustomers, discoverySnapshot, runCustomerDiscovery } from "../lib/connections/customer-discovery.ts";
import { executeConnectorSyncJob } from "../lib/integrations/connectors/sync-executor.ts";
import { googleWorkspaceAdapter } from "../lib/integrations/providers/google-workspace.ts";
import type { CanonicalRecord, ConnectorAdapter } from "../lib/integrations/connectors/types.ts";

const actor = randomUUID(), account = randomUUID(), customer = randomUUID();
const owner = "owner@sample.com", guest = "guest@sample.com", now = Date.now();
const at = (offset = 0) => new Date(now + offset).toISOString();
function message(sent = false, email = guest, extra: Record<string, unknown> = {}) {
  return { id: randomUUID(), account, kind: "message", external: sent ? "ba23" : "ab12", thread: "abcd",
    at: at(sent ? -10000 : -20000), facts: {
      from: sent ? owner : "Morgan Lee <" + email + ">", to: sent ? email : owner, sender: sent ? owner : email,
      inbound: !sent, labels: [sent ? "SENT" : "INBOX"], title: "Design consultation", ...extra,
    } };
}
function event(facts: Record<string, unknown> = {}) {
  return { id: randomUUID(), account, kind: "appointment", external: "event1", at: at(-5000), thread: null, facts: {
    start: at(10000), title: "Site visit", attendees: [{ self: true, email: owner }, { email: guest, response: "accepted" }],
    link: "https://calendar.google.com/calendar/event?eid=" + Buffer.from("event1 " + owner).toString("base64url"), ...facts,
  } };
}
const contact = { id: customer, name: "Existing contact", email: guest, at: at(-30000), unverified: false };
const base = (data: object = {}) => discoverySnapshot.parse({
  accounts: [{ id: account, identity: "account1", email: owner, streams: ["message", "appointment"] }],
  crm: null, ready: true, version: "a".repeat(64), contacts: [], links: [], suppressed: [], activity: [], self: [owner],
  events: [message(true), message()], ...data,
});
const preview = (data: object = {}) => discoverCustomers(base(data), account, actor, now).result;

test("only two-way thread evidence or an accepted one-to-one meeting can introduce a new address", () => {
  const result = preview({ events: [event(), message(true), message()] });
  assert.equal(result.suggestions.length, 1);
  const item = result.suggestions[0];
  assert.equal(item.name, "Morgan Lee"); assert.equal(item.email, guest); assert.equal(item.existing, false);
  assert.deepEqual(item.timeline.map(m => m.at), [at(-20000), at(-10000), at(10000)]);
  assert.equal(item.timeline[0].title, "Design consultation"); assert.equal(item.timeline[2].title, "Site visit");
  assert.ok(item.timeline[0].url?.startsWith("https://mail.google.com/mail/?authuser=owner%40sample.com#all/"));
  assert.ok(item.timeline[2].url?.startsWith("https://calendar.google.com/calendar/event?eid="));
  assert.match(preview({ events: [event()] }).suggestions[0].reason, /accepted/);
  for (const events of [[message()], [message(), message()], [message(), { ...message(true), thread: "ac" }],
    [message(), { ...message(true), account: randomUUID() }], [message(), message(true, "other@sample.com")],
    [event({ attendees: [] })], [event({ attendees: [{ email: guest, response: "declined" }] })],
    [event({ attendees: [{ email: guest, response: "accepted" }, { email: "second@sample.com", response: "accepted" }] })],
    [event({ attendees: [{ email: guest, response: "accepted", resource: true }] })]]) {
    assert.equal(preview({ events }).suggestions.length, 0);
  }
});

test("self, aliases, lists, shared recipients, ambiguous addresses and stale data stay out", () => {
  for (const email of [owner, "owner+office@sample.com", "no-reply@sample.com", "notifications@sample.com", "postmaster@sample.com", "my@googlegroups.com"]) {
    assert.deepEqual(preview({ events: [message(true, email), message(false, email)] }).suggestions, []);
  }
  for (const extra of [{ to: owner + ", second@sample.com" }, { replyTo: "other@sample.com" }, { sender: "other@sample.com" },
    ...["SPAM", "DRAFT", "TRASH", "CATEGORY_PROMOTIONS", "CATEGORY_UPDATES"].map(label => ({ labels: ["INBOX", label] }))]) {
    assert.deepEqual(preview({ events: [message(true), message(false, guest, extra)] }).suggestions, []);
  }
  for (const data of [{ accounts: [] }, { ready: false }, { self: [guest] }, { suppressed: [guest] },
    { accounts: [{ ...base().accounts[0], streams: [] }] }, { accounts: [...base().accounts, { ...base().accounts[0], id: randomUUID() }] },
    { events: [message(true), { ...message(), at: at(-32 * 86400000) }] },
    { contacts: [contact, { ...contact, id: randomUUID() }] }, { contacts: [{ ...contact, unverified: true }] }]) {
    assert.deepEqual(preview(data).suggestions, []);
  }
});

test("selected HubSpot is authoritative, one exact connection may link without overwriting, missing and duplicate records block creation", () => {
  const crm = randomUUID();
  const one = preview({ crm, contacts: [contact], events: [message()] });
  assert.equal(one.destination, "HubSpot"); assert.equal(one.suggestions[0].existing, true);
  assert.equal(one.suggestions[0].name, contact.name); assert.equal(one.profiles[0].timeline.length, 1);
  assert.equal(preview({ crm }).suggestions.length, 0);
  assert.equal(preview({ crm, contacts: [contact, { ...contact, id: randomUUID() }] }).suggestions.length, 0);
  assert.equal(preview({ crm, contacts: [contact], ready: false }).profiles.length, 0);
});

test("no raw body, unsafe link, credentials, ambiguous sender display name or hidden identifiers enter a review", () => {
  const result = preview({ events: [message(), message(true), message(false, guest, { from: "Someone Else <" + guest + ">", body: "secret message", title: "password reset 123456" }),
    event({ link: "https://calendar.google.com.evil.example/?eid=bad", title: "https://bad.example/link" })] });
  assert.equal(result.suggestions[0].name, guest);
  assert.doesNotMatch(JSON.stringify(result), /secret message|123456|bad.example|evil.example|account1|Someone Else/);
  assert.equal(result.suggestions[0].timeline.at(-1)?.url, undefined);
});

test("review recomputes its target on the server, refuses stale or forged requests and replays the same receipt only", async () => {
  const snapshot = base(), { result } = discoverCustomers(snapshot, account, actor);
  const input = { action: "approve" as const, review: result.suggestions[0].review, account, key: randomUUID() };
  for (const extra of [{ email: guest }, { actor }, { scope: randomUUID() }, { ids: [] }, { approved: true }, { contact: customer }])
    assert.equal(discoveryInput.safeParse({ ...input, ...extra }).success, false);
  let writes = 0;
  const output = await runCustomerDiscovery(input, actor, async (selected, save) => {
    assert.equal(selected, account); if (!save) return snapshot;
    writes++;
    assert.equal(save.contact, null); assert.equal(save.email, guest);
    assert.deepEqual(save.ids, snapshot.events.map(item => item.id).sort());
    return { key: input.key, review: input.review, replayed: false };
  });
  assert.deepEqual(output, { saved: input.review, replayed: false });
  for (const change of [{ version: "b".repeat(64) }, { suppressed: [guest] }, { events: [] }, { accounts: [] }]) {
    assert.deepEqual(await runCustomerDiscovery(input, actor, async (_, save) => { assert.equal(save, null); return { ...snapshot, ...change }; }), { conflict: true });
  }
  const link = { account, email: guest, contact: customer, key: input.key, review: input.review, actor, at: at(), ids: snapshot.events.map(item => item.id) };
  const rpc = async () => base({ links: [link], contacts: [contact] });
  assert.deepEqual(await runCustomerDiscovery(input, actor, rpc), { saved: input.review, replayed: true });
  assert.deepEqual(await runCustomerDiscovery(input, randomUUID(), rpc), { conflict: true });
  assert.equal(writes, 1);
});

test("confirmed profile shows later matching mail without another write, excludes other accounts and loses retired sources", async () => {
  const prior = message(), link = { account, email: guest, contact: customer, key: randomUUID(), review: "d".repeat(64), actor, at: at(), ids: [prior.id] };
  const later = { ...message(false, guest, { title: "Next appointment" }), id: randomUUID(), external: "aa88", at: at(-100) };
  const data = { contacts: [contact], links: [link], events: [prior, later, { ...message(), account: randomUUID() }], activity: [{ contact: customer, at: at(-35000), kind: "note" }] };
  const output = await runCustomerDiscovery({ action: "profiles" }, actor, async (selected, save) => {
    assert.equal(selected, null); assert.equal(save, null); return base(data);
  });
  assert.ok("result" in output && output.result);
  assert.equal(output.result.profiles[0].timeline.length, 5);
  assert.ok(output.result.profiles[0].timeline.some(item => item.title === "Next appointment"));
  assert.equal(preview(data).suggestions.length, 0);
  assert.equal(preview({ ...data, accounts: [] }).profiles[0].timeline.length, 3);
  assert.equal(preview({ ...data, suppressed: [guest] }).profiles.length, 0);
});

test("real initial Google adapter and executor persist read-only metadata and explicit attendees with terminal cursors", async () => {
  const original = globalThis.fetch, records: CanonicalRecord[] = [], cursors: unknown[] = [];
  let mints = 0;
  globalThis.fetch = async (input, options) => {
    const url = new URL(String(input));
    if (url.hostname === "oauth2.googleapis.com") { mints++; return Response.json({ access_token: "fixture" }); }
    assert.equal(options?.method ?? "GET", "GET");
    if (url.pathname.endsWith("/profile")) return Response.json({ historyId: "30" });
    if (url.pathname.endsWith("/messages")) {
      assert.match(url.searchParams.get("q")!, /newer_than:30d/);
      return Response.json({ messages: [{ id: "a1" }, { id: "a2" }, { id: "a3" }] });
    }
    if (url.pathname.includes("/messages/")) {
      assert.equal(url.searchParams.get("format"), "metadata");
      const id = url.pathname.split("/").at(-1), sent = id === "a2";
      return Response.json({ id, threadId: "abcd", internalDate: String(now - 5000), labelIds: [sent ? "SENT" : "INBOX"],
        payload: { headers: [{ name: "From", value: sent ? owner : guest }, { name: "To", value: sent ? guest : owner },
          ...(id === "a3" ? [{ name: "List-Unsubscribe", value: "present" }] : [])] } });
    }
    assert.ok(url.pathname.endsWith("/primary/events"));
    return Response.json({ items: [{ id: "event1", organizer: { self: true }, status: "confirmed", updated: at(-100),
      start: { dateTime: at() }, attendees: [{ email: guest, responseStatus: "accepted" }] }], nextSyncToken: "calendar-cursor" });
  };
  try {
    for (const objectType of ["message", "appointment"] as const) {
      const outcome = await executeConnectorSyncJob({ adapter: googleWorkspaceAdapter as ConnectorAdapter,
        context: { connectionId: account, partnerId: randomUUID(), clientId: randomUUID(), config: { workspace_view_only: true },
          credentials: { accessMode: "read_only", refreshToken: "fixture", clientId: "fixture", clientSecret: "fixture" } },
        job: { id: randomUUID(), direction: "pull", operation: "sync", objectType, attempts: 0, maxAttempts: 2, payload: {} },
        repository: { async saveCanonicalRecord(record) { records.push(record); }, async saveObjectLink() { assert.fail(); }, async saveCursor(cursor) { cursors.push(cursor); } } });
      assert.ok(outcome.ok, JSON.stringify(outcome));
    }
    assert.equal(mints, 4); assert.equal(records.length, 4);
    assert.equal(records[0].data.inbound, true); assert.equal(records[1].data.inbound, false); assert.equal(records[2].data.automated, true);
    assert.deepEqual(records[3].source.attendees, [{ email: guest, responseStatus: "accepted" }]);
    assert.deepEqual(cursors[0], { historyId: "30" }); assert.equal((cursors[1] as { syncToken: string }).syncToken, "calendar-cursor");
  } finally { globalThis.fetch = original; }
});

test("onboarding shows a real optional account choice and inert timeline text, with confirmation deferred", () => {
  const html = execFileSync(process.execPath, ["--import", "tsx", "--eval", `
    const React=require("react"),{renderToStaticMarkup:render}=require("react-dom/server");
    const {CustomerDiscovery, CustomerTimeline}=require("./components/business/customer-discovery.tsx");
    console.log(render(React.createElement(CustomerDiscovery,{embedded:true,scopeKey:"scope",apps:[{ id:"account", provider:"google_workspace", readOnly:true, status:"connected",account:"owner@sample.com",paused:false}]})));
    console.log(render(React.createElement(CustomerTimeline,{entries:[{label:"Gmail · Sent",title:"<script>alert(1)</script>",at:"2026-12-01T00:00:00Z"}]})));
  `], { encoding: "utf8" });
  assert.match(html, /Choose an account/); assert.match(html, /disabled="">Discover customers/);
  assert.match(html, /View saved customers/); assert.doesNotMatch(html, /Continue import|Refresh import/);
  assert.match(html, /Earliest shown/); assert.match(html, /Latest shown/);
  assert.doesNotMatch(html, /Confirm and save|<script>/);
});

test("one owner click advances only due pages on the selected account and reports incomplete imports", async () => {
  const ids = Array.from({ length: 6 }, () => randomUUID()), seen: string[] = [];
  const page = () => {
    const dueJob = ids[seen.length] ?? null;
    return base({ accounts: [{ ...base().accounts[0], dueJob, streams: dueJob ? [] : ["message", "appointment"] }] });
  };
  const run = () => runCustomerDiscovery({ action: "discover", account }, actor, async (connection, save) => {
    assert.equal(connection, account); assert.equal(save, null);
    return page();
  }, async (connection, job, identity) => {
    assert.equal(connection, account); assert.equal(identity, "account1"); seen.push(job); return { succeeded: 1, failed: 0 };
  });
  const first = await run();
  assert.deepEqual(seen, ids.slice(0, 4)); assert.equal(first.result?.pending, true);
  assert.match(first.result?.notices.join(" ") ?? "", /Still importing/); assert.equal(first.result?.suggestions.length, 0);
  const second = await run();
  assert.deepEqual(seen, ids); assert.equal(second.result?.pending, false); assert.equal(second.result?.suggestions.length, 1);
});

test("continuation stops on failure, account replacement, pause, repeat cursor, revoked access or lost claim", async () => {
  const one = { ...base().accounts[0], dueJob: randomUUID() };
  for (const mode of ["failed", "lost", "paused", "changed", "repeated", "revoked"]) {
    let pages = 0;
    const run = runCustomerDiscovery({ action: "discover", account }, actor, async () => {
      if (pages && mode === "revoked") throw new Error("revoked");
      const next = !pages || mode === "repeated" ? one : { ...one, identity: mode === "changed" ? "other" : one.identity, dueJob: randomUUID() };
      return base({ accounts: pages && mode === "paused" ? [] : [next] });
    }, async () => {
      pages++; return { succeeded: mode === "failed" || mode === "lost" ? 0 : 1, failed: mode === "failed" ? 1 : 0 };
    });
    if (mode === "revoked") await assert.rejects(run, /revoked/); else await run;
    assert.equal(pages, 1);
  }
  for (const input of [{ action: "profiles" }, { action: "review", account }, { action: "approve", account, key: randomUUID(), review: "f".repeat(64) }] as const) {
    await runCustomerDiscovery(input, actor, async () => base({ accounts: [one] }), async () => assert.fail("Unrequested read job"));
  }
});

test("the actual customer route denies foreign origins, scopes, managers, impersonation and expired sessions before admin reads", () => {
  const code = `
    const assert = require('node:assert/strict'), Module = require('node:module'), original = Module._load;
    const origin = 'http://127.0.0.1:3000', actor = '${actor}', account = '${account}';
    let mode = '', adminReads = 0, pulls = 0;
    const mocks = {
      '@/lib/env': { getAppUrl: () => origin },
      '@/lib/auth/google-onboarding': { readGoogleOnboardingSessionId: async () => mode === 'expired' ? null : 'verified-session' },
      '@/lib/supabase/server': { createSupabaseServerClient: async () => ({}) },
      '@/lib/supabase/admin': { createSupabaseAdminClient: () => ({ rpc: async (name, args) => {
        adminReads++;
        assert.equal(name, 'review_customer_discovery');
        assert.deepEqual(args, { p_actor: actor, p_client: 'workspace', p_partner: 'tenant', p_session: 'verified-session', p_connection: account, p_save: null });
        return { data: ${JSON.stringify(base())} };
      } }) },
      '@/lib/integrations/connectors/sync-runner': { processConnectorSyncJobs: async () => { pulls++; throw Error() } },
      '@/lib/connections/context': { connectionsContextDecision: async write => {
        assert.equal(write, true);
        return {kind: 'ok', context: {user:{id:actor}, scope: {partnerId:'tenant',clientId:'workspace'},
          portal:{user:{id:mode==='changed'?'other':actor},access:{role:mode==='manager'?'client_manager':'client_owner',isImpersonating:mode==='impersonation'}}}};
      }},
    };
    Module._load=function(name,...args){return mocks[name] || original.call(this,name,...args)};
    const {POST}=require('./app/api/business/customers/route.ts');Module._load=original;
    const {NextRequest}=require('next/server');
    (async () => {
      for (mode of ['foreign','scope','changed','manager','impersonation','expired','forged','ok']) {
        const request = new NextRequest(origin+'/api/business/customers?client=other',{method:'POST', headers:{
          origin:mode==='foreign'?'https://other.example':origin,'content-type':'application/json',
          'X-Workstation-Scope':actor+':'+(mode==='scope'?'other':'workspace')},
          body:JSON.stringify({action:'discover',account,...(mode==='forged'?{target:'other'}:{})})});
        const response=await POST(request);
        assert.equal(response.status,mode==='ok'?200:mode==='forged'?400:403);
        assert.equal(adminReads,mode==='ok'?1:0);
        assert.match(response.headers.get('cache-control'),/no-store/);
        const body=await response.json();
        if(mode==='ok') assert.equal(body.result.suggestions.length,1);
        else assert.doesNotMatch(JSON.stringify(body),/sample.com|fixture/);
      }
      assert.equal(pulls,0);console.log("passed");
    })().catch(e=>{console.error(e);process.exitCode=1});
  `;
  assert.equal(execFileSync(process.execPath, ["--import", "tsx", "--eval", code], { encoding: "utf8" }).trim(), "passed");
});
