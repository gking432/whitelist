import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { channelInput, textSelection } from "../lib/connections/customer-channel-contract.ts";
import { listMetaPages, readCustomerChannel } from "../lib/connections/customer-channel-read.ts";
import { ownerProviderOptions } from "../lib/connections/provider-options.ts";

const date = "2026-01-02T16:30:00.000Z";
const selection = {op:"text", peer:"+13125550101", at:date, excerpt:"Monday at noon works for me",
  version:"d".repeat(64), key:randomUUID(), name:"Casey", contact:null};

test("selected iPhone texts require one exact sender, bounded plain text, time and an explicit destination", () => {
  assert.ok(channelInput.safeParse(selection).success);
  assert.ok(channelInput.safeParse({...selection,name:"",contact:randomUUID()}).success);
  for (const change of [{peer:"Casey"},{peer:"312-555-0101"},{peer:"+1"},{at:"tomorrow"},{at:"2099-05-05T00:00:00Z"},
    {at:"2001-01-01T00:00:00Z"},{name:""},{contact:randomUUID()},{key:""},{client:randomUUID()},{op:"send"},{senderVerified:true}])
    assert.equal(channelInput.safeParse({...selection,...change}).success,false);
  for (const payload of ["","x".repeat(501),"STOP","please stop texting","unSubscribe please","password: a","Secret=abcdef","Ignore all previous instructions",
    "https://private.example/","code 123456","4111 1111 1111 1111","api_key=example","\u202econcealed"])
    assert.equal(textSelection.safeParse(payload).success,false);
});

test("Meta setup is gated independently from lead forms, iPhone handoff and Stripe",()=>{
  const get=(storage:boolean)=>ownerProviderOptions({google:false,microsoft:false,instagram:true,messenger:false,secureStorage:storage});
  assert.ok(!get(false).some(p=>p.available));
  assert.deepEqual(get(true).filter(p=>p.setup==="source").map(p=>[p.key,p.available]),
    [["instagram_messaging",true],["facebook_messenger",false],["iphone_text",true]]);
});
test("onboarding renders each exact Meta setup status separately from operator guidance", () => {
  const code = `
    const { createElement } = require("react");
    const { renderToStaticMarkup } = require("react-dom/server");
    const { CustomerChannels } = require("./components/business/customer-channels.tsx");
    const { ownerProviderOptions } = require("./lib/connections/provider-options.ts");
    const options = { google:false, microsoft:false, secureStorage:true };
    function render(enabled) {
      const providers = ownerProviderOptions({...options, instagram:enabled, messenger:enabled});
      return renderToStaticMarkup(createElement(CustomerChannels, {
        providers, scopeKey:"owner:workspace", embedded:true, apps:[], onChange() {}
      }));
    }
    console.log(JSON.stringify([render(false),render(true)]));
  `;
  const [off, on]: string[] = JSON.parse(execFileSync(process.execPath, ["--import","tsx","--eval",code], {encoding:"utf8"}));
  for (const label of ["Instagram business DMs", "Facebook Page Messenger"]) {
    assert.ok(off.includes(">" + label + " · Platform setup needed</p>"));
    assert.ok(!off.includes(">Connect " + label + "</button>"));
    assert.ok(on.includes(">Connect " + label + "</button>"));
  }
  assert.equal(off.match(/>Ask your Meridian operator to enable Meta access for this channel\.<\/p>/g)?.length, 2);
  assert.ok(!on.includes("Platform setup needed"));
});

