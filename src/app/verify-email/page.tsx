"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/*
 * /verify-email?token=… — the page the verification email links to.
 *
 * On load it POSTs the token to the public confirm endpoint, which consumes it
 * and marks the address verified. A dedicated POST (not a bare GET side effect)
 * keeps link-prefetchers and email scanners from silently consuming the token.
 *
 * Client component; useSearchParams needs a Suspense boundary (Next 16).
 */
function VerifyInner() {
  const params = useSearchParams();
  const token = params.get("token") ?? "";
  const [state, setState] = useState<"working" | "done" | "error">("working");
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (!token) {
      setState("error");
      setMessage("This verification link is missing its code.");
      return;
    }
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
  }, [token]);

  return (
    <main className="mx-auto max-w-sm px-4 py-12">
      <div className="mb-8 text-center">
        <h1 className="text-2xl font-semibold text-fg-primary">Domelight</h1>
        <p className="mt-1 text-sm text-fg-secondary">Email verification</p>
      </div>

      <Card className="p-6">
        {state === "working" ? (
          <p className="text-sm text-fg-secondary">Verifying your email…</p>
        ) : state === "done" ? (
          <div className="space-y-4">
            <p className="text-sm text-fg-primary">
              Your email is verified. You&apos;re all set.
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
