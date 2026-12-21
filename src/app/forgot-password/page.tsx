import Link from "next/link";

import { requestPasswordResetAction } from "@/app/actions/auth";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

/*
 * /forgot-password — ask for a password-reset email.
 *
 * Same shape as /login and /signup: a server component whose form posts
 * straight to a server action. The action (requestPasswordResetAction)
 * ALWAYS redirects to /login?reset=requested, whether or not the email has
 * an account, so this page has no error state of its own — showing one
 * would reveal which emails are registered.
 *
 * Public route: listed in PUBLIC_PATHS in src/proxy.ts, because someone who
 * has forgotten their password is by definition signed out.
 *
 * Unlike /login, a signed-in visitor is NOT bounced to the Garage: someone
 * who is signed in but can't remember their password can still use this.
 */

export const metadata = {
  title: "Forgot password",
};

export default function ForgotPasswordPage() {
  return (
    <main className="mx-auto max-w-sm px-4 py-12">
      <div className="mb-8 text-center">
        <h1 className="text-2xl font-semibold text-fg-primary">Domelight</h1>
        <p className="mt-1 text-sm text-fg-secondary">Reset your password</p>
      </div>

      <Card className="p-6">
        <form action={requestPasswordResetAction} className="space-y-4">
          <Field
            label="Email"
            htmlFor="email"
            hint="We'll email you a link to choose a new password."
            required
          >
            <Input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              inputMode="email"
              required
            />
          </Field>

          <Button type="submit" size="lg">
            Send reset link
          </Button>
        </form>
      </Card>

      <p className="mt-6 text-center text-sm text-fg-secondary">
        Remembered it?{" "}
        <Link href="/login" className="text-accent hover:underline">
          Back to sign in
        </Link>
      </p>
    </main>
  );
}
