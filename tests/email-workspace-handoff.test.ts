// Actual common Server Action and existing first-owner wrappers with closed
// server dependencies. These tests do not prove email delivery, Auth or live DB.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

const ids = { actor: "10000000-0000-4000-8000-000000000001", other: "10000000-0000-4000-8000-000000000002", client: "20000000-0000-4000-8000-000000000001", partner: "30000000-0000-4000-8000-000000000001", request: "40000000-0000-4000-8000-000000000001", attempt: "50000000-0000-4000-8000-000000000001", draft: "60000000-0000-4000-8000-000000000001", receipt: "70000000-0000-4000-8000-000000000001" };
type Scenario = {
  mode?: "create" | "connect"; origin?: string | null; form?: Record<string, string | null>;
  auth?: "anonymous" | "missing" | "unverified" | "error"; sessionMismatch?: boolean;
  missingCookie?: boolean; resolver?: "null" | "throw" | "wrong_actor" | "wrong_sid";
  existing?: boolean; portal?: "unavailable" | "viewer" | "manager" | "other_actor" | "impersonating" | "view_only";
  source?: "error" | "throw" | "malformed" | "changed"; save?: "error" | "throw" | "PT409" | "malformed" | "wrong_key" | "wrong_revision" | "old_snapshot";
};
type Outcome = { state: { status: string; destination?: string; scopeKey?: string; clearGuest?: boolean; message?: string }; calls: { google: number; network: number; resolver: { carrier?: string; proof?: string; correctClient: boolean }[]; cookiesRead: string[]; deleted: string[]; portal: number; rpcs: { name: string; input?: Record<string, unknown> }[] }; durable: { creates: number; descriptionWrites: number; navigationWrites: number; progress: number; step: string; description: string; knowledge: string | null } };
function submit(scenario: Scenario = {}): Outcome {
  const code = `const Module=require('node:module'),original=Module._load,scenario=${JSON.stringify(scenario)},ids=${JSON.stringify(ids)};
  const description='Owner supplied business description before email verification.',calls={google:0,network:0,resolver:[],cookiesRead:[],deleted:[],portal:0,rpcs:[]},durable={creates:0,descriptionWrites:0,navigationWrites:0,progress:0,step:'description',description,knowledge:null},failure={code:'FIXTURE_UNAVAILABLE',message:'PRIVATE_DETAIL_MUST_NOT_ESCAPE'};
  global.fetch=async()=>{calls.network++;throw new Error('No real transport permitted')};
  const snapshot=(revision=0,step='description')=>({available:true,canEdit:true,profileRevision:'a'.repeat(32),answers:{description:scenario.source==='changed'?'A newer authoritative description.':description},progress:{revision,step,skipped:[],finished:step==='done'}});
  const client={auth:{getUser:async()=>({error:scenario.auth==='error'?failure:null,data:{user:scenario.auth==='missing'?null:{id:ids.actor,is_anonymous:scenario.auth==='anonymous',email_confirmed_at:scenario.auth==='unverified'?null:'2026-12-12'}}})},rpc:async(name,input)=>{
   calls.rpcs.push({name,input});
   if(name==='current_session_actor')return{error:null,data:scenario.sessionMismatch?ids.other:ids.actor};
   if(name==='get_first_owner_entry')return{error:null,data:scenario.existing||scenario.mode==='connect'?{state:'existing',destination:'/client'}:{state:'new'}};
   if(name==='provision_first_owner'){durable.creates++;return{error:null,data:{id:ids.receipt,partnerId:ids.partner,clientId:ids.client,destination:'/client/onboarding',replayed:false}};}
   if(name==='get_owner_onboarding'){if(scenario.source==='throw')throw new Error('PRIVATE_DETAIL_MUST_NOT_ESCAPE');return{error:scenario.source==='error'?failure:null,data:scenario.source==='malformed'?{available:true}:snapshot()};}
   if(name==='save_owner_onboarding'){
    if(scenario.save==='throw')throw new Error('PRIVATE_DETAIL_MUST_NOT_ESCAPE');if(['error','PT409'].includes(scenario.save))return{error:{...failure,code:scenario.save==='PT409'?'PT409':failure.code},data:null};
    if(scenario.save==='malformed')return{error:null,data:{}};
    if(input.p_command.action==='answer'){durable.descriptionWrites++;durable.knowledge=input.p_command.value;durable.description=input.p_command.value}else durable.navigationWrites++;
    durable.progress=input.p_revision+1;durable.step='connections';return{error:null,data:{snapshot:snapshot(scenario.save==='old_snapshot'?input.p_revision:durable.progress,'connections'),result:{id:ids.receipt,key:scenario.save==='wrong_key'?ids.other:input.p_key,revision:scenario.save==='wrong_revision'?durable.progress+1:durable.progress,profileRevision:'a'.repeat(32),replayed:false,cancelledWork:0}}};
   }throw new Error('Unexpected effect blocked');
  }};
  const handoff={version:1,actorId:ids.actor,sessionId:'80000000-0000-4000-8000-000000000001',attemptId:ids.attempt,draftId:ids.draft,requestKey:ids.request,issuedAt:1,expiresAt:2};
  const mocks={
   'next/headers':{headers:async()=>new Headers(scenario.origin===null?{}:{origin:scenario.origin||'https://workstation.synthetic.invalid'}),cookies:async()=>({get:name=>{calls.cookiesRead.push(name);return scenario.missingCookie?undefined:{value:'email-carrier-fixture'}},delete:name=>calls.deleted.push(name)})},
   '@/lib/env':{getAppUrl:()=> 'https://workstation.synthetic.invalid'},'@/lib/supabase/server':{createSupabaseServerClient:async()=>client},
   '@/lib/auth/google-onboarding':{GOOGLE_ONBOARDING_HANDOFF_COOKIE:'google-carrier-fixture',readGoogleOnboardingSessionId:async()=>{calls.google++;throw new Error('Email must not use Google')},readGoogleOnboardingHandoff:()=>{calls.google++;throw new Error('Email must not use Google')}},
   '@/lib/auth/email-onboarding':{EMAIL_ONBOARDING_ATTEMPT_COOKIE:'email-attempt-fixture',resolveEmailOnboardingHandoff:async(carrier,current,proof)=>{calls.resolver.push({carrier,proof,correctClient:current===client});if(scenario.resolver==='throw')throw new Error('PRIVATE_DETAIL_MUST_NOT_ESCAPE');return carrier==='email-carrier-fixture'&&proof==='sealed-proof-fixture'&&!scenario.resolver?{handoff,proof}:null}},
   '@/lib/clients/portal':{loadClientPortal:async()=>{calls.portal++;return{kind:scenario.portal==='unavailable'?'unavailable':'ok',user:{id:scenario.portal==='other_actor'?ids.other:ids.actor},client:{id:ids.client,name:'Saved business'},access:{role:scenario.portal==='viewer'?'client_viewer':scenario.portal==='manager'?'client_manager':'client_owner',isImpersonating:scenario.portal==='impersonating',canEditClientData:scenario.portal!=='view_only',visibleClientSections:['settings','marketing','tasks','contacts','automations','action-center'],canResolveApprovals:true,canOperateCustomerActions:true}}}},
  };
  Module._load=function(name,...args){return mocks[name]||original.call(this,name,...args)};const {completeGoogleWorkspace}=require('./app/start/google-actions.ts');Module._load=original;
  const form=new FormData();Object.entries({mode:scenario.mode||'create',identityProvider:'email',handoffProof:'sealed-proof-fixture',expectedActor:ids.actor,attemptId:ids.attempt,draftId:ids.draft,requestKey:ids.request,name:'Owner business',description,timezone:'US/Eastern',expectedClient:ids.client,revision:'5',...scenario.form}).forEach(([k,v])=>{if(v!==null)form.set(k,v)});
  completeGoogleWorkspace({status:'idle'},form).then(state=>console.log(JSON.stringify({state,calls,durable}))).catch(()=>{process.stderr.write('Unexpected action escape');process.exitCode=1});`;
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--eval", code], { encoding: "utf8", timeout: 15000, maxBuffer: 200000 })) as Outcome;
}
const mutations = (v: Outcome) => v.calls.rpcs.filter(call => ["provision_first_owner", "save_owner_onboarding"].includes(call.name));
function failed(value: Outcome) {
  assert.equal(value.state.status, "error"); assert.equal(value.state.scopeKey, undefined); assert.equal(value.state.destination, undefined); assert.equal(value.state.clearGuest, undefined);
  assert.ok(value.state.message); assert.doesNotMatch(value.state.message!, /PRIVATE_DETAIL/); assert.deepEqual(value.calls.deleted, []); assert.equal(value.calls.google, 0); assert.equal(value.calls.network, 0);
}

