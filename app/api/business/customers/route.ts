import { NextResponse, type NextRequest } from "next/server";
import { connectionsContextDecision } from "@/lib/connections/context";
import { channelDirectory, includeChannelHistory } from "@/lib/connections/customer-channel-service";
import { discoveryInput, runCustomerDiscovery } from "@/lib/connections/customer-discovery";
import { readGoogleOnboardingSessionId } from "@/lib/auth/google-onboarding";
import { processConnectorSyncJobs } from "@/lib/integrations/connectors/sync-runner";
import { isSameOrigin } from "@/lib/auth/same-origin";
import { getAppUrl } from "@/lib/env";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const maxDuration = 120;
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie, X-Workstation-Scope" };
function reject(status: number) {
  return NextResponse.json({ error: status === 409 ? "Review changed" : "Customer review unavailable" }, { status, headers });
}

export async function POST(request: NextRequest) {
  if (!isSameOrigin(request.headers.get("origin"), getAppUrl())) return reject(403);
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return reject(415);
  if (Number(request.headers.get("content-length")) > 1024) return reject(413);
  const text = await request.text();
  if (text.length > 1024) return reject(413);
  let input;
  try { input = discoveryInput.parse(JSON.parse(text)); } catch { return reject(400); }
  try {
    const access = await connectionsContextDecision(true);
    if (access.kind !== "ok") return reject(access.kind === "denied" ? 403 : 503);
    const { portal, user, scope } = access.context;
    if (portal.access.role !== "client_owner" || portal.access.isImpersonating || portal.user.id !== user.id ||
        request.headers.get("X-Workstation-Scope") !== user.id + ":" + scope.clientId) return reject(403);
    const client = await createSupabaseServerClient();
    if (!client) return reject(503);
    const session = await readGoogleOnboardingSessionId(client, user.id);
    if (!session) return reject(403);
    const admin = createSupabaseAdminClient();
    if (!admin) return reject(503);
    const output = await runCustomerDiscovery(input, user.id, async (account, save) => {
      const { data, error } = await admin.rpc("review_customer_discovery", {
        p_partner: scope.partnerId, p_client: scope.clientId, p_actor: user.id,
        p_session: session, p_connection: account, p_save: save,
      });
      if (error) throw error;
      return data;
    }, (connectionId, jobId, identity) => processConnectorSyncJobs(1, {
      connectionId, readOnly: true, discovery: { ...scope, jobId, identity },
    }));
    if (input.action === "profiles" && output.result) {
      includeChannelHistory(output.result, await channelDirectory({actor:user.id,scope,session,admin}));
    }
    return "conflict" in output ? reject(409) : NextResponse.json(output, { headers });
  } catch (error) {
    const code = (error as { code?: string })?.code;
    return reject(code === "42501" ? 403 : code === "PT409" || code === "23505" ? 409 : 503);
  }
}
