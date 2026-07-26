import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { getEffectivePlan } from "@/lib/entitlements";

// GET /api/v1/me → the current user + effective plan. Auth: Bearer or cookie.
export async function GET(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  const user = await prisma.user.findUnique({
    where: { id: auth.userId },
    select: { id: true, email: true, displayName: true, emailVerifiedAt: true, aiConsentAt: true },
  });
  if (!user) return Response.json({ ok: false, message: "Not found." }, { status: 404 });

  const plan = await getEffectivePlan(user.id);
  return Response.json({
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    emailVerified: user.emailVerifiedAt != null,
    // Whether the user has consented to sending photos to Anthropic for OCR.
    aiConsent: user.aiConsentAt != null,
    plan,
  });
}
