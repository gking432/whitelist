import type { NextRequest } from "next/server";
import { handleEmailOnboardingStart } from "@/lib/auth/email-onboarding";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  return handleEmailOnboardingStart(request);
}
