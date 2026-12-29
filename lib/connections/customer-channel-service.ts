import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { decryptSecret, encryptSecret } from "@/lib/integrations/secrets";
import { readProviderCredentials } from "@/lib/integrations/credentials";
import { channelBinding, readCustomerChannel, stripeBinding, type ChannelBinding, type ChannelEvent } from "./customer-channel-read.ts";
import { textSelection, sourceLabels, type ChannelInput, type Directory, type SourceKind } from "./customer-channel-contract.ts";
import { metaChannelReady } from "./customer-channel-config.ts";
import type { DiscoveryResult, Moment } from "./customer-discovery.ts";

export type Context = { admin: SupabaseClient; actor: string; session: string; scope: { partnerId: string; clientId: string } };
type SavedAccount = { id: string; revision: string; label: string; kind: SourceKind; external: string; at: string; limited: boolean; stripe: string | null; events: ChannelEvent[] | null };
type Snapshot = {
  version: string; ready: boolean; external: boolean; accounts: SavedAccount[];
  contacts: { id: string; name: string; phone: string | null; approved: boolean; email: string | null }[];
  matches: { account: string | null; peer: string; contact: string; at: string; excerpt: string | null }[];
};
const conflict = () => Object.assign(new Error("Review changed"), { code: "PT409" });
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function rpc(ctx: Context, command: object) {
  const {data,error} = await ctx.admin.rpc("customer_channels", {
    p_partner:ctx.scope.partnerId, p_client:ctx.scope.clientId, p_actor:ctx.actor, p_session:ctx.session, p_command:command,
  });
  if (error) throw error;
  if (!data) throw new Error("Unavailable");
  return data;
}
const associated = (ctx: Pick<Context,"scope">, type: string) => [ctx.scope.partnerId, ctx.scope.clientId, type].join("/");
export function seal(ctx: Pick<Context,"scope">, type: string, value: unknown) {
  return encryptSecret(JSON.stringify({ context: associated(ctx,type), value }));
}
export function open(ctx: Pick<Context,"scope">, type: string, encrypted: string) {
  const decoded = JSON.parse(decryptSecret(encrypted));
  if (decoded.context !== associated(ctx,type)) throw conflict();
  return decoded.value;
}
export function excerptContext(account: string, peer: string, id: string) {
  return "inbox/"+account+"/"+peer+"/"+hash(id);
}
function accountLabel(account: SavedAccount) {
  return account.external && account.label !== account.external ? account.label + " · " + account.external : account.label;
}
function history(account: SavedAccount, event: ChannelEvent): Moment {
  return { at: event.at, label: sourceLabels[account.kind] + " · " + event.label, account: accountLabel(account) + " · " + event.peer };
}
export async function channelDirectory(ctx: Context): Promise<Directory> {
  const state: Snapshot = await rpc(ctx,{op:"read"});
  const contacts: Directory["contacts"] = state.contacts.map(c => ({
    id:c.id, approved:c.approved, name:c.name || c.email || c.phone || "Customer", email:c.email || "", phone:c.phone || "", timeline:[],
  }));
  const byId = new Map(contacts.map(c => [c.id,c]));
  for (const match of state.matches) {
    if (match.account || !match.excerpt) continue;
    const title = z.string().max(500).parse(open(ctx, "text/" + match.peer + "/" + new Date(match.at).toISOString(), match.excerpt));
    byId.get(match.contact)?.timeline.push({ at:match.at, label:"iPhone text · Owner-supplied", title, account:match.peer });
  }
  const accounts: Directory["accounts"] = state.accounts.map(account => {
    const events = account.kind === "stripe" || metaChannelReady(account.kind) ? account.events : null;
    const people = new Map<string, ChannelEvent[]>();
    for (const item of events ?? []) {
      const list = people.get(item.peer) ?? [];
      list.push(item); people.set(item.peer,list);
    }
    const candidates: Directory["accounts"][number]["candidates"] = [];
    for (const [peer, list] of people) {
      const match = state.matches.find(m => m.account === account.id && m.peer === peer);
      const entries = list.map(item => {
        const entry = history(account,item);
        if (match && item.sealed) {
          const snippet = open(ctx,excerptContext(account.id,peer,item.id),item.sealed);
          const checked = textSelection.safeParse(snippet);
          if (checked.success) entry.title = checked.data;
        }
        return entry;
      });
      if (match) byId.get(match.contact)?.timeline.push(...entries);
      else if (list.some(item => item.incoming) && !list.some(item => item.blocked)) {
        const names = new Set(list.map(item => item.email || item.hint).filter(Boolean));
        candidates.push({peer,hint:names.size===1 ? [...names][0] || "" : "",entries});
      }
    }
    return {id:account.id, kind:account.kind, label:accountLabel(account), revision:account.revision, at:account.at,
      limited:account.limited, stale:!events, stripe:account.stripe, candidates};
  });
  return {accounts, contacts, version:state.version, ready:state.ready, external:state.external};
}

