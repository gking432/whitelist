import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

type Case = "header_mismatch" | "header_missing" | "getter_threw" | "getter_missing" | "inherited_getter" | "invalid_url" | "internal_origin";
function inspect(cases: Case[]) {
  const program = `
process.env.APP_URL='https://canonical.synthetic.invalid';process.env.GOOGLE_AUTH_ENABLED='false';
const Module=require('node:module'),original=Module._load,standardRequest=global.Request;
let sdk=0,network=0;global.fetch=async()=>{network++;throw new Error('Closed origin diagnostic transport');};
Module._load=function(name,...args){const value=original.call(this,name,...args);if(name==='@supabase/supabase-js')return{...value,createClient:(...input)=>{sdk++;return value.createClient(...input);}};if(name==='@supabase/ssr')return{...value,createServerClient:(...input)=>{sdk++;return value.createServerClient(...input);}};return value;};
const {NextRequest}=require('next/server'),core=require('./lib/auth/google-onboarding.ts'),route=require('./app/auth/google/start/route.ts');Module._load=original;
const app='https://canonical.synthetic.invalid',privateText='raw-cookie-token-secret-code';
(async()=>{const output=[];for(const scenario of ${JSON.stringify(cases)}){
 let cookieReads=0;
 const header=scenario==='header_missing'?{}:{Origin:scenario==='header_mismatch'?'https://foreign.invalid/?code='+privateText:app};
 const request=new NextRequest((scenario==='internal_origin'?'https://internal.synthetic.invalid':app)+'/auth/google/start?code='+privateText,{method:'POST',headers:{...header,Host:'untrusted.invalid','X-Forwarded-Host':app,'X-Forwarded-Proto':'https','Content-Type':'application/json',Cookie:'unrelated='+privateText},body:'{}'});
 request.cookies.getAll=()=>{cookieReads++;throw new Error('Origin denial cannot read cookies');};
 if(scenario==='getter_threw'||scenario==='inherited_getter'){const foreign=require('next/dist/compiled/@edge-runtime/primitives/fetch');global.Request=scenario==='inherited_getter'?foreign.Request:Object.getPrototypeOf(foreign.Request.prototype).constructor;}
 if(scenario==='getter_missing')global.Request=class MissingRequest{};
 if(scenario==='invalid_url')global.Request=class InvalidRequest{get url(){return privateText;}};
 if(scenario==='internal_origin'){Object.defineProperty(request,'url',{value:app+'/auth/google/start?code='+privateText});Object.defineProperty(request,'nextUrl',{value:new URL(app+'/auth/google/start?code='+privateText)});}
 const before=request.bodyUsed,response=await route.POST(request),after=request.bodyUsed,body=await response.json();
 const diagnostic=response.headers.get('x-google-onboarding-origin-check');
 output.push({scenario,status:response.status,body,diagnostic,before,after,cookieReads,sdk,network,responseCookies:response.cookies.getAll().length,cache:response.headers.get('cache-control'),referrer:response.headers.get('referrer-policy')});
 global.Request=standardRequest;
 }
 const request=new NextRequest(app+'/auth/google/start',{method:'POST',headers:{Origin:app,'Content-Type':'application/json'},body:'{}'});
 const response=await route.POST(request);output.push({scenario:'invalid_body',status:response.status,diagnostic:response.headers.get('x-google-onboarding-origin-check'),body:await response.json()});
 const callback=new NextRequest('https://foreign.invalid/auth/google/callback?attempt=11111111-1111-4111-8111-111111111111&code='+privateText,{headers:{Origin:app}});
 const denied=await core.handleGoogleOnboardingCallback(callback);output.push({scenario:'callback_denied',status:denied.status,diagnostic:denied.headers.get('x-google-onboarding-origin-check'),location:denied.headers.get('location'),cookies:denied.cookies.getAll().length,body:await denied.json(),sdk,network});
 process.stdout.write(JSON.stringify(output));
})().catch(()=>{process.stderr.write('Origin diagnostic fixture failed');process.exitCode=1;}).finally(()=>{global.Request=standardRequest;});
`;
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--eval", program], { encoding: "utf8", timeout: 15000, maxBuffer: 100000 })) as {
    scenario: string; status: number; body: { error: string }; diagnostic: string | null;
    before: boolean; after: boolean; cookieReads: number; sdk: number; network: number; responseCookies: number;
    cache: string; referrer: string; location?: string | null; cookies?: number;
  }[];
}

const categories = /^v1;configured=(?:valid|invalid);native=(?:match|mismatch|unavailable|getter_missing|getter_threw|invalid_url);request=(?:match|mismatch|unavailable);next=(?:match|mismatch|unavailable);header=(?:match|mismatch|missing|not_required|unavailable)$/;

test("actual start route denies foreign/missing Origin before body, SDK, transport or cookie effects", () => {
  const results = inspect(["header_mismatch", "header_missing"]);
  for (const value of results.filter(value => value.scenario.startsWith("header_"))) {
    assert.equal(value.status, 403); assert.deepEqual(value.body, { error: "origin_denied" });
    assert.equal(value.before, false); assert.equal(value.after, false);
    assert.equal(value.cookieReads, 0); assert.equal(value.responseCookies, 0); assert.equal(value.sdk, 0); assert.equal(value.network, 0);
    assert.equal(value.cache, "private, no-store"); assert.equal(value.referrer, "no-referrer");
    assert.match(value.diagnostic!, categories);
    assert.match(value.diagnostic!, /native=match;request=match;next=match;header=(mismatch|missing)$/);
    assert.doesNotMatch(value.diagnostic!, /synthetic|foreign|untrusted|raw-cookie|token|secret|code=|https|\/|\?/i);
  }
  const validOrigin = results.find(value => value.scenario === "invalid_body")!;
  assert.equal(validOrigin.status, 422); assert.equal(validOrigin.diagnostic, null); assert.deepEqual(validOrigin.body, { error: "invalid_request" });
});

test("categories distinguish incompatible native Request getters from immutable internal-origin mismatch without a fallback", () => {
  const results = inspect(["getter_threw", "getter_missing", "inherited_getter", "invalid_url", "internal_origin"]);
  for (const value of results.slice(0, 5)) {
    assert.equal(value.status, 403); assert.deepEqual(value.body, { error: "origin_denied" });
    assert.equal(value.after, false); assert.equal(value.cookieReads, 0); assert.equal(value.responseCookies, 0); assert.equal(value.sdk, 0); assert.equal(value.network, 0);
    assert.match(value.diagnostic!, categories);
    const native = value.scenario === "internal_origin" ? "mismatch" : value.scenario === "inherited_getter" ? "getter_missing" : value.scenario;
    assert.equal(value.diagnostic, `v1;configured=valid;native=${native};request=match;next=match;header=match`);
    assert.doesNotMatch(value.diagnostic!, /synthetic|foreign|internal|raw-cookie|token|secret|code=|https|\/|\?/i);
  }
  const callback = results.find(value => value.scenario === "callback_denied")!;
  assert.equal(callback.status, 403); assert.equal(callback.location, null); assert.equal(callback.cookies, 0); assert.equal(callback.sdk, 0); assert.equal(callback.network, 0);
  assert.match(callback.diagnostic!, /native=mismatch;request=mismatch;next=mismatch;header=not_required$/);
});
