import { z } from "zod";
import { textSelection } from "./customer-channel-contract.ts";
import { graphVersion, type MetaChannel } from "./customer-channel-config.ts";
import { mapStripePayment } from "../integrations/providers/stripe.ts";
import { formatMinorMoney } from "./money.ts";

export const metaKind = z.enum(["instagram_messaging", "facebook_messenger"]);
export const metaId = z.string().regex(/^[1-9]\d{1,29}$/);
const access = z.string().min(10).max(4096).regex(/^[\x21-\x7e]+$/);
export const stripeBinding = z.object({ kind: z.literal("stripe"), key: z.string().regex(/^rk_live_[A-Za-z0-9_]{1,240}$/) }).strict();
export const channelBinding = z.union([stripeBinding,
  z.object({ kind: metaKind, page: metaId, token: access, owner: metaId }).strict()]);
export type ChannelBinding = z.infer<typeof channelBinding>;
type Row = Record<string, unknown>;
export type ChannelEvent = { id: string; peer: string; at: string; label: string; hint?: string; email?: string; incoming: boolean; blocked?: boolean; sealed?: string; thread?:string; direct?:boolean };
export type ChannelRead = { account: string; name: string; events: ChannelEvent[]; limited: boolean };
const object = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};
const display = (value: unknown) => typeof value === "string" && !/[\p{Cc}\p{Cf}<>]|https?:|[A-Za-z0-9_-]{40}/u.test(value) ? value.trim().slice(0, 80) : "";
const stop = (value: unknown) => typeof value === "string" && /(?:^(?:please\s+)?(?:cancel|end|quit|revoke)\b|\b(?:stop(?:all)?|unsubscribe|opt[ -]?out|remove me|no more messages|(?:do not|don['’]?t) (?:contact|text|message|dm) me)\b)/i.test(value.trim());
function date(value: unknown) {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time <= Date.now() + 60000 ? new Date(time).toISOString() : null;
}
function requireRead(condition: unknown): asserts condition {
  if (!condition) throw new Error("The account or read permission could not be verified.");
}
function rows(value: unknown, limit: number) {
  requireRead(Array.isArray(value) && value.length <= limit);
  return value.map(object);
}
async function get(url: string, authorization: string, request: typeof fetch) {
  const response = await request(url, { method: "GET", headers: { Authorization: authorization },
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12000) });
  requireRead(response.ok);
  const data = object(await response.json());
  requireRead(!data.error);
  return data;
}
function finish(account: string, name: string, events: ChannelEvent[], limited: boolean): ChannelRead {
  const unique = new Map<string, ChannelEvent>();
  for (const e of events) {
    const previous = unique.get(e.id);
    requireRead(!previous || JSON.stringify({...previous,sealed:null}) === JSON.stringify({...e,sealed:null}));
    unique.set(e.id, e);
  }
  return { account, name, limited, events: [...unique.values()].sort((a,b) => b.at.localeCompare(a.at)) };
}

async function stripe(input: z.infer<typeof stripeBinding>, request: typeof fetch) {
  const auth = "Bearer " + input.key, base = "https://api.stripe.com/v1";
  const account = await get(base + "/account", auth, request);
  requireRead(account.object === "account" && typeof account.id === "string" && /^acct_[a-zA-Z0-9]+$/.test(account.id));
  const source = await get(base + "/payment_intents?limit=50&expand[]=data.latest_charge&expand[]=data.customer", auth, request);
  const events: ChannelEvent[] = [];
  for (const row of rows(source.data, 50)) {
    const customer = object(row.customer), charge = object(row.latest_charge);
    if (row.object !== "payment_intent" || row.livemode !== true || row.status !== "succeeded" ||
        typeof row.id !== "string" || !/^pi_[A-Za-z0-9]+$/.test(row.id) || !Number.isSafeInteger(row.created) ||
        customer.object !== "customer" || customer.deleted || customer.livemode !== true ||
        typeof customer.id !== "string" || !/^cus_[a-zA-Z0-9]+$/.test(customer.id) ||
        charge.object !== "charge" || charge.livemode !== true || charge.payment_intent !== row.id ||
        charge.customer !== customer.id || charge.paid !== true || charge.disputed !== false || charge.currency !== row.currency) continue;
    const facts = mapStripePayment(row).data;
    const received = facts.amount_minor, refund = facts.amount_refunded_minor;
    if (typeof received !== "number" || received <= 0 || typeof refund !== "number" || refund < 0 || refund > received ||
        charge.amount_captured !== received || charge.refunded !== (refund === received) || typeof row.currency !== "string") continue;
    const amount = formatMinorMoney(received, row.currency), returned = formatMinorMoney(refund, row.currency);
    const email = z.email().safeParse(customer.email);
    const time = Number(row.created) * 1000;
    if (!amount || !returned || time < 1 || time > Date.now() + 60000) continue;
    events.push({ id: row.id, peer: customer.id, at: new Date(time).toISOString(), hint: display(customer.name),
      email: email.success ? email.data.toLowerCase() : undefined, incoming: refund < received,
      label: refund === received ? "Payment fully refunded · " + amount :
        refund ? "Payment " + amount + " · Refunded " + returned : "Payment received · " + amount });
  }
  return finish(account.id, display(object(account.business_profile).name) || account.id, events, source.has_more === true);
}

const graph = () => "https://graph.facebook.com/" + graphVersion();
export async function listMetaPages(kind: MetaChannel, token: string, request = fetch) {
  const result = await get(graph() + "/me/accounts?limit=50&fields=id,name,tasks,access_token" +
    (kind === "instagram_messaging" ? ",instagram_business_account{id,username}" : ""), "Bearer " + access.parse(token), request);
  return rows(result.data, 50).flatMap(row => {
    if(!Array.isArray(row.tasks)||!row.tasks.includes("MESSAGING"))return [];
    const instagram = object(row.instagram_business_account);
    const owner = kind === "instagram_messaging" ? instagram.id : row.id;
    const parsed = channelBinding.safeParse({ kind, page: row.id, owner, token: row.access_token });
    if (!parsed.success || !("page" in parsed.data)) return [];
    return [{ binding: parsed.data, label: display(kind === "instagram_messaging" ? instagram.username : row.name) || parsed.data.owner }];
  });
}
type SealExcerpt = (peer:string,id:string,snippet:string)=>string | undefined;
export type InboxBinding = Extract<ChannelBinding,{page:string}>;
export async function meta(input: InboxBinding, request: typeof fetch, seal?:SealExcerpt, peer?:string) {
  const instagram = input.kind === "instagram_messaging", auth = "Bearer " + input.token;
  const page = await get(graph() + "/me?fields=id,name" + (instagram ? ",instagram_business_account{id,username}" : ""), auth, request);
  const ig = object(page.instagram_business_account);
  requireRead(page.id === input.page && (instagram ? ig.id === input.owner : page.id === input.owner));
  const source = await get(graph() + "/" + input.page + "/conversations?platform=" + (instagram ? "instagram" : "messenger") +
    (peer?"&user_id="+metaId.parse(peer):"")+"&limit=10&fields=id,messages.limit(20){id,created_time,from,to,message}", auth, request);
  let limited = !!object(source.paging).next;
  const events: ChannelEvent[] = [];
  const conversations=rows(source.data,10);
  if(peer) requireRead(conversations.length===1);
  for (const conversation of conversations) {
    const messages = object(conversation.messages);
    const thread=typeof conversation.id==="string"&&/^[\w=:.+\/-]{1,320}$/.test(conversation.id)?conversation.id:undefined;
    const start=events.length;
    const more=!!object(messages.paging).next;
    limited ||= more;
    for (const row of rows(messages.data, 20)) {
      const from = object(row.from), recipients = object(row.to).data;
      if (!Array.isArray(recipients) || recipients.length !== 1 || !metaId.safeParse(from.id).success ||
          typeof row.id !== "string" || !/^[\w=:.+\/-]{1,320}$/.test(row.id)) continue;
      const to = object(recipients[0]), incoming = to.id === input.owner;
      if (!metaId.safeParse(to.id).success || from.id === to.id || (!incoming && from.id !== input.owner)) continue;
      const other = incoming ? from : to, at = date(row.created_time);
      if (!at || other.id === input.page || other.id === input.owner) continue;
      const snippet = seal && textSelection.safeParse(row.message);
      const sealed = snippet?.success ? seal?.(String(other.id),row.id,snippet.data) : undefined;
      events.push({ id: row.id, thread, peer: String(other.id), ...(sealed ? {sealed} : {}), hint: display(other.name ?? other.username), at, incoming,
        label: incoming ? "Message received" : "Message sent", blocked: incoming && stop(row.message) });
    }
    // Bad, group, partial or equivocal conversations can never authorize a reply.
    const batch=events.slice(start);
    if(thread&&!more&&batch.length===(messages.data as unknown[]).length&&new Set(batch.map(e=>e.peer)).size===1&&
       new Set(batch.map(e=>e.id)).size===batch.length){
      for(const e of batch)e.direct=true;
    }
  }
  return finish(input.page + "/" + input.owner, display(instagram ? ig.username : page.name) || input.owner, events, limited);
}
export async function readCustomerChannel(value: unknown, request = fetch, seal?:SealExcerpt) {
  const input = channelBinding.parse(value);
  if (input.kind === "stripe") return stripe(input, request);
  return meta(input, request, seal);
}
