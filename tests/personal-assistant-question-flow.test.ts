import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

type Scenario = { step?: string; preferences?: { answer: string; assistant: string | null; connectIntent?: string }; failPreference?: 409 | 503; deferPreferenceReads?: number[]; deferContextReads?: number[] };
function exercise<T>(scenario: Scenario, body: string, legacyNonblockingRead = false): T {
  // Restore only the former nonblocking read behavior as a negative control.
  // The actual component handlers, schema and closed transport stay identical.
  const actual = readFileSync(new URL("../components/onboarding/business-onboarding-wizard.tsx", import.meta.url), "utf8");
  const legacy = legacyNonblockingRead ? actual
    .replace("busy || loading || auxiliaryLoading || auxiliaryFailed || reloadRequired", "busy || loading || reloadRequired")
    .replace("pending={busy || loading || auxiliaryLoading}", "pending={busy || loading}") : null;
  if (legacy !== null) assert.notEqual(legacy, actual, "The negative control must restore the former nonblocking read.");
  const source = `
// Inject transport and deterministic hook scheduling, execute the actual wizard
// handlers and real preference schema. This is component behavior, not DB proof.
const Module=require('node:module'),original=Module._load,scenario=${JSON.stringify(scenario)},legacy=${JSON.stringify(legacy)};
const contract=require('./lib/personal-assistant/preferences-contract.ts');
const slots=[],effects=[],pendingReads=[];let cursor=0,dirty=false,tree,failed=false,preferenceReads=0,contextReads=0;const calls=[];
async function deferRead(kind,index){if(scenario[kind==='preference'?'deferPreferenceReads':'deferContextReads']?.includes(index))await new Promise(resolve=>pendingReads.push({kind,index,resolve}));}
class RequestError extends Error{constructor(status,message){super(message);this.status=status;}}
const same=(a,b)=>a&&b&&a.length===b.length&&a.every((v,i)=>Object.is(v,b[i]));
const react={useSyncExternalStore:()=>"",useId(){return'id-'+cursor++},useState(initial){const i=cursor++;if(!(i in slots))slots[i]=typeof initial==='function'?initial():initial;return[slots[i],v=>{const next=typeof v==='function'?v(slots[i]):v;if(!Object.is(slots[i],next)){slots[i]=next;dirty=true}}]},useRef(value){const i=cursor++;return slots[i]??=( {current:value})},useCallback(fn,deps){const i=cursor++;if(!same(slots[i]?.deps,deps))slots[i]={deps,fn};return slots[i].fn},useEffect(fn,deps){const i=cursor++,prior=slots[i];if(!same(prior?.deps,deps)){slots[i]={deps,cleanup:prior?.cleanup};effects.push(()=>{prior?.cleanup?.();slots[i].cleanup=fn()})}}};
const jsx=(type,props)=>({type,props:props||{}}),QuestionScreen=()=>null;
let snapshot={available:true,canEdit:true,profileRevision:'a'.repeat(32),answers:{description:'Owner supplied facts.'},progress:{revision:0,step:scenario.step||'connections',skipped:[],finished:false}};
let pref=contract.personalAssistantSnapshot({available:true,canEdit:true,preferences:{...(scenario.preferences||{answer:'unanswered',assistant:null}),revision:3}});
const onboarding={OnboardingRequestError:RequestError,onboardingConnectionNotice:()=>null,loadBusinessOnboarding:async()=>{calls.push({kind:'progress_get'});return structuredClone(snapshot)},loadOnboardingConnections:async()=>({apps:[],providers:[],canWrite:true}),loadOnboardingContext:async()=>{await deferRead('context',++contextReads);return{revision:'context',canWrite:true,facts:[]}},confirmOnboardingContext:async()=>{throw new Error('No review mutation in assistant tests')},startOnboardingConnection:async()=>{throw new Error('No provider connection in assistant tests')},saveBusinessOnboarding:async(scope,input)=>{calls.push({kind:'progress',input:structuredClone(input)});const step=input.action==='skip'?{connections:'assistant',assistant:'review',assistant_choice:'review',assistant_connect:'review'}[input.step]:input.step;snapshot={...snapshot,progress:{...snapshot.progress,revision:snapshot.progress.revision+1,step}};return{snapshot:structuredClone(snapshot)}}};
const preferences={PersonalAssistantRequestError:RequestError,loadPersonalAssistantPreference:async()=>{calls.push({kind:'preference_get'});const value=structuredClone(pref);await deferRead('preference',++preferenceReads);return value},savePersonalAssistantPreference:async(scope,input)=>{calls.push({kind:'preference',input:structuredClone(input)});contract.PersonalAssistantSaveSchema.parse(input);if(scenario.failPreference&&!failed){failed=true;if(scenario.failPreference===503)pref=contract.personalAssistantSnapshot({available:true,canEdit:true,preferences:{...input.settings,revision:input.revision+1}});throw new RequestError(scenario.failPreference,'Synthetic saved result requires reload')};pref=contract.personalAssistantSnapshot({available:true,canEdit:true,preferences:{...input.settings,revision:input.revision+1}});return structuredClone(pref)}};
Module._load=function(name,...args){if(legacy&&name==='./components/onboarding/business-onboarding-wizard.tsx'){const filename=require.resolve(name),child=new Module(filename,module);child.filename=filename;child.paths=Module._nodeModulePaths(require('node:path').dirname(filename));const ts=require('typescript');child._compile(ts.transpileModule(legacy,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,filename);return child.exports;}if(name==='react')return react;if(name==='react/jsx-runtime')return{jsx,jsxs:jsx};if(name==='next/link')return{__esModule:true,default:'Link'};if(name==='next/navigation')return{useRouter:()=>({push:()=>calls.push({kind:'open_workspace'})})};if(name==='./question-screen')return{QuestionScreen};if(name==='./onboarding-client')return onboarding;if(name==='../../lib/personal-assistant/preferences-client.ts')return preferences;return original.call(this,name,...args)};
const {BusinessOnboardingWizard}=require('./components/onboarding/business-onboarding-wizard.tsx');Module._load=original;
global.fetch=async()=>{throw new Error('Closed component fixture blocked network')};
const outer=BusinessOnboardingWizard({scopeKey:'11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222',businessName:'Existing business'});
const render=()=>{cursor=0;tree=outer.type(outer.props);return tree};
const nodes=(node,out=[])=>{if(Array.isArray(node))node.forEach(n=>nodes(n,out));else if(node&&typeof node==='object'){out.push(node);nodes(node.props?.children,out)}return out};
const text=node=>typeof node==='string'?node:Array.isArray(node)?node.map(text).join(''):node&&typeof node==='object'?text(node.props?.children):'';
const screen=()=>nodes(tree).find(node=>node.type===QuestionScreen).props;
async function flush(){let stable=0;for(let i=0;i<40;i++){dirty=false;render();while(effects.length)effects.shift()();await new Promise(resolve=>setImmediate(resolve));if(!dirty&&!effects.length){if(++stable===2)return}else stable=0}throw new Error('Component failed to settle')}
async function remount(){slots.length=0;effects.length=0;await flush()}
async function releaseRead(kind,index){const pending=pendingReads.find(read=>read.kind===kind&&read.index===index);if(!pending)throw new Error('Missing deferred read');pending.resolve();await flush()}
function controls(node,disabled=false,out=[]){if(Array.isArray(node))node.forEach(child=>controls(child,disabled,out));else if(node&&typeof node==='object'){const blocked=disabled||!!node.props.disabled;if(node.type==='label'){const input=nodes(node).find(child=>child.type==='input');if(input)out.push({label:text(node),disabled:blocked||!!input.props.disabled,checked:!!input.props.checked})}controls(node.props.children,blocked,out)}return out}
async function choose(label){const target=nodes(tree).find(n=>n.type==='label'&&text(n)===label),input=target&&nodes(target).find(n=>n.type==='input');if(!input?.props.onChange)throw new Error('Missing requested choice');input.props.onChange({target:{checked:true}});await flush()}
async function click(kind){const handler=kind==='reload'?nodes(tree).find(n=>n.type==='button'&&text(n)==='Reload saved setup')?.props.onClick:screen()[kind];if(!handler)throw new Error('Missing requested control');handler();await flush()}
const observed=()=>({step:tree.props['data-onboarding-step'],question:screen().question,pending:screen().pending,choices:controls(tree),nextDisabled:screen().nextDisabled,error:screen().error,notice:screen().notice,backAvailable:!!screen().onBack,skipAvailable:!!screen().onSkip,preferences:pref.preferences,connection:pref.connection,calls:structuredClone(calls),labels:nodes(tree).filter(n=>n.type==='label').map(text)});
(async()=>{await flush();${body}})().catch(()=>{process.stderr.write('Assistant component fixture failed');process.exitCode=1});`;
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--eval", source], { encoding: "utf8", timeout: 15000, maxBuffer: 200000 })) as T;
}
type Result = { step: string; question: string; pending: boolean; choices: { label: string; disabled: boolean; checked: boolean }[]; nextDisabled: boolean; error: string; notice: string; backAvailable: boolean; skipAvailable: boolean; labels: string[]; preferences: { answer: string; assistant: string | null; connectIntent: string; revision: number }; connection: { state: string; canChat: boolean }; calls: { kind: string; input?: { key: string; revision: number; settings?: { assistant: string | null; connectIntent: string }; action?: string; step?: string } }[] };

