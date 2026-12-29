import { z } from "zod";

/**
 * Other people's vehicles that one person has chosen not to see in their garage.
 *
 * Stored as a JSON list of ids on the User, like garageGroups, because it
 * belongs to the person looking and nobody else is affected or told.
 *
 * This is a VIEW PREFERENCE, not access control. It must never be used to
 * decide whether someone may open or change a vehicle: that is lib/access.ts.
 */

// Far more than anyone will hide; stops the column growing without limit.
export const MAX_HIDDEN = 500;

const storedSchema = z.array(z.string().min(1).max(64));

/** Read the stored JSON. Anything unreadable counts as "nothing hidden", so
 *  the worst case is seeing a car again, never losing sight of one. */
export function parseHiddenVehicles(stored: string | null | undefined): string[] {
  if (!stored) return [];
  try {
    const parsed = storedSchema.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

/** The list with one vehicle hidden or shown again, ready to store (null = none). */
export function withHidden(stored: string | null | undefined, vehicleId: string, hidden: boolean): string | null {
  const others = parseHiddenVehicles(stored).filter((id) => id !== vehicleId);
  // The newest is kept when the list is full.
  const next = hidden ? [...others, vehicleId].slice(-MAX_HIDDEN) : others;
  return next.length > 0 ? JSON.stringify(next) : null;
}
