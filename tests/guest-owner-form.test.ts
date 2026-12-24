import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

function flow(available: boolean) {
  const source = `const Module=require('node:module'),original=Module._load,slots=[],refs=[];let cursor=0,refCursor=0,calls=0,assigned=[];
  const jsx=(type,props)=>({type,props:props||{}}),react={useState(initial){const i=cursor++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;return[slots[i],v=>{slots[i]=typeof v==='function'?v(slots[i]):v}];},useRef(initial){const i=refCursor++;refs[i]??={current:initial};return refs[i]},useSyncExternalStore(){return true},useMemo(fn){return fn()},useEffect(){}};
  Module._load=function(name,...args){if(name==='react')return react;if(name==='react/jsx-runtime')return{jsx,jsxs:jsx};return original.call(this,name,...args)};const {GuestOwnerForm}=require('./components/onboarding/guest-owner-form.tsx');Module._load=original;
  const items=new Map;global.window={sessionStorage:{getItem:k=>items.get(k)||null,setItem:(k,v)=>items.set(k,v),removeItem:k=>items.delete(k)},location:{assign:url=>assigned.push(url)}};global.HTMLInputElement=class {};global.fetch=async()=>{calls++;return Response.json({status:'email_sent'})};process.env.NEXT_PUBLIC_SUPABASE_URL='https://synthetic.supabase.co';
  const root=GuestOwnerForm({googleAvailable:${available}}),render=()=>{cursor=0;refCursor=0;return root.type(root.props)},screen=t=>t.props.children,find=n=>Array.isArray(n)?n.map(find).find(Boolean):typeof n?.type==='function'&&n.type.name==='TimezoneSelect'?find(n.type(n.props)):n?.type==='input'||n?.type==='textarea'||n?.type==='select'?n:n?.props?find(n.props.children):undefined,control=t=>find(screen(t).props.children);
  (async()=>{let tree=render(),questions=[],prevented=0;questions.push(screen(tree).props.question);await screen(tree).props.onNext();tree=render();const validation=screen(tree).props.error;
   control(tree).props.onChange({target:{value:'Owner business'}});tree=render();tree.props.onKeyDown({key:'Enter',target:new HTMLInputElement,preventDefault(){prevented++}});tree=render();questions.push(screen(tree).props.question);
   control(tree).props.onChange({target:{value:'Owner supplied business description.'}});tree=render();await screen(tree).props.onNext();tree=render();questions.push(screen(tree).props.question);screen(tree).props.onBack();tree=render();const retained=control(tree).props.value;await screen(tree).props.onNext();tree=render();control(tree).props.onChange({target:{value:'America/Chicago'},currentTarget:{value:'America/Chicago'}});tree=render();await screen(tree).props.onNext();tree=render();questions.push(screen(tree).props.question);const before=calls;await screen(tree).props.onNext();tree=render();questions.push(screen(tree).props.question);const disabled=screen(tree).props.nextDisabled;control(tree).props.onChange({target:{value:'owner@synthetic.invalid'}});tree=render();await screen(tree).props.onNext();await new Promise(done=>setImmediate(done));tree=render();console.log(JSON.stringify({questions,validation,prevented,retained,before,calls,assigned,disabled,nextLabel:screen(tree).props.nextLabel,step:tree.props['data-guest-step'],busy:tree.props['aria-busy'],saved:JSON.parse([...items.values()][0]),error:screen(tree).props.error}));})().catch(()=>process.exitCode=1);`;
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--eval", source], { encoding: "utf8", timeout: 15000, maxBuffer: 200000 })) as { questions: string[]; validation: string; prevented: number; retained: string; before: number; calls: number; assigned: string[]; disabled: boolean; nextLabel: string; step: number; busy: boolean; saved: { values: Record<string, string>; step: number }; error: string };
}
test("actual guest form keeps basics and app selection local and sends email only after the final explicit action", () => {
  const result = flow(true);
  assert.deepEqual(result.questions, ["What is your business called?", "What does your business do?", "What timezone does your business use?", "Which apps does your business use?", "Where should we save your workspace?"]);
  assert.match(result.validation, /business name/); assert.equal(result.prevented, 1); assert.equal(result.retained, "Owner supplied business description.");
  assert.equal(result.before, 0); assert.equal(result.calls, 1); assert.equal(result.step, 4); assert.equal(result.busy, false); assert.equal(result.assigned.length, 0);
  assert.deepEqual(result.saved.values, { name: "Owner business", description: "Owner supplied business description.", timezone: "America/Chicago" }); assert.equal(result.saved.step, 4); assert.equal(result.nextLabel, "Email me a verification link");
});
test("unavailable Google cannot block provider-neutral setup or manufacture a connected state", () => {
  const result = flow(false);
  assert.equal(result.disabled, false); assert.equal(result.before, 0); assert.equal(result.calls, 1); assert.deepEqual(result.assigned, []); assert.equal(result.step, 4); assert.equal(result.saved.values.name, "Owner business");
  assert.equal(result.error, ""); assert.doesNotMatch(JSON.stringify(result.saved), /owner@synthetic.invalid|email|connected/);
});

