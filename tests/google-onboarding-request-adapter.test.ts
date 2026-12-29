import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

type Mode = "node" | "edge_before_import" | "foreign_global_after_construction";
type Result = {
  name: string; app: string; expected: number; status: number; error: string; native: string | null;
  oldGetter: string; matchingBrand: boolean; before: boolean; after: boolean; intact: boolean;
  sdk: number; network: number; cookieReads: number; cookies: number; publicSpoofed: boolean;
  callbackStatus: number; callbackLocation: string | null;
};

function adaptedRequests(mode: Mode): Result[] {
  const program = `
process.env.GOOGLE_AUTH_ENABLED='false';
const mode=${JSON.stringify(mode)},Module=require('node:module'),original=Module._load,edge=require('next/dist/compiled/@edge-runtime/primitives/fetch');
if(mode==='edge_before_import')global.Request=edge.Request;
const {Readable}=require('node:stream'),{NodeNextRequest}=require('next/dist/server/base-http/node'),{NextRequestAdapter}=require('next/dist/server/web/spec-extension/adapters/next-request'),{addRequestMeta}=require('next/dist/server/request-meta');
let sdk=0,network=0;
global.fetch=async()=>{network++;throw new Error('Closed adapter transport');};
const app='https://canonical.synthetic.invalid',privateText='private-code-cookie-token';
const cases=[
 {name:'canonical',app,init:app,expected:422},
 {name:'canonical127',app:'http://127.0.0.1:3000',init:'http://127.0.0.1:3000',expected:422},
 {name:'canonicalIPv6',app:'http://[::1]:3000',init:'http://[::1]:3000',expected:422},
 {name:'foreign_metadata_spoofed_public',app,init:'https://foreign.synthetic.invalid',spoof:true,expected:403},
 {name:'wrong_port',app:'http://127.0.0.1:3000',init:'http://127.0.0.1:3001',expected:403},
 {name:'wrong_scheme',app:'http://127.0.0.1:3000',init:'https://127.0.0.1:3000',expected:403},
 {name:'foreign_origin',app,init:app,origin:'https://foreign.invalid',expected:403},
 {name:'missing_origin',app,init:app,origin:null,expected:403},
 {name:'missing_metadata',app,init:null,expected:403},
 {name:'relative_metadata',app,init:'/start',expected:403},
 {name:'absolute_foreign_overrides_metadata',app,init:app,absolute:'https://foreign.synthetic.invalid',expected:403},
];
function adapted(value,callback=false){
 const suffix=callback?'/auth/google/callback?attempt=11111111-1111-4111-8111-111111111111&code='+privateText:'/auth/google/start';
 const raw=Readable.from(callback?[]:['{}']);Object.assign(raw,{method:callback?'GET':'POST',url:(value.absolute??'')+suffix,headers:{host:new URL(value.app).host,'x-forwarded-host':new URL(value.app).host,'x-forwarded-proto':new URL(value.app).protocol.slice(0,-1),'content-type':'application/json',...(value.origin===null?{}:{origin:value.origin??value.app})}});
 const node=new NodeNextRequest(raw);if(value.init!==null)addRequestMeta(node,'initURL',value.init);
 const request=NextRequestAdapter.fromNodeNextRequest(node,new AbortController().signal);
 if(value.spoof){Object.defineProperty(request,'url',{value:value.app+suffix});Object.defineProperty(request,'nextUrl',{value:new URL(value.app+suffix)});}
 return request;
}
const first=adapted(cases[0]);
if(mode==='foreign_global_after_construction')global.Request=Object.getPrototypeOf(edge.Request.prototype).constructor;
Module._load=function(name,...args){const value=original.call(this,name,...args);if(name==='@supabase/supabase-js')return{...value,createClient:(...input)=>{sdk++;return value.createClient(...input);}};if(name==='@supabase/ssr')return{...value,createServerClient:(...input)=>{sdk++;return value.createServerClient(...input);}};return value;};
const core=require('./lib/auth/google-onboarding.ts'),route=require('./app/auth/google/start/route.ts');Module._load=original;
(async()=>{const result=[];for(let index=0;index<cases.length;index++){
 const value=cases[index];process.env.APP_URL=value.app;const request=index===0?first:adapted(value);
 let cookieReads=0;request.cookies.getAll=()=>{cookieReads++;return[];};
 let oldGetter;try{const getter=Object.getOwnPropertyDescriptor(global.Request.prototype,'url')?.get;oldGetter=!getter?'getter_missing':new URL(getter.call(request)).origin===value.app?'match':'mismatch';}catch{oldGetter='getter_threw';}
 const before=request.bodyUsed,native=core.googleOnboardingRequestOrigin(request),response=await route.POST(request),after=request.bodyUsed,body=await response.json();
 const intact=value.expected===403?(await request.text())==='{}':true;
 const callback=await core.handleGoogleOnboardingCallback(adapted(value,true));
 result.push({name:value.name,app:value.app,expected:value.expected,status:response.status,error:body.error,native,oldGetter,matchingBrand:request instanceof global.Request,before,after,intact,sdk,network,cookieReads,cookies:response.cookies.getAll().length,publicSpoofed:!!value.spoof,callbackStatus:callback.status,callbackLocation:callback.headers.get('location')});
 }process.stdout.write(JSON.stringify(result));})().catch(()=>{process.stderr.write('Framework adapter fixture failed');process.exitCode=1;});
`;
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--eval", program], { encoding: "utf8", timeout: 15000, maxBuffer: 100000 }));
}

