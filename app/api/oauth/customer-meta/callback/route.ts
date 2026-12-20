import type { NextRequest } from "next/server";
import { finishInbox } from "@/lib/connections/customer-channel-auth";

export const dynamic = "force-dynamic";
export async function GET(request: NextRequest) {
  return finishInbox(request);
}
