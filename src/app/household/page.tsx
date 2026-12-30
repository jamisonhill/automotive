"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/*
 * /household — share vehicles with the people you live with, from the website.
 *
 * The same things the iPhone app's Household screen does, through the same
 * API (/api/v1/households…): start a household or join one, choose which of
 * your vehicles the others see, hide ones shared with you, and, for the
 * household's owner, invite people, change what they can do, and remove them.
 *
 * A client page: every control saves at once and the lists are reloaded from
 * the server, so what is on screen is always what is really in force.
 */

interface Member {
  userId: string;
  role: "owner" | "member" | "viewer";
  user: { email: string; displayName: string | null };
}
interface Overview {
  household: { id: string; name: string; ownerUserId: string; memberships: Member[] } | null;
  myVehicles: { id: string; name: string; isShared: boolean }[];
  sharedWithMe: { id: string; name: string; ownerName: string; isHidden: boolean }[];
  invites: { id: string; role: "member" | "viewer"; expiresAt: string }[];
}

const ROLE_WORDS = { owner: "Owner", member: "Can view and log", viewer: "Can view" } as const;

/** Call the API with JSON; returns the parsed reply and whether it worked. */
async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, data };
}

function SectionHeading({ children }: { children: React.ReactNode }) {
  return <h2 className="mb-2 mt-6 text-xs font-semibold uppercase tracking-wider text-fg-secondary">{children}</h2>;
}

/** A labeled checkbox row with a tap target of at least 44 points. */
function CheckRow({ label, detail, checked, stamp = 0, disabled, onChange }: { label: string; detail?: string; checked: boolean; stamp?: number; disabled?: boolean; onChange: (next: boolean) => void }) {
  // The box flips the moment it is tapped, then follows the server: `stamp`
  // changes on every reload, so a change the server refused flips back.
  const [shown, setShown] = useState(checked);
  useEffect(() => setShown(checked), [checked, stamp]);
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-3 py-2 text-sm text-fg-primary">
      <input type="checkbox" className="h-5 w-5 shrink-0 accent-accent" checked={shown}
        disabled={disabled}
        onChange={(event) => {
          setShown(event.target.checked);
          onChange(event.target.checked);
        }}
      />
      <span className="min-w-0 break-words">
        {label}
        {detail && <span className="block text-xs text-fg-secondary">{detail}</span>}
      </span>
    </label>
  );
}