// Execute the actual component's effect callbacks against an injected browser
// EventTarget and deferred transport. This is lifecycle protocol evidence, not
// proof that Chromium chose to place a page in its real back-forward cache.
function lifecycle(mode: "leave" | "late-response" | "late-error" | "unmount" | "hide-unmount") {
  const source = `const Module=require('node:module'),original=Module._load,slots=[],refs=[],effects=[];let cursor=0,refCursor=0,effectCursor=0,mounted=true,lateUpdates=0,writes=0;
  const jsx=(type,props)=>({type,props:props||{}}),react={useState(initial){const i=cursor++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;return[slots[i],v=>{if(!mounted)lateUpdates++;slots[i]=typeof v==='function'?v(slots[i]):v}];},useRef(initial){const i=refCursor++;refs[i]??={current:initial};return refs[i]},useSyncExternalStore(){return true},useEffect(callback,deps){const i=effectCursor++;if(!effects[i])effects[i]={callback,deps,run:false,cleanup:null};}};
  Module._load=function(name,...args){if(name==='react')return react;if(name==='react/jsx-runtime')return{jsx,jsxs:jsx};return original.call(this,name,...args)};const {GuestOwnerForm}=require('./components/onboarding/guest-owner-form.tsx');Module._load=original;
  const listeners=new Map,events=new EventTarget,items=new Map,requests=[],assigned=[],draft={version:1,draftId:'10000000-0000-4000-8000-000000000001',requestKey:'20000000-0000-4000-8000-000000000001',step:4,values:{name:'Synthetic owner',description:'Synthetic lifecycle acceptance business description.',timezone:'America/Chicago'},expiresAt:Date.now()+7200000};items.set('workstation:guest-owner:v1',JSON.stringify(draft));items.set('workstation:guest-app-intent:v1',JSON.stringify({version:1,draftId:draft.draftId,requestKey:draft.requestKey,providers:['google_workspace'],expiresAt:draft.expiresAt}));
  global.window={sessionStorage:{getItem:k=>items.get(k)||null,setItem:(k,v)=>{writes++;items.set(k,v)},removeItem:k=>items.delete(k)},addEventListener(name,fn){listeners.set(name,(listeners.get(name)||0)+1);events.addEventListener(name,fn)},removeEventListener(name,fn){listeners.set(name,(listeners.get(name)||0)-1);events.removeEventListener(name,fn)},location:{assign(url){assigned.push(url);dispatch('pagehide',false)}}};
  let storageUnchanged=true;function dispatch(name,persisted){const before=[...items],count=writes,e=new Event(name);Object.defineProperty(e,'persisted',{value:persisted});events.dispatchEvent(e);storageUnchanged&&=writes===count&&JSON.stringify([...items])===JSON.stringify(before)}
  global.fetch=(url,init)=>new Promise((resolve,reject)=>{requests.push({url,signal:init.signal,body:JSON.parse(init.body),resolve,reject})});process.env.NEXT_PUBLIC_SUPABASE_URL='https://synthetic.supabase.co';
  const walk=n=>Array.isArray(n)?n.flatMap(walk):n&&typeof n==='object'?[n,...walk(n.props?.children)]:[],startGoogle=t=>walk(t).find(n=>n.type==='button'&&n.props.children==='Sign in with Google').props.onClick();const root=GuestOwnerForm({googleAvailable:true}),render=()=>{cursor=0;refCursor=0;effectCursor=0;const tree=root.type(root.props);for(const effect of effects)if(!effect.run){effect.run=true;effect.cleanup=effect.callback()}return tree},screen=t=>t.props.children,view=t=>({busy:t.props['aria-busy'],pending:screen(t).props.pending,step:t.props['data-guest-step'],back:typeof screen(t).props.onBack==='function',error:screen(t).props.error}),turn=()=>new Promise(resolve=>setImmediate(resolve)),finish=(index,label)=>requests[index].resolve(Response.json({url:'https://synthetic.supabase.co/auth/v1/authorize?provider=google&fixture='+label}));
  const unmount=()=>{mounted=false;for(const effect of effects)effect.cleanup?.()},stages={};
  (async()=>{let tree=render();const initialListeners=[...listeners.values()].reduce((a,b)=>a+b,0);startGoogle(tree);tree=render();stages.pending=view(tree);dispatch('pageshow',false);tree=render();stages.normalShow=view(tree);
   if(${JSON.stringify(mode)}==='leave'){finish(0,'first');await turn();tree=render();stages.leaving=view(tree);dispatch('pageshow',false);tree=render();stages.normalAfterLeave=view(tree);dispatch('pageshow',true);tree=render();stages.restored=view(tree);const beforeRetry=requests.length;await turn();stages.noAutomaticRetry=requests.length===beforeRetry;startGoogle(tree);tree=render();stages.retry=view(tree);finish(1,'second');await turn();tree=render();dispatch('pageshow',true);tree=render();screen(tree).props.onBack();tree=render();stages.back=view(tree);unmount();}
   else if(${JSON.stringify(mode)}==='late-response'||${JSON.stringify(mode)}==='late-error'){dispatch('pagehide',true);const aborted=requests[0].signal.aborted;dispatch('pageshow',true);tree=render();stages.restored=view(tree);stages.aborted=aborted;const beforeRetry=requests.length;await turn();stages.noAutomaticRetry=requests.length===beforeRetry;startGoogle(tree);tree=render();stages.retry=view(tree);if(${JSON.stringify(mode)}==='late-error')requests[0].reject(new Error('Synthetic old transport failure'));else finish(0,'old');await turn();tree=render();stages.afterOld=view(tree);stages.assignedAfterOld=assigned.length;startGoogle(tree);tree=render();stages.callsAfterDuplicate=requests.length;finish(1,'new');await turn();tree=render();dispatch('pageshow',true);tree=render();screen(tree).props.onBack();tree=render();stages.back=view(tree);unmount();}
   else{if(${JSON.stringify(mode)}==='hide-unmount')dispatch('pagehide',true);unmount();dispatch('pageshow',true);finish(0,'unmounted');await turn();stages.aborted=requests[0].signal.aborted;}
   console.log(JSON.stringify({stages,initialListeners,remainingListeners:[...listeners.values()].reduce((a,b)=>a+b,0),lateUpdates,storageUnchanged,calls:requests.length,assigned,signalsAborted:requests.map(r=>r.signal.aborted),bodies:requests.map(r=>r.body),saved:JSON.parse(items.get('workstation:guest-owner:v1'))}));})().catch(error=>{console.error(error);process.exitCode=1});`;
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--eval", source], { encoding: "utf8", timeout: 15000, maxBuffer: 200000 })) as {
    stages: Record<string, { busy: boolean; pending: boolean; step: number; back: boolean; error: string } | boolean | number>;
    initialListeners: number; remainingListeners: number; lateUpdates: number; storageUnchanged: boolean; calls: number; assigned: string[]; signalsAborted: boolean[];
    bodies: { draftId: string; requestKey: string }[]; saved: { draftId: string; requestKey: string; step: number; values: Record<string, string> };
  };
}
function state(value: ReturnType<typeof lifecycle>, key: string) { const current = value.stages[key]; assert.ok(typeof current === "object"); return current; }
function kept(value: ReturnType<typeof lifecycle>) {
  assert.equal(value.storageUnchanged, true, "Page lifecycle events cannot rewrite local answers or generate replacement request IDs.");
  assert.equal(value.saved.draftId, "10000000-0000-4000-8000-000000000001"); assert.equal(value.saved.requestKey, "20000000-0000-4000-8000-000000000001");
  assert.deepEqual(value.saved.values, { name: "Synthetic owner", description: "Synthetic lifecycle acceptance business description.", timezone: "America/Chicago" });
  assert.ok(value.bodies.every(body => Object.keys(body).length === 2 && body.draftId === value.saved.draftId && body.requestKey === value.saved.requestKey));
  assert.equal(value.initialListeners, 2); assert.equal(value.remainingListeners, 0); assert.equal(value.lateUpdates, 0);
}
test("injected persisted pageshow restores a successfully leaving form for an explicit retry and Back without replacing its draft", () => {
  const result = lifecycle("leave");
  assert.equal(state(result, "leaving").busy, true); assert.equal(state(result, "normalAfterLeave").busy, true, "Normal pageshow cannot resume a pending navigation.");
  assert.equal(state(result, "restored").busy, false); assert.equal(state(result, "restored").pending, false); assert.equal(state(result, "restored").back, true); assert.equal(result.stages.noAutomaticRetry, true);
  assert.equal(state(result, "retry").busy, true); assert.equal(result.calls, 2); assert.equal(result.assigned.length, 2); assert.ok(result.assigned[0].endsWith("fixture=first")); assert.ok(result.assigned[1].endsWith("fixture=second"));
  assert.equal(state(result, "back").step, 3); assert.equal(result.saved.step, 3); kept(result);
});
test("pagehide aborts pending work and an old late success or finally cannot navigate or unlock a newer explicit request", () => {
  for (const mode of ["late-response", "late-error"] as const) {
    const result = lifecycle(mode);
    assert.equal(state(result, "normalShow").busy, true); assert.equal(result.stages.aborted, true); assert.equal(state(result, "restored").busy, false); assert.equal(result.stages.noAutomaticRetry, true);
    assert.equal(state(result, "retry").busy, true); assert.equal(state(result, "afterOld").busy, true); assert.equal(state(result, "afterOld").pending, true); assert.equal(state(result, "afterOld").error, "");
    assert.equal(result.stages.assignedAfterOld, 0); assert.equal(result.stages.callsAfterDuplicate, 2); assert.equal(result.calls, 2); assert.equal(result.assigned.length, 1); assert.ok(result.assigned[0].endsWith("fixture=new"));
    assert.equal(state(result, "back").step, 3); kept(result);
  }
});
test("actual component effect cleanup removes listeners, aborts pending work and ignores late responses after unmount", () => {
  for (const mode of ["unmount", "hide-unmount"] as const) {
    const result = lifecycle(mode);
    assert.equal(result.calls, 1); assert.deepEqual(result.assigned, []); assert.equal(result.stages.aborted, true); assert.equal(state(result, "normalShow").busy, true);
    assert.equal(result.saved.step, 4); kept(result);
  }
});

