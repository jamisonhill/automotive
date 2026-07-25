import { createHash, randomBytes } from "node:crypto";

/**
 * Opaque token helpers — shared by password reset, email verification, and
 * (later) household invites.
 *
 * The raw token is what we email to the user. We only ever STORE its sha256
 * hash. That way a database leak doesn't hand an attacker working reset links.
 *
 * Why a fast hash (sha256) and not bcrypt here: the token is 256 bits of
 * CSPRNG output, so there's no dictionary or brute-force to defend against the
 * way there is with a human-chosen password. We also need an indexed equality
 * lookup on the hash, which bcrypt (with its per-row salt) can't give us.
 */

/**
 * Mint a new token. Returns the raw value (goes in the email/URL) and its hash
 * (goes in the database). base64url so it survives email clients and URL query
 * params without escaping. 32 bytes → 43 chars.
 */
export function mintToken(): { raw: string; hash: string } {
  const raw = randomBytes(32).toString("base64url");
  return { raw, hash: hashToken(raw) };
}

/** Hash a raw token for storage/lookup. Hex sha256. */
export function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/**
 * Truncate an IP for storage. We keep IPs only for abuse forensics, and
 * storing a full IPv6 address is more than we need — collapse it to its /64
 * network prefix. IPv4 is kept whole (it's already coarse enough).
 *
 * Best-effort: if the input isn't recognizable, return undefined rather than
 * storing something misleading.
 */
export function truncateIpForStorage(ip: string | null | undefined): string | undefined {
  if (!ip) return undefined;
  const trimmed = ip.trim();
  if (!trimmed) return undefined;

  // IPv6 → keep the first four hextets (the /64 network part).
  if (trimmed.includes(":")) {
    const parts = trimmed.split(":");
    return parts.slice(0, 4).join(":") + "::/64";
  }
  // IPv4 → keep as-is.
  return trimmed;
}