test("a delayed connect-step read blocks stale choices until the current saved preference arrives", () => {
  const value = exercise<{ waiting: Result; guarded: Result; selected: Result; saved: Result }>({ step: "assistant_choice", preferences: { answer: "yes", assistant: "muse" }, deferPreferenceReads: [2] }, `
await choose('Grok');await click('onNext');const waiting=observed();await click('onNext');const guarded=observed();
await releaseRead('preference',2);await choose('Not now');const selected=observed();await click('onNext');console.log(JSON.stringify({waiting,guarded,selected,saved:observed()}));`);
  assert.equal(value.waiting.step, "assistant_connect");
  assert.equal(value.waiting.pending, true);
  assert.equal(value.waiting.nextDisabled, true);
  assert.ok(value.waiting.choices.every(choice => choice.disabled), "A preceding assistant value must not make the new question interactive.");
  assert.deepEqual(value.guarded.calls, value.waiting.calls, "Even a stale event handler cannot advance or save before the read finishes.");
  assert.equal(value.selected.pending, false);
  assert.equal(value.selected.nextDisabled, false);
  assert.ok(value.selected.choices.some(choice => choice.label === "Not now" && choice.checked && !choice.disabled));
  assert.equal(value.saved.step, "review");
  assert.equal(value.saved.preferences.assistant, "grok");
  assert.equal(value.saved.preferences.connectIntent, "not_now");
  assert.equal(value.saved.calls.filter(call => call.kind === "preference").length, 2, "Only the explicit choice and explicit intent are saved.");
});

