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
 * Rotate a refresh token. Returns a new pair. Enforces single-use and detects
 * reuse: presenting a token that was already rotated means it leaked, so the
 * entire family is revoked and the caller must log in again.
 */
export async function rotateRefreshToken(
  rawRefresh: string,
): Promise<{ accessToken: string; refreshToken: string }> {
  const tokenHash = hashToken(rawRefresh);
  const existing = await prisma.refreshToken.findUnique({ where: { tokenHash } });

  if (!existing || existing.revokedAt) throw new RefreshError("invalid");
  if (existing.expiresAt <= new Date()) throw new RefreshError("expired");

  // REUSE DETECTION: a token that was already rotated is being presented again.
  // Treat as compromise — revoke the whole family and refuse.
  if (existing.usedAt) {
    await prisma.refreshToken.updateMany({
      where: { familyId: existing.familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    throw new RefreshError("reused");
  }

  const user = await prisma.user.findUnique({
    where: { id: existing.userId },
    select: { sessionEpoch: true },
  });
  if (!user) throw new RefreshError("invalid");

  // Atomic rotate: mark this token used and mint the next in the same family.
  const { raw, hash } = mintRefresh();
  await prisma.$transaction([
    prisma.refreshToken.update({
      where: { id: existing.id },
      data: { usedAt: new Date() },
    }),
    prisma.refreshToken.create({
      data: {
        userId: existing.userId,
        tokenHash: hash,
        familyId: existing.familyId,
        expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
      },
    }),
  ]);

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