export default function HouseholdPage() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [myId, setMyId] = useState<string | null>(null);
  // "pro" or "free", as the server sees it. Null until it has answered.
  const [plan, setPlan] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Counts reloads, so each checkbox can fall back to what the server holds.
  const [stamp, setStamp] = useState(0);
  // Starting a household.
  const [name, setName] = useState("");
  const [toShare, setToShare] = useState<string[]>([]);
  // Inviting.
  const [inviteRole, setInviteRole] = useState<"member" | "viewer">("member");
  const [inviteLink, setInviteLink] = useState("");
  const [copied, setCopied] = useState(false);
  const [pastedLink, setPastedLink] = useState("");

  const load = useCallback(async () => {
    const [households, me] = await Promise.all([api("GET", "/api/v1/households"), api("GET", "/api/v1/me")]);
    // Could go wrong: the session ended. The sign-in page brings them back.
    if (households.status === 401) {
      window.location.href = "/login";
      return;
    }
    if (households.ok) setOverview(households.data as unknown as Overview);
    else setError("Your household couldn't be loaded. Please try again.");
    if (me.ok) {
      setMyId(String(me.data.id));
      setPlan(typeof me.data.plan === "string" ? me.data.plan : null);
    }
    setStamp((count) => count + 1);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** Run one change, show the server's own words if it is refused, then reload. */
  async function change(method: string, path: string, body?: unknown): Promise<Record<string, unknown> | null> {
    setBusy(true);
    setError("");
    try {
      const result = await api(method, path, body);
      if (!result.ok) {
        setError(typeof result.data.message === "string" ? result.data.message : "That didn't work. Please try again.");
        return null;
      }
      return result.data;
    } catch {
      setError("Network error. Please try again.");
      return null;
    } finally {
      await load();
      setBusy(false);
    }
  }

  async function createInvite() {
    setCopied(false);
    const made = await change("POST", "/api/v1/households/invites", { role: inviteRole });
    if (made && typeof made.url === "string") setInviteLink(made.url);
  }

  async function copyLink() {
    // Could go wrong: the browser refuses clipboard access. The link is on
    // screen to select by hand.
    try {
      await navigator.clipboard.writeText(inviteLink);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  /** The token inside a pasted invite link, or "" when it isn't one. */
  const pastedToken = (() => {
    try {
      return new URL(pastedLink.trim()).searchParams.get("token") ?? "";
    } catch {
      return "";
    }
  })();

  const household = overview?.household ?? null;
  const isOwner = household != null && household.ownerUserId === myId;

  return (
    <main className="mx-auto max-w-md px-4 pb-24 pt-4">
      <PageHeader title="Household" subtitle="Share vehicles with the people you live with" backHref="/account" />

      {error && (
        <p className="mb-3 rounded-md border border-danger/30 bg-danger/10 p-2 text-sm text-danger" role="alert">
          {error}
        </p>
      )}

      {!overview && !error && (
        <p className="text-sm text-fg-secondary" role="status">
          Loading…
        </p>
      )}

      {overview && !household && (
        <>
          <SectionHeading>Start a household</SectionHeading>
          <Card className="space-y-3 p-4">
            <p className="text-sm text-fg-secondary">
              Anyone can start a household. Inviting people to it is part of Domelight Pro, and one person&apos;s
              Pro covers everyone in it. Joining someone else&apos;s household is free.
            </p>
            <label className="block text-sm text-fg-primary">
              Name
              <input
                className="mt-1 block w-full rounded-md border border-border-subtle bg-bg-elevated px-3 py-2 text-sm"
                value={name}
                maxLength={60}
                placeholder="For example, The Hill Family"
                required
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <fieldset>
              <legend className="text-sm font-medium text-fg-primary">Vehicles You Share</legend>
              {overview.myVehicles.length === 0 && (
                <p className="py-2 text-sm text-fg-secondary">You don&apos;t have any vehicles yet. You can share one after you add it.</p>
              )}
              {overview.myVehicles.map((vehicle) => (
                <CheckRow
                  key={vehicle.id}
                  label={vehicle.name}
                  checked={toShare.includes(vehicle.id)}
                  onChange={(on) => setToShare((ids) => (on ? [...ids, vehicle.id] : ids.filter((id) => id !== vehicle.id)))}
                />
              ))}
            </fieldset>
            <Button size="lg" disabled={busy || name.trim() === ""} onClick={() => change("POST", "/api/v1/households", { name: name.trim(), shareVehicleIds: toShare })}>
              Create Household
            </Button>
          </Card>

          <SectionHeading>Join with an invite link</SectionHeading>
          <Card className="space-y-3 p-4">
            <label className="block text-sm text-fg-primary">
              Invite link
              <input
                className="mt-1 block w-full rounded-md border border-border-subtle bg-bg-elevated px-3 py-2 text-sm"
                value={pastedLink}
                placeholder="Paste the link you were sent"
                onChange={(event) => setPastedLink(event.target.value)}
              />
            </label>
            {pastedLink.trim() !== "" && pastedToken === "" && <p className="text-sm text-danger">That doesn&apos;t look like an invite link.</p>}
            {pastedToken !== "" && (
              <Link href={`/invite?token=${encodeURIComponent(pastedToken)}`} className="flex min-h-11 items-center text-sm font-medium text-accent hover:underline">
                Open This Invite
              </Link>
            )}
          </Card>
        </>
      )}

      {overview && household && (
        <>
          <SectionHeading>{household.name}</SectionHeading>
          <Card className="divide-y divide-border-subtle p-4">
            {household.memberships.map((member) => {
              const label = member.user.displayName ?? member.user.email;
              const isMe = member.userId === myId;
              return (
                <div key={member.userId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div className="min-w-0">
                    <p className="break-words text-sm text-fg-primary">
                      {label}
                      {isMe && " (you)"}
                    </p>
                    {!(isOwner && !isMe) && <p className="text-xs text-fg-secondary">{ROLE_WORDS[member.role]}</p>}
                  </div>
                  {isOwner && !isMe && (
                    <div className="flex items-center gap-2">
                      <label className="sr-only" htmlFor={`role-${member.userId}`}>
                        Access for {label}
                      </label>
                      <select
                        id={`role-${member.userId}`}
                        className="min-h-11 rounded-md border border-border-subtle bg-bg-elevated px-2 py-2 text-sm"
                        value={member.role}
                        disabled={busy}
                        onChange={(event) => change("PATCH", "/api/v1/households/members", { userId: member.userId, role: event.target.value })}
                      >
                        <option value="member">{ROLE_WORDS.member}</option>
                        <option value="viewer">{ROLE_WORDS.viewer}</option>
                      </select>
                      <Button
                        variant="ghost"
                        size="md"
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm(`Remove ${label} from the household? They lose access to its vehicles, and unused invite links stop working.`)) {
                            void change("POST", "/api/v1/households/members", { userId: member.userId });
                          }
                        }}
                      >
                        Remove
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </Card>

          <SectionHeading>Vehicles You Share</SectionHeading>
          <Card className="p-4">
            {overview.myVehicles.length === 0 && <p className="text-sm text-fg-secondary">You don&apos;t have any vehicles yet.</p>}
            {overview.myVehicles.map((vehicle) => (
              <CheckRow
                key={vehicle.id}
                label={vehicle.name}
                checked={vehicle.isShared}
                stamp={stamp}
                disabled={busy}
                onChange={(on) => change("PUT", `/api/v1/vehicles/${vehicle.id}/sharing`, { shared: on })}
              />
            ))}
            <p className="mt-2 text-xs text-fg-secondary">
              {`Changes save as you make them. Everyone in ${household.name} can see the vehicles you check, with their history. The rest stay private, and so do new ones until you share them. A vehicle's documents are never shared.`}
            </p>
          </Card>

          {overview.sharedWithMe.length > 0 && (
            <>
              <SectionHeading>Show in my garage</SectionHeading>
              <Card className="p-4">
                {overview.sharedWithMe.map((vehicle) => (
                  <CheckRow
                    key={vehicle.id}
                    label={vehicle.name}
                    detail={vehicle.ownerName}
                    checked={!vehicle.isHidden}
                    stamp={stamp}
                    disabled={busy}
                    onChange={(on) => change("PUT", `/api/v1/vehicles/${vehicle.id}/hidden`, { hidden: !on })}
                  />
                ))}
                <p className="mt-2 text-xs text-fg-secondary">
                  Vehicles other people share with you. Uncheck one to hide it from your garage. Only you see this,
                  and owners aren&apos;t told.
                </p>
              </Card>
            </>
          )}

          {isOwner && (
            <>
              <SectionHeading>Invite</SectionHeading>
              <Card className="space-y-3 p-4">
                {plan === "free" && (
                  <p className="text-sm text-fg-secondary">
                    Inviting people is part of Domelight Pro. Upgrade in the Domelight app on your iPhone, under
                    Settings, and the button below will work.
                  </p>
                )}
                <label className="block text-sm text-fg-primary">
                  Access
                  <select
                    className="mt-1 block min-h-11 w-full rounded-md border border-border-subtle bg-bg-elevated px-2 py-2 text-sm"
                    value={inviteRole}
                    onChange={(event) => setInviteRole(event.target.value as "member" | "viewer")}
                  >
                    <option value="member">{ROLE_WORDS.member}</option>
                    <option value="viewer">{ROLE_WORDS.viewer}</option>
                  </select>
                </label>
                <Button size="lg" disabled={busy || plan === "free"} onClick={createInvite}>
                  Create Invite Link
                </Button>
                {inviteLink && (
                  <div className="space-y-2">
                    {/* Shown once: the server keeps only a fingerprint of the link. */}
                    <p className="break-all rounded-md border border-border-subtle bg-bg-elevated p-2 text-xs text-fg-primary">{inviteLink}</p>
                    <Button variant="secondary" size="md" onClick={copyLink}>
                      {copied ? "Copied" : "Copy Link"}
                    </Button>
                    <p className="text-xs text-fg-secondary">
                      Send it however you like. It works for one person and expires after a week. It won&apos;t be shown
                      again after you leave this page.
                    </p>
                  </div>
                )}
              </Card>

              {overview.invites.length > 0 && (
                <>
                  <SectionHeading>Unused invite links</SectionHeading>
                  <Card className="divide-y divide-border-subtle p-4">
                    {overview.invites.map((invite) => (
                      <div key={invite.id} className="flex items-center justify-between gap-2 py-2">
                        <div>
                          <p className="text-sm text-fg-primary">{ROLE_WORDS[invite.role]}</p>
                          <p className="text-xs text-fg-secondary">
                            Expires {new Date(invite.expiresAt).toLocaleDateString("en-US", { month: "long", day: "numeric" })}
                          </p>
                        </div>
                        <Button variant="ghost" size="md" disabled={busy} onClick={() => change("DELETE", `/api/v1/households/invites/${invite.id}`)}>
                          Revoke
                        </Button>
                      </div>
                    ))}
                  </Card>
                </>
              )}
            </>
          )}

          {!isOwner && (
            <>
              <SectionHeading>Leave</SectionHeading>
              <Card className="space-y-3 p-4">
                <p className="text-sm text-fg-secondary">
                  You&apos;ll stop seeing the vehicles others shared, and yours stop being shared. Your own vehicles stay
                  with you.
                </p>
                <Button
                  variant="secondary"
                  size="md"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Leave ${household.name}?`)) void change("POST", "/api/v1/households/leave");
                  }}
                >
                  Leave Household
                </Button>
              </Card>
            </>
          )}
        </>
      )}
    </main>
  );
}