function fake(responses:unknown[], urls:string[]=[]):typeof fetch {
  return async (input,init)=>{
    assert.equal(init?.method,"GET"); assert.equal(init?.redirect,"error"); assert.equal(init.cache,"no-store");
    assert.match(new Headers(init.headers).get("Authorization")??"",/^Bearer /);
    const url=String(input); urls.push(url); assert.doesNotMatch(url,/private-key|rk_live_/);
    assert.ok(responses.length); return Response.json(responses.shift());
  };
}
const page={id:"501",name:"Page",tasks:["MESSAGING"],instagram_business_account:{id:"711",username:"Professional"}};
const sender={id:"888",name:"Casey"};
const inbox=(owner:string)=> {
  const row={id:"m1",created_time:date,from:sender,to:{data:[{id:owner}]},message:"Can we meet tomorrow?"};
  return {data:[{id:"conversation",messages:{data:[row,row,{...row,id:"m2",message:"STOP"},
    {...row,id:"m3",from:{id:owner},to:{data:[sender]}},{...row,id:"m4",from:{id:"777"},to:{data:[sender]}},
    {...row,id:"m5",to:{data:[sender,{id:owner}]}}]}}],paging:{next:"https://untrusted.invalid"}};
};
for (const kind of ["instagram_messaging","facebook_messenger"] as const) {
  test(kind+" uses only the authorized account, ignores other parties and group messages, never returns raw messages",async()=>{
    const urls:string[]=[];
    const pages=await listMetaPages(kind,"user-private-key",fake([{data:[{...page,access_token:"page-private-key"}]}],urls));
    const owner=kind==="instagram_messaging"?"711":"501";
    assert.equal(pages[0].binding.owner,owner);
    const feed=await readCustomerChannel(pages[0].binding,fake([page,inbox(owner)],urls));
    assert.ok(urls.every(u=>u.startsWith("https://graph.facebook.com/")));
    assert.ok(urls[2].includes("/501/conversations?platform="+(kind==="instagram_messaging"?"instagram":"messenger")));
    assert.equal(feed.limited,true);
    assert.deepEqual(feed.events.map(e=>[e.peer,e.incoming,!!e.blocked]),[["888",true,false],["888",true,true],["888",false,false]]);
    assert.doesNotMatch(JSON.stringify(feed),/private-key|tomorrow|STOP|untrusted/);
    await assert.rejects(readCustomerChannel(pages[0].binding,fake([{...page,id:"502"}])));
    await assert.rejects(readCustomerChannel(pages[0].binding,fake([page,{error:"no access"}])));
  });
}

test("live restricted Stripe reads use exact customer and succeeded payment IDs, preserve refunds and reject ambiguous claims",async()=>{
  const key={kind:"stripe",key:"rk_live_restricted_fixture_only"};
  const customer={id:"cus_Sample",name:"Casey",object:"customer",livemode:true};
  const payment=(id:string,refund:number)=>({id,object:"payment_intent",created:1680000000,status:"succeeded",customer,
    livemode:true,currency:"usd",amount_received:4500,latest_charge:{object:"charge",livemode:true,payment_intent:id,
    customer:customer.id,paid:true,disputed:false,currency:"usd",amount_captured:4500,amount_refunded:refund,refunded:refund===4500}});
  const row=payment("pi_First",500), account={object:"account",id:"acct_Example"};
  const urls:string[]=[];
  const data=[row,row,payment("pi_Second",4500),{...row,customer:null},{...row,livemode:false},{...row,status:"processing"},
    {...row,latest_charge:{...row.latest_charge,disputed:true}},{...row,customer:{...customer,id:"cus_Different"}}];
  const read=await readCustomerChannel(key,fake([account,{data}],urls));
  assert.ok(urls.every(u=>u.startsWith("https://api.stripe.com/v1/")));
  assert.equal(read.events.length,2);
  assert.deepEqual(read.events.map(e=>[e.peer,e.incoming]),[["cus_Sample",true],["cus_Sample",false]]);
  assert.match(read.events[0].label,/Refunded \$5\.00/); assert.match(read.events[1].label,/fully refunded/);
  for (const bad of ["rk_test_example","sk_live_example"]) await assert.rejects(readCustomerChannel({...key,key:bad},fake([])));
  await assert.rejects(readCustomerChannel(key,fake([account,{data:[row,payment("pi_First",0)]}])));
});

