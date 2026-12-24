import { createHash } from "node:crypto";
import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const title = z.string().nullable();
export const discoveryInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("profiles") }).strict(),
  z.object({ action: z.literal("review"), account: z.uuid() }).strict(),
  z.object({ action: z.literal("discover"), account: z.uuid() }).strict(),
  z.object({ action: z.literal("approve"), account: z.uuid(), key: z.uuid(), review: digest }).strict(),
]);
export type DiscoveryInput = z.infer<typeof discoveryInput>;
export const discoverySnapshot = z.object({
  crm: z.uuid().nullable(), ready: z.boolean(), version: digest,
  self: z.array(title), suppressed: z.array(z.string()),
  accounts: z.array(z.object({
    dueJob: z.uuid().nullable().default(null), running: z.boolean().default(false), retryAt: title.default(null),
    id: z.uuid(), email: z.string(), identity: z.string().min(1), streams: z.array(z.enum(["message", "appointment"])),
  })),
  contacts: z.array(z.object({ id: z.uuid(), email: title, name: title, at: title, unverified: z.boolean() })).max(1001),
  activity: z.array(z.object({ contact: z.uuid().nullable(), kind: z.enum(["message", "note", "system", "task", "appointment"]), at: z.string() })).max(501),
  events: z.array(z.object({
    id: z.uuid(), account: z.uuid(), kind: z.enum(["message", "appointment"]), external: z.string(),
    thread: title, at: title, facts: z.record(z.string(), z.unknown()),
  })).max(501),
  links: z.array(z.object({
    account: z.uuid(), contact: z.uuid(), email: z.string(), ids: z.array(z.uuid()), at: z.string(),
    key: z.uuid(), review: digest, actor: z.uuid(),
  })),
});
type Snapshot = z.infer<typeof discoverySnapshot>;
type EventRow = Snapshot["events"][number];
export type Moment = { at: string; label: string; title?: string; url?: string; account?: string };
type Person = { id?: string; phone?: string; email: string; name: string; timeline: Moment[] };
export type DiscoveryResult = {
  destination: "HubSpot" | "Meridian";
  profiles: Person[];
  suggestions: (Person & { reason: string; review: string; existing: boolean })[];
  notices: string[];
  pending: boolean;
};
type Evidence = {
  id: string; account: string; email: string; thread: string | null;
  displayName?: string; direction: "received" | "sent" | "invited"; moment: Moment;
};

export function mailbox(value: unknown) {
  if (typeof value !== "string" || value.length > 512 || /[\r\n\u0000-\u001f]/.test(value)) return null;
  const named = /^[^@<>;,]*<([^<>]+)>$/.exec(value.trim());
  const email = (named?.[1] ?? value).trim().toLowerCase();
  return email.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)
    && z.email().safeParse(email).success ? email : null;
}
// Alias equivalence is for excluding ourselves only. Never use it to join customers.
export function ownIdentity(email: string) {
  const [local, domain] = email.split("@");
  const base = local.split("+")[0];
  return ["gmail.com", "googlemail.com"].includes(domain) ? base.replaceAll(".", "") + "@gmail.com" : base + "@" + domain;
}
export function human(email: string, own: Set<string>) {
  return !own.has(ownIdentity(email)) &&
    !/(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|postmaster|bounce|notification|automated|newsletter|unsubscribe|marketing|calendar-notification|^alerts?([+._-]|$))/i.test(email.split("@")[0]) &&
    !/@(?:[a-z0-9-]+\.)*(?:calendar\.google\.com|groups\.google\.com|googlegroups\.com)$/i.test(email);
}
const validTime = (value: unknown): value is string => typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));
const byTime = (a: Moment, b: Moment) => Date.parse(a.at) - Date.parse(b.at);
const day = 86400000;

