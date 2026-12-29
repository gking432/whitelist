"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { channelInput, sourceLabels, type Directory, type ChannelInput } from "../../lib/connections/customer-channel-contract";
import { MetaInbox } from "./meta-inbox";
import { CustomerDiscovery, CustomerTimeline } from "./customer-discovery";

const button = "min-h-11 rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 focus-visible:ring-2 disabled:opacity-50";
const primary = "min-h-11 rounded-xl bg-blue-700 px-4 py-2 font-medium text-white focus-visible:ring-2 disabled:opacity-50";
const field = "mt-1 block min-h-11 w-full min-w-0 rounded-xl border border-slate-300 bg-white p-2 text-base text-slate-900 focus-visible:ring-2";
type Account = Directory["accounts"][number];
type Target = { account: Account; candidate: Account["candidates"][number] } | "text";
type Page = Extract<ChannelInput,{op:"bind"}> & {label:string};
type Props = {
  scopeKey:string; inboxesOnly?:boolean; disabled?:boolean; embedded?:boolean;
  providers:{key:string; available:boolean}[];
  apps:{id:string; provider:string; readOnly:boolean; paused:boolean; status:string; account:string|null}[];
  onChange:()=>void;
};
const subscribe = () => () => {};
function returnStatus() { return new URLSearchParams(window.location.search).get("inbox"); }

function ConfirmCustomer({directory, target, save, cancel}: {
  directory: Directory; target: Target; save: (input:ChannelInput)=>void; cancel: ()=>void;
}) {
  const [phone,setPhone] = useState(""), [when,setWhen] = useState(""), [excerpt,setExcerpt] = useState("");
  const [contact,setContact] = useState(""), [name,setName] = useState(""), [review,setReview] = useState<ChannelInput>();
  const [error,setError] = useState("");
  const selected = directory.contacts.find(c=>c.id===contact);
  const label = (c:Directory["contacts"][number]) => [c.name,c.email,c.phone,c.id.slice(0,8)].filter(Boolean).join(" · ");
  const text = target==="text";
  function preview() {
    const date = new Date(when);
    const source = text ? {op:"text",peer:phone.replace(/[ ().-]/g,""),at:Number.isFinite(+date)?date.toISOString():"",excerpt} :
      {op:"link",account:target.account.id,revision:target.account.revision,peer:target.candidate.peer};
    const parsed = channelInput.safeParse({...source,key:crypto.randomUUID(),version:directory.version,
      contact:selected?.id ?? null,name:contact==="new"?name:""});
    if (!parsed.success) return setError(text ? "Check the sender, date, message and customer. Leave out links, codes, sensitive information and opt-out requests." : "Choose an existing customer or enter a new customer’s name.");
    setReview(parsed.data); setError("");
  }
  if (!directory.ready) return <p role="alert">Customer records are unavailable. Refresh your selected CRM or workspace before saving.</p>;
  return <div className="min-w-0 space-y-3 rounded-xl bg-white p-4">
    <h4 className="font-medium">{text ? "One text from Messages" : sourceLabels[target.account.kind]+" · "+target.account.label}</h4>
    {text ? <p>Copy one incoming text in Messages and paste it here. Meridian can’t read your inbox or verify the sender. Omit sensitive details, links and opt-outs.</p> : <>
      <p className="break-all">Source ID {target.candidate.peer} {target.candidate.hint && "· "+target.candidate.hint}</p>
      <CustomerTimeline entries={[...target.candidate.entries].reverse()} />
      <p>Refresh adds later activity for this exact ID on this account, including screened message excerpts when available. Check the original conversation or payment. Names are hints only.</p>
    </>}
    {review ? <>
      {review.op==="text" && <>
        <p>Owner-supplied · {review.peer} · {new Date(review.at).toLocaleString()}</p>
        <blockquote className="whitespace-pre-wrap break-words border-l-2 pl-3">{review.excerpt}</blockquote>
      </>}
      <p className="break-words">{selected ? "Add to "+label(selected) : "Create a Meridian customer named "+name.trim()+(text?" with this phone number":"")}?</p>
      <button className={primary} type="button" onClick={()=>save(review)}>{selected ? "Confirm and link to customer" : "Confirm and create customer"}</button>{" "}
      <button type="button" className={button} onClick={()=>setReview(undefined)}>Edit</button>
    </> : <>
      {text && <>
        <label className="block">Sender phone with country code<input className={field} type="tel" maxLength={28} value={phone} placeholder="+1 312 555 0123" autoComplete="off" onChange={e=>setPhone(e.target.value)} /></label>
        <label className="block">Received on (your local time)<input className={field} type="datetime-local" value={when} onChange={e=>setWhen(e.target.value)} /></label>
        <label className="block">Selected text · 500 characters maximum<textarea className={field} rows={4} autoComplete="off" maxLength={500} value={excerpt} onChange={e=>setExcerpt(e.target.value)} /></label>
      </>}
      <label className="block">Which customer is this?
        <select className={field} value={contact} onChange={e=>setContact(e.target.value)}>
          <option value="">Choose a customer</option>
          {!directory.external && <option value="new">Create a new Meridian customer</option>}
          {directory.contacts.map(c=><option key={c.id} value={c.id}>{label(c)}</option>)}
        </select>
      </label>
      {directory.external && <p>Choose an existing HubSpot contact. Nothing will be written to HubSpot.</p>}
      {contact==="new" && <label className="block">New customer’s name<input className={field} maxLength={100} value={name} onChange={e=>setName(e.target.value)} autoComplete="off" /></label>}
      {error && <p role="alert">{error}</p>}
      <button type="button" className={primary} onClick={preview}>Review customer and source</button>
    </>}{" "}
    <button type="button" className={button} onClick={cancel}>Cancel</button>
  </div>;
}

