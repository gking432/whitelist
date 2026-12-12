import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

type Scenario = {
  appUrl?: string; supabaseUrl?: string; configured?: boolean; origin?: string | null;
  body?: unknown; oversized?: boolean; method?: string; path?: string; viaRoute?: boolean;
  prior?: "valid" | "dirty" | "malformed"; authorization?: boolean; priorVerifier?: boolean;
  otpFailure?: boolean; transportFailure?: boolean; accountFailure?: boolean; rateDenied?: boolean; rateThrow?: boolean; retryAfter?: number; missingAttempt?: boolean; tamperedAttempt?: boolean; expiredAttempt?: boolean;
  emailMismatch?: boolean; unverified?: boolean; anonymous?: boolean; userFailure?: boolean; actorMismatch?: boolean;
  amr?: "missing" | "old" | "oauth" | "future" | "magiclink" | "email/signup"; badSessionId?: boolean;
};

/** Protocol fixture: production handler and installed SSR/Auth SDK run unchanged.
 * Every request is intercepted. This does not send email or prove live GoTrue. */
function run(scenario: Scenario = {}) {
  const program = `
const scenario=${JSON.stringify(scenario)},Module=require('node:module'),originalLoad=Module._load;
process.env.APP_URL=scenario.appUrl||'https://workstation.synthetic.invalid';
process.env.NEXT_PUBLIC_SUPABASE_URL=scenario.supabaseUrl||'https://project.synthetic.invalid';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY=scenario.configured===false?'':'synthetic-anon';
process.env.SECRETS_ENCRYPTION_KEY=Buffer.alloc(32,11).toString('base64');
const ssr=require('@supabase/ssr'),{NextRequest}=require('next/server'),{createHash}=require('node:crypto');
const {encryptSecret,decryptSecret}=require('./lib/integrations/secrets.ts'),safety=require('./lib/supabase/auth-cookie-safety.ts');
const ids={actor:'11111111-1111-4111-8111-111111111111',other:'22222222-2222-4222-8222-222222222222',sid:'33333333-3333-4333-8333-333333333333',newSid:'44444444-4444-4444-8444-444444444444',draft:'55555555-5555-4555-8555-555555555555',key:'66666666-6666-4666-8666-666666666666'};
const now=Date.now(),email='owner@example.invalid',provider='PROVIDER_ACCESS_PRIVATE_FIXTURE',providerRefresh='PROVIDER_REFRESH_PRIVATE_FIXTURE',jar=new Map(),calls=[],snapshots=[],limits=[];
const key='sb-'+new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname.split('.')[0]+'-auth-token';let challenge,exchanged=false,checking=false;
const decode=cookies=>{try{const relevant=cookies.filter(c=>c.name===key||c.name.startsWith(key+'.')).sort((a,b)=>a.name.localeCompare(b.name));const raw=relevant.map(c=>c.value).join('');return raw.startsWith('base64-')?ssr.stringFromBase64URL(raw.slice(7)):raw}catch{return'INVALID'}};
const user=id=>({id,aud:'authenticated',role:'authenticated',email:scenario.emailMismatch?'other@example.invalid':email,email_confirmed_at:scenario.unverified?null:new Date(now).toISOString(),is_anonymous:!!scenario.anonymous,created_at:new Date(now).toISOString(),app_metadata:{provider:'email'},user_metadata:{email_confirmed_at:new Date(now).toISOString()}});
const token=(id,sid)=>{const method=scenario.amr==='oauth'?'oauth':scenario.amr==='magiclink'?'magiclink':scenario.amr==='email/signup'?'email/signup':'otp';const timestamp=Math.floor(now/1000)+(scenario.amr==='old'?-60:scenario.amr==='future'?60:0);const claims={iss:process.env.NEXT_PUBLIC_SUPABASE_URL+'/auth/v1',aud:'authenticated',exp:Math.floor(now/1000)+3600,iat:Math.floor(now/1000),role:'authenticated',aal:'aal1',sub:id,email:user(id).email,is_anonymous:!!scenario.anonymous,session_id:scenario.badSessionId?'not-a-session':sid,...(scenario.amr==='missing'?{}:{amr:[{method,timestamp}]})};return[Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url'),Buffer.from(JSON.stringify(claims)).toString('base64url'),Buffer.from('closed-signature').toString('base64url')].join('.')};
const claimsOf=t=>JSON.parse(Buffer.from(t.split('.')[1],'base64url').toString());
const transport=async(input,init={})=>{
 const url=new URL(typeof input==='string'?input:input.url||String(input)),headers=new Headers(init.headers);calls.push({path:url.pathname,method:init.method||'GET'});
 if(url.origin!==new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).origin)throw new Error('Closed transport blocked network escape');
 if(url.pathname==='/auth/v1/otp'){
  const body=JSON.parse(init.body);challenge=body.code_challenge;
  if(body.email!==email||body.create_user!==true||body.code_challenge_method!=='s256'||!challenge||url.searchParams.get('redirect_to')!==process.env.APP_URL+'/auth/confirm?next=%2Fclient%2Fonboarding')throw new Error('Wrong OTP protocol');
  if(scenario.transportFailure)throw new Error('Private transport failure');
  return scenario.otpFailure?Response.json({code:'over_email_send_rate_limit',message:'Private mail service detail'},{status:429}):scenario.accountFailure?Response.json({code:'user_already_exists',message:'Private existing-account detail'},{status:422}):Response.json({});
 }
 if(url.pathname==='/auth/v1/token'&&url.searchParams.get('grant_type')==='pkce'){
  const body=JSON.parse(init.body);if(body.auth_code!=='normal-email-code'||createHash('sha256').update(body.code_verifier).digest('base64url')!==challenge)throw new Error('PKCE carrier mismatch');exchanged=true;
  return Response.json({access_token:token(ids.actor,ids.sid),refresh_token:'APP_REFRESH_ONLY',expires_in:3600,token_type:'bearer',user:user(ids.actor),provider_token:provider,provider_refresh_token:providerRefresh});
 }
 const authorization=headers.get('authorization')||'',jwt=authorization.replace(/^Bearer /,'');
 if(url.pathname==='/auth/v1/user')return checking&&scenario.userFailure?Response.json({code:'bad_jwt',message:'Private identity failure'},{status:401}):Response.json(user(claimsOf(jwt).sub));
 if(url.pathname==='/rest/v1/rpc/current_session_actor')return Response.json(scenario.actorMismatch?ids.other:claimsOf(jwt).sub);
 throw new Error('Closed transport blocked unexpected endpoint');
};
global.fetch=transport;console.warn=()=>{};console.error=()=>{};
const limiter=async(key,options)=>{limits.push({key,options});if(scenario.rateThrow)throw new Error('Private quota detail');return{allowed:!scenario.rateDenied,retryAfterSeconds:scenario.retryAfter??60}};
Module._load=function(name,...args){if(name==='../integrations/rate-limit.ts')return{checkRateLimit:limiter};if(name==='@supabase/ssr')return{...ssr,createServerClient:(url,anon,options)=>ssr.createServerClient(url,anon,{...options,cookies:{...options.cookies,setAll:async(cookies,...rest)=>{const combined=[...(await options.cookies.getAll()).filter(c=>!cookies.some(next=>next.name===c.name)),...cookies.filter(c=>c.value)];snapshots.push(decode(combined));return options.cookies.setAll(cookies,...rest)}}})};return originalLoad.call(this,name,...args)};
const core=require('./lib/auth/email-onboarding.ts'),route=require('./app/auth/setup/email/route.ts');Module._load=originalLoad;
const apply=response=>{for(const cookie of response.cookies.getAll()){if(!cookie.value||cookie.maxAge===0)jar.delete(cookie.name);else jar.set(cookie.name,cookie.value)}};
const makeClient=()=>ssr.createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL,'synthetic-anon',{global:{fetch:safety.supabaseAuthFetch(process.env.NEXT_PUBLIC_SUPABASE_URL,transport)},cookies:safety.createSupabaseAuthCookieAdapter(process.env.NEXT_PUBLIC_SUPABASE_URL,{getAll:()=>[...jar].map(([name,value])=>({name,value})),setAll:cookies=>{for(const cookie of cookies){if(!cookie.value||cookie.options.maxAge===0)jar.delete(cookie.name);else jar.set(cookie.name,cookie.value);snapshots.push(decode([...jar].map(([name,value])=>({name,value}))))}}})});
(async()=>{
 if(scenario.prior==='valid'||scenario.prior==='dirty'){const seeded=await makeClient().auth.setSession({access_token:token(ids.actor,ids.sid),refresh_token:'EXISTING_APP_REFRESH'});if(seeded.error)throw seeded.error;}
 if(scenario.prior==='dirty'){const value=JSON.parse(decode([...jar].map(([name,value])=>({name,value}))));value.provider_token=provider.repeat(90);value.provider_refresh_token=providerRefresh;for(const name of [...jar.keys()])if(name===key||name.startsWith(key+'.'))jar.delete(name);for(const cookie of ssr.createChunks(key,'base64-'+ssr.stringToBase64URL(JSON.stringify(value))))jar.set(cookie.name,cookie.value);}
 if(scenario.prior==='malformed')jar.set(key+'.1','malformed-orphan');
 if(scenario.priorVerifier)jar.set(key+'-code-verifier','original-verifier');
 const priorPair=scenario.prior==='valid'||scenario.prior==='dirty'?JSON.parse(decode([...jar].map(([name,value])=>({name,value})))):null;
 calls.length=0;snapshots.length=0;
 const body=scenario.oversized?'x'.repeat(3000):JSON.stringify(scenario.body||{email:' Owner@Example.Invalid ',draftId:ids.draft,requestKey:ids.key});
 const request=new NextRequest(process.env.APP_URL+(scenario.path||'/auth/setup/email'),{method:scenario.method||'POST',headers:{'content-type':'application/json',...(scenario.origin===null?{}:{origin:scenario.origin||process.env.APP_URL}),...(scenario.authorization?{authorization:'Bearer supplied-not-used'}:{}),cookie:[...jar].map(([name,value])=>name+'='+value).join('; ')},...((scenario.method||'POST')==='GET'?{}:{body})});
 const started=await(scenario.viaRoute?route.POST(request):core.handleEmailOnboardingStart(request,{fetch:transport,now:()=>now,rateLimit:limiter})),startBody=await started.json();apply(started);
 const attemptCookie=jar.get(core.EMAIL_ONBOARDING_ATTEMPT_COOKIE),attempt=attemptCookie?JSON.parse(decryptSecret(attemptCookie)):null;
 const startCalls=calls.length,startSnapshots=[...snapshots],startCookie=started.cookies.get(core.EMAIL_ONBOARDING_ATTEMPT_COOKIE),preserved=priorPair?JSON.parse(decode([...jar].map(([name,value])=>({name,value})))):null;
 const result={configured:core.isEmailOnboardingConfigured(),status:started.status,body:startBody,retryAfter:started.headers.get('retry-after'),limitCalls:limits.length,limitSafe:limits.every(value=>/^owner-setup-email:[a-f0-9]{64}$/.test(value.key)&&value.options.limit===3&&value.options.windowSeconds===900),cache:started.headers.get('cache-control'),otp:calls.filter(c=>c.path==='/auth/v1/otp').length,startCalls,attemptKeys:attempt?Object.keys(attempt).sort():[],intentSafe:!attemptCookie||![email,provider,providerRefresh].some(secret=>attemptCookie.includes(secret)),cookieFlags:startCookie?{httpOnly:startCookie.httpOnly,sameSite:startCookie.sameSite,secure:startCookie.secure,maxAge:startCookie.maxAge}:null,verifierRetained:jar.get(key+'-code-verifier')==='original-verifier',priorPairPreserved:!priorPair||preserved.access_token===priorPair.access_token&&preserved.refresh_token===priorPair.refresh_token,cleanStartSnapshots:startSnapshots.every(value=>!value.includes(provider)&&!value.includes(providerRefresh)),resolved:null,missingRejected:false,tamperedRejected:false,otherProofRejected:false,newSidRejected:false,noResolverCookieWrites:false,onlyAllowedEndpoints:true,noPublicLeak:![email,provider,providerRefresh,'APP_REFRESH_ONLY','Private mail service detail','Private existing-account detail','Private quota detail'].some(secret=>JSON.stringify(startBody).includes(secret))};
 if(started.status===200){
  const client=makeClient(),exchange=await client.auth.exchangeCodeForSession('normal-email-code');if(exchange.error)throw exchange.error;checking=true;
  let carrier=attemptCookie;if(scenario.missingAttempt)carrier=undefined;if(scenario.tamperedAttempt)carrier='v1.a.b.c';if(scenario.expiredAttempt)carrier=encryptSecret(JSON.stringify({...attempt,issuedAt:attempt.issuedAt-1200001,expiresAt:attempt.expiresAt-1200001}));
  const beforeCookies=JSON.stringify([...jar]),resolved=await core.resolveEmailOnboardingHandoff(carrier,client);
  result.noResolverCookieWrites=JSON.stringify([...jar])===beforeCookies;
  result.resolved=resolved?{handoffKeys:Object.keys(resolved.handoff).sort(),actorMatches:resolved.handoff.actorId===ids.actor,sessionMatches:resolved.handoff.sessionId===ids.sid,draftMatches:resolved.handoff.draftId===ids.draft&&resolved.handoff.requestKey===ids.key,proofOpaque:!resolved.proof.includes(email)&&!resolved.proof.includes(ids.actor),exactReplay:!!await core.resolveEmailOnboardingHandoff(attemptCookie,client,resolved.proof)}:null;
  result.missingRejected=await core.resolveEmailOnboardingHandoff(undefined,client)===null;
  result.tamperedRejected=await core.resolveEmailOnboardingHandoff('v1.a.b.c',client)===null;
  if(resolved){const decoded=JSON.parse(decryptSecret(resolved.proof));result.otherProofRejected=await core.resolveEmailOnboardingHandoff(attemptCookie,client,encryptSecret(JSON.stringify({...decoded,draftId:ids.other})))===null;await client.auth.setSession({access_token:token(ids.actor,ids.newSid),refresh_token:'NEW_SESSION_REFRESH'});result.newSidRejected=await core.resolveEmailOnboardingHandoff(attemptCookie,client,resolved.proof)===null;}
 }
 result.onlyAllowedEndpoints=calls.every(call=>['/auth/v1/otp','/auth/v1/token','/auth/v1/user','/rest/v1/rpc/current_session_actor'].includes(call.path));
 result.cleanAllSnapshots=snapshots.every(value=>!value.includes(provider)&&!value.includes(providerRefresh));
 console.log(JSON.stringify(result));
})().catch(()=>{process.stderr.write('Email SDK fixture failed');process.exitCode=1});`;
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--eval", program], { encoding: "utf8", timeout: 15000, maxBuffer: 200000 })) as {
    configured: boolean; status: number; retryAfter: string | null; limitCalls: number; limitSafe: boolean; body: Record<string, unknown>; cache: string; otp: number; startCalls: number; attemptKeys: string[]; intentSafe: boolean;
    cookieFlags: { httpOnly: boolean; sameSite: string; secure: boolean; maxAge: number } | null; verifierRetained: boolean; priorPairPreserved: boolean;
    cleanStartSnapshots: boolean; cleanAllSnapshots: boolean; missingRejected: boolean; tamperedRejected: boolean; otherProofRejected: boolean; newSidRejected: boolean;
    noResolverCookieWrites: boolean; onlyAllowedEndpoints: boolean; noPublicLeak: boolean;
    resolved: null | { handoffKeys: string[]; actorMatches: boolean; sessionMatches: boolean; draftMatches: boolean; proofOpaque: boolean; exactReplay: boolean };
  };
}