test("neutral email creation invokes one provision and one atomic description save, returning the real scoped connections step", () => {
  const value = submit();
  assert.deepEqual(value.state, { status: "complete", destination: "/client/onboarding", clearGuest: true, scopeKey: `${ids.actor}:${ids.client}` });
  assert.equal(value.durable.creates, 1); assert.equal(value.durable.descriptionWrites, 1); assert.equal(value.durable.navigationWrites, 0); assert.equal(value.durable.step, "connections"); assert.equal(value.durable.knowledge, value.durable.description);
  assert.deepEqual(mutations(value).map(call => call.name), ["provision_first_owner", "save_owner_onboarding"]);
  assert.equal(mutations(value)[1].input?.p_key, ids.attempt); assert.equal(value.calls.google, 0); assert.equal(value.calls.network, 0);
  assert.deepEqual(value.calls.resolver, [{ carrier: "email-carrier-fixture", proof: "sealed-proof-fixture", correctClient: true }]); assert.deepEqual(value.calls.deleted, ["email-attempt-fixture"]);
});
test("missing proof never asks the resolver to mint an undefined replacement", () => {
  for (const handoffProof of [null, ""]) { const value = submit({ form: { handoffProof } }); failed(value); assert.deepEqual(value.calls.resolver, []); assert.deepEqual(value.calls.cookiesRead, []); assert.deepEqual(mutations(value), []); }
});
test("actual actor/session and matching sealed email carrier precede any workspace mutation", () => {
  for (const scenario of [{ auth: "anonymous" }, { auth: "unverified" }, { auth: "missing" }, { auth: "error" }, { sessionMismatch: true }, { form: { expectedActor: ids.other } }, { missingCookie: true }, { resolver: "null" }, { resolver: "throw" }, { resolver: "wrong_actor" }, { resolver: "wrong_sid" }, { form: { handoffProof: "different-proof" } }, { form: { attemptId: ids.other } }, { form: { draftId: ids.other } }, { form: { requestKey: ids.other } }] as Scenario[]) {
    const value = submit(scenario); failed(value); assert.deepEqual(mutations(value), []); assert.equal(value.calls.portal, 0); assert.ok(!value.calls.rpcs.some(call => call.name === "get_first_owner_entry"));
  }
});
test("fresh portal owner and exact current client are mandatory for resuming and binding existing workspaces", () => {
  for (const portal of ["unavailable", "viewer", "manager", "other_actor", "impersonating", "view_only"] as const) for (const mode of ["create", "connect"] as const) {
    const value = submit({ mode, existing: true, portal }); failed(value); assert.deepEqual(mutations(value), []); assert.equal(value.calls.portal, 1);
  }
  const foreign = submit({ mode: "connect", form: { expectedClient: ids.other } }); failed(foreign); assert.deepEqual(mutations(foreign), []);
});
test("already-existing create and normal resume never apply anonymous facts or form-supplied scope", () => {
  for (const mode of ["create", "connect"] as const) {
    const value = submit({ mode, existing: true, form: { name: "Do not apply", description: "Anonymous replacement must not overwrite.", timezone: "Not/AZone", scopeKey: `${ids.other}:${ids.other}` } });
    assert.deepEqual(value.state, { status: "complete", destination: "/client/onboarding", clearGuest: false, scopeKey: `${ids.actor}:${ids.client}` });
    assert.equal(value.durable.creates, 0); assert.equal(value.durable.descriptionWrites, 0); assert.equal(value.calls.portal, 1);
    assert.equal(value.durable.navigationWrites, mode === "connect" ? 1 : 0);
  }
});
test("unknown source/save and stale CAS retain the email carrier, with no implicit retry or scope receipt", () => {
  for (const source of ["error", "throw", "malformed"] as const) { const value = submit({ source }); failed(value); assert.equal(value.durable.creates, 1); assert.equal(value.durable.descriptionWrites, 0); }
  for (const save of ["error", "throw", "PT409", "malformed", "wrong_key", "wrong_revision", "old_snapshot"] as const) for (const mode of ["create", "connect"] as const) {
    const value = submit({ mode, save }); failed(value); assert.equal(value.calls.rpcs.filter(call => call.name === "save_owner_onboarding").length, 1);
  }
});
test("a revision-zero source mismatch preserves the guest draft and never overwrites newer facts", () => {
  const value = submit({ source: "changed" }); assert.deepEqual(value.state, { status: "complete", destination: "/client/onboarding", clearGuest: false, scopeKey: `${ids.actor}:${ids.client}` });
  assert.equal(value.durable.descriptionWrites, 0); assert.equal(value.durable.navigationWrites, 0); assert.equal(value.calls.rpcs.some(call => call.name === "save_owner_onboarding"), false);
  const untouched = submit({ mode: "connect", form: { revision: "0", description: "Do not apply" } }); assert.equal(untouched.state.clearGuest, false); assert.equal(untouched.durable.descriptionWrites, 1); assert.equal(untouched.durable.navigationWrites, 0); assert.deepEqual(mutations(untouched).map(call => call.input?.p_command), [{ action: "answer", field: "description", value: "Owner supplied business description before email verification.", expectedProfileRevision: "a".repeat(32) }]);
});
test("foreign Origin and unsupported identity selectors cannot contact Auth or any handoff resolver", () => {
  for (const scenario of [{ origin: "https://foreign.invalid" }, { origin: null }, { form: { identityProvider: "invented" } }]) { const value = submit(scenario); failed(value); assert.deepEqual(value.calls.rpcs, []); assert.deepEqual(value.calls.resolver, []); }
});

