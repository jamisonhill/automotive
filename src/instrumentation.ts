/**
 * Runs once when the server starts (a Next.js convention: the file's name and
 * the function's name are what make it run).
 *
 * It says in the log whether free test purchases count right now, and brings
 * the plans of people who made one in line with that. See
 * src/lib/app-store/sandbox-window.ts.
 */
export async function register(): Promise<void> {
  // Next also loads this in its "edge" runtime, which has no database.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { sandboxOpenUntil } = await import("@/lib/app-store/sandbox-window");
  const setting = process.env.SANDBOX_PURCHASES_UNTIL?.trim();
  const openUntil = sandboxOpenUntil();
  if (openUntil) console.log(`[purchases] test purchases count for every account until ${openUntil.toISOString()}`);
  else if (setting) console.warn("[purchases] SANDBOX_PURCHASES_UNTIL is set but not in effect (past, over 45 days away, or not a full UTC time)");

  try {
    const { refreshTestPurchasePlans } = await import("@/lib/app-store/purchases");
    await refreshTestPurchasePlans();
  } catch (err) {
    // Could go wrong: the database is busy or not migrated yet. The site must
    // still start; each plan is also worked out again on its next sync.
    console.error("[purchases] couldn't refresh test purchase plans:", err);
  }
}