function safeText(value: unknown, max: number) {
  if (typeof value !== "string" || /(?:https?:\/\/|www\.|bearer |password|secret|token|verification code|one.time (?:pass|code)|\b\d{6,}\b|[\w-]{32,})/i.test(value)) return;
  return value.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, max) || undefined;
}
function senderName(value: unknown) {
  const name = typeof value === "string" && /^"?([\p{L}][\p{L}\p{M} .'-]{1,58})"?\s*<[^<>]+>$/u.exec(value.trim());
  return name ? safeText(name[1], 60) : undefined;
}
function displayName(rows: Evidence[]) {
  const names = new Set(rows.map(row => row.displayName).filter(Boolean));
  return names.size === 1 ? [...names][0] : undefined;
}
function calendarLink(value: unknown, external: string, account: string) {
  if (typeof value !== "string" || value.length > 1024) return;
  try {
    const addr = new URL(value), eid = addr.searchParams.get("eid");
    if (addr.protocol !== "https:" || !["calendar.google.com", "www.google.com"].includes(addr.host) ||
        addr.username || addr.password || !eid || !/^[a-zA-Z0-9_-]+={0,2}$/.test(eid) ||
        Buffer.from(eid, "base64url").toString() !== external + " " + account) return;
    return "https://calendar.google.com/calendar/event?eid=" + encodeURIComponent(eid);
  } catch { return; }
}
function evidence(row: EventRow, account: string, now: number): Evidence | null {
  const data = row.facts, title = safeText(data.title, 120);
  if (row.kind === "appointment") {
    if (!validTime(data.start) || Date.parse(data.start) < now - 31 * day || Date.parse(data.start) > now + 32 * day ||
        !Array.isArray(data.attendees) || data.attendees.length > 2) return null;
    const guests = data.attendees.filter(a => a?.self !== true);
    if (guests.length !== 1 || guests[0]?.resource || guests[0]?.response !== "accepted") return null;
    const email = mailbox(guests[0].email);
    if (!email || guests[0].email.toLowerCase() !== email) return null;
    return { id: row.id, account: row.account, email, direction: "invited", thread: null,
      moment: { at: data.start, title, label: "Google Calendar · Accepted invitation", account, url: calendarLink(data.link, row.external, account) } };
  }
  const from = mailbox(data.from), to = mailbox(data.to);
  if (!from || !to || from === to || (data.replyTo != null && mailbox(data.replyTo) !== from) || from !== data.sender || !row.thread || !/^[0-9a-f]{1,32}$/i.test(row.thread) ||
      !/^[0-9a-f]{1,32}$/i.test(row.external) || !validTime(row.at) || Date.parse(row.at) < now - 30 * day || Date.parse(row.at) > now ||
      !Array.isArray(data.labels) || data.labels.some(label => typeof label !== "string" ||
        /^(?:SPAM|TRASH|DRAFT|CATEGORY_(?:PROMOTIONS|SOCIAL|FORUMS|UPDATES))$/i.test(label))) return null;
  const sent = data.labels.includes("SENT");
  if (sent ? from !== account || data.inbound !== false : to !== account || !data.labels.includes("INBOX") || data.inbound !== true) return null;
  return { id: row.id, account: row.account, email: sent ? to : from, thread: row.thread, direction: sent ? "sent" : "received",
    displayName: sent ? undefined : senderName(data.from),
    moment: { at: row.at, account, title, label: sent ? "Gmail · Sent" : "Gmail · Received",
      url: "https://mail.google.com/mail/?authuser=" + encodeURIComponent(account) + "#all/" + row.external } };
}
function reasonFor(rows: Evidence[], existing: boolean) {
  const inbound = new Set(rows.filter(r => r.direction === "received").map(r => r.thread));
  if (rows.some(r => r.direction === "sent" && inbound.has(r.thread))) return "You exchanged emails in the same Gmail thread.";
  if (rows.some(r => r.direction === "invited")) return "This guest accepted a one-to-one event you organized.";
  if (existing && inbound.size) return "Direct email from the exact address on one customer record.";
  return null;
}
function group<T>(map: Map<string, T[]>, key: string, value: T) {
  const list = map.get(key) ?? [];
  list.push(value); map.set(key, list);
}