type PageScenario = {
  marker?: string | null; origin?: string | null; original?: "missing" | "duplicate" | "duplicate_distinct" | "tampered" | "expired";
  mutable?: boolean; revision?: number; restart?: boolean;
  verification?: "unverified" | "wrong_email" | "claims_actor" | "live_actor" | "changed_token" | "session_error";
};
// Actual page, SDK Cookie-header parser, encryption and email handoff resolver.
// Only fresh Auth/client answers are injected; no real email/session is created.
function rerenderEmailPage(scenario: PageScenario = {}) {
  const program = `const Module=require('node:module'),original=Module._load,scenario=${JSON.stringify(scenario)},ids=${JSON.stringify(ids)};
  process.env.APP_URL='https://workstation.synthetic.invalid';process.env.SECRETS_ENCRYPTION_KEY=Buffer.alloc(32,19).toString('base64');
  const email=require('./lib/auth/email-onboarding.ts'),{encryptSecret}=require('./lib/integrations/secrets.ts'),{createHash}=require('node:crypto');
  const calls={network:0,google:0,resolver:0,getSession:0,getUser:0,getClaims:0,portal:0,rpcs:[]},address='synthetic-owner@example.invalid',sid='80000000-0000-4000-8000-000000000001',now=Math.floor(Date.now()/1000)*1000;
  const makeCarrier=(attemptId=ids.attempt)=>encryptSecret(JSON.stringify({version:1,purpose:'email_onboarding_attempt',attemptId,draftId:ids.draft,requestKey:ids.request,emailHash:createHash('sha256').update(address).digest('hex'),issuedAt:scenario.original==='expired'?now-1201000:now,expiresAt:scenario.original==='expired'?now-1000:now+1200000}));
  const carrier=makeCarrier()+(scenario.original==='tampered'?'.tampered':''),incoming=new Headers(),key=email.EMAIL_ONBOARDING_ATTEMPT_COOKIE;
  if(scenario.marker!==null)incoming.set('next-action',scenario.marker??'synthetic-action');if(scenario.origin!==null)incoming.set('origin',scenario.origin??'https://workstation.synthetic.invalid');
  incoming.set('cookie','unrelated=unchanged'+(scenario.original==='missing'?'':'; '+key+'='+carrier)+(scenario.original?.startsWith('duplicate')?'; '+key+'='+(scenario.original==='duplicate_distinct'?makeCarrier(ids.other):carrier):''));
  global.fetch=async()=>{calls.network++;throw new Error('No real transport permitted')};
  const client={auth:{getSession:async()=>{calls.getSession++;return{error:scenario.verification==='session_error'?{code:'SYNTHETIC_UNAVAILABLE'}:null,data:{session:{access_token:scenario.verification==='changed_token'&&calls.getSession>1?'changed-token':'fixture-token'}}}},getUser:async token=>{calls.getUser++;if(token!=='fixture-token')throw new Error('Wrong token');return{error:null,data:{user:{id:ids.actor,email:scenario.verification==='wrong_email'?'other@example.invalid':address,is_anonymous:false,email_confirmed_at:scenario.verification==='unverified'?null:new Date(now).toISOString()}}}},getClaims:async()=>{calls.getClaims++;return{error:null,data:{claims:{sub:scenario.verification==='claims_actor'?ids.other:ids.actor,session_id:sid,email:address,role:'authenticated',is_anonymous:false,amr:[{method:'otp',timestamp:now/1000}]}}}}},rpc:async(name,input)=>{calls.rpcs.push({name,input});if(name==='current_session_actor')return{error:null,data:scenario.verification==='live_actor'?ids.other:ids.actor};if(name==='get_owner_onboarding')return{error:null,data:{available:true,canEdit:true,profileRevision:'b'.repeat(32),answers:{description:'PRIVATE_FACT_NOT_FOR_HANDOFF_PROPS'},progress:{revision:scenario.revision??19,step:'connections',skipped:[],finished:false}}};throw new Error('Mutation blocked') }};
  const jsx=(type,props)=>({type,props:props||{}}),mocks={
   'react/jsx-runtime':{jsx,jsxs:jsx,Fragment:'Fragment'},'next/link':{__esModule:true,default:'Link'},'next/navigation':{redirect:destination=>{throw Object.assign(new Error('Synthetic redirect'),{destination})}},
   'next/headers':{headers:async()=>incoming,cookies:async()=>({get:name=>scenario.mutable&&name===key?{value:carrier}:undefined})},
   '@/lib/env':{getAppUrl:()=> 'https://workstation.synthetic.invalid'},'@/lib/auth/session':{getAuthState:async()=>({user:{id:ids.actor}})},'@/lib/supabase/server':{createSupabaseServerClient:async()=>client},
   '@/lib/auth/first-owner':{loadFirstOwnerEntry:async()=>({state:'existing',destination:'/client'})},
   '@/lib/auth/email-onboarding':{...email,resolveEmailOnboardingHandoff:async(...args)=>{calls.resolver++;return email.resolveEmailOnboardingHandoff(...args)}},
   '@/lib/auth/google-onboarding':{GOOGLE_ONBOARDING_HANDOFF_COOKIE:'unused-google-cookie',isGoogleOnboardingConfigured:()=>false,readGoogleOnboardingSessionId:async()=>{calls.google++;throw new Error('No Google for email')},readGoogleOnboardingHandoff:()=>{calls.google++;throw new Error('No Google for email')}},
   '@/lib/clients/portal':{loadClientPortal:async()=>{calls.portal++;return{kind:'ok',user:{id:ids.actor},client:{id:ids.client,name:'Existing verified business'},access:{role:'client_owner',isImpersonating:false,canEditClientData:true,canOperateCustomerActions:true,canResolveApprovals:true,visibleClientSections:['settings','marketing','tasks','contacts','automations','action-center']}}}},
   './google-handoff':{GoogleWorkspaceHandoff:'GoogleWorkspaceHandoff'},'./first-owner-form':{FirstOwnerForm:'FirstOwnerForm'},'@/components/onboarding/guest-owner-form':{GuestOwnerForm:'GuestOwnerForm'},'@/components/auth/sign-out-button':{SignOutButton:'SignOutButton'},
  };
  Module._load=function(name,...args){return mocks[name]||original.call(this,name,...args)};const Page=require('./app/start/page.tsx').default;Module._load=original;
  const handoffs=[],walk=node=>{if(Array.isArray(node)){node.forEach(walk);return}if(!node||typeof node!=='object')return;if(node.type==='GoogleWorkspaceHandoff')handoffs.push(node.props);walk(node.props?.children)};
  Page({searchParams:Promise.resolve(scenario.restart?{email:'return',restart:'1'}:{email:'return'})}).then(tree=>{walk(tree);process.stdout.write(JSON.stringify({redirect:null,handoffs,calls}))}).catch(error=>{if(typeof error.destination!=='string')throw error;process.stdout.write(JSON.stringify({redirect:error.destination,handoffs,calls}))});`;
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--eval", program], { encoding: "utf8", timeout: 15000, maxBuffer: 200000 })) as {
    redirect: string | null; handoffs: { identityProvider: string; handoffProof: string; mode: string; actorId: string; clientId: string; revision: number; startAtDescription?: boolean }[];
    calls: { network: number; google: number; resolver: number; getSession: number; getUser: number; getClaims: number; portal: number; rpcs: { name: string; input?: Record<string, unknown> }[] };
  };
}
test("email cookie-deletion action rerender retains one original carrier only after fresh verification and current progress", () => {
  for (const revision of [0, 19]) {
    const value = rerenderEmailPage({ revision });
    assert.equal(value.redirect, null); assert.equal(value.handoffs.length, 1);
    const handoff = value.handoffs[0];
    assert.equal(handoff.identityProvider, "email"); assert.match(handoff.handoffProof, /^v1\./); assert.equal(handoff.mode, "connect");
    assert.equal(handoff.actorId, ids.actor); assert.equal(handoff.clientId, ids.client); assert.equal(handoff.revision, revision); assert.equal(handoff.startAtDescription, undefined);
    assert.deepEqual(value.calls.rpcs, [{ name: "current_session_actor" }, { name: "get_owner_onboarding", input: { p_client: ids.client } }]);
    assert.equal(value.calls.getSession, 2); assert.equal(value.calls.getUser, 1); assert.equal(value.calls.getClaims, 1); assert.equal(value.calls.portal, 1); assert.equal(value.calls.google, 0); assert.equal(value.calls.network, 0);
    assert.doesNotMatch(JSON.stringify(value.handoffs), /PRIVATE_FACT|fixture-token|sessionId|emailHash|issuedAt/);
  }
});
test("email original Cookie-header recovery rejects normal GETs, foreign Origin and duplicate carriers before private reads", () => {
  for (const scenario of [{ marker: null }, { marker: "" }, { origin: null }, { origin: "https://foreign.invalid" }, { original: "missing" }, { original: "duplicate" }, { original: "duplicate_distinct", mutable: true }, { restart: true }] satisfies PageScenario[]) {
    const value = rerenderEmailPage(scenario);
    assert.equal(value.redirect, "/client/apps"); assert.deepEqual(value.handoffs, []); assert.equal(value.calls.getSession, 0); assert.equal(value.calls.portal, 0); assert.deepEqual(value.calls.rpcs, []); assert.equal(value.calls.network, 0); assert.equal(value.calls.google, 0);
  }
});
test("email recovered carriers still require valid encryption, TTL and fresh current Auth/session evidence", () => {
  for (const scenario of [{ original: "tampered" }, { original: "expired" }, ...(["unverified", "wrong_email", "claims_actor", "live_actor", "changed_token", "session_error"] as const).map(verification => ({ verification }))] satisfies PageScenario[]) {
    const value = rerenderEmailPage(scenario);
    assert.equal(value.redirect, "/client/apps"); assert.deepEqual(value.handoffs, []); assert.equal(value.calls.portal, 0); assert.ok(value.calls.rpcs.every(call => call.name === "current_session_actor")); assert.equal(value.calls.network, 0); assert.equal(value.calls.google, 0);
  }
});
