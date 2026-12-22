import { randomBytes } from "node:crypto";

import { SignJWT, jwtVerify } from "jose";

import { prisma } from "@/lib/db";
import { hashToken } from "@/lib/tokens";

/**
 * Mobile token auth (Phase 3).
 *
 * Native apps can't use httpOnly cookies, so they authenticate with:
 *  - a short-lived ACCESS token: a JWT verified statelessly on every request,
 *    carrying `aud: "mobile"` (so it can't be swapped for a web session) and
 *    the user's sessionEpoch (so a password reset / sign-out-everywhere revokes
 *    mobile too, via one DB check).
 *  - a long-lived REFRESH token: opaque, stored hashed in RefreshToken, rotated
 *    on every use with reuse detection (see rotateRefreshToken).
 *
 * The web app keeps its cookie auth unchanged. `apiAuth()` below accepts either
 * credential, so one set of /api/v1 routes serves both clients.
 */

const ACCESS_TTL_SECONDS = 15 * 60; // 15 minutes
const REFRESH_TTL_MS = 60 * 24 * 60 * 60 * 1000; // 60 days
const ACCESS_AUDIENCE = "mobile";

function getSecretKey(): Uint8Array {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("SESSION_SECRET must be set and at least 32 chars.");
  }
  return new TextEncoder().encode(secret);
}

// --- Access token ----------------------------------------------------------

