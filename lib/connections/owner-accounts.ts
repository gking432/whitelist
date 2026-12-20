import type { SupabaseClient } from "@supabase/supabase-js";
import { WORKSPACE_PROVIDERS } from "./types.ts";

// The setup wizard needs account choices only. Never serialize a mailbox or
// customer import into the pre-discovery connection picker.
export async function readOwnerAccounts(admin: SupabaseClient, scope: { partnerId: string; clientId: string }) {
  const { data, error } = await admin.from("integration_connections")
    .select("id,partner_id,client_id,display_name,external_account_name,status,runtime_mode,view_only:config->workspace_view_only,provider:integration_providers!inner(provider_key)")
    .eq("partner_id", scope.partnerId).eq("client_id", scope.clientId)
    .in("provider.provider_key", [...WORKSPACE_PROVIDERS]).in("status", ["connected", "needs_attention"])
    .order("created_at").limit(100);
  if (error) return null;
  return data.map(row => {
    if (row.partner_id !== scope.partnerId || row.client_id !== scope.clientId) throw new Error("Account scope changed");
    const provider = (Array.isArray(row.provider) ? row.provider[0] : row.provider)?.provider_key;
    return { id: row.id, name: row.display_name || provider, account: row.external_account_name, provider,
      readOnly: row.view_only === true || ["stripe", "generic_inbound_webhook"].includes(provider),
      status: row.status, paused: row.runtime_mode === "paused" };
  });
}
