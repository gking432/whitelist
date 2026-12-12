import { createHash, randomUUID } from "node:crypto";
import { createServerClient, type CookieOptions } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { getAppUrl, getSupabasePublicEnv } from "../env.ts";
import { decryptSecret, encryptSecret, isSecretsEncryptionConfigured } from "../integrations/secrets.ts";
import { checkRateLimit } from "../integrations/rate-limit.ts";
import { createSupabaseAuthCookieAdapter, normalizeSupabaseAuthCookies, supabaseAuthFetch } from "../supabase/auth-cookie-safety.ts";
import { googleOnboardingRequestOrigin } from "./google-onboarding.ts";

export const EMAIL_ONBOARDING_ATTEMPT_COOKIE = "workstation_email_onboarding_attempt";
const TTL_MS = 20 * 60 * 1000;
const uuid = z.uuid();
const common = { version: z.literal(1), attemptId: uuid, draftId: uuid, requestKey: uuid,
  issuedAt: z.number().int().nonnegative(), expiresAt: z.number().int().nonnegative() };
const attemptSchema = z.object({ ...common, purpose: z.literal("email_onboarding_attempt"), emailHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const handoffSchema = z.object({ ...common, actorId: uuid, sessionId: uuid }).strict();
const proofSchema = z.object({ ...common, purpose: z.literal("email_onboarding_navigation_proof"), emailHash: z.string().regex(/^[a-f0-9]{64}$/), actorId: uuid, sessionId: uuid }).strict();
const inputSchema = z.object({ email: z.string().trim().max(254).email().transform(value => value.toLowerCase()), draftId: uuid, requestKey: uuid }).strict();
export type EmailOnboardingHandoff = z.infer<typeof handoffSchema>;
type Dependencies = { fetch?: typeof fetch; now?: () => number; randomUUID?: () => string; rateLimit?: typeof checkRateLimit };

function safeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === "/" &&
      (url.protocol === "https:" || url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) ? url.origin : null;
  } catch { return null; }
}

/** Availability of existing local configuration, not a mail-delivery probe. */
export function isEmailOnboardingConfigured(): boolean {
  const env = getSupabasePublicEnv();
  return !!env && !!env.anonKey.trim() && !!safeOrigin(env.url) && !!safeOrigin(getAppUrl()) && isSecretsEncryptionConfigured();
}

function response(body: object, status: number) {
  const result = NextResponse.json(body, { status });
  result.headers.set("Cache-Control", "private, no-store");
  result.headers.set("Referrer-Policy", "no-referrer");
  return result;
}
function hashEmail(value: string) { return createHash("sha256").update(value.trim().toLowerCase()).digest("hex"); }
function current(value: { issuedAt: number; expiresAt: number }, now: number) {
  return Number.isSafeInteger(now) && value.issuedAt % 1000 === 0 && value.issuedAt <= now && value.expiresAt === value.issuedAt + TTL_MS && value.expiresAt > now;
}
function decode(value: string | undefined): unknown {
  if (!value || value.length > 4096 || !/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) return null;
  try { return JSON.parse(decryptSecret(value)); } catch { return null; }
}
function boundedTransport(transport: typeof fetch): typeof fetch {
  return async (input, init) => {
    const timeout = AbortSignal.timeout(15000);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    try { return await transport(input, { ...init, signal }); }
    catch { throw new Error("Email sign-in transport unavailable"); }
  };
}

async function smallJson(request: NextRequest): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json" || !request.body) throw new Error("Invalid request");
  const reader = request.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const chunks: Uint8Array[] = []; let size = 0;
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.byteLength;
          if (size > 2048) throw new Error("Invalid request");
          chunks.push(next.value);
        }
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      })(),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Invalid request")), 5000); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
}

/** One explicit email request. All SDK writes stay buffered until Auth accepts
 * the request; failure can only normalize the original app cookie carrier. */