function neutral(mode: "send" | "unknown" | "unavailable" | "skip" | "google") {
  const source = `const Module=require('node:module'),original=Module._load,slots=[],refs=[];let cursor=0,refCursor=0;const calls=[],assigned=[];
  const jsx=(type,props)=>({type,props:props||{}}),react={useState(initial){const i=cursor++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;return[slots[i],v=>slots[i]=typeof v==='function'?v(slots[i]):v]},useRef(initial){const i=refCursor++;refs[i]??={current:initial};return refs[i]},useSyncExternalStore:()=>true,useEffect(){},useMemo:fn=>fn()};
  Module._load=function(name,...args){if(name==='react')return react;if(name==='react/jsx-runtime')return{jsx,jsxs:jsx};return original.call(this,name,...args)};const {GuestOwnerForm}=require('./components/onboarding/guest-owner-form.tsx');Module._load=original;
  const draft={version:1,draftId:'10000000-0000-4000-8000-000000000001',requestKey:'20000000-0000-4000-8000-000000000001',step:3,values:{name:'Owner business',description:'Owner supplied business description.',timezone:'US/Eastern'},expiresAt:Date.now()+7200000},items=new Map([['workstation:guest-owner:v1',JSON.stringify(draft)],['unrelated-private-draft','kept']]);
  global.window={sessionStorage:{getItem:k=>items.get(k)||null,setItem:(k,v)=>items.set(k,v),removeItem:k=>items.delete(k)},location:{assign:url=>assigned.push(url)}};global.fetch=async(url,init)=>{calls.push({url,body:JSON.parse(init.body)});if(${JSON.stringify(mode)}==='unknown')throw new Error('Synthetic lost reply');return url==='/auth/google/start'?Response.json({url:'https://synthetic.supabase.co/auth/v1/authorize?provider=google'}):Response.json({status:'email_sent'})};process.env.NEXT_PUBLIC_SUPABASE_URL='https://synthetic.supabase.co';
  const providers=[{key:'hubspot',label:'HubSpot',available:false},{key:'google_workspace',label:'Gmail & Google Calendar',available:true}],root=GuestOwnerForm({googleAvailable:${mode === "google"},emailAvailable:${mode !== "unavailable"},providers}),render=()=>{cursor=0;refCursor=0;return root.type(root.props)},screen=t=>t.props.children,walk=n=>Array.isArray(n)?n.flatMap(walk):n&&typeof n==='object'?[n,...walk(n.props?.children)]:[],text=n=>Array.isArray(n)?n.map(text).join(' '):n&&typeof n==='object'?text(n.props?.children):typeof n==='string'?n:'',google=t=>walk(t).find(n=>n.type==='button'&&text(n)==='Sign in with Google');
  (async()=>{let tree=render();const googleBefore=!!google(tree);for(const label of ['HubSpot','Gmail & Google Calendar']){const entry=walk(tree).find(n=>n.type==='label'&&text(n).trim().startsWith(label));walk(entry).find(n=>n.type==='input').props.onChange({target:{checked:true}});tree=render()}
  const before=calls.length,googleAfterChoices=!!google(tree),setupNeeded=text(tree).includes('Connection setup needed');slots.length=0;refs.length=0;tree=render();const restoredChecks=walk(tree).filter(n=>n.type==='input'&&n.props.type==='checkbox').map(n=>n.props.checked);
  if(${JSON.stringify(mode)}==='google'){await screen(tree).props.onNext();tree=render();google(tree).props.onClick();await new Promise(r=>setImmediate(r));tree=render()}
  else{if(${JSON.stringify(mode)}==='skip')screen(tree).props.onSkip();else await screen(tree).props.onNext();tree=render();screen(tree).props.onBack();tree=render();const backChecks=walk(tree).filter(n=>n.type==='input'&&n.props.type==='checkbox').map(n=>n.props.checked);await screen(tree).props.onNext();tree=render();walk(tree).find(n=>n.type==='input'&&n.props.type==='email').props.onChange({target:{value:'owner@synthetic.invalid'}});tree=render();await screen(tree).props.onNext();await new Promise(r=>setImmediate(r));tree=render();await screen(tree).props.onNext();await new Promise(r=>setImmediate(r));tree=render();}
  console.log(JSON.stringify({before,calls,assigned,googleBefore,googleAfterChoices,setupNeeded,restoredChecks,step:tree.props['data-guest-step'],disabled:screen(tree).props.nextDisabled,error:screen(tree).props.error,copy:text(tree),intent:JSON.parse(items.get('workstation:guest-app-intent:v1')),saved:JSON.parse(items.get('workstation:guest-owner:v1')),rawStorage:[...items.values()].join(' '),otherKept:items.get('unrelated-private-draft')}));})().catch(e=>{console.error(e);process.exitCode=1});`;
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--eval", source], { encoding: "utf8", timeout: 15000, maxBuffer: 200000 })) as { before: number; calls: { url: string; body: Record<string, string> }[]; assigned: string[]; googleBefore: boolean; googleAfterChoices: boolean; setupNeeded: boolean; restoredChecks: boolean[]; step: number; disabled: boolean; error: string; copy: string; intent: { providers: string[] }; saved: { draftId: string; requestKey: string; values: Record<string, string> }; rawStorage: string; otherKept: string };
}
test("actual app selection, Back, refresh and Skip are provider-neutral local intents without authentication or connection", () => {
  for (const mode of ["send", "skip"] as const) {
    const result = neutral(mode);
    assert.equal(result.before, 0); assert.equal(result.googleBefore, false); assert.equal(result.googleAfterChoices, false);
    assert.equal(result.setupNeeded, true); assert.deepEqual(result.restoredChecks, [true, true]);
    assert.deepEqual(result.intent.providers, mode === "skip" ? [] : ["hubspot", "google_workspace"]);
    assert.equal(result.calls.length, 1); assert.equal(result.calls[0].url, "/auth/setup/email"); assert.deepEqual(Object.keys(result.calls[0].body).sort(), ["draftId", "email", "requestKey"]);
    assert.equal(result.step, 4); assert.equal(result.disabled, true); assert.equal(result.error, ""); assert.match(result.copy, /Check your email/);
    assert.doesNotMatch(result.rawStorage, /owner@synthetic.invalid|email_sent|connected|accessToken/); assert.equal(result.saved.values.timezone, "US/Eastern"); assert.equal(result.otherKept, "kept"); assert.deepEqual(result.assigned, []);
  }
});
test("unavailable email and unknown send outcome retain all choices and cannot automatically retry", () => {
  const unavailable = neutral("unavailable"); assert.equal(unavailable.calls.length, 0); assert.equal(unavailable.step, 4); assert.equal(unavailable.disabled, true); assert.match(unavailable.error, /not available here yet/);
  const unknown = neutral("unknown"); assert.equal(unknown.calls.length, 1); assert.equal(unknown.disabled, true); assert.match(unknown.error, /could not be confirmed/);
  assert.deepEqual(unknown.intent.providers, ["hubspot", "google_workspace"]); assert.equal(unknown.saved.values.name, "Owner business"); assert.deepEqual(unknown.assigned, []);
});
test("Google starts only with a deliberate sign-in after selecting Google apps", () => {
  const result = neutral("google"); assert.equal(result.googleBefore, false); assert.equal(result.googleAfterChoices, false); assert.equal(result.before, 0); assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0].url, "/auth/google/start"); assert.deepEqual(Object.keys(result.calls[0].body).sort(), ["draftId", "requestKey"]); assert.equal(result.assigned.length, 1);
});