test("the former nonblocking auxiliary read erases a checked intent and disables Next", () => {
  const value = exercise<{ waiting: Result; selected: Result; overwritten: Result }>({ step: "assistant_choice", preferences: { answer: "yes", assistant: "muse" }, deferPreferenceReads: [2] }, `
await choose('Grok');await click('onNext');const waiting=observed();await choose('Not now');const selected=observed();await releaseRead('preference',2);console.log(JSON.stringify({waiting,selected,overwritten:observed()}));`, true);
  assert.equal(value.waiting.pending, false);
  assert.ok(value.waiting.choices.every(choice => !choice.disabled));
  assert.equal(value.selected.nextDisabled, false);
  assert.ok(value.selected.choices.some(choice => choice.label === "Not now" && choice.checked));
  assert.equal(value.overwritten.nextDisabled, true, "The negative control reproduces the exact checked-answer-to-disabled-Next failure.");
  assert.ok(value.overwritten.choices.every(choice => !choice.checked));
  assert.equal(value.overwritten.calls.filter(call => call.kind === "preference").length, 1);
});

test("Back to assistant choice and the next connection question each await their own read", () => {
  const value = exercise<{ back: Result; connect: Result; saved: Result }>({ step: "assistant_connect", preferences: { answer: "yes", assistant: "muse" }, deferPreferenceReads: [2, 3] }, `
await click('onBack');const back=observed();await releaseRead('preference',2);await choose('Grok');await click('onNext');const connect=observed();await releaseRead('preference',3);await choose('Yes');await click('onNext');console.log(JSON.stringify({back,connect,saved:observed()}));`);
  for (const question of [value.back, value.connect]) {
    assert.equal(question.pending, true);
    assert.equal(question.nextDisabled, true);
    assert.ok(question.choices.length > 0 && question.choices.every(choice => choice.disabled));
  }
  assert.equal(value.back.step, "assistant_choice");
  assert.equal(value.connect.step, "assistant_connect");
  assert.equal(value.saved.step, "review");
  assert.equal(value.saved.preferences.assistant, "grok");
  assert.equal(value.saved.preferences.connectIntent, "yes");
});

