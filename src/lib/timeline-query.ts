/*
 * How a timeline request can be narrowed, and reading that from a URL. No
 * database here, so it can be unit-tested on its own.
 */

export const TIMELINE_KINDS = ["fuel", "service", "issue", "trip", "expense"] as const;
export type TimelineKind = (typeof TIMELINE_KINDS)[number];

/** Narrow a timeline request. Everything is optional. */
export interface TimelineOptions {
  /** Only entries at or before this instant: how the app asks for the next
   *  page. The entry the last page ended on comes back again; skip it by id. */
  before?: Date;
  /** Only these kinds of entry. */
  kinds?: readonly TimelineKind[];
  /** Only services of this catalog type. Implies kinds = ["service"]. */
  serviceType?: string;
}

/** Read `before`, `limit`, `kinds` and `serviceType` from a request's query. */
export function timelineQuery(url: URL, defaultLimit: number): { limit: number; options: TimelineOptions } {
  const params = url.searchParams;
  const limitRaw = Number(params.get("limit"));
  // Could go wrong: junk in the query. Fall back to the defaults, never fail.
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : defaultLimit;
  const beforeRaw = params.get("before");
  const before = beforeRaw ? new Date(beforeRaw) : undefined;
  const kinds = (params.get("kinds") ?? "")
    .split(",")
    .filter((kind): kind is TimelineKind => (TIMELINE_KINDS as readonly string[]).includes(kind));
  const serviceType = params.get("serviceType")?.slice(0, 64) || undefined;
  return {
    limit,
    options: {
      before: before && !Number.isNaN(before.getTime()) ? before : undefined,
      kinds: kinds.length > 0 ? kinds : undefined,
      serviceType,
    },
  };
}
