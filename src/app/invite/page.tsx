"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { authPagePath, invitePath } from "@/lib/invite-return";

/*
 * /invite?token=… — the landing page for a household invite link (also the
 * Universal/App Link target that opens the mobile app when installed).
 *
 * Joining needs an account and is never automatic:
 *   signed out → sign in or sign up; both bring them back here (`?next=`, see
 *                lib/invite-return.ts)
 *   signed in  → see whose household it is and what they'll be able to do,
 *                choose which of their own vehicles to share (none to start
 *                with), then join
 *
 * On an iPhone it also offers "Open in Domelight". A link pasted into Safari's
 * address bar never opens the app by itself (Apple only does that for links
 * that are tapped), so the page needs its own way across.
 */

interface Preview {
  householdName: string;
  invitedBy: string;
  role: "member" | "viewer";
}

interface MyVehicle {
  id: string;
  name: string;
}

type View =
  | { step: "loading" }
  | { step: "signedOut" }
  | { step: "choose"; preview: Preview; vehicles: MyVehicle[] }
  | { step: "done"; sharedCount: number }
  | { step: "error"; message: string };

const NETWORK_ERROR = "Network error. Please try again.";
const BAD_INVITE = "This invite is invalid or has expired.";

/** POST JSON and read the reply; a reply that isn't JSON reads as empty. */
async function post(path: string, body: unknown) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, ok: res.ok && data.ok === true, data };
}

/** Work out what to show for this link. */
async function loadInvite(token: string): Promise<View> {
  const invite = await post("/api/v1/invites/preview", { token });
  if (invite.status === 401) return { step: "signedOut" };
  if (!invite.ok) {
    return { step: "error", message: typeof invite.data.message === "string" ? invite.data.message : BAD_INVITE };
  }
  const res = await fetch("/api/v1/households");
  if (!res.ok) return { step: "error", message: "Your vehicles couldn't be loaded. Please try again." };
  const mine = (await res.json()) as { household: unknown; myVehicles: MyVehicle[] };
  if (mine.household) {
    return {
      step: "error",
      message: "You're already in a household. Leave it in the Domelight app before joining another.",
    };
  }
  return { step: "choose", preview: invite.data as unknown as Preview, vehicles: mine.myVehicles };
}