test("actual route sends one fixed-callback PKCE email and creates only an encrypted navigation intent", () => {
  const value = run({ viaRoute: true });
  assert.equal(value.status, 200); assert.deepEqual(value.body, { status: "email_sent" }); assert.equal(value.otp, 1);
  assert.match(value.cache, /no-store/); assert.equal(value.intentSafe, true); assert.equal(value.noPublicLeak, true);
  assert.deepEqual(value.attemptKeys, ["attemptId", "draftId", "emailHash", "expiresAt", "issuedAt", "purpose", "requestKey", "version"]);
  assert.deepEqual(value.cookieFlags, { httpOnly: true, sameSite: "lax", secure: true, maxAge: 1200 });
  assert.equal(value.limitCalls, 1); assert.equal(value.limitSafe, true);
  assert.equal(value.onlyAllowedEndpoints, true);
});

test("real SDK exchange and fresh email AMR/user/session proof bind the opaque handoff to this exact login", () => {
  const value = run(); assert.ok(value.resolved);
  assert.equal(value.resolved.actorMatches, true); assert.equal(value.resolved.sessionMatches, true); assert.equal(value.resolved.draftMatches, true);
  assert.equal(value.resolved.proofOpaque, true); assert.equal(value.resolved.exactReplay, true);
  assert.deepEqual(value.resolved.handoffKeys, ["actorId", "attemptId", "draftId", "expiresAt", "issuedAt", "requestKey", "sessionId", "version"]);
  assert.equal(value.noResolverCookieWrites, true); assert.equal(value.otherProofRejected, true); assert.equal(value.newSidRejected, true);
  assert.equal(value.missingRejected, true); assert.equal(value.tamperedRejected, true);
  assert.equal(value.cleanStartSnapshots, true); assert.equal(value.cleanAllSnapshots, true);
});