test("returning from permissions invalidates the earlier review read", () => {
  const value = exercise<{ waiting: Result; guarded: Result; ready: Result; advanced: Result }>({ step: "review", deferContextReads: [2] }, `
await click('onNext');await click('onBack');const waiting=observed();await click('onNext');const guarded=observed();await releaseRead('context',2);const ready=observed();await click('onNext');console.log(JSON.stringify({waiting,guarded,ready,advanced:observed()}));`);
  assert.equal(value.waiting.step, "review");
  assert.equal(value.waiting.pending, true);
  assert.equal(value.waiting.nextDisabled, true);
  assert.deepEqual(value.guarded.calls, value.waiting.calls);
  assert.equal(value.ready.pending, false);
  assert.equal(value.ready.nextDisabled, false);
  assert.equal(value.advanced.step, "permissions");
});

test("a saved Yes visibly acknowledges the request without claiming a connection", () => {
  const value = exercise<Result>({ step: "assistant_connect", preferences: { answer: "yes", assistant: "muse" } }, `await choose('Yes');await click('onNext');console.log(JSON.stringify(observed()));`);
  assert.equal(value.step, "review");
  assert.match(value.notice, /request saved.*not connected.*No business data has been shared/s);
  assert.equal(value.connection.state, "unavailable");
});

test("centered assistant selection saves before the separate connection-intent question and review", () => {
  const result = exercise<{ use: Result; choice: Result; connect: Result; saved: Result }>({}, `
await click('onNext');const use=observed();await choose('Yes');await click('onNext');const choice=observed();await choose('Muse');await click('onNext');const connect=observed();await choose('Not now');await click('onNext');console.log(JSON.stringify({use,choice,connect,saved:observed()}));`);
  assert.equal(result.use.question, "Do you use a personal assistant?"); assert.equal(result.choice.question, "Which assistant do you use?");
  assert.equal(result.connect.question, "Do you want to connect it to this app?"); assert.equal(result.connect.nextDisabled, true);
  assert.equal(result.connect.preferences.assistant, "muse"); assert.equal(result.connect.preferences.connectIntent, "unanswered");
  assert.equal(result.saved.step, "review"); assert.equal(result.saved.preferences.connectIntent, "not_now");
  assert.equal(result.saved.connection.state, "unavailable"); assert.equal(result.saved.connection.canChat, false);
  const mutations = result.saved.calls.filter(call => call.kind === "preference" || call.kind === "progress");
  assert.deepEqual(mutations.map(call => call.kind === "preference" ? call.input?.settings?.connectIntent : call.input?.step), ["assistant", "assistant_choice", "unanswered", "assistant_connect", "not_now", "review"]);
});

