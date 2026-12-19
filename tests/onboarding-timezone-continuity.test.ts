import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

// Actual form handlers and the real native-select component, with only React
// hook scheduling/storage/server transport injected. This is not browser proof.
function forms() {
  const source = `const Module=require('node:module'),original=Module._load,slots=[];let cursor=0,serverCalls=0;
  const jsx=(type,props)=>({type,props:props||{}}),react={useState(initial){const i=cursor++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;return[slots[i],v=>slots[i]=typeof v==='function'?v(slots[i]):v]},useRef:v=>({current:v}),useEffect(){},useMemo:fn=>fn(),useSyncExternalStore:()=>true,useActionState:(fn,initial)=>[initial,()=>{},false]};
  Module._load=function(name,...args){if(name==='react')return react;if(name==='react/jsx-runtime')return{jsx,jsxs:jsx};if(name==='./actions')return{createFirstOwnerBusiness:async()=>{serverCalls++;throw new Error('No server call permitted')}};return original.call(this,name,...args)};
  const Guest=require('./components/onboarding/guest-owner-form.tsx').GuestOwnerForm,Owner=require('./app/start/first-owner-form.tsx').FirstOwnerForm;Module._load=original;
  const Native=Intl.DateTimeFormat;Intl.DateTimeFormat=function(...args){const formatter=new Native(...args);if(args.length===0)formatter.resolvedOptions=()=>({timeZone:'Pacific/Honolulu'});return formatter};
  const actor='10000000-0000-4000-8000-000000000001',key='20000000-0000-4000-8000-000000000001',draftId='30000000-0000-4000-8000-000000000001',results=[];
  const walk=n=>Array.isArray(n)?n.flatMap(walk):n&&typeof n==='object'?[n,...walk(n.props?.children)]:[],text=n=>Array.isArray(n)?n.map(text).join(' '):n&&typeof n==='object'?text(n.props?.children):typeof n==='string'?n:'';
  for(const kind of ['guest','owner'])for(const timezone of [null,'US/Eastern','UTC','Asia/Tokyo','','Invented/Place']){
   slots.length=0;cursor=0;const items=new Map,touched=[],ownKey=kind==='guest'?'workstation:guest-owner:v1':'workstation:first-owner:v1:'+actor;
   const storage={getItem:k=>{touched.push(k);return items.get(k)||null},setItem:(k,v)=>{touched.push(k);items.set(k,v)},removeItem:k=>{touched.push(k);items.delete(k)}};global.window={sessionStorage:storage};
   const saved={version:1,requestKey:key,step:2,values:{name:'Owner supplied name',description:'Owner supplied business description.',timezone:timezone||''},expiresAt:Date.now()+7200000,...(kind==='guest'?{draftId}:{scopeKey:actor})};
   items.set('workstation:first-owner:v1:40000000-0000-4000-8000-000000000001','Other actor private draft');if(timezone!==null)items.set(ownKey,JSON.stringify(saved));
   const root=kind==='guest'?Guest({googleAvailable:false}):Owner({requestKey:key,draftScopeKey:actor}),render=()=>{cursor=0;return root.type(root.props)},screen=t=>walk(t).find(n=>n.type?.name==='QuestionScreen'),control=t=>{const node=walk(screen(t).props.children).find(n=>n.type==='textarea'||n.type==='input'||n.type?.name==='TimezoneSelect');return typeof node.type==='function'?node.type(node.props):node};
   let tree=render();const initial=structuredClone(slots[0]);while(screen(tree).props.step<3){const node=control(tree);node.props.onChange({target:{value:node.type==='textarea'?'Owner supplied business description.':'Owner supplied name'}});tree=render();screen(tree).props.onNext();tree=render()}
   const native=control(tree),label=walk(screen(tree).props.children).find(n=>n.type==='label'),hidden=walk(tree).filter(n=>n.type==='input'&&n.props.name==='timezone');
   const beforeIds={requestKey:slots[0].requestKey,draftId:slots[0].draftId,scopeKey:slots[0].scopeKey};native.props.onChange({currentTarget:{value:'Europe/Paris'}});tree=render();screen(tree).props.onBack();tree=render();screen(tree).props.onNext();tree=render();const after=control(tree).props.value;
   if(kind==='guest'){screen(tree).props.onNext();tree=render();screen(tree).props.onNext();tree=render()}
   const finalPhase=screen(tree).props.phase,finalTotal=screen(tree).props.total,nextPhase=text(screen(tree).props.children);slots.length=0;tree=render();const refreshTimezone=slots[0].values.timezone;results.push({refreshTimezone,kind,savedTimezone:timezone,initialTimezone:initial.values.timezone,type:native.type,labelMatches:label.props.htmlFor===native.props.id,required:native.props.required,visibleName:native.props.name||null,hiddenTimezoneCount:hidden.length,after,phase:finalPhase,total:finalTotal,nextPhase,idsPreserved:JSON.stringify(beforeIds)===JSON.stringify({requestKey:slots[0].requestKey,draftId:slots[0].draftId,scopeKey:slots[0].scopeKey}),onlyOwnStorage:touched.every(k=>k===ownKey||kind==='guest'&&k==='workstation:guest-app-intent:v1'),serverCalls});
  }console.log(JSON.stringify(results));`;
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--eval", source], { encoding: "utf8", timeout: 15000, maxBuffer: 250000 })) as { kind: string; savedTimezone: string | null; initialTimezone: string; refreshTimezone: string; type: string; labelMatches: boolean; required: boolean; visibleName: string | null; hiddenTimezoneCount: number; after: string; phase: string; total: number; nextPhase: string; idsPreserved: boolean; onlyOwnStorage: boolean; serverCalls: number }[];
}