test("origin, method, path and strict bounded input fail before any SDK effect", () => {
  const ids = { draftId: "55555555-5555-4555-8555-555555555555", requestKey: "66666666-6666-4666-8666-666666666666" };
  for (const scenario of [{ origin: null }, { origin: "https://foreign.invalid" }, { origin: "http://workstation.synthetic.invalid" }, { method: "GET" }, { path: "/auth/setup/email?return=https://foreign.invalid" }, { body: { ...ids, email: "bad" } }, { body: { ...ids, email: "owner@example.invalid", actorId: ids.draftId } }, { oversized: true }]) {
    const value = run(scenario); assert.ok([403, 422].includes(value.status)); assert.equal(value.startCalls, 0); assert.equal(value.limitCalls, 0); assert.equal(value.cookieFlags, null);
  }
});

test("configuration permits HTTPS and exact loopback only without a Google flag or a secure-cookie waiver on production", () => {
  for (const appUrl of ["http://localhost:3100", "http://127.0.0.1:3100", "http://[::1]:3100"]) {
    const value = run({ appUrl }); assert.equal(value.status, 200); assert.equal(value.cookieFlags?.secure, false);
  }
  for (const scenario of [{ appUrl: "http://workstation.synthetic.invalid" }, { supabaseUrl: "http://project.synthetic.invalid" }, { configured: false }]) {
    const value = run(scenario); assert.ok([403, 503].includes(value.status)); assert.equal(value.startCalls, 0);
  }
});

