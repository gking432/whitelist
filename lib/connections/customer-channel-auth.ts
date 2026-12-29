import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { connectionsContextDecision } from "./context";
import { googleOnboardingRequestOrigin, readGoogleOnboardingSessionId } from "@/lib/auth/google-onboarding";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { getAppUrl } from "@/lib/env";
import { decryptSecret, encryptSecret, isSecretsEncryptionConfigured, safeEqualSecrets } from "@/lib/integrations/secrets";
import { graphVersion, inboxClient, inboxConfig, inboxScopes, metaChannelReady, type MetaChannel } from "./customer-channel-config";
import { metaKind } from "./customer-channel-read";

export const privateHeaders = { "Cache-Control": "private, no-store", Vary: "Cookie, X-Workstation-Scope", "Referrer-Policy": "no-referrer" };
const callbackPath = "/api/oauth/customer-meta/callback";
const cookie = "meridian_customer_inbox";
const ttl = 600;
const token = z.string().min(10).max(1800).regex(/^[\x21-\x7e]+$/);
const handoff = z.object({
  purpose: z.literal("customer-inbox-v1"), actor: z.string(), session: z.string(), partner: z.string(), client: z.string(),
  state: z.uuid(), expires: z.number().int(), origin: z.string(), kind: metaKind, onboarding: z.boolean(), token: token.optional(),
}).strict();
type Handoff = z.infer<typeof handoff>;
export function channelOrigin() { return new URL(getAppUrl()).origin; }
export async function ownerContext(request: NextRequest, callback = false) {
  const origin = channelOrigin();
  if (googleOnboardingRequestOrigin(request) !== origin || (!callback && request.headers.get("origin") !== origin)) return null;
  const access = await connectionsContextDecision(true);
  if (access.kind !== "ok") return null;
  const { portal, user, scope } = access.context;
  if (portal.access.role !== "client_owner" || portal.access.isImpersonating || portal.user.id !== user.id ||
      (!callback && request.headers.get("X-Workstation-Scope") !== user.id + ":" + scope.clientId)) return null;
  const client = await createSupabaseServerClient();
  const session = client && await readGoogleOnboardingSessionId(client, user.id);
  const admin = session && createSupabaseAdminClient();
  if (!admin || !session) return null;
  return { admin, session, scope, actor: user.id };
}
type Context = NonNullable<Awaited<ReturnType<typeof ownerContext>>>;

function identity(ctx: Context) {
  return { actor:ctx.actor, session:ctx.session, partner:ctx.scope.partnerId, client:ctx.scope.clientId, origin:channelOrigin() };
}
export function pendingInbox(request: NextRequest, ctx: Context) {
  const entries = request.cookies.getAll(cookie);
  if (entries.length !== 1 || request.headers.get("cookie")?.split(";").filter(value=>value.trim().startsWith(cookie+"=")).length !== 1) return null;
  try {
    const pending = handoff.parse(JSON.parse(decryptSecret(entries[0].value)));
    const expected = identity(ctx);
    if (pending.expires <= Date.now() || !metaChannelReady(pending.kind) ||
      (Object.keys(expected) as (keyof typeof expected)[]).some(k=>pending[k]!==expected[k])) return null;
    return pending;
  } catch { return null; }
}
export function withHandoff(response: NextResponse, value?: Handoff) {
  const stored = value ? encryptSecret(JSON.stringify(handoff.parse(value))) : "";
  if (stored.length > 3800) throw new Error("Handoff too large");
  response.cookies.set(cookie,stored,{path:"/",httpOnly:true,sameSite:"lax",secure:channelOrigin().startsWith("https:"),
    maxAge:value ? Math.max(0,Math.ceil((value.expires-Date.now())/1000)) : 0});
  return response;
}
export function startInbox(ctx: Context, kind: MetaChannel, onboarding: boolean) {
  const app = inboxClient();
  if (!app || !metaChannelReady(kind) || !isSecretsEncryptionConfigured()) throw new Error("Setup required");
  const state = randomUUID();
  const url = new URL("https://www.facebook.com/"+graphVersion()+"/dialog/oauth");
  const config=inboxConfig(kind);
  url.search = new URLSearchParams({client_id:app.clientId, redirect_uri:channelOrigin()+callbackPath, response_type:"code",
    state,...(config?{config_id:config}:{scope:inboxScopes(kind).join(",")})}).toString();
  return withHandoff(NextResponse.json({url:url.href},{headers:privateHeaders}),
    {purpose:"customer-inbox-v1",...identity(ctx),kind,onboarding,state,expires:Date.now()+ttl*1000});
}

export async function finishInbox(request: NextRequest) {
  const back = (onboarding:boolean, result:string) => {
    const path = onboarding ? "/client/onboarding" : "/client/customers";
    return NextResponse.redirect(channelOrigin()+path+"?inbox="+result, {status:303,headers:privateHeaders});
  };
  let onboarding = false;
  try {
    const ctx = await ownerContext(request,true);
    const attempt = ctx && pendingInbox(request,ctx);
    const params = request.nextUrl.searchParams;
    if (!attempt || attempt.token || params.getAll("state").length!==1 ||
      !safeEqualSecrets(attempt.state,params.get("state")!)) return back(false,"denied");
    onboarding = attempt.onboarding;
    const code = params.get("code"), app = inboxClient();
    if (!app || !code || params.has("error") || code.length>4096 || params.getAll("code").length!==1)
      return withHandoff(back(onboarding,"denied"));
    const exchange = await fetch("https://graph.facebook.com/"+graphVersion()+"/oauth/access_token", {
      method:"POST",body:new URLSearchParams({client_id:app.clientId,client_secret:app.clientSecret,code,redirect_uri:channelOrigin()+callbackPath}),
      cache:"no-store",redirect:"error",signal:AbortSignal.timeout(12000),
    });
    if (!exchange.ok) return withHandoff(back(onboarding,"denied"));
    const body = await exchange.json();
    if (body.error || attempt.expires <= Date.now()) return withHandoff(back(onboarding,"denied"));
    // The Page token inherits the lifetime of the authorization used by /me/accounts.
    const graph="https://graph.facebook.com/"+graphVersion();
    const extended=await fetch(graph+"/oauth/access_token",{method:"POST",cache:"no-store",redirect:"error",signal:AbortSignal.timeout(12000),
      body:new URLSearchParams({client_id:app.clientId,client_secret:app.clientSecret,grant_type:"fb_exchange_token",fb_exchange_token:token.parse(body.access_token)})});
    if(!extended.ok)throw Error();
    const result=await extended.json();
    if(result.error||!Number.isFinite(result.expires_in)||result.expires_in<=ttl)throw Error();
    const access=token.parse(result.access_token);
    const permissions=await fetch(graph+"/me/permissions",{method:"GET",cache:"no-store",redirect:"error",signal:AbortSignal.timeout(10000),
      headers:{Authorization:"Bearer "+access}});
    if(!permissions.ok)throw Error();
    const grants=z.object({data:z.array(z.object({permission:z.string(),status:z.string()})).max(100)}).parse(await permissions.json());
    if(attempt.expires<=Date.now()||!inboxScopes(attempt.kind).every(scope=>grants.data.some(g=>g.permission===scope&&g.status==="granted")))throw Error();
    return withHandoff(back(onboarding,"choose"),{...attempt,token:access});
  } catch { return withHandoff(back(onboarding,"denied")); }
}