test("both real forms expose the same native timezone select and preserve valid saved aliases before using a browser default", () => {
  for (const result of forms()) {
    assert.equal(result.initialTimezone, result.savedTimezone && !["Invented/Place"].includes(result.savedTimezone) ? result.savedTimezone : "Pacific/Honolulu");
    assert.equal(result.type, "select"); assert.equal(result.labelMatches, true); assert.equal(result.required, true);
    assert.equal(result.visibleName, null); assert.equal(result.hiddenTimezoneCount, result.kind === "owner" ? 1 : 0, "Authenticated submission keeps one canonical hidden timezone value.");
    assert.equal(result.after, "Europe/Paris"); assert.equal(result.refreshTimezone, "Europe/Paris"); assert.equal(result.idsPreserved, true); assert.equal(result.onlyOwnStorage, true); assert.equal(result.serverCalls, 0);
    assert.equal(result.phase, "About your business"); assert.equal(result.total, result.kind === "guest" ? 5 : 3);
    assert.match(result.nextPhase, result.kind === "guest" ? /connect apps.*personal assistant.*review facts.*permissions/ : /apps,.*personal assistant,.*facts.*permissions/);
  }
});

test("draft constructors accept validated UTC and aliases but cannot manufacture a valid zone from a plausible-looking string", async () => {
  const { newFirstOwnerDraft } = await import("../components/onboarding/first-owner-draft.ts");
  const { newGuestOwnerDraft } = await import("../components/onboarding/guest-owner-draft.ts");
  const actor = "10000000-0000-4000-8000-000000000001", key = "20000000-0000-4000-8000-000000000001";
  for (const timezone of ["UTC", "US/Eastern", "America/Chicago"]) {
    assert.equal(newFirstOwnerDraft(actor, key, Date.now(), timezone).values.timezone, timezone);
    assert.equal(newGuestOwnerDraft(actor, key, Date.now(), timezone).values.timezone, timezone);
  }
  for (const timezone of ["Invented/Place", "", "UTC\u0000"]) {
    assert.equal(newFirstOwnerDraft(actor, key, Date.now(), timezone).values.timezone, "");
    assert.equal(newGuestOwnerDraft(actor, key, Date.now(), timezone).values.timezone, "");
  }
});

