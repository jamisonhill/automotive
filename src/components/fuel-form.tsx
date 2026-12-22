"use client";

import { Camera, Loader2, TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState, useTransition } from "react";

import { grantAiConsentAction } from "@/app/actions/account";
import { extractPumpData } from "@/app/actions/fuel";
import { ActionForm, FieldError } from "@/components/action-form";
import { AiScanExplanation } from "@/components/ai-scan-explanation";
import { Button, buttonVariants } from "@/components/ui/button";
import { Field, Section } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { LocalDateField } from "@/components/local-date-field";
import { Textarea } from "@/components/ui/textarea";
import type { FormAction } from "@/lib/form-state";
import { resizeImageForOcr } from "@/lib/image-resize";
import { toLocalDateTimeInput } from "@/lib/local-datetime";
import { cn } from "@/lib/utils";

/*
 * Fuel entry form — client component because:
 *   - We auto-derive the third of {gallons, totalCost, pricePerGallon} from
 *     the other two as the user types.
 *   - The "Snap pump" flow opens the camera, resizes, calls the OCR action,
 *     and prefills the fields without a page reload.
 *   - Before the FIRST scan it shows a consent step: scanning sends the photo
 *     to Anthropic (a third-party AI provider), which needs the person's
 *     explicit OK. The photo they just took is held in this component — not
 *     sent anywhere — until they tap "Allow scanning"; "Not now" discards it.
 *     (The server enforces the same rule, so this step can't be bypassed.)
 *
 * The "Save" submission still uses a server action via <ActionForm>.
 */

type FuelDefaults = {
  filledAt?: Date | null;
  odometer?: number | null;
  gallons?: number | null;
  totalCost?: number | null;
  pricePerGallon?: number | null;
  octane?: number | null;
  station?: string | null;
  partialFill?: boolean | null;
  missedFill?: boolean | null;
  notes?: string | null;
};

interface FuelFormProps {
  action: FormAction;
  defaults?: FuelDefaults;
  submitLabel: string;
  /**
   * Has this person already agreed to photos being sent to Anthropic for
   * scanning? Read on the server by the page. When false, the first scan
   * shows the consent step.
   */
  aiConsent: boolean;
}

