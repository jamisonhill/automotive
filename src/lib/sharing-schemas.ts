import { z } from "zod";

/*
 * Request bodies for household sharing. All of them are STRICT: an unknown
 * field is refused instead of ignored. Leaving `shareVehicleIds` out means
 * "share everything" (see below), so a misspelled field must not quietly look
 * like a missing one.
 */

/**
 * Which of the caller's vehicles to share.
 *   left out → every vehicle. The app's build 4 doesn't send this field, and
 *              its screens tell people that joining shares their vehicles.
 *   []       → none.
 */
const shareVehicleIds = z.array(z.string().min(1).max(64)).max(200).optional();

export const createHouseholdSchema = z
  .object({ name: z.string().trim().min(1, "A household name is required.").max(60), shareVehicleIds })
  .strict();

export const acceptInviteSchema = z
  .object({ token: z.string().min(1, "Missing invite token.").max(200), shareVehicleIds })
  .strict();

export const previewInviteSchema = z.object({ token: z.string().min(1).max(200) }).strict();

/** The two access levels a household owner can hand out. Never "owner". */
export const memberRoleSchema = z.enum(["member", "viewer"]);

export const createInviteSchema = z.object({ role: memberRoleSchema }).strict();
export const changeRoleSchema = z.object({ userId: z.string().min(1).max(64), role: memberRoleSchema }).strict();
export const setSharedSchema = z.object({ shared: z.boolean() }).strict();
export const setHiddenSchema = z.object({ hidden: z.boolean() }).strict();
