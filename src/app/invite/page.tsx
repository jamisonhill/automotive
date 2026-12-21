"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/*
 * /invite?token=… — the landing page for a household invite link (also the
 * Universal/App Link target that opens the mobile app when installed).
 *
 * Accepting requires a session, so this is an explicit "Accept" button rather
 * than an auto-consume: a signed-in user clicks it and joins; a signed-out user
 * is told to sign in and re-open the link (the token stays in the URL). The
 * accept endpoint is cookie-authenticated for the web.
 */
function InviteInner() {
  const params = useSearchParams();
  const token = params.get("token") ?? "";
  const [state, setState] = useState<"idle" | "working" | "done" | "signin" | "error">("idle");
  const [message, setMessage] = useState("");

  async function accept() {
    if (!token) {
      setState("error");
      setMessage("This invite link is missing its code.");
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
              Sign in first, then open this invite link again to join.
            </p>
            <Link href="/login">
              <Button size="lg">Sign in</Button>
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
            <Button size="lg" onClick={accept} disabled={state === "working"}>
              {state === "working" ? "Joining…" : "Accept invite"}
            </Button>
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
