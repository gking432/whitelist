import { redirect } from "next/navigation";
import { connectionsContextDecision } from "@/lib/connections/context";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { readOwnerAccounts } from "@/lib/connections/owner-accounts";
import { CustomerReview } from "@/components/business/customer-channels";
import { readOwnerProviderOptions } from "@/lib/connections/provider-options";

export const dynamic = "force-dynamic";
export const metadata = { title: { absolute: "Customers" } };

export default async function CustomersPage() {
  const access = await connectionsContextDecision(true);
  if (access.kind !== "ok" || access.context.portal.access.role !== "client_owner" || access.context.portal.access.isImpersonating) redirect("/client");
  const { scope, user } = access.context;
  const admin = createSupabaseAdminClient();
  if (!admin) return <p role="alert">Customer records are unavailable.</p>;
  const apps = await readOwnerAccounts(admin, scope);
  if (!apps) return <p role="alert">Accounts could not be checked. Reload to try again.</p>;
  const key = user.id + ":" + scope.clientId;
  return <div className="min-w-0 max-w-3xl space-y-5">
    <h1 className="text-2xl font-medium tracking-tight">Customers</h1>
    <CustomerReview providers={readOwnerProviderOptions()} key={key} apps={apps} scopeKey={key} />
  </div>;
}