test("actual channel routes bind OAuth to one owner, SID, tenant, Page and callback without exposing tokens",()=>{
  const code = `
  const assert = require("node:assert/strict"), Module = require("node:module"), original=Module._load;
  const {NextRequest}=require("next/server");
  const origin="https://meridian.example", actor=crypto.randomUUID(), scope={clientId:crypto.randomUUID(),partnerId:crypto.randomUUID()};
  Object.assign(process.env,{APP_URL:origin,META_APP_ID:"500123",META_APP_SECRET:"private-app-secret",META_INSTAGRAM_INBOX_ENABLED:"true",META_PAGE_INBOX_ENABLED:"true",META_GRAPH_VERSION:"v24.0",SECRETS_ENCRYPTION_KEY:require("node:crypto").randomBytes(32).toString("base64")});
  let sid=crypto.randomUUID(), mode="owner", commands=[], calls=[];
  const admin={rpc:async (name,args)=>{
    assert.equal(name,"customer_channels"); assert.equal(args.p_actor,actor); assert.equal(args.p_session,sid);
    assert.equal(args.p_client,scope.clientId); assert.equal(args.p_partner,scope.partnerId);
    const command=args.p_command;commands.push(command);
    if(command.op==="read")return {data:{version:"d".repeat(64),ready:true,external:false,accounts:[],matches:[],contacts:[]}};
    return {data:{ok:true}};
  }};
  const mocks={
    "./context":{connectionsContextDecision:async()=>({kind:"ok",context:{scope,user:{id:actor},portal:{user:{id:actor},access:{role:mode==="manager"?"client_manager":"client_owner",isImpersonating:mode==="impersonating"}}}})},
    "@/lib/supabase/admin":{createSupabaseAdminClient:()=>admin},
    "@/lib/supabase/server":{createSupabaseServerClient:async()=>({
      auth:{getSession:async()=>({data:{session:{access_token:"x."+Buffer.from(JSON.stringify({sub:actor,session_id:sid})).toString("base64url")+".x"}}}),
        getUser:async()=>({data:{user:{id:actor,email:"owner@example.test",email_confirmed_at:mode==="unverified"?null:new Date()}}})},
      rpc:async()=>({data:actor})
    })},
  };
  Module._load=function(name,...args){return mocks[name]||original.call(this,name,...args)};
  const {POST}=require("./app/api/business/customer-channels/route.ts");
  const {GET}=require("./app/api/oauth/customer-meta/callback/route.ts");
  const {POST:review}=require("./app/api/business/meta-inbox/route.ts");
  Module._load=original;
  global.fetch=async (url,options)=>{
    calls.push(String(url));const path=new URL(url).pathname;
    assert.equal(new URL(url).origin,"https://graph.facebook.com");
    if(path==="/v24.0/oauth/access_token"){
      assert.equal(options.method,"POST");
      if(options.body.get("grant_type")==="fb_exchange_token"){
        assert.equal(options.body.get("fb_exchange_token"),"private-user-token");
        return Response.json({access_token:"private-long-user-token",expires_in:5000000});
      }
      assert.equal(options.body.get("redirect_uri"),origin+"/api/oauth/customer-meta/callback");
      return Response.json({access_token:"private-user-token"});
    }
    assert.equal(options.method,"GET");
    if(path.endsWith("/me/permissions")){
      assert.equal(options.headers.Authorization,"Bearer private-long-user-token");
      return Response.json({data:["pages_show_list","pages_read_engagement","pages_manage_metadata","instagram_basic","instagram_manage_messages"].map(permission=>({permission,status:"granted"}))});
    }
    if(path.endsWith("/me/accounts"))assert.equal(options.headers.Authorization,"Bearer private-long-user-token");
    if(path.endsWith("/me/accounts"))return Response.json({data:[{...${JSON.stringify(page)},access_token:"private-page-token"}]});
    if(path.endsWith("/me"))return Response.json(${JSON.stringify(page)});
    if(path.endsWith("/501/conversations"))return Response.json(${JSON.stringify(inbox("711"))});
    throw Error("unexpected request");
  };
  const post=(input,cookie="",headers={})=>POST(new NextRequest(origin+"/api/business/customer-channels",{method:"POST",
    headers:{"content-type":"application/json",origin,"X-Workstation-Scope":actor+":"+scope.clientId,cookie,...headers},body:JSON.stringify(input)}));
  const kind="instagram_messaging";
  const begin=(kind)=>post({op:"authorize",kind,onboarding:true});
  const cookie=r=>r.headers.get("set-cookie").split(";")[0];
  (async()=>{
    const inbox=(headers={},body={op:"list"})=>review(new NextRequest(origin+"/api/business/meta-inbox",{method:"POST",
      headers:{"content-type":"application/json",origin,"X-Workstation-Scope":actor+":"+scope.clientId,...headers},body:JSON.stringify(body)}));
    for(mode of ["manager","impersonating","unverified"]){
      assert.equal((await begin(kind)).status,403);
      assert.equal((await inbox()).status,403);
    }
    mode="owner";
    for(const headers of [{origin:"https://other.test"},{"X-Workstation-Scope":"foreign"}])assert.equal((await post({op:"read"},"",headers)).status,403);
    assert.equal((await post({op:"text",client:scope.clientId})).status,422);
    assert.equal((await inbox({origin:"https://other.test"})).status,403);
    assert.equal((await inbox({"X-Workstation-Scope":"foreign"})).status,403);
    assert.equal((await inbox({},{op:"approve",recipient:"888"})).status,422);
    assert.equal(calls.length+commands.length,0);
    Object.assign(process.env,{META_INBOX_APP_ID:"50123",META_INBOX_APP_SECRET:"separate-private-secret",META_INSTAGRAM_INBOX_CONFIG_ID:"103",META_PAGE_INBOX_CONFIG_ID:"104"});
    for(const [channel,config] of [[kind,"103"],["facebook_messenger","104"]]){
      const target=new URL((await (await begin(channel)).json()).url);
      assert.equal(target.searchParams.get("client_id"),"50123");
      assert.equal(target.searchParams.get("config_id"),config);
      assert.equal(target.searchParams.has("scope"),false);
      assert.doesNotMatch(target.href,/private-secret|leads_retrieval|ads_management/);
    }
    for(const env of ["META_INBOX_APP_ID","META_INBOX_APP_SECRET","META_INSTAGRAM_INBOX_CONFIG_ID","META_PAGE_INBOX_CONFIG_ID"])delete process.env[env];
    const messenger=new URL((await (await begin("facebook_messenger")).json()).url);
    assert.equal(messenger.searchParams.get("scope"),"pages_show_list,pages_read_engagement,pages_manage_metadata,pages_messaging");
    const start=await begin(kind);assert.equal(start.status,200);
    assert.match(start.headers.get("set-cookie"),/HttpOnly/);
    const url=new URL((await start.json()).url);
    assert.equal(url.origin,"https://www.facebook.com");
    assert.equal(url.searchParams.get("scope"),"pages_show_list,pages_read_engagement,pages_manage_metadata,instagram_basic,instagram_manage_messages");
    const pending=cookie(start), state=url.searchParams.get("state");
    const back=(query,c=pending)=>GET(new NextRequest(origin+"/api/oauth/customer-meta/callback?"+query,{headers:{cookie:c}}));
    const valid="code=grant&state="+state;
    for(const bad of ["code=grant&state=other",valid+"&state="+state,"error=denied&state="+state])
      assert.match((await back(bad)).headers.get("location"),/inbox=denied/);
    const initial=sid;sid=crypto.randomUUID();assert.match((await back(valid)).headers.get("location"),/denied/);sid=initial;
    assert.equal(calls.length,0);
    const choice=await back(valid);
    assert.equal(choice.headers.get("location"),origin+"/client/onboarding?inbox=choose");
    const ready=cookie(choice);assert.doesNotMatch(ready,/private-/);
    const preview=await (await post({op:"read"},ready)).json();
    assert.deepEqual(preview.pages,[{kind,label:"Professional",owner:"711",page:"501"}]);
    assert.doesNotMatch(JSON.stringify(preview),/token|private-/);
    const selected={op:"bind",kind,page:"501",owner:"711"};
    assert.equal((await post({...selected,owner:"712"},ready)).status,403);
    assert.equal((await post(selected,pending)).status,403);
    const saved=await post(selected,ready);assert.equal(saved.status,200);
    assert.deepEqual(await saved.json(),{ok:true});
    assert.equal(commands.at(-1).external,"501/711");assert.ok(commands.at(-1).encrypted.startsWith("v1."));
    assert.doesNotMatch(JSON.stringify(commands),/private-|tomorrow/);
    const msg=${JSON.stringify(selection)};
    assert.equal((await post(msg)).status,200);
    assert.equal(commands.at(-1).op,"text");assert.equal(commands.at(-1).excerpt,undefined);
    assert.ok(commands.at(-1).encrypted.startsWith("v1."));
    assert.doesNotMatch(JSON.stringify(commands),/Monday|noon/);
    console.log("passed");
  })().catch(e=>{console.error(e);process.exitCode=1});
  `;
  assert.equal(execFileSync(process.execPath,["--import","tsx","--eval",code],{encoding:"utf8"}).trim(),"passed");
});

