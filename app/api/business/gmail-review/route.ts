import { NextResponse, type NextRequest } from "next/server";
import { ownerContext, privateHeaders } from "@/lib/connections/customer-channel-auth";
import { gmailReviewInput } from "@/lib/agents/gmail-review";
import { ownerGmailReview } from "@/lib/agents/gmail-review-service";

export const dynamic = "force-dynamic";
export const maxDuration = 180;
const fail = (status: number) =>
  NextResponse.json({ error: "Gmail review unavailable" }, { status, headers: privateHeaders });

export async function POST(request: NextRequest) {
  try {
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return fail(415);
    if (Number(request.headers.get("content-length")) > 16384) return fail(413);
    const owner = await ownerContext(request);
    if (!owner) return fail(403);
    const text = await request.text();
    if (Buffer.byteLength(text) > 16384) return fail(413);
    let input;
    try {
      input = gmailReviewInput.parse(JSON.parse(text));
    } catch {
      return fail(422);
    }
    const result = await ownerGmailReview(owner, input);
    return NextResponse.json(result, { headers: privateHeaders });
  } catch (error) {
    const code = (error as { code?: string })?.code;
    return fail(code === "42501" ? 403 : code === "PT409" || code === "23505" ? 409 : 503);
  }
}
