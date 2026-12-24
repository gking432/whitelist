"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import type { DiscoveryInput, DiscoveryResult, Moment } from "../../lib/connections/customer-discovery";

type Account = { id: string; provider: string; account: string | null; paused: boolean; status: string; readOnly: boolean };
const button = "inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-300 bg-white px-4 text-sm font-medium text-slate-800 hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-blue-600 disabled:opacity-50";
const primary = "inline-flex min-h-11 items-center justify-center rounded-xl bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 focus-visible:ring-2 focus-visible:ring-blue-600 disabled:opacity-50";
const field = "mt-1 block min-h-11 w-full min-w-0 rounded-xl border border-slate-300 bg-white px-3 text-base text-slate-900 focus-visible:ring-2 focus-visible:ring-blue-600";
function date(at: string) {
  return new Date(at).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
export function CustomerTimeline({ entries }: { entries: Moment[] }) {
  if (!entries.length) return <p>No current timeline entries are available.</p>;
  return <>
    <dl className="my-4 grid gap-2 text-xs sm:grid-cols-2">
      {([["Earliest shown", entries[0]], ["Latest shown", entries[entries.length - 1]]] as const).map(([title, item]) =>
        <div key={title} className="rounded-lg bg-slate-50 p-3"><dt className="text-slate-500">{title}</dt><dd className="font-medium text-slate-900">{date(item.at)}</dd></div>)}
    </dl>
    <ol aria-label="Customer timeline" className="ml-1 space-y-3 border-l border-slate-200 pl-4">
      {entries.map((item, index) => <li key={index}>
        <div className="font-medium text-slate-900">{item.label}</div>
        {item.title && <p className="break-words text-slate-700">{item.title}</p>}
        <time dateTime={item.at}>{date(item.at)}</time>
        {item.account && <div className="break-all">{item.account}</div>}
        {item.url && <a className="inline-flex min-h-11 items-center text-blue-700 underline" href={item.url} target="_blank" rel="noopener noreferrer">Open in {item.label.startsWith("Gmail") ? "Gmail" : "Google Calendar"} (new tab)</a>}
      </li>)}
    </ol>
  </>;
}
type Approve = Extract<DiscoveryInput, { action: "approve" }>;
export function CustomerDiscovery({ scopeKey, apps, embedded = false, disabled = false }: {
  scopeKey: string; apps: Account[]; embedded?: boolean; disabled?: boolean;
}) {
  const id = useId();
  const accounts = apps.filter(a => a.provider === "google_workspace" && a.readOnly && a.account);
  const [account, select] = useState(""), [search, filter] = useState("");
  const [data, setData] = useState<DiscoveryResult | null>(null), [busy, setBusy] = useState("");
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [retry, setRetry] = useState<Approve | null>(null);
  const lock = useRef<AbortController | null>(null);
  const blocked = disabled || !!busy;
  const selected = accounts.find(a => a.id === account && a.status === "connected" && !a.paused);
  const headers = { "Content-Type": "application/json", "X-Workstation-Scope": scopeKey };

  async function run(input: DiscoveryInput) {
    if (lock.current || disabled) return;
    const controller = new AbortController();
    lock.current = controller;
    setBusy(input.action === "approve" ? "Saving the reviewed match…" : input.action === "discover" ? "Checking imports and reading due pages…" : "Checking saved records…");
    setError(""); setNotice(""); setRetry(null);
    let saved = false;
    try {
      const post = async (path: string, body: object) => {
        const response = await fetch(path, { method: "POST", cache: "no-store", headers, body: JSON.stringify(body), signal: controller.signal });
        if (!response.ok) throw response.status;
        return response.json();
      };
      const endpoint = "/api/business/customers";
      if (input.action === "approve") {
        const receipt = await post(endpoint, input);
        if (receipt.saved !== input.review) throw 503;
        saved = true; setData(null);
        setNotice("Match saved. You can find this profile in Customers.");
      }
      const { result } = await post(endpoint, input.action === "approve" ? { action: "review", account } : input);
      if (!result || !Array.isArray(result.profiles) || !Array.isArray(result.suggestions)) throw 503;
      if (!controller.signal.aborted) setData(result);
    } catch (status) {
      if (controller.signal.aborted) return;
      setData(null);
      if (status === 403) setError("Owner access changed. Reload this workspace.");
      else if (status === 409) setError("The account, customer or source changed. Discover customers again before saving.");
      else if (input.action === "approve" && !saved) {
        setRetry(input); setError("The save could not be confirmed. Retry this same review or check Customers.");
      } else setError("Customer records are unavailable. Check the connection and try again.");
    } finally {
      if (lock.current === controller) { lock.current = null; setBusy(""); }
    }
  }
  useEffect(() => () => { lock.current?.abort(); lock.current = null; }, []);
  const match = (person: { email: string; name: string; phone?: string }) => (person.email + " " + person.name + " " + (person.phone || "")).toLowerCase().includes(search.trim().toLowerCase());
  const profiles = data?.profiles.filter(match) ?? [], suggestions = data?.suggestions.filter(match) ?? [];
  return <section aria-label="Customer discovery" className="min-w-0 space-y-3 rounded-2xl border border-slate-200 bg-slate-50 p-4 text-left text-sm leading-6 text-slate-600">
    <h2 className="text-lg font-semibold text-slate-950">{embedded ? "Discover customers" : "Find customers in your apps"}</h2>
    <p>Optional. Review recent exchanges and accepted meetings. You decide who to save. Nothing is sent.</p>
    {accounts.some(a => a.status === "connected" && !a.paused) ? <>
      <label className="block font-medium text-slate-800">Google account
        <select value={account} className={field} disabled={blocked} onChange={e => { select(e.target.value); setData(null); setError(""); setNotice(""); setRetry(null); filter(""); }}>
          <option value="">Choose an account</option>
          {accounts.map(a => <option key={a.id} value={a.id} disabled={a.paused || a.status !== "connected"}>{a.account}{a.paused ? " (paused)" : a.status !== "connected" ? " (unavailable)" : ""}</option>)}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={primary} disabled={blocked || !selected} onClick={() => void run({ action: "discover", account })}>
          {!data ? "Discover customers" : data.pending ? "Continue import" : "Refresh import"}
        </button>
      </div>
    </> : <p>{accounts.length ? "Resume or reconnect your Google account in Apps." : embedded ? "Choose Gmail & Google Calendar here to start, or continue setup and return later." : "Connect Gmail & Google Calendar in Apps to discover customers."}</p>}
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className={button} disabled={blocked} onClick={() => { filter(""); void run({ action: "profiles" }); }}>View saved customers</button>
      {embedded ? <span className="text-xs">You can also return from Apps.</span> : <Link className="inline-flex min-h-11 items-center text-blue-700 underline" href="/client/apps">Manage apps</Link>}
    </div>
    {(selected || data) && <p className="text-xs leading-5">Gmail covers up to 30 days. Calendar covers roughly a month on either side of today. Only completed imports from the last 45 minutes are used. Older or paused sources can leave gaps. Times are local to this device.</p>}
    {(busy || notice) && <p role="status">{busy || notice}</p>}
    {error && <p role="alert" className="text-amber-900">{error}</p>}
    {retry && <button type="button" className={button} disabled={blocked} onClick={() => void run(retry)}>Retry reviewed save</button>}
    {data && <>
      {data.notices.map(line => <p key={line} className="text-amber-900">{line}</p>)}
      <p>{data.destination === "HubSpot" ? "HubSpot is selected. Only exact matches to a single imported contact can be linked. HubSpot stays unchanged." : "Gmail discoveries are saved by email in Meridian. Matching contacts keep their existing details."}</p>
      <label htmlFor={id} className="block font-medium text-slate-800">Search by name, email or phone</label>
      <input type="search" id={id} className={field} value={search} onChange={e => filter(e.target.value)} autoComplete="off" />
      <p role="status">{data.pending && !suggestions.length ? "Review incomplete" : suggestions.length + " to review"} · {profiles.length} saved profiles</p>
      {!data.pending && !suggestions.length && !profiles.length && <p>No matches to show. Only unique addresses with reliable evidence appear. You can check again later.</p>}
      {suggestions.map(person => <details key={person.review} className="rounded-xl bg-white px-4 py-2">
        <summary className="min-h-11 cursor-pointer break-words py-2 font-medium text-slate-950">{person.name} · Review</summary>
        {person.name !== person.email && <p className="break-all">{person.email}</p>}
        <p>{person.reason}</p>
        <CustomerTimeline entries={person.timeline} />
        <p className="my-3 break-words">{person.existing ? "Confirm this history belongs to " + person.email + " in " + data.destination + "." : "Confirm " + person.email + " is a customer and save this address and history in Meridian."}</p>
        <p className="mb-3 text-xs">This profile will also show future matches to this exact address from this account. Email display names are hints only.</p>
        <button type="button" disabled={blocked} className={primary} onClick={() => void run({ action: "approve", account, review: person.review, key: crypto.randomUUID() })}>{person.existing ? "Confirm and link history" : "Confirm and save customer"}</button>
      </details>)}
      {profiles.length > 0 && <h3 className="font-semibold text-slate-900">Customers · {data.destination}</h3>}
      {profiles.map(person => <details key={person.id || person.email} className="rounded-xl bg-white px-4 py-2">
        <summary className="min-h-11 cursor-pointer break-words py-2 font-medium text-slate-950">{person.name}{person.name !== person.email && <span className="block text-xs text-slate-600">{person.email}</span>}{person.phone && <span className="block text-xs text-slate-600">{person.phone}</span>}</summary>
        <CustomerTimeline entries={person.timeline} />
      </details>)}
    </>}
  </section>;
}
