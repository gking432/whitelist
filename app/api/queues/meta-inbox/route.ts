import { handleCallback } from "@vercel/queue";
import { openDelivery, queueDeployment, inboxTopic } from "@/lib/agents/gmail-review-queue";
import { runInbox } from "@/lib/agents/meta-inbox-service";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const maxDuration = 180;

const consume = handleCallback(
  async (payload, metadata) => {
    if (metadata.topicName !== inboxTopic || metadata.deliveryCount > 4) return;
    const message = openDelivery(payload, inboxTopic);
    if (!message) {
      console.info("Inbox review delivery ignored");
      return;
    }
    const admin = createSupabaseAdminClient();
    if (!admin) throw new Error("Review service unavailable");
    try {
      const outcome = await runInbox(admin, message);
      console.info("Inbox review delivery", outcome);
    } catch {
      // Never propagate provider errors or SQL with account metadata to logs.
      throw new Error("Inbox review deferred");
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
    request.headers.get("ce-vqsqueuename") !== inboxTopic
  )
    return new Response(null, { status: 404 });
  return consume(request);
}
