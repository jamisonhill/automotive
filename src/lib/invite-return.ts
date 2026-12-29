/**
 * "Where to go after signing in", for someone who opened an invite link while
 * signed out. The invite page sends them to /login?next=<invite path>, and the
 * login and signup forms bring them back.
 *
 * Why this is so strict: `next` comes from the URL, so anyone can put anything
 * in it. If we redirected to whatever it said, a link to OUR login page could
 * drop people on a look-alike site right after they typed their password (an
 * "open redirect"). So nothing is passed through: we pull out the invite token,
 * check it is only URL-safe characters, and build the path again ourselves.
 *
 * No server-only imports here: the invite page (a client component) uses it too.
 */

// Tokens are base64url (see lib/tokens.ts). The upper bound just keeps junk out.
const INVITE_PATH = /^\/invite\?token=([A-Za-z0-9_-]{1,200})$/;

/** The invite page's path for a token, or null if it can't be a real token. */
export function invitePath(token: string): string | null {
  return safeInviteReturn(`/invite?token=${token}`);
}

/** `next` if it is exactly an invite path on this site, otherwise null. */
export function safeInviteReturn(next: unknown): string | null {
  // Could be missing, an array (?next=a&next=b) or an uploaded File.
  if (typeof next !== "string") return null;
  const match = INVITE_PATH.exec(next);
  return match ? `/invite?token=${match[1]}` : null;
}

/**
 * Build a link to /login or /signup that keeps the invite, and optionally
 * carries an error message to show there.
 */
export function authPagePath(
  page: "/login" | "/signup",
  options: { next?: unknown; error?: string } = {},
): string {
  const query: string[] = [];
  if (options.error) query.push(`error=${encodeURIComponent(options.error)}`);
  const next = safeInviteReturn(options.next);
  if (next) query.push(`next=${encodeURIComponent(next)}`);
  return query.length > 0 ? `${page}?${query.join("&")}` : page;
}
