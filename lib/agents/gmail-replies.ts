import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readProviderCredentials } from "@/lib/integrations/credentials";
import { decryptSecret, encryptSecret } from "@/lib/integrations/secrets";
import { googleCredentialsCanAct } from "@/lib/connections/google-permissions";
import { hasWorkspaceReadGrants, type WorkspaceCredentials } from "@/lib/integrations/providers/workspace-oauth";
import { composeReply, prepareGmailReply, type Evidence } from "./gmail-reply-provider";
import {
  reviewMessage,
  type GmailCard,
  type GmailCommand,
  type GmailEvidence,
  type ReplyView,
} from "./gmail-review";

type ReplyContext = {
  live: boolean;
  opted: boolean;
  mode: string;
  revision: number;
  review: string;
  partner: string;
  client: string;
};
export type ReplySource = { identity: string; snapshot: GmailEvidence | null; reply?: ReplyContext };
type Command = Extract<GmailCommand, { op: "approve_send" | "retry_reply" | "start_replies" | "stop_replies" }>;
export type ReplyAction = Command | "automatic";
type Entry = {
  id: string;
  source: string;
  status: ReplyView["status"];
  expired: boolean;
  evidence: string;
  draft?: string;
};
type Info = {
  draft: boolean;
  send: boolean;
  quota: boolean;
  capped: boolean;
  entries: Entry[];
  routed: string[];
  receipts: {
    id: string;
    at: string;
    status: "sent" | "uncertain" | "rejected";
    gmailId?: string;
    approved: string;
  }[];
};
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const conflict = () => {
  throw Object.assign(Error("Reply unavailable"), { code: "PT409" });
};
const configured = () => !!process.env.OPENAI_API_KEY?.trim();

function open(text: string, id: string) {
  const data = JSON.parse(decryptSecret(text));
  if (data.id !== id || data.purpose !== "gmail-reply") return conflict();
  return data;
}
function seal(id: string, values: object) {
  return encryptSecret(JSON.stringify({ purpose: "gmail-reply", id, ...values }));
}
async function credentials(admin: SupabaseClient, card: GmailCard, identity: string) {
  const c = await readProviderCredentials<WorkspaceCredentials>(admin, card.connection);
  return c?.accessMode === "owner_selected" &&
    c.refreshToken &&
    c.accountId === identity &&
    c.accountName?.toLowerCase() === card.account &&
    hasWorkspaceReadGrants("google_workspace", c.scope ?? "") &&
    googleCredentialsCanAct(c, "email.send") &&
    c.scope?.split(/\s+/).includes("https://www.googleapis.com/auth/gmail.send")
    ? c
    : null;
}

