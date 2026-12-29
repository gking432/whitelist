import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

type Receipt = { route: string; variant: string; dynamic: string; status: number; error: string | null;
  receivedOriginal: boolean; before: boolean; after: boolean; bodyIntact: boolean; location: string | null;
  diagnostic: string | null; sdk: number; network: number; };

function lifecycle(strictBrand: boolean): Receipt[] {
  const program = `
global.AsyncLocalStorage=require('node:async_hooks').AsyncLocalStorage;
process.env.GOOGLE_AUTH_ENABLED='false';
// This explicitly labelled model keeps the real Web Request transport and raw
// URL accessor, but gives the accessor an opaque JS private-field brand. Local
// Node's own accessor accepts Next's proxy; this model reproduces the measured
// deployed brand failure without claiming it is local Node's implementation.
if(${JSON.stringify(strictBrand)}){const Native=Request,nativeUrl=Object.getOwnPropertyDescriptor(Native.prototype,'url').get;global.Request=class StrictBrandedRequest extends Native{#brand=true;get url(){if(!this.#brand)throw new TypeError('Strict Web Request brand');return nativeUrl.call(this);}};}
const Module=require('node:module'),original=Module._load;let sdk=0,network=0;global.fetch=async()=>{network++;throw new Error('Closed lifecycle transport');};
Module._load=function(name,...args){const value=original.call(this,name,...args);if(name==='@supabase/supabase-js')return{...value,createClient:(...input)=>{sdk++;return value.createClient(...input);}};if(name==='@supabase/ssr')return{...value,createServerClient:(...input)=>{sdk++;return value.createServerClient(...input);}};return value;};
const {Readable}=require('node:stream'),{NodeNextRequest}=require('next/dist/server/base-http/node'),{NextRequestAdapter}=require('next/dist/server/web/spec-extension/adapters/next-request'),{addRequestMeta}=require('next/dist/server/request-meta'),{AppRouteRouteModule}=require('next/dist/server/route-modules/app-route/module');
const routes=[['/auth/google/start','POST',require('./app/auth/google/start/route.ts')],['/auth/google/callback','GET',require('./app/auth/google/callback/route.ts')],['/auth/setup/email','POST',require('./app/auth/setup/email/route.ts')]];Module._load=original;
const app='https://canonical.synthetic.invalid';
async function invoke(path,method,production,value){
 process.env.APP_URL=value.app??app;const expectedOrigin=process.env.APP_URL;
 const suffix=path+(method==='GET'?'?attempt=11111111-1111-4111-8111-111111111111&code=unused':'');
 const raw=Readable.from(method==='GET'?[]:['{}']);Object.assign(raw,{method,url:suffix,headers:{host:new URL(expectedOrigin).host,'x-forwarded-host':new URL(expectedOrigin).host,'x-forwarded-proto':new URL(expectedOrigin).protocol.slice(0,-1),'content-type':'application/json',...(value.origin===null?{}:{origin:value.origin??expectedOrigin})}});
 const node=new NodeNextRequest(raw);addRequestMeta(node,'initURL',value.nativeOrigin??expectedOrigin);
 const request=NextRequestAdapter.fromNodeNextRequest(node,new AbortController().signal);
 if(value.spoof){Object.defineProperty(request,'url',{value:expectedOrigin+suffix});Object.defineProperty(request,'nextUrl',{value:new URL(expectedOrigin+suffix)});}
 let receivedOriginal=false;
 const userland={...production,...(value.variant==='auto'?{dynamic:'auto'}:{}),[method]:incoming=>{receivedOriginal=incoming===request;return production[method](incoming);}};
 const mod=new AppRouteRouteModule({definition:{kind:'APP_ROUTE',page:path+'/route',pathname:path,filename:'route',bundlePath:'app'+path+'/route'},userland:()=>userland,distDir:'.next',relativeProjectDir:'.',resolvedPagePath:'app'+path+'/route.ts'});
 const before=request.bodyUsed,response=await mod.handle(request,{renderOpts:{supportsDynamicResponse:true,experimental:{},cacheComponents:false,onInstrumentationRequestError:async()=>{}},sharedContext:{buildId:'synthetic',deploymentId:'synthetic'},previewProps:{previewModeId:'synthetic'}}),after=request.bodyUsed;
 let error=null;if(response.headers.get('content-type')?.includes('application/json'))error=(await response.json()).error;
 return{route:path,variant:value.variant,dynamic:production.dynamic,status:response.status,error,receivedOriginal,before,after,bodyIntact:method==='GET'||after?true:(await request.text())==='{}',location:response.headers.get('location'),diagnostic:response.headers.get('x-google-onboarding-origin-check'),sdk,network};
}
(async()=>{const output=[];for(const [path,method,production] of routes){
 for(const value of [{variant:'auto'},{variant:'configured'},{variant:'127',app:'http://127.0.0.1:3000'},{variant:'IPv6',app:'http://[::1]:3000'},{variant:'foreign_native',nativeOrigin:'https://foreign.synthetic.invalid',spoof:true},{variant:'wrong_port',app:'http://127.0.0.1:3000',nativeOrigin:'http://127.0.0.1:3001'}])output.push(await invoke(path,method,production,value));
 if(method==='POST')for(const value of [{variant:'missing_origin',origin:null},{variant:'foreign_origin',origin:'https://foreign.invalid'}])output.push(await invoke(path,method,production,value));
 }process.stdout.write(JSON.stringify(output));})().catch(()=>{process.stderr.write('Actual Auth route lifecycle fixture failed');process.exitCode=1;});
`;
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--eval", program], { encoding: "utf8", timeout: 15000, maxBuffer: 100000 }));
}

for (const strictBrand of [false, true]) {
  test(`actual AppRouteRouteModule lifecycle ${strictBrand ? "strict-brand model" : "local native Request"} retains origin security on all Auth routes`, () => {
    const receipts = lifecycle(strictBrand);
    assert.equal(receipts.length, 22);
    for (const receipt of receipts) {
      assert.equal(receipt.dynamic, "force-dynamic", receipt.route);
      assert.equal(receipt.receivedOriginal, receipt.variant !== "auto", "The actual framework lifecycle must pass the original request only for the configured force-dynamic routes.");
      assert.equal(receipt.sdk, 0); assert.equal(receipt.network, 0); assert.equal(receipt.before, false);
      const denied = ["foreign_native", "wrong_port", "missing_origin", "foreign_origin"].includes(receipt.variant) || strictBrand && receipt.variant === "auto";
      if (denied) {
        assert.equal(receipt.status, 403, `${receipt.route}: ${receipt.variant}`); assert.equal(receipt.error, "origin_denied");
        assert.equal(receipt.after, false); assert.equal(receipt.bodyIntact, true); assert.equal(receipt.location, null);
        if (strictBrand && receipt.variant === "auto" && receipt.route === "/auth/google/start")
          assert.equal(receipt.diagnostic, "v1;configured=valid;native=getter_threw;request=match;next=match;header=match", "The labelled model reproduces the measured deployed failure through the real framework proxy.");
      } else if (receipt.route === "/auth/google/callback") {
        const origin = receipt.variant === "127" ? "http://127.0.0.1:3000" : receipt.variant === "IPv6" ? "http://[::1]:3000" : "https://canonical.synthetic.invalid";
        assert.equal(receipt.status, 307); assert.equal(receipt.location, `${origin}/start?google=unavailable`);
      } else {
        assert.equal(receipt.status, 422); assert.equal(receipt.error, "invalid_request"); assert.equal(receipt.after, true);
      }
    }
  });
}
