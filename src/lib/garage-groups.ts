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
 * Keep only vehicles the person can see. Cars get archived or stop being
 * shared; the saved groups aren't rewritten when that happens, so this runs on
 * every read.
 *
 * A vehicle may be in several groups (a truck that is both "Mine" and part of
 * "The Fleet"), but is listed once in each.
 */
export function visibleGroups(groups: GarageGroup[], accessibleIds: Iterable<string>): GarageGroup[] {
  const accessible = new Set(accessibleIds);
  return groups.map((group) => ({
    name: group.name,
    // A Set keeps the first of any repeats, in order.
    vehicleIds: [...new Set(group.vehicleIds)].filter((id) => accessible.has(id)),
  }));
}

/**
 * Put hidden vehicles back into the groups they were in. The app never sees
 * hidden cars, so the groups it saves leave them out; without this, hiding a
 * car and then editing any group would lose its place. If the group was
 * renamed or deleted, the car comes back ungrouped.
 */
export function keepHiddenMembers(
  saved: GarageGroup[],
  previous: GarageGroup[],
  hiddenIds: Iterable<string>,
): GarageGroup[] {
  const hidden = new Set(hiddenIds);
  return saved.map((group) => {
    const before = previous.find((old) => nameKey(old.name) === nameKey(group.name));
    const kept = before?.vehicleIds.filter((id) => hidden.has(id) && !group.vehicleIds.includes(id)) ?? [];
    return { name: group.name, vehicleIds: [...group.vehicleIds, ...kept] };
  });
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