export async function withReplies(
  admin: SupabaseClient,
  scope: object,
  state: ReplySource,
  card: GmailCard,
  action?: ReplyAction,
) {
  const context = state.reply;
  const manual = action === "automatic" ? undefined : action;
  if (!context || !card.active || !card.enabled) {
    if (manual) return conflict();
    return card;
  }
  if (manual && (manual.guard !== card.guard || manual.connection !== card.connection)) return conflict();
  const rpc = async (op: string, extra: object = {}) => {
    const { data, error } = await admin.rpc("gmail_reply_command", {
      p_command: { ...scope, guard: card.guard, op, ...extra },
    });
    if (error || !data) return conflict();
    return data;
  };
  if (manual?.op === "stop_replies") {
    await rpc("stop_replies");
    return card;
  }
  const info: Info = await rpc("info");
  const creds = info.draft ? await credentials(admin, card, state.identity) : null;
  const draft = !!creds,
    send = draft && info.send;
  const replies = (card.replies = {
    opted: context.opted,
    live: context.live,
    mode: context.mode,
    draft,
    send,
    quota: info.quota,
    capped: info.capped,
    configured: configured(),
    receipts: info.receipts.map(({ approved, ...r }) => ({
      ...r,
      recipient: String(open(approved, r.id).recipient),
    })),
  });
  if (manual?.op === "start_replies") {
    if (!draft || !configured() || context.opted) return conflict();
    await rpc("start_replies");
    return card;
  }
  if (!context.opted || !draft || !card.fresh || !card.version || !state.snapshot) {
    if (manual) return conflict();
    return card;
  }
  if (
    manual &&
    "version" in manual &&
    (manual.version !== card.version || !card.tasks.some((t) => t.id === manual.source))
  )
    return conflict();

  const rows = new Map<string, Evidence>();
  for (const raw of state.snapshot.messages) {
    const entry = reviewMessage.safeParse(raw);
    if (entry.success && entry.data.thread && entry.data.subject?.trim())
      rows.set(entry.data.id, entry.data as Evidence);
  }
  let count = 0;
  const started = Date.now();
  for (const task of card.tasks) {
    if (manual && "source" in manual && task.id !== manual.source) continue;
    const row = rows.get(task.id);
    if (!row || task.sender !== row.sender) {
      if (manual) return conflict();
      continue;
    }
    const proof = hash([
      context.partner,
      context.client,
      state.identity,
      card.account,
      task.sender,
      row.external,
      row.thread,
      row.at,
      row.subject,
      row.preview,
    ]);
    const source = {
      version: card.version,
      source: task.id,
      recipient: task.sender,
      mailbox: card.account,
      proof,
    };
    const entry = info.entries.find((e) => e.source === task.id);
    const view: ReplyView = { subject: row.subject, preview: row.preview ?? "", proof, status: "waiting" };
    task.reply = view;
    if (info.routed.includes(task.id)) {
      view.status = "blocked";
      if (manual) return conflict();
      continue;
    }
    if (entry) {
      if (entry.evidence !== proof) {
        view.status = "blocked";
        if (manual) return conflict();
        continue;
      }
      view.id = entry.id;
      view.status = entry.status === "preparing" && entry.expired ? "failed" : entry.status;
      if (entry.status === "ready" && entry.draft) {
        const stored = open(entry.draft, entry.id);
        if (stored.proof !== proof) return conflict();
        view.body = stored.body;
      }
    }
    if (manual?.op === "approve_send") {
      if (
        !creds ||
        !send ||
        !entry ||
        entry.id !== manual.id ||
        manual.proof !== proof ||
        manual.recipient !== task.sender ||
        manual.mailbox !== card.account ||
        !["ready", "failed", "quota"].includes(view.status)
      )
        return conflict();
      // Never trust posted routing information. Prepare from the server snapshot,
      // then re-evaluate authority and source in the transaction that claims it.
      const deliver = await prepareGmailReply({ ...creds }, row, manual.body).catch(conflict);
      const approval = {
        ...source,
        body: manual.body,
        thread: row.thread,
        subject: row.subject,
        account: state.identity,
        connection: card.connection,
      };
      const { claim } = await rpc("approve_send", {
        ...source,
        id: entry.id,
        sealed: seal(entry.id, approval),
        digest: hash(approval),
      });
      if (!claim) return conflict();
      try {
        const result = await deliver();
        await rpc("receipt", { claim, ...result });
      } catch {
        // The intent was committed as uncertain before the network request.
        // Includes dropped provider responses and failed receipt persistence.
      }
      return card;
    }
    const retry = manual?.op === "retry_reply";
    if (
      retry &&
      ((entry ? entry.id !== manual.id || entry.status !== "quota" : !replies.quota || manual.id !== undefined) ||
        !configured() ||
        replies.capped)
    )
      return conflict();
    if (
      !retry &&
      (entry ||
        action !== "automatic" ||
        !configured() ||
        replies.capped ||
        replies.quota ||
        count >= 3 ||
        Date.now() - started > 26000)
    )
      continue;
    count++;
    try {
      const reservation = await rpc("reserve", { ...source, retry, id: entry?.id });
      if (!reservation.id) {
        view.status = "blocked";
        if (retry) return conflict();
        continue;
      }
      const id = reservation.id;
      const result = await composeReply(task.reason, row).catch(() => null);
      const quota = result?.quota === true;
      const body = result && !result.quota ? result.body : undefined;
      await rpc("complete", { ...source, id, quota, sealed: body ? seal(id, { body, proof }) : null });
      view.id = id;
      view.body = body;
      view.status = quota ? "quota" : body ? "ready" : "failed";
      if (quota) replies.quota = true;
      if (!body) break;
    } catch {
      if (retry) return conflict();
      // No model retry on contention, stale source, cap or uncertain result.
      break;
    }
  }
  return card;
}