test("actual verified handoff preserves original or new-tab answers until a confirmed exact-scope result", () => {
  for (const freshTab of [false, true]) {
  const source = `const Module=require('node:module'),original=Module._load,slots=[],effects=[];let cursor=0,state={status:'idle'},serverState=state,clientAction,actionCalls=0;const routes=[];
  const jsx=(type,props)=>({type,props:props||{}}),react={useState(initial){const i=cursor++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;return[slots[i],()=>{}]},useSyncExternalStore:()=>true,useEffect:fn=>effects.push(fn),useActionState:fn=>{clientAction=fn;return[state,()=>{},false]}};
  Module._load=function(name,...args){if(name==='react')return react;if(name==='react/jsx-runtime')return{jsx,jsxs:jsx};if(name==='next/navigation')return{useRouter:()=>({replace:url=>routes.push(url)})};if(name==='next/link')return{__esModule:true,default:'a'};if(name==='./google-actions')return{completeGoogleWorkspace:async()=>{actionCalls++;return serverState}};return original.call(this,name,...args)};
  const {GoogleWorkspaceHandoff}=require('./app/start/google-handoff.tsx');Module._load=original;
  const actor='10000000-0000-4000-8000-000000000001',draftId='20000000-0000-4000-8000-000000000001',requestKey='30000000-0000-4000-8000-000000000001',attemptId='40000000-0000-4000-8000-000000000001',key='workstation:guest-owner:v1';
  const draft={version:1,draftId,requestKey,step:3,values:{name:'Owner supplied name',description:'Owner supplied description before sign-in.',timezone:'US/Eastern'},expiresAt:Date.now()+7200000},items=new Map([[key,JSON.stringify(draft)]]),storage={getItem:k=>items.get(k)||null,setItem:(k,v)=>items.set(k,v),removeItem:k=>items.delete(k)};const sharedItems=new Map(),localStorage={getItem:k=>sharedItems.get(k)||null,setItem:(k,v)=>sharedItems.set(k,v),removeItem:k=>sharedItems.delete(k)};global.window={sessionStorage:storage,localStorage};if(${freshTab}){require('./components/onboarding/email-tab-draft.ts').keepEmailTabDraft(localStorage,{...draft,step:4},['hubspot']);items.clear()}else items.set('workstation:guest-app-intent:v1',JSON.stringify({version:1,draftId,requestKey,providers:['hubspot'],expiresAt:draft.expiresAt}));
  const walk=n=>Array.isArray(n)?n.flatMap(walk):n&&typeof n==='object'?[n,...walk(n.props?.children)]:[],text=n=>Array.isArray(n)?n.map(text).join(' '):n&&typeof n==='object'?text(n.props?.children):typeof n==='string'?n:'';
  const props={mode:'create',actorId:actor,attemptId,draftId,requestKey,identityProvider:'email',handoffProof:'sealed-protocol-fixture'},render=()=>{cursor=0;effects.length=0;const wrapper=GoogleWorkspaceHandoff(props),tree=wrapper.type(wrapper.props);for(const fn of effects)fn();return tree};
  const initial=render(),screen=walk(initial).find(n=>n.type?.name==='QuestionScreen'),payload=Object.fromEntries(walk(initial).filter(n=>n.type==='input').map(n=>[n.props.name,n.props.value])),before=items.get(key);
  (async()=>{const beforeCalls=actionCalls;serverState={status:'error',message:'The saved result could not be confirmed.'};state=await clientAction(state,new FormData());const uncertain=render(),afterUnknown=items.get(key),blocked=walk(uncertain).find(n=>n.type?.name==='QuestionScreen').props.nextDisabled;
  serverState={status:'complete',destination:'/client/onboarding',scopeKey:'70000000-0000-4000-8000-000000000001:60000000-0000-4000-8000-000000000001',clearGuest:true};state=await clientAction(state,new FormData());render();const wrongScopeKept=(${freshTab}?sharedItems.has('workstation:email-setup-draft:v1'):items.has(key)&&items.has('workstation:guest-app-intent:v1'))&&routes.length===0;serverState={...serverState,scopeKey:actor+':60000000-0000-4000-8000-000000000001'};state=await clientAction(state,new FormData());render();const cleared=!items.has(key)&&!sharedItems.has('workstation:email-setup-draft:v1'),bound=JSON.parse(items.get('workstation:guest-app-intent:v1:'+serverState.scopeKey));
  items.set(key,JSON.stringify({...draft,draftId:'50000000-0000-4000-8000-000000000001'}));render();const newerKept=items.has(key);
  console.log(JSON.stringify({marker:initial.props['data-workspace-handoff'],legacyMarker:initial.props['data-google-workspace-handoff'],phase:screen.props.phase,total:screen.props.total,nextPhase:text(screen.props.children),payload,beforeUnknownUnchanged:before===afterUnknown,blocked,cleared,newerKept,beforeCalls,wrongScopeKept,bound,actionCalls,routes}));})().catch(e=>{console.error(e);process.exitCode=1});`;
  const result = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--eval", source], { encoding: "utf8", timeout: 15000, maxBuffer: 200000 })) as { marker: string; legacyMarker: string; phase: string; total: number; nextPhase: string; payload: Record<string, string>; beforeUnknownUnchanged: boolean; blocked: boolean; cleared: boolean; newerKept: boolean; beforeCalls: number; wrongScopeKept: boolean; bound: {providers: string[]}; actionCalls: number; routes: string[] };
  assert.equal(result.phase, "About your business"); assert.equal(result.total, 5); assert.equal(result.marker, "create"); assert.equal(result.legacyMarker, "create");
  assert.match(result.nextPhase, /initial questions are only the first part/); assert.match(result.nextPhase, /apps,.*personal assistant,.*facts.*permissions/);
  assert.equal(result.payload.description, "Owner supplied description before sign-in."); assert.equal(result.payload.timezone, "US/Eastern"); assert.equal(result.payload.identityProvider, "email"); assert.equal(result.payload.handoffProof, "sealed-protocol-fixture");
  assert.equal(result.beforeUnknownUnchanged, true); assert.equal(result.blocked, true); assert.equal(result.beforeCalls, 0); assert.equal(result.actionCalls, 3); assert.equal(result.wrongScopeKept, true); assert.deepEqual(result.bound.providers, ["hubspot"]);
  assert.equal(result.cleared, true); assert.equal(result.newerKept, true); assert.ok(result.routes.every(route => route === "/client/onboarding"));
  }
});