// Only the public result crosses the API boundary. Source IDs, suppression
// data, receipt identities and participant headers stay on the server.
export function discoverCustomers(snapshot: Snapshot, selected: string | null, actor: string, now = Date.now()) {
  const result: DiscoveryResult = { destination: snapshot.crm ? "HubSpot" : "Meridian", profiles: [], suggestions: [], notices: [], pending: false };
  const decisions = new Map<string, { email: string; contact: string | null; ids: string[] }>();
  const unavailable = { result, decisions };
  if (!snapshot.ready || snapshot.contacts.length > 1000) {
    result.pending = true;
    result.notices.push(snapshot.contacts.length > 1000 ? "This workspace exceeds the 1,000-contact review limit. Discovery is paused to avoid duplicates."
      : snapshot.crm ? "Refresh the selected HubSpot customer import in Apps. Local copies are disabled." : "The business workspace could not be verified.");
    return unavailable;
  }
  const own = new Set([...snapshot.self, ...snapshot.accounts.map(a => a.email)].map(mailbox).filter((v): v is string => !!v).map(ownIdentity));
  const suppressed = new Set(snapshot.suppressed.map(s => s.trim().toLowerCase()));
  const eligible = (email: string) => human(email, own) && !suppressed.has(email);
  const contacts = new Map<string, Snapshot["contacts"]>();
  for (const contact of snapshot.contacts) {
    const email = mailbox(contact.email);
    if (email && eligible(email)) group(contacts, email, contact);
  }
  const accounts = new Map(snapshot.accounts.filter(a => {
    const email = mailbox(a.email);
    return email && snapshot.accounts.filter(b => b.identity === a.identity || mailbox(b.email) === email).length === 1;
  }).map(a => [a.id, a]));
  const source = selected && accounts.get(selected);
  result.pending = !!selected && (!source || source.streams.length !== 2 || !!source.dueJob || source.running);
  if (source && source.dueJob) result.notices.push("Still importing. Continue to read the next pages of this account.");
  else if (source && source.running) result.notices.push("The account is still importing. Check again in a moment.");
  else if (source && source.retryAt) result.notices.push("The import is waiting for a scheduled retry. Try again later.");
  if (selected && !source) result.notices.push("This Google account is paused, disconnected or cannot be verified. Check Apps before trying again.");
  if (source && source.streams.length !== 2) {
    const missing = [!source.streams.includes("message") && "Gmail", !source.streams.includes("appointment") && "Calendar"].filter(Boolean).join(" and ");
    result.notices.push(missing + " needs a complete recent import. Only ready sources are shown. Check the connection in Apps if this persists.");
  }
  if (snapshot.events.length > 500 || snapshot.activity.length > 500) result.notices.push("Limited view. Showing up to 500 imported items and 500 workspace entries.");
  const events = new Map<string, Evidence[]>(), groups = new Map<string, Evidence[]>();
  for (const row of snapshot.events.slice(0, 500)) {
    const account = accounts.get(row.account);
    if (!account?.streams.includes(row.kind)) continue;
    const item = evidence(row, mailbox(account.email)!, now);
    if (!item || !eligible(item.email)) continue;
    group(events, item.email, item);
    if (row.account === selected) group(groups, item.email, item);
  }
  const activity = new Map<string, Moment[]>();
  for (const entry of snapshot.activity.slice(0, 500)) {
    if (entry.contact && !snapshot.crm && validTime(entry.at)) group(activity, entry.contact, { label: "Meridian · " + entry.kind, at: entry.at });
  }
  for (const [email, list] of contacts) {
    if (list.length !== 1 || list[0].unverified) continue;
    const contact = list[0], timeline = activity.get(contact.id) ?? [], approved: Evidence[] = [];
    if (validTime(contact.at)) timeline.push({ at: contact.at, label: snapshot.crm ? "HubSpot · Contact updated" : "Meridian · Contact created" });
    for (const link of snapshot.links) {
      if (link.email !== email || link.contact !== contact.id) continue;
      timeline.push({ at: link.at, label: "Meridian · Owner confirmed match" });
      // An approved link covers only this exact account, address and CRM ID.
      // Rebuild on every read so later imports appear and tombstones disappear.
      for (const item of events.get(email) ?? []) {
        if (item.account === link.account) { approved.push(item); timeline.push(item.moment); }
      }
    }
    result.profiles.push({ id: contact.id, name: contact.name?.trim() || displayName(approved) || email, email, timeline: timeline.sort(byTime) });
  }
  for (const [email, rows] of groups) {
    const matches = contacts.get(email) ?? [];
    if (matches.length > 1 || matches[0]?.unverified || (snapshot.crm && !matches.length) ||
        snapshot.links.some(link => link.email === email && link.account === selected)) continue;
    const reason = reasonFor(rows, matches.length === 1);
    if (!reason) continue;
    const contact = matches[0]?.id ?? null, ids = rows.map(row => row.id).sort();
    const review = createHash("sha256").update(JSON.stringify([snapshot.version, actor, selected, email, contact, ids])).digest("hex");
    decisions.set(review, { email, contact, ids });
    result.suggestions.push({ email, name: matches[0]?.name?.trim() || displayName(rows) || email, reason, review,
      existing: !!contact, timeline: rows.map(item => item.moment).sort(byTime) });
  }
  result.profiles.sort((a, b) => a.name.localeCompare(b.name));
  result.suggestions.sort((a, b) => Date.parse(b.timeline.at(-1)!.at) - Date.parse(a.timeline.at(-1)!.at));
  return { result, decisions };
}

