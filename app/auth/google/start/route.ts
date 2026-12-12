import type { NextRequest } from "next/server";
import { handleGoogleOnboardingStart } from "@/lib/auth/google-onboarding";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  return handleGoogleOnboardingStart(request);
}
