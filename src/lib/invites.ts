import { prisma } from "@/lib/db";
import { householdMemberCap } from "@/lib/entitlements";
import { shareVehiclesWithHousehold } from "@/lib/households";
import { hashToken, mintToken } from "@/lib/tokens";

/**
 * Invites (A.5) — signed, expiring, capped-use links that bring someone into a
 * household or share a single vehicle. Same opaque-token discipline as password
 * reset: store only sha256(token); the raw goes in the link.
 *
 * The accept path is the careful part. It re-checks every invariant INSIDE a
 * transaction (not revoked, not expired, uses remaining, acceptor not already a
 * member, one-household, member cap has room). On SQLite the single-writer lock
 * hides the last-slot race; on Postgres the interactive transaction is what
 * makes it safe (research Part C §C.2).
 */

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export class InviteError extends Error {
  constructor(
    public code:
      | "not_owner"
      | "email_unverified"
      | "invalid"
      | "expired"
      | "used_up"
      | "already_member"
      | "already_in_household"
      | "household_full"
      | "requires_pro",
    message: string,
  ) {
    super(message);
    this.name = "InviteError";
  }
}

function inviteUrl(rawToken: string): string {
  const base = process.env.APP_PUBLIC_URL ?? "https://domelight.obedworks.com";
  return `${base}/invite?token=${encodeURIComponent(rawToken)}`;
}

/**
 * Create a household invite. Owner-only, and the owner's email must be verified
 * (A.2). Checks there is room under the plan's member cap BEFORE minting, so we
 * don't hand out invites a free household can't honor. Returns the raw link.
 */
export async function createHouseholdInvite(
  actorId: string,
  role: "member" | "viewer",
): Promise<{ url: string; expiresAt: Date }> {
  const membership = await prisma.householdMembership.findFirst({
    where: { userId: actorId },
    select: { householdId: true, role: true, household: { select: { ownerUserId: true } } },
  });
  if (!membership || membership.household.ownerUserId !== actorId) {
    throw new InviteError("not_owner", "Only the household owner can invite people.");
  }

  const actor = await prisma.user.findUnique({
    where: { id: actorId },
    select: { emailVerifiedAt: true },
  });
  if (!actor?.emailVerifiedAt) {
    throw new InviteError("email_unverified", "Verify your email before inviting people.");
  }

  // Room under the cap? current members (excluding the owner) vs cap.
  const cap = await householdMemberCap(actorId);
  const memberCount = await prisma.householdMembership.count({
    where: { householdId: membership.householdId, role: { not: "owner" } },
  });
  if (cap <= 0) {
    throw new InviteError("requires_pro", "Upgrade to Pro to add household members.");
  }
  if (memberCount >= cap) {
    throw new InviteError("household_full", `Your household is full (${memberCount}/${cap}).`);
  }

  const { raw, hash } = mintToken();
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
  await prisma.invite.create({
    data: {
      tokenHash: hash,
      kind: "household",
      role,
      householdId: membership.householdId,
      createdByUserId: actorId,
      maxUses: 1,
      expiresAt,
    },
  });
  return { url: inviteUrl(raw), expiresAt };
}

/**
 * Accept an invite. Transactional, re-validating everything. Creates the
 * HouseholdMembership (or VehicleShare) and increments useCount.
 */
export async function acceptInvite(userId: string, rawToken: string): Promise<{ kind: string }> {
  const tokenHash = hashToken(rawToken);

  return prisma.$transaction(async (tx) => {
    const invite = await tx.invite.findUnique({ where: { tokenHash } });
    if (!invite || invite.revokedAt) throw new InviteError("invalid", "This invite is invalid.");
    if (invite.expiresAt <= new Date()) throw new InviteError("expired", "This invite has expired.");
    if (invite.useCount >= invite.maxUses) throw new InviteError("used_up", "This invite has already been used.");

    if (invite.kind === "household") {
      const householdId = invite.householdId!;

      // Already a member of THIS household?
      const already = await tx.householdMembership.findFirst({
        where: { householdId, userId },
        select: { id: true },
      });
      if (already) throw new InviteError("already_member", "You're already in this household.");

      // One household per user (friendly check before the DB unique index).
      const other = await tx.householdMembership.findFirst({
        where: { userId },
        select: { id: true },
      });
      if (other) {
        throw new InviteError(
          "already_in_household",
          "Leave your current household before joining another.",
        );
      }

      // Re-count under the transaction — this closes the last-slot race.
      const household = await tx.household.findUnique({
        where: { id: householdId },
        select: { ownerUserId: true },
      });
      const cap = await householdMemberCap(household!.ownerUserId);
      const memberCount = await tx.householdMembership.count({
        where: { householdId, role: { not: "owner" } },
      });
      if (memberCount >= cap) {
        throw new InviteError("household_full", "This household is full.");
      }

      await tx.householdMembership.create({
        data: {
          householdId,
          userId,
          role: invite.role,
          invitedByUserId: invite.createdByUserId,
        },
      });
      // One garage: the new member's own vehicles join the household too, and
      // they can now see everyone else's (see lib/households.ts).
      await shareVehiclesWithHousehold(tx, householdId, userId);
    } else {
      // Vehicle share invite.
      const vehicleId = invite.vehicleId!;
      const already = await tx.vehicleShare.findFirst({
        where: { vehicleId, userId },
        select: { id: true },
      });
      if (!already) {
        await tx.vehicleShare.create({
          data: {
            vehicleId,
            userId,
            role: invite.role,
            createdByUserId: invite.createdByUserId,
          },
        });
      }
    }

    await tx.invite.update({
      where: { id: invite.id },
      data: { useCount: { increment: 1 } },
    });

    return { kind: invite.kind };
  });
}

/** Revoke an invite (owner/creator). Idempotent. */
export async function revokeInvite(inviteId: string, actorId: string): Promise<void> {
  await prisma.invite.updateMany({
    where: { id: inviteId, createdByUserId: actorId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}
