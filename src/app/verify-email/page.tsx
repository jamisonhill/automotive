"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/*
 * /verify-email?token=… — the page the verification email links to.
 *
 * Pressing its button POSTs the token to the public confirm endpoint, which
 * consumes it and verifies the address (or, for an email change, moves the
 * account to it). Nothing is sent on load, so link-prefetchers, email scanners
 * and a curious click can't use the token up or change anything.
 *
 * Client component; useSearchParams needs a Suspense boundary (Next 16).
 */
function VerifyInner() {
  const params = useSearchParams();
  const token = params.get("token") ?? "";
  // Nothing happens until the button is pressed. An address can now be moved
  // onto an account by this link, and mail scanners (and people) open links
  // just to look.
  const [state, setState] = useState<"ready" | "working" | "done" | "error">(token ? "ready" : "error");
  const [message, setMessage] = useState(token ? "" : "This verification link is missing its code.");

  function confirm() {
    setState("working");
    fetch("/api/v1/auth/verify-email/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    })
      .then(async (res) => {
        const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
        if (res.ok && data.ok) {
          setState("done");
        } else {
          setState("error");
          setMessage(data.message ?? "This link is invalid or has expired.");
        }
      })
      .catch(() => {
        setState("error");
        setMessage("Network error. Please try again.");
      });
  }

  return (
    <main className="mx-auto max-w-sm px-4 py-12">
      <div className="mb-8 text-center">
        <h1 className="text-2xl font-semibold text-fg-primary">Domelight</h1>
        <p className="mt-1 text-sm text-fg-secondary">Email verification</p>
      </div>

      <Card className="p-6">
        {state === "ready" ? (
          <div className="space-y-4">
            <p className="text-sm text-fg-primary">
              Confirm that this email address is yours and should be used for your Domelight account.
            </p>
            <Button size="lg" onClick={confirm}>
              Confirm email address
            </Button>
            <p className="text-xs text-fg-secondary">
              If you didn&apos;t ask for this, close this page. Nothing will change.
            </p>
          </div>
        ) : state === "working" ? (
          <p className="text-sm text-fg-secondary" role="status">Confirming…</p>
        ) : state === "done" ? (
          <div className="space-y-4">
            <p className="text-sm text-fg-primary">
              Your email address is confirmed. You&apos;re all set.
            </p>
            <Link href="/login">
              <Button size="lg">Continue to sign in</Button>
            </Link>
          </div>
        ) : (
          <div className="space-y-4">
            <p className="text-sm text-fg-primary">{message}</p>
            <Link href="/login" className="text-sm text-accent hover:underline">
              Go to sign in
            </Link>
          </div>
        )}
      </Card>
    </main>
  );
}

export default function VerifyEmailPage() {
  return (
    <Suspense fallback={<main className="mx-auto max-w-sm px-4 py-12" />}>
      <VerifyInner />
    </Suspense>
  );
}