function InviteInner() {
  const params = useSearchParams();
  const token = params.get("token") ?? "";
  // Null when the token is missing or malformed.
  const returnPath = invitePath(token);

  const [view, setView] = useState<View>({ step: "loading" });
  const [chosen, setChosen] = useState<string[]>([]);
  const [isJoining, setIsJoining] = useState(false);
  const [joinError, setJoinError] = useState("");

  // Worked out after the page loads: the server renders the same HTML for
  // everyone and can't know the device.
  const [isIPhone, setIsIPhone] = useState(false);
  useEffect(() => {
    setIsIPhone(/iPhone/.test(navigator.userAgent));
  }, []);

  useEffect(() => {
    if (!returnPath) {
      setView({ step: "error", message: "This invite link is incomplete. Ask for it to be sent again." });
      return;
    }
    let isCurrent = true;
    loadInvite(token)
      .catch((): View => ({ step: "error", message: NETWORK_ERROR }))
      .then((next) => {
        if (isCurrent) setView(next);
      });
    return () => {
      isCurrent = false;
    };
  }, [token, returnPath]);

  function toggle(id: string) {
    setChosen((ids) => (ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id]));
  }

  async function join() {
    setIsJoining(true);
    setJoinError("");
    try {
      // Always sent, even when empty: leaving it out would share everything.
      const result = await post("/api/v1/invites/accept", { token, shareVehicleIds: chosen });
      if (result.status === 401) setView({ step: "signedOut" });
      else if (result.ok) setView({ step: "done", sharedCount: chosen.length });
      else setJoinError(typeof result.data.message === "string" ? result.data.message : BAD_INVITE);
    } catch {
      setJoinError(NETWORK_ERROR);
    }
    setIsJoining(false);
  }

  const openInApp = isIPhone && returnPath && (
    <div className="space-y-2">
      {/* A plain <a>: this is the app's own link type, not a page here. */}
      <a
        href={`domelight://invite?token=${token}`}
        className={buttonVariants({ size: "lg", variant: "secondary" })}
      >
        Open in Domelight
      </a>
      <p className="text-center text-xs text-fg-secondary">
        Needs the Domelight app on this iPhone.
      </p>
    </div>
  );

  return (
    <main className="mx-auto max-w-sm px-4 py-12">
      <div className="mb-8 text-center">
        <h1 className="text-2xl font-semibold text-fg-primary">Domelight</h1>
        <p className="mt-1 text-sm text-fg-secondary">Household invite</p>
      </div>

      <Card className="p-6">
        {view.step === "loading" && (
          <p className="text-sm text-fg-secondary" role="status">
            Loading your invite…
          </p>
        )}

        {view.step === "signedOut" && (
          <div className="space-y-4">
            <p className="text-sm text-fg-primary">
              You&apos;ve been invited to share a household garage. Sign in or
              create an account to join. We&apos;ll bring you right back to this
              invite.
            </p>
            <Link href={authPagePath("/login", { next: returnPath })} className={buttonVariants({ size: "lg" })}>
              Sign in
            </Link>
            <Link
              href={authPagePath("/signup", { next: returnPath })}
              className={buttonVariants({ size: "lg", variant: "secondary" })}
            >
              Create account
            </Link>
            {openInApp}
          </div>
        )}

        {view.step === "choose" && (
          <div className="space-y-5">
            <div className="space-y-1">
              <p className="break-words text-base font-medium text-fg-primary">{view.preview.householdName}</p>
              <p className="break-words text-sm text-fg-secondary">
                Invited by {view.preview.invitedBy}.{" "}
                {view.preview.role === "viewer"
                  ? "You'll be able to view shared vehicles."
                  : "You'll be able to view and log on shared vehicles."}
              </p>
            </div>

            <fieldset className="space-y-2">
              <legend className="mb-2 text-sm font-medium text-fg-primary">Your vehicles to share</legend>
              {view.vehicles.length === 0 ? (
                <p className="text-sm text-fg-secondary">
                  You don&apos;t have any vehicles yet. You can share one after
                  you add it.
                </p>
              ) : (
                view.vehicles.map((vehicle) => (
                  <label
                    key={vehicle.id}
                    className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md border border-border-subtle bg-bg-elevated px-3 py-2 text-sm text-fg-primary"
                  >
                    <input
                      type="checkbox"
                      className="h-5 w-5 shrink-0 accent-accent"
                      checked={chosen.includes(vehicle.id)}
                      onChange={() => toggle(vehicle.id)}
                    />
                    <span className="min-w-0 break-words">{vehicle.name}</span>
                  </label>
                ))
              )}
            </fieldset>

            <p className="text-sm text-fg-secondary">
              Everyone in the household can see the vehicles you share, with
              their history and reminders. The rest stay private. You can change
              this or leave at any time in the Domelight app.
            </p>

            {joinError && (
              <p className="rounded-md border border-danger/30 bg-danger/10 p-2 text-sm text-danger" role="alert">
                {joinError}
              </p>
            )}

            <Button size="lg" onClick={join} disabled={isJoining}>
              {isJoining
                ? "Joining…"
                : chosen.length === 0
                  ? "Join without sharing"
                  : `Join and share ${chosen.length} vehicle${chosen.length === 1 ? "" : "s"}`}
            </Button>
            {openInApp}
          </div>
        )}

        {view.step === "done" && (
          <div className="space-y-4">
            <p className="text-sm text-fg-primary" role="status">
              You&apos;re in. Vehicles shared with you now appear in your garage.
              {view.sharedCount === 0 && " None of yours are shared."}
            </p>
            <Link href="/" className={buttonVariants({ size: "lg" })}>
              Go to your garage
            </Link>
          </div>
        )}

        {view.step === "error" && (
          <div className="space-y-4">
            <p className="text-sm text-fg-primary" role="alert">
              {view.message}
            </p>
            <Link href="/" className="text-sm text-accent hover:underline">
              Go to your garage
            </Link>
          </div>
        )}
      </Card>
    </main>
  );
}

export default function InvitePage() {
  return (
    <Suspense fallback={<main className="mx-auto max-w-sm px-4 py-12" />}>
      <InviteInner />
    </Suspense>
  );
}