export function CustomerChannels({scopeKey,providers,apps,disabled,embedded,inboxesOnly,onChange}:Props) {
  const [directory,setDirectory] = useState<Directory>(), [pages,setPages] = useState<Page[]>([]);
  const [target,setTarget] = useState<Target>(), [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState(""), [error,setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  const returned = useSyncExternalStore(subscribe,returnStatus,()=>null);
  const available = (key:string) => providers.some(p=>p.key===key && p.available);
  const stripe = apps.filter(a=>a.provider==="stripe");
  async function post(body:object,path="/api/business/customer-channels") {
    const response = await fetch(path,{signal:request.current?.signal,method:"POST",cache:"no-store",redirect:"error",credentials:"same-origin",
      headers:{"Content-Type":"application/json","X-Workstation-Scope":scopeKey},body:JSON.stringify(body)});
    if (!response.ok) throw response.status;
    return response.json();
  }
  async function run(input:ChannelInput|"setup",paste=false) {
    if (request.current || disabled) return;
    const controller = new AbortController();
    request.current = controller; setBusy(true); setError(""); setNotice("");
    try {
      if (input==="setup" || input.op==="authorize") {
        const data = input==="setup" ? await post({action:"connect",provider:"stripe"},"/api/connections") : await post(input);
        if (controller.signal.aborted) return;
        const url = new URL(data.url);
        const valid = input==="setup" ? url.origin===location.origin && /^\/connect\/[\w-]{43}$/.test(url.pathname) && !url.search :
          url.origin==="https://www.facebook.com" && /^\/v\d{2}\.0\/dialog\/oauth$/.test(url.pathname);
        if (!valid || url.username || url.password || url.hash) throw 503;
        window.location.assign(url.href); return;
      }
      if (input.op!=="read") {
        const receipt = await post(input);
        if (controller.signal.aborted) return;
        if (!receipt.ok) throw 503;
        setDirectory(undefined); setPages([]); setTarget(undefined); onChange();
        setNotice(input.op==="link" || input.op==="text" ? "Saved. Choose View saved customers below to see the timeline." :
          input.op==="remove" ? "Source removed from customer history. Saved customers remain." : "Source read. Review each customer before linking.");
      }
      const result = await post({op:"read"});
      setDirectory(result.directory); setPages(result.pages); setTarget(paste?"text":undefined);
      if (result.choosing && !result.pages.length) setNotice("No eligible Pages were returned. Check your Page permissions and linked professional account.");
      else if (returned==="choose" && !result.choosing && input.op==="read") setNotice("No pending Page choice. Reconnect if your session expired.");
    } catch(status) {
      if (controller.signal.aborted) return;
      if (status===403 || status===409) { setTarget(undefined); setDirectory(undefined); setPages([]); onChange(); }
      setError(status===409 ? "This may be a duplicate, a changed source or a different customer. Check saved customers and refresh before trying again." :
        status===403 ? "Check your owner session and Page permissions, then reload." : "Couldn’t verify this source. Check setup and refresh before retrying. You can continue later.");
    } finally { request.current=null; if (!controller.signal.aborted) setBusy(false); }
  }
  const connectInboxes=<>
      {(["instagram_messaging","facebook_messenger"] as const).map(kind=><div key={kind}>
        {available(kind) ? <button className={button} type="button" onClick={()=>void run({op:"authorize",kind,onboarding:!!embedded})}>Connect {sourceLabels[kind]}</button> :
          <>
            <p>{sourceLabels[kind]} · Platform setup needed</p>
            <p className="text-xs">Ask your Meridian operator to enable Meta access for this channel.</p>
          </>}
        <p className="text-xs">{kind==="instagram_messaging" ? "Requires a professional account linked to a Facebook Page." : "Page inbox access is separate from lead forms."}</p>
      </div>)}
  </>;
  if(inboxesOnly)return <fieldset disabled={busy||disabled} className="mt-4 min-w-0 space-y-3 rounded-2xl bg-slate-50 p-4 text-sm leading-6 text-slate-700">
    <legend className="float-left w-full font-semibold text-slate-900">Customer inboxes</legend>
    <p className="clear-both">Authorize Page access, then choose the inbox in Customers. Drafting and sending are off until you enable them.</p>
    {connectInboxes}
    <a className="inline-flex min-h-11 items-center font-medium text-blue-700 underline" href="/client/customers#inboxes">Manage inboxes and review replies</a>
    {busy&&<p role="status">Opening Meta…</p>}
    {error&&<p role="alert">{error}</p>}
  </fieldset>;
  return <fieldset id="sources" disabled={busy || disabled} className="min-w-0 space-y-3 rounded-2xl bg-slate-50 p-4 text-left text-sm leading-6 text-slate-700">
    <legend className="float-left w-full font-semibold text-slate-900">Messages and payments · Optional</legend>
    {returned==="denied" && !directory && <p role="status">Authorization wasn’t completed. Try again or continue without this inbox.</p>}
    {target && directory ? <ConfirmCustomer directory={directory} target={target} cancel={()=>setTarget(undefined)} save={input=>void run(input)} /> : <>
      <p className="clear-both">Add one text or review recent activity. Meta may request messaging and Page management permissions. Connecting only reads recent activity. Enable drafting and individual approved replies separately in Customers. Reconnecting the same Page turns off background checks until you enable them again.</p>
      {available("iphone_text") ? <button className={button} type="button" onClick={()=>void run({op:"read"},true)}>Add an iPhone text</button> : <p>iPhone texts need secure storage setup.</p>}
      {connectInboxes}
      <details><summary className="min-h-11 cursor-pointer py-2">Already take payments with Stripe?</summary>
        <p>Optional · Read live customer payments and refunds. Requires a restricted read key.</p>
        {stripe.length ? stripe.map(a=><button type="button" key={a.id} className={button} disabled={a.paused || a.status!=="connected" || directory?.accounts.some(entry=>entry.stripe===a.id)}
          onClick={()=>void run({op:"stripe",stripe:a.id})}>{a.paused || a.status!=="connected" ? "Unavailable" : directory?.accounts.some(entry=>entry.stripe===a.id) ? "Added below" : "Read payments"} · {a.account || a.id}</button>) :
          available("stripe") ? <button className={button} type="button" onClick={()=>void run("setup")}>Open secure Stripe setup</button> : <p>Platform setup needed</p>}
      </details>
      <button type="button" className={returned==="choose" && !directory?primary:button} onClick={()=>void run({op:"read"})}>
        {returned==="choose" && !directory?"Choose your Page":"Review customer sources"}</button>
      {pages.map(p=><button type="button" className={button} key={p.page} onClick={()=>void run({op:"bind",kind:p.kind,page:p.page,owner:p.owner})}>Read {sourceLabels[p.kind]} · {p.label} · Page {p.page}{p.page !== p.owner && " · Instagram "+p.owner}</button>)}
      {directory && <>
        {!directory.accounts.length && !pages.length && <p>No inboxes or payment sources added to customer history yet.</p>}
        <p className="text-xs">Up to 10 recent conversations per inbox and 20 messages per conversation, or 50 recent Stripe payments. Refresh to see changes. Source events expire from view after 45 minutes. Selected texts stay on the saved profile.</p>
        {directory.accounts.map(a=><div key={a.id} className="space-y-2 break-words border-t pt-3">
          <h4 className="font-medium">{sourceLabels[a.kind]} · {a.label}</h4>
          <p>{a.stale?"Refresh required":"Last read "+new Date(a.at).toLocaleString()}{a.limited?" · Partial history":""}</p>
          <button type="button" className={button} onClick={()=>void run({op:"refresh",account:a.id,revision:a.revision})}>Refresh</button>{" "}
          <button type="button" className={button} onClick={()=>{if(window.confirm("Remove this source and its links from customer history? Customers remain. Provider permissions are managed separately.")) void run({op:"remove",account:a.id,revision:a.revision});}}>Remove source</button>
          {!a.stale && !a.candidates.length && <p>No new eligible customers to review.</p>}
          {a.candidates.map(c=><button type="button" className={button+" block w-full break-all"} key={c.peer} onClick={()=>setTarget({account:a,candidate:c})}>Review {c.hint} · {c.peer} · {c.entries.length} events</button>)}
        </div>)}
      </>}
    </>}
    {busy && <p role="status">Checking source…</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="text-amber-900">{error}</p>}
  </fieldset>;
}

export function CustomerReview(props: Omit<Props,"onChange">) {
  const [revision,refresh] = useState(0);
  const [activity,update] = useState(0);
  return <>
    <CustomerChannels key={activity} {...props} onChange={()=>refresh(v=>v+1)} />
    {!props.embedded && <MetaInbox key={props.scopeKey+":"+revision} scope={props.scopeKey} onActivity={()=>update(v=>v+1)} />}
    <CustomerDiscovery key={revision+":"+activity} {...props} />
  </>;
}
