import Link from "next/link";
import { redirect } from "next/navigation";

import { signIn } from "@/app/actions/auth";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { LegalFooter } from "@/components/legal-footer";
import { authPagePath, safeInviteReturn } from "@/lib/invite-return";
import { getSession } from "@/lib/session";

/*
 * /login — server component, form posts to signIn server action.
 *
 * Errors come back through `?error=<message>` because the action redirects
 * on both branches (success → /, failure → back here with the message).
 * Simpler than useFormState wiring for an MVP form with one error slot.
 *
 * `?reset=requested` shows the "check your email" confirmation after the
 * /forgot-password form is submitted.
 *
 * `?deleted=1` is where the Account page's "Delete account" lands, and shows
 * a short confirmation that the account is gone.
 *
 * If the user is already logged in, kick them to / so they don't see this
 * page after a fresh session. Mirrors /signup.
 */

export const metadata = {
  title: "Sign in",
};

interface LoginPageProps {
  searchParams: Promise<{ error?: string; reset?: string; deleted?: string; next?: string }>;
}

export default async function LoginPage({ searchParams }: LoginPageProps) {
  // searchParams is a Promise in Next 16 — await before reading.
  const { error, reset, deleted, next: requestedNext } = await searchParams;

  // `?next=` brings someone back to an invite link; see lib/invite-return.ts.
  const next = safeInviteReturn(requestedNext);

  const session = await getSession();
  if (session) redirect(next ?? "/");

  // `?reset=requested` is where the forgot-password form lands. The wording
  // is deliberately "if an account exists…": it must read the same whether
  // or not that email is registered, so it can't be used to probe for
  // accounts.
  const resetRequested = reset === "requested";

  // `?deleted=1` only changes what this page SAYS — the deletion itself has
  // already happened by the time anyone is sent here, so typing the address
  // by hand shows the message but does nothing.
  const accountDeleted = deleted === "1";

  return (
    <main className="mx-auto max-w-sm px-4 py-12">
      <div className="mb-8 text-center">
        <h1 className="text-2xl font-semibold text-fg-primary">Domelight</h1>
        <p className="mt-1 text-sm text-fg-secondary">
          Sign in to your account
        </p>
      </div>

      {accountDeleted && (
        <p
          className="mb-4 rounded-md border border-success/30 bg-success/10 p-3 text-sm text-fg-primary"
          role="status"
        >
          Your account has been deleted, along with your vehicles, history,
          photos and receipts.
        </p>
      )}

      {resetRequested && (
        <p
          className="mb-4 rounded-md border border-success/30 bg-success/10 p-3 text-sm text-fg-primary"
          role="status"
        >
          If an account exists for that email, we&apos;ve sent a link to reset
          your password. It works for 60 minutes. Check your spam folder if
          it doesn&apos;t arrive.
        </p>
      )}

      {next && (
        <p
          className="mb-4 rounded-md border border-border-subtle bg-bg-elevated p-3 text-sm text-fg-primary"
          role="status"
        >
          Sign in to see your household invite. You can accept it next.
        </p>
      )}

      <Card className="p-6">
        <form action={signIn} className="space-y-4">
          {/* Carries the invite through the form; checked again in the action. */}
          {next && <input type="hidden" name="next" value={next} />}

          <Field label="Email" htmlFor="email" required>
            <Input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              inputMode="email"
              required
            />
          </Field>

          <Field label="Password" htmlFor="password" required>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
            />
          </Field>

          {error && (
            <p
              className="rounded-md border border-danger/30 bg-danger/10 p-2 text-sm text-danger"
              role="alert"
            >
              {error}
            </p>
          )}

          <Button type="submit" size="lg">
            Sign in
          </Button>

          <p className="text-center text-sm">
            <Link href="/forgot-password" className="text-accent hover:underline">
              Forgot password?
            </Link>
          </p>
        </form>
      </Card>

      <p className="mt-6 text-center text-sm text-fg-secondary">
        Don&apos;t have an account?{" "}
        <Link href={authPagePath("/signup", { next })} className="text-accent hover:underline">
          Sign up
        </Link>
      </p>

      <LegalFooter />
    </main>
  );
}
