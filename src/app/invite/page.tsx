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
 * Accepting requires a session, so this is an explicit "Accept" button rather
 * than an auto-consume: a signed-in user clicks it and joins; a signed-out user
 * is sent to sign in or sign up, and both bring them back here (`?next=`, see
 * lib/invite-return.ts). The accept endpoint is cookie-authenticated for the web.
 *
 * On an iPhone it also offers "Open in Domelight". A link pasted into Safari's
 * address bar never opens the app by itself (Apple only does that for links
 * that are tapped), so the page needs its own way across.
 */
function InviteInner() {
  const params = useSearchParams();
  const token = params.get("token") ?? "";
  const [state, setState] = useState<"idle" | "working" | "done" | "signin" | "error">("idle");
  const [message, setMessage] = useState("");

  // Null when the token is missing or malformed.
  const returnPath = invitePath(token);

  // Worked out after the page loads: the server renders the same HTML for
  // everyone and can't know the device.
  const [isIPhone, setIsIPhone] = useState(false);
  useEffect(() => {
    setIsIPhone(/iPhone/.test(navigator.userAgent));
  }, []);

  async function accept() {
    if (!returnPath) {
      setState("error");
      setMessage("This invite link is incomplete. Ask for it to be sent again.");
      return;
    }
    setState("working");
    try {
      const res = await fetch("/api/v1/invites/accept", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (res.status === 401) {
        setState("signin");
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
      if (res.ok && data.ok) {
        setState("done");
      } else {
        setState("error");
        setMessage(data.message ?? "This invite is invalid or has expired.");
      }
    } catch {
      setState("error");
      setMessage("Network error. Please try again.");
    }
  }

  return (
    <main className="mx-auto max-w-sm px-4 py-12">
      <div className="mb-8 text-center">
        <h1 className="text-2xl font-semibold text-fg-primary">Domelight</h1>
        <p className="mt-1 text-sm text-fg-secondary">Household invite</p>
      </div>

      <Card className="p-6">
        {state === "done" ? (
          <div className="space-y-4">
            <p className="text-sm text-fg-primary">
              You&apos;ve joined the household. Its vehicles now appear alongside
              yours.
            </p>
            <Link href="/">
              <Button size="lg">Go to your garage</Button>
            </Link>
          </div>
        ) : state === "signin" ? (
          <div className="space-y-4">
            <p className="text-sm text-fg-primary">
              Sign in or create an account to join. We&apos;ll bring you
              right back to this invite.
            </p>
            <Link
              href={authPagePath("/login", { next: returnPath })}
              className={buttonVariants({ size: "lg" })}
            >
              Sign in
            </Link>
            <Link
              href={authPagePath("/signup", { next: returnPath })}
              className={buttonVariants({ size: "lg", variant: "secondary" })}
            >
              Create account
            </Link>
          </div>
        ) : state === "error" ? (
          <div className="space-y-4">
            <p className="text-sm text-fg-primary">{message}</p>
            <Link href="/" className="text-sm text-accent hover:underline">
              Go to your garage
            </Link>
          </div>
        ) : (
          <div className="space-y-4">
            <p className="text-sm text-fg-primary">
              You&apos;ve been invited to share a household garage. Accept to see
              its vehicles and history alongside your own.
            </p>
            {/* Say this BEFORE they accept: sharing goes both ways. */}
            <p className="text-sm text-fg-secondary">
              Joining also shares your vehicles and their history with everyone
              in the household. You can leave at any time, and your vehicles
              stay yours.
            </p>
            <Button size="lg" onClick={accept} disabled={state === "working"}>
              {state === "working" ? "Joining…" : "Accept invite"}
            </Button>
            {isIPhone && returnPath && (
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
            )}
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
