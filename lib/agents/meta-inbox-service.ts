import { randomUUID, createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { open, seal, excerptContext, type Context } from "@/lib/connections/customer-channel-service";
import { channelBinding, meta, type ChannelEvent } from "@/lib/connections/customer-channel-read";
import { metaChannelReady } from "@/lib/connections/customer-channel-config";
import { type InboxCommand, type InboxView, type Turn } from "./meta-inbox-contract";
import { safeDirectText, inWindow, prepareDirectReply } from "./meta-provider";
import { composeReply } from "./gmail-reply-provider";
import { delivery, type Delivery } from "./gmail-review";
import { inboxTopic, scheduleReview } from "./gmail-review-queue";

type Entry = {
  key: string;
  event: ChannelEvent;
  contact: string;
  customer: string;
  id?: string;
  proof?: string;
  draft?: string;
  status: Turn["status"];
};
type State = Omit<InboxView, "configured" | "ai" | "turns" | "receipts"> & {
  encrypted: string;
  external: string;
  partner: string;
  client: string;
  revision: string;
  linked: string[];
  items: Entry[];
  receipts: (InboxView["receipts"][number] & { approved: string; receipt?: string })[];
};
type Lease = Delivery & { lease: string };
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const conflict = () => {
  throw Object.assign(Error("Review changed"), { code: "PT409" });
};
const configured = () => !!process.env.OPENAI_API_KEY?.trim();
const scope = (s: State) => ({ scope: { partnerId: s.partner, clientId: s.client } });
const rpc = async (admin: SupabaseClient, command: object) => {
  const { data, error } = await admin.rpc("meta_inbox_command", { p_command: command });
  if (error) throw error;
  if (!data) return conflict();
  return data;
};
async function inspect(admin: SupabaseClient, key: object): Promise<State> {
  const state = await rpc(admin, { ...key, op: "inspect" });
  if (state.stopped) return conflict();
  return state;
}
function binding(s: State) {
  if (!metaChannelReady(s.kind)) return conflict();
  const b = channelBinding.parse(open(scope(s), s.kind + "/" + s.external, s.encrypted));
  if (b.kind === "stripe" || b.kind !== s.kind || b.page + "/" + b.owner !== s.external) return conflict();
  return b;
}

function turn(s: State, item: Entry): Turn | null {
  const e = item.event;
  if (!e.sealed || !e.thread || !e.direct || !e.incoming || e.blocked || !inWindow(e.at)) return null;
  const text = open(scope(s), excerptContext(s.account, e.peer, e.id), e.sealed);
  if (!safeDirectText(text)) return null;
  const proof = hash([item.key, s.account, item.contact, e.thread, e.at, e.peer, e.id, text]);
  if (item.id && item.proof !== proof) return null;
  const draft =
    item.id && item.draft ? open(scope(s), "meta-draft/" + item.id + "/" + proof, item.draft) : undefined;
  return {
    source: item.key,
    proof,
    id: item.id,
    customer: item.customer || "Linked customer",
    contact: item.contact,
    peer: e.peer,
    hint: e.hint,
    text,
    at: e.at,
    status: item.status ?? "waiting",
    draft,
  };
}
function view(s: State): InboxView {
  const {
    account,
    label,
    kind,
    guard,
    mode,
    mine,
    readable,
    planBlocked,
    drafting,
    sending,
    at,
    limited,
    stale,
    busy,
    queued,
    issue,
    next,
    quota,
    capped,
  } = s;
  const ready = metaChannelReady(kind);
  const turns =
    ready && !issue && !stale && readable
      ? s.items.flatMap((item) => {
          const row = turn(s, item);
          return row ? [row] : [];
        })
      : [];
  return {
    account,
    label: label + " · " + s.external,
    kind,
    guard,
    mode,
    mine,
    readable,
    planBlocked,
    drafting,
    sending,
    at,
    limited,
    stale,
    busy,
    queued,
    issue,
    next,
    quota,
    capped,
    configured: ready,
    ai: configured(),
    turns,
    receipts: s.receipts.map(({ id, at, status, approved, receipt }) => ({
      id,
      at,
      status,
      customer: open(scope(s), "meta-approval/" + id, approved).customer,
      provider: receipt,
    })),
  };
}
async function draft(admin: SupabaseClient, key: object, s: State, row: Turn) {
  if (
    !s.mine ||
    !s.drafting ||
    s.mode === "observe" ||
    s.mode === "off" ||
    !configured() ||
    s.capped ||
    !metaChannelReady(s.kind)
  )
    return conflict();
  const target = { ...key, guard: s.guard, source: row.source, proof: row.proof };
  const { id } = await rpc(admin, { ...target, op: "reserve" });
  if (!id) return false;
  const result = await composeReply("direct message", { subject: "", preview: row.text }).catch(() => null);
  const sealed = result?.body ? seal(scope(s), "meta-draft/" + id + "/" + row.proof, result.body) : null;
  await rpc(admin, { ...target, op: "complete", id, quota: !!result?.quota, sealed });
  return !!sealed;
}

// One delivery, one account, one bounded read. No generic job queue or sends.
export async function runInbox(admin: SupabaseClient, token: Delivery, initialLease?: string) {
  const ticket = delivery.parse(token);
  const claimed = initialLease ? { lease: initialLease } : await rpc(admin, { ...ticket, op: "claim" });
  if (claimed.stopped) return "stopped";
  if (!claimed.lease || claimed.busy) return conflict();
  const key: Lease = { ...ticket, lease: claimed.lease };
  let issue = true,
    queued = false;
  const next = randomUUID();
  try {
    const initial = await inspect(admin, key);
    const peers = new Set(initial.linked);
    const feed = await meta(binding(initial), fetch, (peer, id, text) =>
      peers.has(peer) ? seal(scope(initial), excerptContext(initial.account, peer, id), text) : undefined,
    );
    const saved = await rpc(admin, {
      ...key,
      op: "store",
      revision: initial.revision,
      external: feed.account,
      events: feed.events,
      limited: feed.limited,
    });
    if (!saved.ok) return "stopped";
    const s = await inspect(admin, key);
    if (s.drafting && s.mode !== "observe" && s.mine && configured() && !s.capped && !s.quota) {
      for (const row of view(s)
        .turns.filter((row) => !row.id)
        .slice(0, 3)) {
        if (!(await draft(admin, key, s, row))) break;
      }
    }
    issue = false;
    const checked = await inspect(admin, key);
    if (!checked.readable || !metaChannelReady(checked.kind)) return "stopped";
    queued = await scheduleReview(inboxTopic, { ticket: next, generation: key.generation }, 900);
  } catch {
    // Token expiry, revocation and provider errors stop automatic reads.
    // Explicit refresh or a fresh Page authorization is needed to restart.
  }
  const done = await rpc(admin, { ...key, op: "finish", issue, queued, next });
  return done.stopped ? "stopped" : queued ? "scheduled" : "manual";
}

export async function ownerInbox(ctx: Context, input: InboxCommand) {
  const base = {
    partner: ctx.scope.partnerId,
    client: ctx.scope.clientId,
    actor: ctx.actor,
    session: ctx.session,
  };
  const admin = ctx.admin;
  if (input.op === "list") {
    const result = await rpc(admin, { ...base, op: "list" });
    const inboxes: InboxView[] = [];
    for (const account of result.accounts) inboxes.push(view(await inspect(admin, { ...base, account })));
    return { inboxes };
  }
  const key = { ...base, account: input.account };
  const s = await inspect(admin, key);
  if (s.guard !== input.guard) return conflict();
  if (input.op === "stop") {
    await rpc(admin, { ...key, op: "stop", guard: s.guard });
  } else if (input.op === "configure" || input.op === "refresh") {
    if (!metaChannelReady(s.kind) || (input.op === "configure" && input.mode !== "observe" && !configured()))
      return conflict();
    const work = await rpc(admin, { ...key, ...input });
    if (!work.lease) return conflict();
    await runInbox(admin, { ticket: work.ticket, generation: work.generation }, work.lease);
  } else if (input.op === "retry" || input.op === "approve") {
    const item = s.items.find((v) => v.key === input.source);
    const row = item && turn(s, item);
    if (
      !item ||
      !row ||
      row.proof !== input.proof ||
      !s.mine ||
      !s.drafting ||
      s.mode === "observe" ||
      s.mode === "off"
    )
      return conflict();
    if (input.op === "retry") {
      if (row.status !== "quota" && !(s.quota && !row.id)) return conflict();
      await draft(admin, key, s, row);
    } else {
      if (
        s.issue ||
        !s.sending ||
        s.mode !== "require_approval" ||
        row.id !== input.id ||
        !["ready", "quota", "failed"].includes(row.status)
      )
        return conflict();
      const send = await prepareDirectReply(binding(s), item.event, row.text, input.body).catch(conflict);
      const approved = {
        proof: row.proof,
        source: row.source,
        customer: row.customer,
        contact: row.contact,
        peer: row.peer,
        body: input.body,
        kind: s.kind,
        external: s.external,
        thread: item.event.thread,
        message: item.event.id,
        account: s.account,
        actor: ctx.actor,
      };
      const { claim } = await rpc(admin, {
        ...key,
        op: "approve",
        guard: s.guard,
        source: row.source,
        proof: row.proof,
        id: row.id,
        digest: hash(approved),
        sealed: seal(scope(s), "meta-approval/" + row.id, approved),
      });
      if (!claim) return conflict();
      try {
        const result = await send();
        await rpc(admin, { op: "receipt", claim, ...result });
      } catch {
        // The committed uncertain receipt is final unless this exact call succeeds.
      }
    }
  }
  return { inbox: view(await inspect(admin, key)) };
}