export async function signAccessToken(userId: string, epoch: number): Promise<string> {
  return new SignJWT({ sub: userId, ep: epoch })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(ACCESS_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TTL_SECONDS}s`)
    .sign(getSecretKey());
}

/**
 * Verify a mobile access token. Checks signature, expiry, and audience
 * statelessly, then confirms the epoch still matches the user's current
 * sessionEpoch (the one DB read that lets a password reset revoke live access
 * tokens). Returns null on any failure — never throws.
 */
export async function verifyAccessToken(
  token: string,
): Promise<{ userId: string } | null> {
  try {
    const { payload } = await jwtVerify(token, getSecretKey(), {
      algorithms: ["HS256"],
      audience: ACCESS_AUDIENCE,
    });
    const userId = typeof payload.sub === "string" ? payload.sub : null;
    if (!userId) return null;
    const epoch = typeof payload.ep === "number" ? payload.ep : 0;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { sessionEpoch: true },
    });
    if (!user || user.sessionEpoch !== epoch) return null; // revoked
    return { userId };
  } catch {
    return null;
  }
}

// --- Refresh token ---------------------------------------------------------

function mintRefresh(): { raw: string; hash: string } {
  const raw = randomBytes(48).toString("base64url");
  return { raw, hash: hashToken(raw) };
}

/**
 * Issue a fresh access+refresh pair for a user (login/signup). Starts a new
 * rotation family.
 */
export async function issueTokenPair(
  userId: string,
  epoch: number,
): Promise<{ accessToken: string; refreshToken: string }> {
  const familyId = randomBytes(16).toString("hex");
  const { raw, hash } = mintRefresh();
  await prisma.refreshToken.create({
    data: {
      userId,
      tokenHash: hash,
      familyId,
      expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
    },
  });
  const accessToken = await signAccessToken(userId, epoch);
  return { accessToken, refreshToken: raw };
}

export class RefreshError extends Error {
  constructor(public reason: "invalid" | "expired" | "reused") {
    super(reason);
    this.name = "RefreshError";
  }
}

/**
 * How long after a refresh token is rotated we still accept it ONE more time
 * as "the same phone asking again", instead of treating it as theft.
 *
 * Why this exists: the phone sends its refresh token, the server rotates it
 * and answers with the new one — and the answer gets lost (tunnel, elevator,
 * app suspended). The phone never saw the new token, so it retries with the
 * only one it has. Without a grace window the server would call that "reuse
 * of a rotated token", revoke the whole family, and sign the person out for
 * nothing more than bad reception.
 *
 * The cost: someone who steals a refresh token and uses it within this window
 * of the real phone is not detected by reuse detection. Keep it short.
 */
const REFRESH_REUSE_GRACE_MS = 60 * 1000; // 60 seconds

/**
 * Rotate a refresh token. Returns a new pair.
 *
 * Three outcomes for a token that is otherwise valid:
 *  1. Never used            → mark it used and issue its successor (normal).
 *  2. Used moments ago      → a retry after a lost response (or two requests
 *                             sent at the same moment). Issue a fresh
 *                             successor in the same family; revoke nothing.
 *  3. Used longer ago       → it leaked. Revoke the entire family so both the
 *                             thief and the real phone must sign in again.
 */
export async function rotateRefreshToken(
  rawRefresh: string,
): Promise<{ accessToken: string; refreshToken: string }> {
  const tokenHash = hashToken(rawRefresh);
  const existing = await prisma.refreshToken.findUnique({ where: { tokenHash } });

  if (!existing || existing.revokedAt) throw new RefreshError("invalid");
  if (existing.expiresAt <= new Date()) throw new RefreshError("expired");

  const user = await prisma.user.findUnique({
    where: { id: existing.userId },
    select: { sessionEpoch: true },
  });
  if (!user) throw new RefreshError("invalid");

  // ATOMIC CLAIM. "Mark it used, but only if nobody has used or revoked it
  // yet" is ONE database statement, and the database tells us how many rows it
  // changed. Two requests carrying the same token can both get this far, but
  // only one of them can change the row: that one sees count 1, the other
  // sees count 0. (The old code read usedAt first and wrote it afterwards, so
  // two requests arriving together both saw "unused" and both rotated, and
  // reuse detection never noticed.)
  const now = new Date();
  const claim = await prisma.refreshToken.updateMany({
    where: { id: existing.id, usedAt: null, revokedAt: null },
    data: { usedAt: now },
  });

  if (claim.count !== 1) {
    // We did not win the claim: the token was already used (possibly a few
    // milliseconds ago by a request racing this one) or was just revoked.
    // Read the row again to see which, and when.
    const current = await prisma.refreshToken.findUnique({
      where: { id: existing.id },
      select: { usedAt: true, revokedAt: true },
    });
    if (!current || current.revokedAt || !current.usedAt) {
      throw new RefreshError("invalid");
    }

    const usedAgoMs = now.getTime() - current.usedAt.getTime();
    if (usedAgoMs > REFRESH_REUSE_GRACE_MS) {
      // REUSE DETECTION: a token rotated a while ago is being presented again.
      // Treat as compromise — revoke the whole family and refuse.
      await prisma.refreshToken.updateMany({
        where: { familyId: existing.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      throw new RefreshError("reused");
    }
    // Inside the grace window: fall through and issue a fresh successor, the
    // same as a first use. We cannot hand back the successor issued the first
    // time because only its hash is stored, never the token itself.
  }

  // Mint the next token in the same family.
  const { raw, hash } = mintRefresh();
  await prisma.refreshToken.create({
    data: {
      userId: existing.userId,
      tokenHash: hash,
      familyId: existing.familyId,
      expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
    },
  });

  // Could go wrong: the family was revoked (logout, password reset, reuse
  // detected by another request) in the instant between the claim above and
  // the create. Then the token we just made must not survive. Check once more
  // and take it back if so.
  const familyRevoked = await prisma.refreshToken.findFirst({
    where: { familyId: existing.familyId, revokedAt: { not: null } },
    select: { id: true },
  });
  if (familyRevoked) {
    await prisma.refreshToken.updateMany({
      where: { familyId: existing.familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    throw new RefreshError("invalid");
  }

  const accessToken = await signAccessToken(existing.userId, user.sessionEpoch);
  return { accessToken, refreshToken: raw };
}

/** Revoke the family a refresh token belongs to (logout). Idempotent. */
export async function revokeRefreshToken(rawRefresh: string): Promise<void> {
  const tokenHash = hashToken(rawRefresh);
  const existing = await prisma.refreshToken.findUnique({
    where: { tokenHash },
    select: { familyId: true },
  });
  if (!existing) return;
  await prisma.refreshToken.updateMany({
    where: { familyId: existing.familyId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}
