import { z } from "zod";

/**
 * One person's own grouping of the garage list ("Mine", "The Kids").
 *
 * Stored as JSON on the User, because it belongs to the person looking, not to
 * the vehicle: two people sharing the same cars group them differently. The
 * array order is the order on screen. A vehicle in no group is simply ungrouped.
 */
export const MAX_GROUPS = 20;
export const MAX_GROUP_NAME = 40;

export interface GarageGroup {
  name: string;
  vehicleIds: string[];
}

/** Two names that differ only by capitals or outside spaces are the same group. */
const nameKey = (name: string) => name.trim().toLocaleLowerCase("en-US");

export const garageGroupsBodySchema = z.object({
  groups: z
    .array(
      z.object({
        name: z.string().trim().min(1, "Give the group a name.").max(MAX_GROUP_NAME),
        vehicleIds: z.array(z.string().min(1).max(64)).max(200),
      }),
    )
    .max(MAX_GROUPS)
    .superRefine((groups, context) => {
      if (new Set(groups.map((group) => nameKey(group.name))).size !== groups.length) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: "Two groups can't have the same name." });
      }
    }),
});

/**
 * Keep only vehicles the person can see, and each vehicle in one group (the
 * first that lists it). Cars get archived or stop being shared; the saved
 * groups aren't rewritten when that happens, so this runs on every read.
 */
export function visibleGroups(groups: GarageGroup[], accessibleIds: Iterable<string>): GarageGroup[] {
  const remaining = new Set(accessibleIds);
  return groups.map((group) => ({
    name: group.name,
    // Set.delete answers true only the first time, which also drops repeats.
    vehicleIds: group.vehicleIds.filter((id) => remaining.delete(id)),
  }));
}

/** Read the stored JSON. Anything unreadable counts as "no groups": losing a
 *  grouping is a nuisance, but a garage that won't load is a broken app. */
export function parseStoredGroups(stored: string | null | undefined): GarageGroup[] {
  if (!stored) return [];
  try {
    const parsed = garageGroupsBodySchema.safeParse({ groups: JSON.parse(stored) });
    return parsed.success ? parsed.data.groups : [];
  } catch {
    return [];
  }
}
