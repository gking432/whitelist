import { withReplies, type ReplyAction, type ReplySource } from "./gmail-replies";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readProviderCredentials } from "@/lib/integrations/credentials";
import { hasWorkspaceReadGrants, type WorkspaceCredentials } from "@/lib/integrations/providers/workspace-oauth";
import { processConnectorSyncJobs } from "@/lib/integrations/connectors/sync-runner";
import {
  delivery,
  gmailTasks,
  type Delivery,
  type GmailCard,
  type GmailCommand,
  type GmailEvidence,
} from "./gmail-review";
import { scheduleGmailReview } from "./gmail-review-queue";

type Owner = {
  actor: string;
  session: string;
  scope: { partnerId: string; clientId: string };
  admin: SupabaseClient;
};
type Scope = { actor: string; session: string; partner: string; client: string; connection: string };
type Lease = Delivery & { lease: string };
type Source = { identity: string; account: string; connection: string };
type Snapshot = Omit<GmailCard, "tasks"> &
  ReplySource &
  Source & {
    tasks: string[];
    snapshot: GmailEvidence | null;
    current: boolean;
    due: string | null;
  };
const conflict = () => Object.assign(new Error("Account or import changed"), { code: "PT409" });
async function call(admin: SupabaseClient, command: object) {
  const { data, error } = await admin.rpc("owner_gmail_review", { p_command: command });
  if (error) throw error;
  if (!data) throw new Error("Could not verify Gmail review");
  return data;
}
async function authorized(admin: SupabaseClient, source: Source) {
  const saved = await readProviderCredentials<WorkspaceCredentials>(admin, source.connection);
  return (
    !!saved?.refreshToken &&
    saved.accountId === source.identity &&
    saved.accountName?.trim().toLowerCase() === source.account &&
    (saved.accessMode === "read_only" || saved.accessMode === "owner_selected") &&
    hasWorkspaceReadGrants("google_workspace", saved.scope ?? "")
  );
}

// Reading Today can reconcile newly imported metadata. It never requests
// provider work. Only a previously enabled exact account can publish tasks.
async function reconcile(
  admin: SupabaseClient,
  scope: Scope | Lease,
  action?: ReplyAction,
): Promise<GmailCard | null> {
  const first = await call(admin, { ...scope, op: "snapshot" });
  if (first.stopped) return null;
  let state: Snapshot = first;
  const verified = state.active && (await authorized(admin, state));
  const candidates = verified && state.fresh && state.snapshot ? gmailTasks(state.snapshot) : [];
  if (verified && state.fresh && !state.current && state.version) {
    const saved = await call(admin, {
      ...scope,
      op: "publish",
      version: state.version,
      matches: candidates.map(({ id, reason }) => ({ id, reason })),
    });
    if (saved.stopped) return null;
    state = saved;
  }
  // Only opted-in owner cards may expose a source excerpt or editable reply.
  const {
    connection,
    account,
    enabled,
    observe,
    guard,
    version,
    lastRun,
    checked,
    imported,
    next,
    queued,
    busy,
    waiting,
  } = state;
  return withReplies(
    admin,
    scope,
    state,
    {
      connection,
      account: account || "Google account",
      enabled,
      observe,
      guard,
      version,
      lastRun,
      checked,
      imported,
      next,
      queued,
      busy,
      waiting,
      active: !!verified,
      eligible: state.eligible && (!state.active || !!verified),
      fresh: !!verified && state.fresh,
      blocked: state.blocked || (state.active && !verified),
      tasks: state.current && verified ? candidates.filter((t) => state.tasks.includes(t.id)) : [],
    },
    action,
  );
}

export async function runGmailReview(admin: SupabaseClient, message: Delivery, ownerLease?: string) {
  const ticket = delivery.parse(message);
  const claimed = ownerLease ? { lease: ownerLease } : await call(admin, { ...ticket, op: "claim" });
  if (claimed.stopped) return "stopped";
  if (claimed.early || claimed.busy || !claimed.lease) throw conflict();
  const scope: Lease = { ...ticket, lease: claimed.lease };
  try {
    const started = Date.now(),
      seen = new Set<string>();
    while (seen.size < 3 && Date.now() - started < 60000) {
      const item = await call(admin, { ...scope, op: "check" });
      if (item.stopped) return "stopped";
      if (!item.due || seen.has(item.due) || item.blocked) break;
      if (!(await authorized(admin, item))) throw conflict();
      seen.add(item.due);
      // The existing discovery runner fences this exact job and bypasses
      // projection, inbound routing, pushes and unrelated queue recovery.
      const pulled = await processConnectorSyncJobs(1, {
        connectionId: item.connection,
        readOnly: true,
        discovery: {
          partnerId: item.partner,
          clientId: item.client,
          identity: item.identity,
          jobId: item.due,
          gmailReview: scope,
        },
      });
      if (pulled.succeeded !== 1 || pulled.failed) break;
    }
    const result = await reconcile(admin, scope, "automatic");
    if (!result) return "stopped";
    const latest = await call(admin, { ...scope, op: "check" });
    if (latest.stopped) return "stopped";
    const delay = latest.due ? 90 : 900;
    const nextTicket = randomUUID();
    const queued =
      !!result.active &&
      !latest.blocked &&
      !!latest.waiting &&
      (await scheduleGmailReview({ generation: scope.generation, ticket: nextTicket }, delay));
    // Publish before rotating. A failed commit leaves only an unusable
    // orphan ticket. Redelivery can neither publish duplicates nor replay it.
    const finished = await call(admin, { ...scope, op: "finish", nextTicket, delay, queued });
    return finished.stopped ? "stopped" : queued ? "scheduled" : "manual";
  } catch (error) {
    await call(admin, { ...scope, op: "retry" }).catch(() => {});
    throw error;
  }
}

export async function ownerGmailReview(ctx: Owner, input: GmailCommand) {
  const { admin, actor, session } = ctx;
  const base = { partner: ctx.scope.partnerId, client: ctx.scope.clientId, actor, session };
  if (input.op === "list") {
    const { connections } = await call(admin, { ...base, op: "list" });
    const accounts: GmailCard[] = [];
    for (const connection of connections) {
      const card = await reconcile(admin, { ...base, connection });
      if (card) accounts.push(card);
    }
    return { accounts };
  }
  const scope = { ...base, connection: input.connection };
  if (input.op === "enable" || input.op === "refresh") {
    const snapshot = await call(admin, { ...scope, op: "snapshot" });
    if (!snapshot.eligible || snapshot.guard !== input.guard || !(await authorized(admin, snapshot)))
      throw conflict();
    const work = await call(admin, { ...scope, ...input });
    await runGmailReview(admin, { ticket: work.ticket, generation: work.generation }, work.lease);
  } else if (
    input.op === "start_replies" ||
    input.op === "stop_replies" ||
    input.op === "approve_send" ||
    input.op === "retry_reply"
  ) {
    await reconcile(admin, scope, input as ReplyAction);
    if (input.op === "start_replies") await reconcile(admin, scope, "automatic");
  } else {
    await call(admin, { ...scope, ...input });
  }
  return { account: await reconcile(admin, scope) };
}