export function includeChannelHistory(result: DiscoveryResult, directory: Directory) {
  if (!directory.ready || directory.external !== (result.destination === "HubSpot")) return;
  for (const contact of directory.contacts) {
    const profile = result.profiles.find(p => p.id === contact.id);
    if (profile && profile.email === contact.email) {
      profile.phone = contact.phone;
      profile.timeline.push(...contact.timeline);
      profile.timeline.sort((a,b) => Date.parse(a.at)-Date.parse(b.at));
    } else if (!contact.email && (contact.timeline.length || contact.approved)) {
      result.profiles.push({id:contact.id,name:contact.name,email:contact.email,phone:contact.phone, timeline: contact.timeline.sort((a,b) => Date.parse(a.at)-Date.parse(b.at))});
    }
  }
}

async function stripeCredentials(ctx: Context,id: string) {
  const current = await ctx.admin.from("integration_connections")
    .select("external_account_id,provider:integration_providers!inner(provider_key)")
    .eq("id",id).eq("partner_id",ctx.scope.partnerId).eq("client_id",ctx.scope.clientId)
    .eq("status","connected").eq("credential_status","configured").in("runtime_mode",["dry_run","live"])
    .eq("provider.provider_key","stripe").single();
  if (current.error || !current.data?.external_account_id) throw conflict();
  const saved = await readProviderCredentials<{apiKey:string;accessMode:string}>(ctx.admin,id);
  if (!saved || saved.accessMode !== "read_only") throw conflict();
  return { binding: stripeBinding.parse({kind:"stripe", key:saved.apiKey}), external:current.data.external_account_id };
}

export async function bindMeta(ctx: Context,binding: ChannelBinding) {
  if (binding.kind === "stripe" || !metaChannelReady(binding.kind)) throw conflict();
  const snapshot:Snapshot=await rpc(ctx,{op:"read"});
  const existing=snapshot.accounts.find(a=>a.kind===binding.kind&&a.external===binding.page+"/"+binding.owner);
  const linked=new Set(snapshot.matches.filter(m=>m.account===existing?.id).map(m=>m.peer));
  const feed = await readCustomerChannel(binding,fetch,(peer,id,text)=>existing&&linked.has(peer)?
    seal(ctx,excerptContext(existing.id,peer,id),text):undefined);
  const values={kind:binding.kind,external:feed.account,label:feed.name,events:feed.events,limited:feed.limited,
    encrypted:seal(ctx,binding.kind + "/" + feed.account,binding)};
  if(existing){
    const {data,error}=await ctx.admin.rpc("meta_inbox_command",{p_command:{op:"rebind",...values,actor:ctx.actor,session:ctx.session,
      partner:ctx.scope.partnerId,client:ctx.scope.clientId,account:existing.id,revision:existing.revision}});
    if(error||!data?.ok)throw conflict();
    return data;
  }
  return rpc(ctx,{op:"bind",...values});
}
export async function changeCustomerChannel(ctx: Context, input: Exclude<ChannelInput,{op:"read"|"authorize"|"bind"}>) {
  if (input.op === "remove") return rpc(ctx,input);
  if (input.op === "text") {
    const {excerpt,...action}=input;
    const at = new Date(input.at).toISOString();
    return rpc(ctx,{ ...action, at, textId:hash([ctx.scope.partnerId,ctx.scope.clientId,input.peer,at,excerpt]), decision:hash(input),
      encrypted:seal(ctx,"text/" + input.peer + "/" + at,excerpt) });
  }
  if (input.op === "stripe") {
    const saved = await stripeCredentials(ctx,input.stripe);
    const feed = await readCustomerChannel(saved.binding);
    if (feed.account !== saved.external) throw conflict();
    return rpc(ctx,{op:"bind",stripe:input.stripe,kind:"stripe",external:feed.account,label:feed.name,events:feed.events,limited:feed.limited});
  }
  const stored = await rpc(ctx,{op:"credential", account:input.account, revision:input.revision});
  const binding = stored.kind === "stripe" ? (await stripeCredentials(ctx,stored.stripe)).binding :
    channelBinding.parse(open(ctx,stored.kind + "/" + stored.external,stored.encrypted));
  if (stored.kind !== binding.kind || (binding.kind !== "stripe" && !metaChannelReady(binding.kind))) throw conflict();
  const state: Snapshot = await rpc(ctx,{op:"read"});
  const confirmed = new Set(state.matches.filter(m=>m.account===input.account).map(m=>m.peer));
  if (input.op==="link") confirmed.add(input.peer);
  const feed = await readCustomerChannel(binding,fetch,(peer,id,snippet) => confirmed.has(peer)
    ? seal(ctx,excerptContext(input.account,peer,id),snippet) : undefined);
  if (feed.account !== stored.external) throw conflict();
  if (input.op === "link") {
    const current = state.accounts.find(a=>a.id===input.account && a.revision===input.revision);
    const evidence = (events:ChannelEvent[]) => events.filter(e=>e.peer===input.peer).map(e=>[e.id,e.at,e.label,e.email,e.incoming,!!e.blocked,e.hint,e.thread,e.direct]);
    if (!current?.events || hash(evidence(feed.events))!==hash(evidence(current.events))) throw conflict();
    const excerpts = Object.fromEntries(feed.events.filter(e=>e.peer===input.peer && e.sealed).map(e=>[e.id,e.sealed]));
    return rpc(ctx,{...input,decision:hash(input),excerpts});
  }
  return rpc(ctx,{...input,kind:binding.kind,stripe:stored.stripe,external:feed.account,events:feed.events,limited:feed.limited});
}
