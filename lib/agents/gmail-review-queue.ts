import { decryptSecret, encryptSecret } from "@/lib/integrations/secrets";
import { delivery, type Delivery } from "./gmail-review";

export const topic = "meridian-gmail-review";
export function queueDeployment() {
  if (process.env.VERCEL !== "1" || !["preview", "production"].includes(process.env.VERCEL_ENV ?? "")) return null;
  const id = process.env.VERCEL_DEPLOYMENT_ID;
  return id?.startsWith("dpl_") ? id : null;
}

// Bind the one-use ticket to this consumer and deployment. Neither a forged
// CloudEvent nor a ticket copied between deployments authorizes a read.
export function openDelivery(payload: unknown) {
  const deployment = queueDeployment();
  if (!deployment || typeof payload !== "string" || payload.length > 1024) return null;
  try {
    const body = JSON.parse(decryptSecret(payload));
    if (body.topic !== topic || body.deployment !== deployment) return null;
    return delivery.parse(body.message);
  } catch {
    return null;
  }
}

export async function scheduleGmailReview(message: Delivery, delaySeconds: number) {
  const deployment = queueDeployment();
  if (!deployment) return false;
  const { send } = await import("@vercel/queue");
  const payload = encryptSecret(JSON.stringify({ topic, deployment, message: delivery.parse(message) }));
  const result = await send(topic, payload, {
    delaySeconds,
    retentionSeconds: 7200,
    idempotencyKey: "review-" + message.ticket,
  });
  return !!result.messageId;
}