test("existing or ambiguous Auth never sends another email, switches account or commits a refresh", () => {
  for (const scenario of [{ prior: "valid" }, { prior: "dirty" }, { prior: "malformed" }, { authorization: true }] satisfies Scenario[]) {
    const value = run(scenario); assert.equal(value.status, 409); assert.deepEqual(value.body, { error: "session_changed" });
    assert.equal(value.startCalls, 0); assert.equal(value.limitCalls, 0); assert.equal(value.otp, 0); assert.equal(value.priorPairPreserved, true); assert.equal(value.cookieFlags, null);
    assert.equal(value.noPublicLeak, true);
  }
});

test("failed or uncertain OTP transport never commits its replacement verifier or a success intent", () => {
  for (const scenario of [{ accountFailure: true }, { transportFailure: true }]) {
    const value = run({ ...scenario, priorVerifier: true }); assert.equal(value.status, 503); assert.deepEqual(value.body, { error: "email_failed" });
    assert.equal(value.otp, 1); assert.equal(value.verifierRetained, true); assert.equal(value.cookieFlags, null); assert.equal(value.noPublicLeak, true);
  }
});

test("application and Auth mail limits are generic bounded429 responses without enumeration or a cookie commit", () => {
  for (const retryAfter of [0, 61.2, 100000]) {
    const value = run({ rateDenied: true, retryAfter, priorVerifier: true });
    assert.equal(value.status, 429); assert.deepEqual(value.body, { error: "email_limited" });
    assert.equal(value.retryAfter, String(Math.max(1, Math.min(900, Math.ceil(retryAfter)))));
    assert.equal(value.limitCalls, 1); assert.equal(value.limitSafe, true); assert.equal(value.startCalls, 0);
    assert.equal(value.cookieFlags, null); assert.equal(value.verifierRetained, true); assert.equal(value.noPublicLeak, true);
  }
  const auth = run({ otpFailure: true, priorVerifier: true });
  assert.equal(auth.status, 429); assert.deepEqual(auth.body, { error: "email_limited" }); assert.equal(auth.retryAfter, "900");
  assert.equal(auth.otp, 1); assert.equal(auth.cookieFlags, null); assert.equal(auth.verifierRetained, true); assert.equal(auth.noPublicLeak, true);
  const unavailable = run({ rateThrow: true });
  assert.equal(unavailable.status, 503); assert.deepEqual(unavailable.body, { error: "email_unavailable" }); assert.equal(unavailable.startCalls, 0);
});

test("missing/expired carriers, wrong email, anonymous/unverified users and revoked sessions fail closed", () => {
  for (const scenario of [{ missingAttempt: true }, { tamperedAttempt: true }, { expiredAttempt: true }, { emailMismatch: true }, { unverified: true }, { anonymous: true }, { userFailure: true }, { actorMismatch: true }, { badSessionId: true }]) {
    const value = run(scenario); assert.equal(value.status, 200); assert.equal(value.resolved, null); assert.equal(value.onlyAllowedEndpoints, true);
  }
});

test("email intent requires fresh timestamped email AMR rather than metadata, OAuth or a refreshed old login", () => {
  for (const amr of ["missing", "old", "oauth", "future"] as const) assert.equal(run({ amr }).resolved, null);
  for (const amr of ["magiclink", "email/signup"] as const) assert.ok(run({ amr }).resolved);
});