test("No chooses no assistant, and use/choice Skip retains an existing private choice", () => {
  const no = exercise<Result>({ step: "assistant" }, `await choose('No');await click('onNext');console.log(JSON.stringify(observed()));`);
  assert.equal(no.step, "review"); assert.equal(no.preferences.answer, "no"); assert.equal(no.preferences.assistant, null); assert.equal(no.preferences.connectIntent, "unanswered");
  for (const step of ["assistant", "assistant_choice"]) {
    const skipped = exercise<Result>({ step, preferences: { answer: "yes", assistant: "grok", connectIntent: "yes" } }, `await click('onSkip');console.log(JSON.stringify(observed()));`);
    assert.equal(skipped.step, "review"); assert.equal(skipped.preferences.assistant, "grok"); assert.equal(skipped.preferences.connectIntent, "yes");
    assert.equal(skipped.calls.filter(call => call.kind === "preference").length, 0);
  }
});

test("connect Skip saves skipped intent, while Back and reload preserve the actual selected assistant", () => {
  const result = exercise<{ initial: Result; afterBack: Result; connect: Result; saved: Result; beforeReload: number }>({ step: "assistant_connect", preferences: { answer: "yes", assistant: "muse" } }, `
const initial=observed();await click('onBack');const afterBack=observed();await choose('Grok');await click('onNext');const beforeReload=calls.filter(call=>call.kind==='preference').length;await remount();const connect=observed();await click('onSkip');console.log(JSON.stringify({initial,afterBack,connect,saved:observed(),beforeReload}));`);
  assert.equal(result.initial.preferences.connectIntent, "unanswered"); assert.equal(result.afterBack.step, "assistant_choice");
  assert.equal(result.connect.step, "assistant_connect"); assert.equal(result.connect.preferences.assistant, "grok");
  assert.equal(result.connect.calls.filter(call => call.kind === "preference").length, result.beforeReload, "Remount reads the saved choice without saving automatically.");
  assert.equal(result.saved.preferences.connectIntent, "skipped"); assert.equal(result.saved.step, "review");
  const last = result.saved.calls.filter(call => call.kind === "preference" || call.kind === "progress").slice(-2);
  assert.equal(last[0].input?.settings?.connectIntent, "skipped"); assert.equal(last[1].input?.action, "skip"); assert.equal(last[1].input?.step, "assistant_connect");
});

test("legacy workstation preference can skip a saved connection step without forcing an external assistant", () => {
  const result = exercise<Result>({ step: "assistant_connect", preferences: { answer: "no", assistant: "workstation" } }, `const before=observed();if(!before.nextDisabled)throw new Error('No external choice must block Next');await click('onSkip');console.log(JSON.stringify(observed()));`);
  assert.equal(result.step, "review"); assert.equal(result.preferences.assistant, "workstation"); assert.equal(result.preferences.connectIntent, "unanswered");
  assert.equal(result.calls.filter(call => call.kind === "preference").length, 0);
});

test("conflict and lost preference replies freeze progress until explicit reload, with no automatic retry", () => {
  for (const failPreference of [409, 503] as const) {
    const result = exercise<{ failed: Result; reloaded: Result; count: number }>({ step: "assistant_choice", failPreference }, `
await choose('Muse');await click('onNext');const failed=observed();await flush();const count=calls.filter(call=>call.kind==='preference').length;await click('reload');console.log(JSON.stringify({failed,reloaded:observed(),count}));`);
    assert.equal(result.failed.step, "assistant_choice"); assert.equal(result.failed.nextDisabled, true); assert.match(result.failed.error, /requires reload/);
    assert.equal(result.count, 1); assert.equal(result.failed.calls.filter(call => call.kind === "progress").length, 0);
    assert.equal(result.reloaded.calls.filter(call => call.kind === "preference").length, 1); assert.equal(result.reloaded.step, "assistant_choice");
    if (failPreference === 503) assert.equal(result.reloaded.preferences.assistant, "muse", "A committed choice is read back without repeating its save.");
  }
});
