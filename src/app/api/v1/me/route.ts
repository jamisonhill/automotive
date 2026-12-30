import { activeFleetSize } from "@/lib/app-store/purchases";
import { workAllowance } from "@/lib/work";
import { apiAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { getEffectivePlan } from "@/lib/entitlements";

// GET /api/v1/me → the current user + effective plan. Auth: Bearer or cookie.
export async function GET(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  const user = await prisma.user.findUnique({
    where: { id: auth.userId },
    select: {
      id: true, email: true, displayName: true, emailVerifiedAt: true, aiConsentAt: true, pendingEmail: true,
      planSource: true, planExpiresAt: true, isFounder: true,
    },
  });
  if (!user) return Response.json({ ok: false, message: "Not found." }, { status: 404 });

  const plan = await getEffectivePlan(user.id);
  return Response.json({
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    emailVerified: user.emailVerifiedAt != null,
    // An address waiting to be confirmed (see /api/v1/account/email), or null.
    pendingEmail: user.pendingEmail,
    // Whether the user has consented to sending photos to Anthropic for OCR.
    aiConsent: user.aiConsentAt != null,
    plan,
    // Where the person's OWN plan comes from, so the app can word its plan
    // row: 'store' (bought in the app), 'grandfathered' (founder), 'manual',
    // or 'none'. `plan` above can still be "pro" with source 'none' when a
    // household owner's Pro covers them.
    planSource: user.isFounder ? "grandfathered" : user.planSource,
    // End of the current paid period; null for lifetime, founders and free.
    planExpiresAt: user.isFounder ? null : user.planExpiresAt,
    // The person's own Fleet plan: 5, 10, or 0 for none.
    fleetSize: await activeFleetSize(user.id),
    // How many vehicles they may mark as used for work, and how many they have.
    ...(await workAllowance(user.id)),
  });
}