for (const mode of ["node", "edge_before_import", "foreign_global_after_construction"] as const) {
  test(`actual NodeNextRequest adapter retains exact native origins with ${mode}`, () => {
    const results = adaptedRequests(mode);
    assert.equal(results.length, 11);
    for (const value of results) {
      assert.equal(value.status, value.expected, value.name);
      assert.equal(value.error, value.expected === 422 ? "invalid_request" : "origin_denied", value.name);
      assert.equal(value.sdk, 0); assert.equal(value.network, 0); assert.equal(value.cookies, 0);
      assert.equal(value.before, false);
      if (value.expected === 422) {
        assert.equal(value.native, value.app, value.name);
        assert.equal(value.after, true, "Canonical requests reach the existing bounded body validator.");
        assert.equal(value.callbackStatus, 307); assert.equal(value.callbackLocation, `${value.app}/start?google=unavailable`);
      } else {
        assert.equal(value.after, false); assert.equal(value.intact, true); assert.equal(value.cookieReads, 0);
        if (value.name.includes("origin")) {
          // Callback GET does not require an Origin header, but its native URL
          // must still match. Missing/foreign POST Origin never relaxes Start.
          assert.equal(value.callbackStatus, 307); assert.equal(value.callbackLocation, `${value.app}/start?google=unavailable`);
        } else { assert.equal(value.callbackStatus, 403); assert.equal(value.callbackLocation, null); }
      }
    }
    const canonical = results.find(value => value.name === "canonical")!;
    if (mode === "node") assert.equal(canonical.oldGetter, "match");
    if (mode === "edge_before_import") {
      assert.equal(canonical.matchingBrand, true); assert.equal(canonical.oldGetter, "getter_missing");
    }
    if (mode === "foreign_global_after_construction") {
      assert.equal(canonical.matchingBrand, false);
      assert.equal(canonical.oldGetter, "getter_threw", "Negative control reproduces the measured global-getter failure on the actual adapted request.");
      assert.equal(canonical.status, 422, "The legitimate framework request uses its correct intrinsic accessor without a normalized-URL fallback.");
    }
    const spoofed = results.find(value => value.name === "foreign_metadata_spoofed_public")!;
    assert.equal(spoofed.publicSpoofed, true); assert.equal(spoofed.native, "https://foreign.synthetic.invalid"); assert.equal(spoofed.status, 403);
  });
}