export function FuelForm({
  action,
  defaults,
  submitLabel,
  aiConsent,
}: FuelFormProps) {
  // Controlled state for the three derivable fields. As the user edits any
  // two, the third auto-fills. The user can also just type all three.
  const [gallons, setGallons] = useState<string>(
    defaults?.gallons != null ? String(defaults.gallons) : ""
  );
  const [totalCost, setTotalCost] = useState<string>(
    defaults?.totalCost != null ? String(defaults.totalCost) : ""
  );
  const [pricePerGallon, setPricePerGallon] = useState<string>(
    defaults?.pricePerGallon != null ? String(defaults.pricePerGallon) : ""
  );
  // Octane starts BLANK on a new entry. It used to default to "87", which
  // was then saved with every fill-up whether or not the person had looked
  // at it — so the octane column was full of 87s nobody had entered. A pump
  // scan still fills it in when the photo shows the grade.
  const [octane, setOctane] = useState<string>(
    defaults?.octane != null ? String(defaults.octane) : ""
  );
  // The "When" field as the person sees it ("yyyy-mm-ddThh:mm" in THEIR time
  // zone). Starts empty on purpose: <LocalDateField> fills it in once the
  // page is running in the browser, because the server doesn't know the
  // person's zone (see local-date-field.tsx). Empty for a new entry until a
  // photo is snapped or a time is typed.
  const [filledAt, setFilledAt] = useState<string>("");
  const [station, setStation] = useState<string>(defaults?.station ?? "");

  const [ocrError, setOcrError] = useState<string | null>(null);
  const [ocrNote, setOcrNote] = useState<string | null>(null);
  const [isOcr, startOcr] = useTransition();

  // --- AI-scan consent -------------------------------------------------------
  // Starts from what the server told us and flips to true once granted here.
  const [hasConsent, setHasConsent] = useState(aiConsent);
  // A photo the person picked while consent was still missing. It waits here,
  // in the browser only, until they answer the consent step.
  const [photoAwaitingConsent, setPhotoAwaitingConsent] = useState<File | null>(
    null
  );
  // Shown after "Not now" so the tap visibly did something.
  const [scanDeclined, setScanDeclined] = useState(false);
  const consentPanelRef = useRef<HTMLDivElement>(null);
  const consentTitleId = useId();

  // When the consent step appears, move focus to it so keyboard and screen
  // reader users land on the question instead of staying on a hidden button.
  useEffect(() => {
    if (photoAwaitingConsent) consentPanelRef.current?.focus();
  }, [photoAwaitingConsent]);

  /**
   * Try to fill in the missing field of {gallons, totalCost, pricePerGallon}
   * from the other two. Called on each blur — the user can override any
   * derived value just by typing.
   */
  function autofillCost() {
    const g = Number.parseFloat(gallons);
    const t = Number.parseFloat(totalCost);
    const p = Number.parseFloat(pricePerGallon);
    if (Number.isFinite(g) && Number.isFinite(p) && !Number.isFinite(t)) {
      setTotalCost((g * p).toFixed(2));
    } else if (
      Number.isFinite(g) &&
      Number.isFinite(t) &&
      !Number.isFinite(p)
    ) {
      setPricePerGallon((t / g).toFixed(3));
    } else if (
      Number.isFinite(t) &&
      Number.isFinite(p) &&
      !Number.isFinite(g)
    ) {
      setGallons((t / p).toFixed(3));
    }
  }

  /**
   * After the user takes a photo:
   *   1. Set "When" to now (the photo timestamp = fill timestamp)
   *   2. If they haven't agreed to AI scanning yet, hold the photo and show
   *      the consent step instead of sending anything
   *   3. Otherwise scan it (see scanPhoto)
   */
  function onPhotoSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    // Reset the input so picking the same file twice still re-fires onChange.
    e.target.value = "";

    // Photo accept = fill timestamp. Still editable.
    setFilledAt(toLocalDateTimeInput(new Date()));
    setOcrError(null);
    setOcrNote(null);
    setScanDeclined(false);

    if (!hasConsent) {
      setPhotoAwaitingConsent(file);
      return;
    }
    startOcr(() => scanPhoto(file));
  }

  /**
   * "Allow scanning" in the consent step: record consent on the server, then
   * carry on with the scan the person asked for.
   *
   * What could go wrong: saving the consent fails (offline, session expired).
   * We say so and keep the photo waiting, so they can simply tap again.
   */
  function allowScanning() {
    const file = photoAwaitingConsent;
    if (!file) return;
    startOcr(async () => {
      try {
        await grantAiConsentAction();
      } catch {
        setOcrError("Couldn't save your choice. Check your connection and try again.");
        return;
      }
      setHasConsent(true);
      setPhotoAwaitingConsent(null);
      await scanPhoto(file);
    });
  }

  /** "Not now": throw the held photo away. Nothing was sent. */
  function declineScanning() {
    setPhotoAwaitingConsent(null);
    setScanDeclined(true);
  }

  /**
   * Scan one photo and prefill the form from the result:
   *   1. Resize on-device to ~1280px JPEG (faster upload, cheaper OCR)
   *   2. Send to Claude vision via the extractPumpData server action
   *   3. Prefill fields from whatever Claude returns
   */
  async function scanPhoto(file: File) {
    setOcrError(null);
    setOcrNote(null);
    try {
      const resized = await resizeImageForOcr(file);
      const fd = new FormData();
      fd.append("photo", resized, "pump.jpg");

      const result = await extractPumpData(fd);
      if (!result.ok) {
        if (result.code === "ai_consent_required") {
          // The server says consent is missing even though we thought we
          // had it (for example it was switched off on the Account page in
          // another tab). Nothing was sent — ask again, keeping the photo.
          setHasConsent(false);
          setPhotoAwaitingConsent(file);
          return;
        }
        setOcrError(result.error);
        return;
      }
      const d = result.data;
      if (d.gallons != null) setGallons(String(d.gallons));
      if (d.totalCost != null) setTotalCost(String(d.totalCost));

      // Derive $/gallon from total/gallons when the rate isn't visible
      // on the pump display (common on receipts where ppg is out of frame).
      let derivedPpg: number | null = d.pricePerGallon;
      if (
        derivedPpg == null &&
        d.totalCost != null &&
        d.gallons != null &&
        d.gallons > 0
      ) {
        derivedPpg = d.totalCost / d.gallons;
      }
      if (derivedPpg != null) setPricePerGallon(derivedPpg.toFixed(3));

      if (d.octane != null) setOctane(String(d.octane));
      if (d.station) setStation(d.station);
      if (d.uncertain) setOcrNote(d.uncertain);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "OCR failed unexpectedly.";
      setOcrError(message);
    }
  }

  return (
    <>
      {/* File input lives OUTSIDE the form. iOS Safari has a known bug
          where a file input with capture="environment" inside a <form>
          does not fire its change event after the user accepts a
          captured photo. Linking via htmlFor lets the label inside the
          form still trigger it. */}
      <input
        id="ocr-photo-input"
        type="file"
        accept="image/*"
        capture="environment"
        className="sr-only"
        onChange={onPhotoSelected}
        disabled={isOcr}
      />
      <ActionForm action={action} className="space-y-6">
        <Section
          title="Pump"
          description={
            hasConsent
              ? "Snap a photo of the pump screen and we'll fill in the numbers."
              : "Snap a photo of the pump screen and we'll fill in the numbers. We'll ask before your first photo is sent anywhere."
          }
        >
          {photoAwaitingConsent ? (
            // Consent step. A <div>, not a <form>: we are already inside the
            // fill-up form and forms can't be nested. Its buttons are
            // type="button" so they never submit the fill-up by accident.
            <div
              ref={consentPanelRef}
              // tabIndex -1 lets us focus it from code without adding a tab stop.
              tabIndex={-1}
              role="group"
              aria-labelledby={consentTitleId}
              className="rounded-md border border-border-strong bg-bg-elevated p-3 focus:outline-none"
            >
              <p id={consentTitleId} className="text-sm font-medium text-fg-primary">
                Allow AI scanning?
              </p>
              <AiScanExplanation className="mt-1 text-sm text-fg-secondary" />
              <p className="mt-2 text-xs text-fg-muted">
                Your photo hasn&apos;t been sent yet.
              </p>
              <div className="mt-3 flex justify-end gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  onClick={declineScanning}
                  disabled={isOcr}
                >
                  Not now
                </Button>
                <Button type="button" onClick={allowScanning} disabled={isOcr}>
                  {isOcr ? "Scanning…" : "Allow scanning"}
                </Button>
              </div>
            </div>
          ) : (
            <label
              htmlFor="ocr-photo-input"
              className={cn(
                buttonVariants({ variant: "secondary", size: "lg" }),
                isOcr && "pointer-events-none opacity-40"
              )}
            >
              {isOcr ? (
                <>
                  <Loader2 className="h-5 w-5 animate-spin" />
                  Reading pump…
                </>
              ) : (
                <>
                  <Camera className="h-5 w-5" />
                  Snap pump screen
                </>
              )}
            </label>
          )}
          {scanDeclined && (
            <p className="text-sm text-fg-secondary" role="status">
              No problem — nothing was sent. Type the numbers in below.
            </p>
          )}
          {ocrError && (
            <p className="text-sm text-danger" role="alert">{ocrError}</p>
          )}
          {ocrNote && (
            <p className="flex items-start gap-1.5 text-sm text-warning">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{ocrNote}</span>
            </p>
          )}
        </Section>

        <Section title="Fill-up">
          <Field label="When" required>
            {/* Submits a UTC instant through a hidden field — the server
                never sees a time without a zone. */}
            <LocalDateField
              name="filledAt"
              kind="datetime"
              required
              defaultValue={defaults?.filledAt}
              value={filledAt}
              onValueChange={setFilledAt}
            />
            <FieldError name="filledAt" />
          </Field>
          <Field label="Odometer" required hint="Whole miles, current reading">
            <Input
              name="odometer"
              inputMode="numeric"
              pattern="[0-9]*"
              required
              defaultValue={defaults?.odometer ?? ""}
            />
            <FieldError name="odometer" />
          </Field>
          <Field label="Gallons" required>
            <Input
              name="gallons"
              inputMode="decimal"
              required
              value={gallons}
              onChange={(e) => setGallons(e.target.value)}
              onBlur={autofillCost}
            />
            <FieldError name="gallons" />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Total cost" hint="$">
              <Input
                name="totalCost"
                inputMode="decimal"
                value={totalCost}
                onChange={(e) => setTotalCost(e.target.value)}
                onBlur={autofillCost}
              />
              <FieldError name="totalCost" />
            </Field>
            <Field label="$ / gallon">
              <Input
                name="pricePerGallon"
                inputMode="decimal"
                value={pricePerGallon}
                onChange={(e) => setPricePerGallon(e.target.value)}
                onBlur={autofillCost}
              />
              <FieldError name="pricePerGallon" />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Octane" hint="87 / 89 / 91 / 93">
              <Input
                name="octane"
                inputMode="numeric"
                pattern="[0-9]*"
                value={octane}
                onChange={(e) => setOctane(e.target.value)}
              />
              <FieldError name="octane" />
            </Field>
            <Field label="Station">
              <Input
                name="station"
                value={station}
                onChange={(e) => setStation(e.target.value)}
              />
            </Field>
          </div>
        </Section>

        <Section title="Notes">
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              name="partialFill"
              defaultChecked={defaults?.partialFill ?? false}
              className="mt-1 h-5 w-5 accent-accent"
            />
            <div className="flex-1">
              <p className="text-sm text-fg-primary">Partial fill</p>
              <p className="text-xs text-fg-muted">
                MPG won&apos;t be calculated for this fill. Gallons will count
                toward your next full fill.
              </p>
            </div>
          </label>
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              name="missedFill"
              defaultChecked={defaults?.missedFill ?? false}
              className="mt-1 h-5 w-5 accent-accent"
            />
            <div className="flex-1">
              <p className="text-sm text-fg-primary">I missed a previous fill</p>
              <p className="text-xs text-fg-muted">
                MPG since the last logged fill is unreliable. This entry resets
                the trip counter.
              </p>
            </div>
          </label>
          <Field label="Notes">
            <Textarea
              name="notes"
              defaultValue={defaults?.notes ?? ""}
              rows={2}
            />
          </Field>
        </Section>

        <Button type="submit" size="lg">
          {submitLabel}
        </Button>
      </ActionForm>
    </>
  );
}
