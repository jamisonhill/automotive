"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

/*
 * /reset?token=… — the page the password-reset email links to.
 *
 * Flow: on load we do a non-consuming validity check so an expired link says so
 * before the user types. Submitting POSTs { token, password } to the public
 * confirm endpoint, which consumes the token, sets the password, and revokes
 * every existing session (epoch bump). On success we send them to /login.
 *
 * Client component: it reads the token from the URL and talks to the public API
 * directly. useSearchParams needs a Suspense boundary (Next 16).
 */
function ResetInner() {
  const params = useSearchParams();
  const token = params.get("token") ?? "";

  const [checking, setChecking] = useState(true);
  const [valid, setValid] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);

  // Non-consuming check so we can show "expired" up front.
  useEffect(() => {
    if (!token) {
      setChecking(false);
      setValid(false);
      return;
    }
    fetch(`/api/v1/auth/password-reset/check?token=${encodeURIComponent(token)}`)
      .then((r) => r.json())
      .then((d: { valid?: boolean }) => setValid(!!d.valid))
      .catch(() => setValid(false))
      .finally(() => setChecking(false));
  }, [token]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    if (password !== confirm) {
      setError("Passwords don't match.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/v1/auth/password-reset/confirm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, password }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
      if (!res.ok || !data.ok) {
        setError(data.message ?? "Couldn't reset your password. The link may have expired.");
        return;
      }
      setDone(true);
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="mx-auto max-w-sm px-4 py-12">
      <div className="mb-8 text-center">
        <h1 className="text-2xl font-semibold text-fg-primary">Domelight</h1>
        <p className="mt-1 text-sm text-fg-secondary">Choose a new password</p>
      </div>

      <Card className="p-6">
        {checking ? (
          <p className="text-sm text-fg-secondary">Checking your link…</p>
        ) : done ? (
          <div className="space-y-4">
            <p className="text-sm text-fg-primary">
              Your password has been updated. For your security, you&apos;ve been
              signed out everywhere.
            </p>
            <Link href="/login">
              <Button size="lg">Sign in</Button>
            </Link>
          </div>
        ) : !valid ? (
          <div className="space-y-4">
            <p className="text-sm text-fg-primary">
              This reset link is invalid or has expired.
            </p>
            <Link
              href="/forgot-password"
              className="text-sm text-accent hover:underline"
            >
              Request a new reset link
            </Link>
          </div>
        ) : (
          <form onSubmit={onSubmit} className="space-y-4">
            <Field label="New password" htmlFor="password" required>
              <Input
                id="password"
                name="password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </Field>
            <Field label="Confirm password" htmlFor="confirm" required>
              <Input
                id="confirm"
                name="confirm"
                type="password"
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                required
              />
            </Field>
            {error ? <p className="text-sm text-danger">{error}</p> : null}
            <Button type="submit" size="lg" disabled={submitting}>
              {submitting ? "Updating…" : "Update password"}
            </Button>
          </form>
        )}
      </Card>
    </main>
  );
}

export default function ResetPage() {
  return (
    <Suspense fallback={<main className="mx-auto max-w-sm px-4 py-12" />}>
      <ResetInner />
    </Suspense>
  );
}
