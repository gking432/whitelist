import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

function evaluate<T>(source: string): T {
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--eval", source], { encoding: "utf8", timeout: 15000, maxBuffer: 200000 })) as T;
}

test("actual native selector preserves labels, error associations and exact legacy values without duplicate form names", () => {
  const result = evaluate<{ html: string; invalid: string }>(`
const React=require('react'),{renderToStaticMarkup}=require('react-dom/server');
const {TimezoneSelect}=require('./components/onboarding/timezone-select.tsx');
const props={id:'business-timezone',value:'US/Eastern',onChange(){throw new Error('Rendering cannot change a draft')},required:true,disabled:true,'aria-invalid':true,'aria-describedby':'timezone-error',className:'timezone-input'};
const html=renderToStaticMarkup(React.createElement('div',null,React.createElement('label',{htmlFor:props.id},'Timezone'),React.createElement(TimezoneSelect,props)));
const invalid=renderToStaticMarkup(React.createElement(TimezoneSelect,{...props,value:'Invalid/BrowserFixture'}));
console.log(JSON.stringify({html,invalid}));`);
  assert.match(result.html, /<label for="business-timezone">Timezone<\/label>/);
  assert.equal((result.html.match(/<select\b/g) ?? []).length, 1);
  assert.doesNotMatch(result.html, /<input|<datalist|role="combobox"|\sname=/);
  assert.match(result.html, /<select[^>]*id="business-timezone"[^>]*disabled=""[^>]*required=""[^>]*aria-invalid="true"[^>]*aria-describedby="timezone-error"/);
  assert.match(result.html, /<option value="US\/Eastern" selected="">Eastern — US<\/option>/);
  assert.match(result.invalid, /<option value="" selected="">Choose your timezone<\/option>/);
  assert.doesNotMatch(result.invalid, /value="Invalid\/BrowserFixture"/);
});

test("actual selection handler emits the chosen exact IANA value and leaves native keyboard handling intact", () => {
  const result = evaluate<{ changes: string[]; chosen: string; before: number; type: string; value: string; named: string; keyHandler: boolean; pointerHandler: boolean; emptyChoice: boolean }>(`
const Module=require('node:module'),original=Module._load,React=require('react');
Module._load=function(name,...args){return name==='react'?{...React,useMemo:fn=>fn(),useSyncExternalStore:(_subscribe,getSnapshot)=>getSnapshot()}:original.call(this,name,...args)};
const {TimezoneSelect}=require('./components/onboarding/timezone-select.tsx');Module._load=original;
global.fetch=async()=>{throw new Error('Closed presentation fixture forbids network')};
const changes=[],select=TimezoneSelect({id:'timezone',value:'UTC',name:'explicit-timezone',onChange:value=>changes.push(value)});
const options=React.Children.toArray(select.props.children);
const before=changes.length;
const chosen=options.find(option=>option.props.value==='Asia/Katmandu'||option.props.value==='Asia/Kathmandu').props.value;
select.props.onChange({currentTarget:{value:chosen}});select.props.onChange({currentTarget:{value:''}});
console.log(JSON.stringify({changes,chosen,type:select.type,value:select.props.value,named:select.props.name,keyHandler:!!select.props.onKeyDown,pointerHandler:!!select.props.onPointerDown,emptyChoice:options.some(option=>option.props.value===''),before}));`);
  assert.match(result.chosen, /^Asia\/Kath?mandu$/);
  assert.deepEqual(result.changes, [result.chosen, ""]);
  assert.equal(result.before, 0, "Mounting the dropdown must not rewrite a draft.");
  assert.equal(result.type, "select");
  assert.equal(result.value, "UTC", "Selection remains controlled by the caller; no local default replaces it.");
  assert.equal(result.named, "explicit-timezone");
  assert.equal(result.keyHandler, false);
  assert.equal(result.pointerHandler, false);
  assert.equal(result.emptyChoice, true);
});