type Save = { key: string; review: string; version: string; contact: string | null; ids: string[]; email: string };
type Rpc = (account: string | null, save: Save | null) => Promise<unknown>;
type PullOne = (connectionId: string, jobId: string, identity: string) => Promise<{ succeeded: number; failed: number }>;
export async function runCustomerDiscovery(input: DiscoveryInput, actor: string, rpc: Rpc, pullOne?: PullOne) {
  const account = input.action === "profiles" ? null : input.account;
  const read = async () => discoverySnapshot.parse(await rpc(account, null));
  let snapshot = await read();
  if (input.action === "discover" && pullOne) {
    // No polling or rescheduling. Each explicit action has a page/time budget.
    // Re-read authority, current connection and due work between page claims.
    const started = Date.now(), seen = new Set<string>();
    const identity = snapshot.accounts.find(source => source.id === account)?.identity;
    while (seen.size < 4 && Date.now() - started < 45000) {
      const source = snapshot.accounts.find(a => a.id === input.account);
      if (!source?.dueJob || source.identity !== identity || seen.has(source.dueJob) ||
          snapshot.accounts.filter(a => a.identity === identity || mailbox(a.email) === mailbox(source.email)).length !== 1) break;
      seen.add(source.dueJob);
      const page = await pullOne(input.account, source.dueJob, identity);
      snapshot = await read();
      if (page.succeeded !== 1 || page.failed) break;
    }
  }
  const { result, decisions } = discoverCustomers(snapshot, account, actor);
  if (input.action !== "approve") return { result };
  const prior = snapshot.links.find(link => link.key === input.key);
  if (prior) {
    return prior.account === account && prior.review === input.review && prior.actor === actor
      ? { saved: input.review, replayed: true } : { conflict: true };
  }
  const choice = decisions.get(input.review);
  if (!choice) return { conflict: true };
  const receipt = await rpc(account, { ...choice, key: input.key, review: input.review, version: snapshot.version });
  const checked = z.object({ key: z.literal(input.key), review: z.literal(input.review), replayed: z.boolean() }).strict().parse(receipt);
  return { saved: checked.review, replayed: checked.replayed };
}
