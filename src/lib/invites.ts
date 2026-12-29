import { prisma } from "@/lib/db";
import { householdMemberCap } from "@/lib/entitlements";
import { personName, shareVehicles } from "@/lib/households";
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
): Promise<{ id: string; url: string; expiresAt: Date }> {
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
  const invite = await prisma.invite.create({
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
  return { id: invite.id, url: inviteUrl(raw), expiresAt };
}

/** Why an invite can't be used, or null if it can. */
function inviteProblem(
  invite: {
    kind: string;
    revokedAt: Date | null;
    expiresAt: Date;
    useCount: number;
    maxUses: number;
    createdByUserId: string;
    household: { ownerUserId: string } | null;
  } | null,
): InviteError | null {
  if (!invite || invite.revokedAt) return new InviteError("invalid", "This invite is invalid.");
  // Whoever made the link must still run the household. Links are revoked when
  // it changes hands; this is the second lock on the same door.
  if (invite.kind === "household" && invite.household?.ownerUserId !== invite.createdByUserId) {
    return new InviteError("invalid", "This invite is invalid.");
  }
  if (invite.useCount >= invite.maxUses) return new InviteError("used_up", "This invite has already been used.");
  if (invite.expiresAt <= new Date()) return new InviteError("expired", "This invite has expired.");
  return null;
}

/**
 * What an invite is for, so a person can decide before joining: the
 * household's name, who invited them, and what they'll be able to do. Changes
 * nothing. The token is the proof that they were sent it.
 */
export async function previewInvite(rawToken: string) {
  const invite = await prisma.invite.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    include: {
      household: { select: { name: true, ownerUserId: true } },
      createdBy: { select: { displayName: true, email: true } },
    },
  });
  const problem = inviteProblem(invite);
  if (problem) throw problem;
  if (!invite?.household) throw new InviteError("invalid", "This invite is invalid.");
  return {
    householdName: invite.household.name,
    invitedBy: personName(invite.createdBy),
    role: invite.role,
    expiresAt: invite.expiresAt,
  };
}

/**
 * Accept an invite. Transactional, re-validating everything. Creates the
 * HouseholdMembership (or VehicleShare) and shares the vehicles the person
 * chose (see `shareVehicles` for what `vehicleIds` means).
 */
export async function acceptInvite(
  userId: string,
  rawToken: string,
  vehicleIds?: string[],
): Promise<{ kind: string }> {
  const tokenHash = hashToken(rawToken);

  return prisma.$transaction(async (tx) => {
    // Claim a use FIRST, in one conditional update: if two people open the
    // same link at once, only one update matches. Anything thrown below undoes
    // it, so a refused attempt doesn't use the link up.
    const claimed = await tx.invite.updateMany({
      where: {
        tokenHash,
        revokedAt: null,
        expiresAt: { gt: new Date() },
        useCount: { lt: prisma.invite.fields.maxUses },
      },
      data: { useCount: { increment: 1 } },
    });
    const invite = await tx.invite.findUnique({
      where: { tokenHash },
      include: { household: { select: { ownerUserId: true } } },
    });
    // Judge it as it was before our claim.
    const problem = inviteProblem(invite && { ...invite, useCount: invite.useCount - claimed.count });
    if (problem) throw problem;
    if (!invite || claimed.count !== 1) throw new InviteError("invalid", "This invite is invalid.");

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
      const cap = await householdMemberCap(invite.household!.ownerUserId, tx);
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
      await shareVehicles(tx, householdId, userId, vehicleIds);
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

    return { kind: invite.kind };
  });
}

/**
 * Invite links that could still be used, for the household's current owner.
 * Never includes the link itself: only its hash is stored.
 */
export async function pendingInvites(householdId: string, actorId: string) {
  return prisma.invite.findMany({
    where: {
      householdId,
      household: { ownerUserId: actorId },
      kind: "household",
      revokedAt: null,
      expiresAt: { gt: new Date() },
      useCount: { lt: prisma.invite.fields.maxUses },
    },
    orderBy: { createdAt: "asc" },
    select: { id: true, role: true, createdAt: true, expiresAt: true },
  });
}

/**
 * Cancel an invite link. Decided by who runs the household NOW, not by who
 * made the link. False if it isn't theirs, or is already cancelled.
 */
export async function revokeInvite(inviteId: string, actorId: string): Promise<boolean> {
  const { count } = await prisma.invite.updateMany({
    where: { id: inviteId, household: { ownerUserId: actorId }, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return count > 0;
}
