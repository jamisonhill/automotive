import { apiAuth } from "@/lib/api-auth";
import { SERVICE_TYPES } from "@/lib/service-types";

/**
 * GET /api/v1/service-types → the service-type catalog, so the mobile "log
 * service" picker shows exactly the same list (and order) as the web form
 * instead of hard-coding its own copy. Includes the "custom" escape hatch.
 *
 * The catalog is a constant in src/lib/service-types.ts — no database read —
 * but the route still requires auth like the rest of /api/v1.
 */
export async function GET(): Promise<Response> {
  const auth = await apiAuth();
  if (auth instanceof Response) return auth;

  const types = SERVICE_TYPES.map((serviceType) => ({
    id: serviceType.id,
    label: serviceType.label,
    category: serviceType.category,
    // Most routine items have no suggested warranty; send an explicit null so
    // the client always sees the key.
    defaultWarrantyMonths: serviceType.defaultWarrantyMonths ?? null,
  }));

  return Response.json({ types });
}