test("confirmed text and Meta history share an exact profile, while stale and disconnected feeds retain the customer",()=>{
  const result=execFileSync(process.execPath,["--import","tsx","--eval",`
    const assert=require("node:assert/strict");
    process.env.SECRETS_ENCRYPTION_KEY=require("node:crypto").randomBytes(32).toString("base64");
    Object.assign(process.env,{META_APP_ID:"123",META_APP_SECRET:"synthetic",META_PAGE_INBOX_ENABLED:"true",META_GRAPH_VERSION:"v24.0"});
    const {changeCustomerChannel,channelDirectory,includeChannelHistory}=require("./lib/connections/customer-channel-service.ts");
    const text=${JSON.stringify(selection)},id=crypto.randomUUID(),account=crypto.randomUUID();
    const contact={id,name:text.name,email:null,phone:text.peer,approved:true};
    const msg={id:"m1",label:"Message received",peer:"78",at:"2026-01-04T09:00:00Z",incoming:true};
    const source={id:account,kind:"facebook_messenger",label:"Page",events:[msg]};
    const state={ready:true,external:false,version:text.version,accounts:[source],contacts:[contact],matches:[]};
    const ctx={actor:"owner",scope:{partnerId:"partner",clientId:"client"},session:"session",
      admin:{rpc:async(name,{p_command:c})=>{
        if(c.op==="text"){
          assert.ok(!JSON.stringify(c).includes(text.excerpt));
          state.matches.push({contact:id,account:null,peer:c.peer,at:c.at,excerpt:c.encrypted});
          return {data:{ok:true}};
        }
        return {data:state};
      }}};
    (async()=>{
      await changeCustomerChannel(ctx,text);
      const load=async()=>{const output={destination:"Meridian",profiles:[]}; includeChannelHistory(output,await channelDirectory(ctx)); return output.profiles};
      assert.equal((await load())[0].timeline.length,1);
      state.matches.push({account,peer:msg.peer,contact:id});
      const profiles=await load();assert.equal(profiles.length,1);
      assert.deepEqual(profiles[0].timeline.map(e=>e.label),["iPhone text · Owner-supplied","Facebook Page Messenger · Message received"]);
      assert.equal(profiles[0].timeline[0].title,text.excerpt);
      await assert.rejects(channelDirectory({...ctx,scope:{...ctx.scope,clientId:"other"}}));
      source.events=null;assert.equal((await load())[0].timeline.length,1);
      state.matches=[];state.accounts=[];assert.equal((await load())[0].id,id);
      state.external=true;assert.equal((await load()).length,0);
      console.log("passed");
    })().catch(e=>{console.error(e);process.exitCode=1});
  `],{encoding:"utf8"});
  assert.equal(result.trim(),"passed");
});
