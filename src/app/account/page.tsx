import Link from "next/link";
import { Download, LogOut, Mail, MessageSquare } from "lucide-react";
import { format } from "date-fns";

import {
  deleteAccountAction,
  setAiConsentAction,
  setNotificationSettingAction,
} from "@/app/actions/account";
import { signOut } from "@/app/actions/auth";
import { AiScanExplanation } from "@/components/ai-scan-explanation";
import { DeleteAccount } from "@/components/delete-account";
import { SettingSwitch } from "@/components/setting-switch";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { LegalFooter } from "@/components/legal-footer";
import { PageHeader } from "@/components/page-header";
import { hasAiConsent } from "@/lib/account";
import { getNotificationSettings } from "@/lib/notifications/preferences";
import { requireSession } from "@/lib/session";
import { cn } from "@/lib/utils";

export const metadata = {
  title: "Account",
};

export const dynamic = "force-dynamic";

/*
 * /account — who is signed in, plus the account-level controls:
 *
 *   - Notifications: service reminders on/off, reminder emails on/off
 *   - AI scanning: consent for sending pump photos to Anthropic, withdrawable
 *   - Your data: download everything as one ZIP
 *   - Send feedback / Sign out
 *   - Delete account (password required)
 *
 * Each switch is its own small form posting to a server action in
 * src/app/actions/account.ts; the action saves and this page re-renders with
 * the saved state.
 *
 * Password change and email change are still deferred — "Forgot password?"
 * on the sign-in page covers a lost password.
 */

/** Small uppercase heading above each card, matching <Section> in forms. */
function SectionHeading({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="mb-2 mt-6 text-xs font-semibold uppercase tracking-wider text-fg-secondary">
      {children}
    </h2>
  );
}

export default async function AccountPage() {
  const { user, userId } = await requireSession();

  // Two small reads; run them side by side.
  const [notifications, aiScanningAllowed] = await Promise.all([
    getNotificationSettings(userId),
    hasAiConsent(userId),
  ]);

  return (
    <main className="mx-auto max-w-md px-4 py-4">
      <PageHeader title="Account" backHref="/" backLabel="Garage" />

      <Card className="p-4">
        <div className="flex items-center gap-3">
          <div className="rounded-md bg-bg-overlay p-2">
            <Mail className="h-5 w-5 text-fg-muted" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-xs uppercase tracking-wider text-fg-muted">
              Email
            </p>
            <p className="truncate font-medium text-fg-primary">
              {user.email}
            </p>
          </div>
        </div>

        <div className="mt-4 pt-4 border-t border-border-subtle">
          <p className="text-xs text-fg-muted">
            Account created {format(user.createdAt, "MMM d, yyyy")}
          </p>
        </div>
      </Card>

      <SectionHeading>Notifications</SectionHeading>
      <Card className="space-y-4 p-4">
        <SettingSwitch
          action={setNotificationSettingAction}
          name="remindersEnabled"
          checked={notifications.remindersEnabled}
          label="Service reminders"
          description="Tell me when a service is due soon or overdue."
        />
        <SettingSwitch
          action={setNotificationSettingAction}
          name="emailEnabled"
          checked={notifications.emailEnabled}
          // With reminders off there is nothing to email, so the switch is
          // shown (keeping its saved state) but can't be changed.
          disabled={!notifications.remindersEnabled}
          label="Email me reminders"
          description={
            notifications.remindersEnabled
              ? "Send service reminders by email."
              : "Turn on service reminders to use this."
          }
        />
        <p className="border-t border-border-subtle pt-3 text-xs text-fg-muted">
          Reminder emails go to your account&apos;s address,{" "}
          <span className="break-all text-fg-secondary">{user.email}</span>.
        </p>
      </Card>

      <SectionHeading>AI scanning</SectionHeading>
      <Card className="space-y-3 p-4">
        <SettingSwitch
          action={setAiConsentAction}
          name="aiScanning"
          checked={aiScanningAllowed}
          label="Scan pump photos"
          description={
            aiScanningAllowed
              ? "On — photos you scan are sent to Anthropic."
              : "Off — no photos are sent anywhere."
          }
        />
        <AiScanExplanation className="border-t border-border-subtle pt-3 text-xs text-fg-muted" />
      </Card>

      <SectionHeading>Household</SectionHeading>
      <Card className="p-4">
        <Link href="/household" className="text-sm text-accent hover:underline">
          Share vehicles with your household
        </Link>
        <p className="mt-2 text-xs text-fg-secondary">
          Choose which vehicles the people you live with can see, and invite them.
        </p>
      </Card>

      <SectionHeading>Your data</SectionHeading>
      <Card className="p-4">
        {/* A plain <a>, on purpose:
              - not next/link, which would prefetch (and so run) the export;
              - no `download` attribute, which can strand an installed
                home-screen app. The route answers with
                "Content-Disposition: attachment", and that is what makes the
                browser save the file. */}
        <a
          href="/api/v1/export"
          className={cn(buttonVariants({ variant: "secondary", size: "lg" }))}
        >
          <Download className="h-5 w-5" aria-hidden="true" />
          Export my data
        </a>
        <p className="mt-3 text-xs text-fg-muted">
          Downloads one ZIP file with everything in your account: every
          vehicle you own with its fuel, service, reminder, tire and issue
          history as JSON and CSV files, plus all your photos and receipts.
        </p>
      </Card>

      {/* The feedback widget (loaded in the root layout) opens its form
          when any element with data-obed-feedback is clicked. */}
      <a
        href="#"
        data-obed-feedback="Account"
        className={cn(buttonVariants({ variant: "secondary", size: "lg" }), "mt-6")}
      >
        <MessageSquare className="h-5 w-5" />
        Send Feedback
      </a>

      <form action={signOut} className="mt-3">
        <Button type="submit" variant="secondary" size="lg">
          <LogOut className="h-5 w-5" />
          Sign out
        </Button>
      </form>

      {/* Last on the page, behind a confirmation and a password prompt. */}
      <DeleteAccount action={deleteAccountAction} />

      <LegalFooter />
    </main>
  );
}