export async function handleEmailOnboardingStart(request: NextRequest, deps: Dependencies = {}) {
  const origin = safeOrigin(getAppUrl());
  if (!origin || googleOnboardingRequestOrigin(request) !== origin || request.headers.get("origin") !== origin) return response({ error: "origin_denied" }, 403);
  if (request.method !== "POST" || request.nextUrl.pathname !== "/auth/setup/email" || request.nextUrl.searchParams.size) return response({ error: "invalid_request" }, 422);
  let input: z.infer<typeof inputSchema>;
  try { input = inputSchema.parse(await smallJson(request)); } catch { return response({ error: "invalid_request" }, 422); }
  if (!isEmailOnboardingConfigured()) return response({ error: "email_unavailable" }, 503);
  const env = getSupabasePublicEnv()!;
  const original = request.cookies.getAll();
  const normalized = normalizeSupabaseAuthCookies(env.url, original);
  const failed = (error: string, status: number) => {
    const result = response({ error }, status);
    for (const cookie of normalized.updates) result.cookies.set(cookie.name, cookie.value, cookie.options);
    return result;
  };
  const key = `sb-${new URL(env.url).hostname.split(".")[0]}-auth-token`;
  // Presence is deliberately conservative, including an expired or malformed
  // carrier. Starting setup must never switch or refresh a prior account.
  if (request.headers.has("authorization") || original.some(cookie => cookie.value && (cookie.name === key || cookie.name.startsWith(`${key}.`)))) return failed("session_changed", 409);
  let quota: Awaited<ReturnType<typeof checkRateLimit>>;
  try { quota = await (deps.rateLimit ?? checkRateLimit)(`owner-setup-email:${hashEmail(input.email)}`, { limit: 3, windowSeconds: 900 }); }
  catch { return failed("email_unavailable", 503); }
  const limited = (retryAfter: number) => {
    const result = failed("email_limited", 429);
    result.headers.set("Retry-After", String(Number.isFinite(retryAfter) ? Math.max(1, Math.min(900, Math.ceil(retryAfter))) : 900));
    return result;
  };
  if (!quota || typeof quota.allowed !== "boolean") return failed("email_unavailable", 503);
  if (!quota.allowed) return limited(quota.retryAfterSeconds);
  const jar = new Map(original.map(cookie => [cookie.name, cookie.value]));
  const writes = new Map<string, { name: string; value: string; options: CookieOptions }>();
  try {
    const now = Math.floor((deps.now ?? Date.now)() / 1000) * 1000;
    const attempt = attemptSchema.parse({ version: 1, purpose: "email_onboarding_attempt", attemptId: (deps.randomUUID ?? randomUUID)(), draftId: input.draftId, requestKey: input.requestKey, emailHash: hashEmail(input.email), issuedAt: now, expiresAt: now + TTL_MS });
    const encrypted = encryptSecret(JSON.stringify(attempt));
    const cookies = createSupabaseAuthCookieAdapter(env.url, {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: changes => { for (const cookie of changes) { if (!cookie.value || cookie.options.maxAge === 0) jar.delete(cookie.name); else jar.set(cookie.name, cookie.value); writes.set(cookie.name, cookie); } },
    });
    const client = createServerClient(env.url, env.anonKey, { cookies, global: { fetch: supabaseAuthFetch(env.url, boundedTransport(deps.fetch ?? fetch)) } });
    const result = await client.auth.signInWithOtp({ email: input.email, options: { shouldCreateUser: true, emailRedirectTo: `${origin}/auth/confirm?next=%2Fclient%2Fonboarding` } });
    if (result.error?.status === 429) return limited(900);
    if (result.error || result.data.session || result.data.user) return failed("email_failed", 503);
    const accepted = response({ status: "email_sent" }, 200);
    for (const cookie of writes.values()) accepted.cookies.set(cookie.name, cookie.value, cookie.options);
    accepted.cookies.set(EMAIL_ONBOARDING_ATTEMPT_COOKIE, encrypted, { httpOnly: true, sameSite: "lax", secure: new URL(origin).protocol === "https:", path: "/", maxAge: TTL_MS / 1000 });
    return accepted;
  } catch { return failed("email_failed", 503); }
}

/** A navigation intent only. Fresh Auth + the live-session RPC remain required
 * on every render/action; no cookie, session or business state is written here. */
export async function resolveEmailOnboardingHandoff(cookieValue: string | undefined, client: SupabaseClient, proof?: string): Promise<{ handoff: EmailOnboardingHandoff; proof: string } | null> {
  const attempt = attemptSchema.safeParse(decode(cookieValue));
  const now = Date.now();
  if (!attempt.success || !current(attempt.data, now)) return null;
  const supplied = proof === undefined ? null : proofSchema.safeParse(decode(proof));
  if (supplied && !supplied.success) return null;
  try {
    const session = await client.auth.getSession();
    const token = session.data.session?.access_token;
    if (session.error || !token) return null;
    const verified = await client.auth.getUser(token);
    const user = verified.data.user;
    if (verified.error || !user || user.is_anonymous !== false || !user.email_confirmed_at || !user.email || !Number.isFinite(Date.parse(user.email_confirmed_at)) || hashEmail(user.email) !== attempt.data.emailHash) return null;
    const checked = await client.auth.getClaims(token);
    if (checked.error || !checked.data?.claims) return null;
    const claims = z.object({ sub: uuid, session_id: uuid, email: z.string(), role: z.literal("authenticated"), is_anonymous: z.literal(false),
      amr: z.array(z.object({ method: z.string(), timestamp: z.number().int().nonnegative() }).passthrough()) }).passthrough().safeParse(checked.data.claims);
    if (!claims.success || claims.data.sub !== user.id || hashEmail(claims.data.email) !== attempt.data.emailHash ||
      !claims.data.amr.some(entry => ["otp", "magiclink", "email/signup"].includes(entry.method) && entry.timestamp * 1000 >= attempt.data.issuedAt && entry.timestamp * 1000 <= now)) return null;
    const actor = await client.rpc("current_session_actor");
    const final = await client.auth.getSession();
    if (actor.error || actor.data !== user.id || final.error || final.data.session?.access_token !== token) return null;
    const handoff = handoffSchema.parse({ version: 1, attemptId: attempt.data.attemptId, draftId: attempt.data.draftId, requestKey: attempt.data.requestKey, actorId: user.id, sessionId: claims.data.session_id, issuedAt: attempt.data.issuedAt, expiresAt: attempt.data.expiresAt });
    if (supplied?.success && (!current(supplied.data, now) || supplied.data.emailHash !== attempt.data.emailHash || Object.entries(handoff).some(([key, value]) => supplied.data[key as keyof typeof supplied.data] !== value))) return null;
    return { handoff, proof: proof ?? encryptSecret(JSON.stringify({ ...handoff, emailHash: attempt.data.emailHash, purpose: "email_onboarding_navigation_proof" })) };
  } catch { return null; }
}
