import { handleCallback } from "@vercel/queue";
import { openDelivery, queueDeployment, topic } from "@/lib/agents/gmail-review-queue";
import { runGmailReview } from "@/lib/agents/gmail-review-service";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const maxDuration = 180;

const consume = handleCallback(
  async (payload, metadata) => {
    if (metadata.topicName !== topic || metadata.deliveryCount > 4) return;
    const message = openDelivery(payload);
    if (!message) {
      console.info("Gmail review delivery ignored");
      return;
    }
    const admin = createSupabaseAdminClient();
    if (!admin) throw new Error("Review service unavailable");
    try {
      const outcome = await runGmailReview(admin, message);
      console.info("Gmail review delivery", outcome);
    } catch {
      // Never propagate provider errors or SQL with account metadata to logs.
      throw new Error("Gmail review deferred");
    }
  },
  {
    visibilityTimeoutSeconds: 240,
    retry: (_, meta) => (meta.deliveryCount >= 4 ? { acknowledge: true } : { afterSeconds: 240 }),
  },
);

export async function POST(request: Request) {
  if (
    !queueDeployment() ||
    request.headers.get("ce-type") !== "com.vercel.queue.v2beta" ||
    request.headers.get("ce-vqsqueuename") !== topic
  )
    return new Response(null, { status: 404 });
  return consume(request);
}
