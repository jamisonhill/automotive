/*
 * What a vehicle costs to run, beyond fuel: the pure arithmetic. No database
 * here, so it can be unit-tested on its own (scripts/tests/cost.test.mjs).
 *
 * Total cost = fuel + service + DEF + other costs (insurance, payments, tolls…)
 * in a period. Cost per mile divides that by the miles driven in the same
 * period, read from the odometer. It is a figure for the owner's own use, not
 * a tax deduction.
 */

export const EXPENSE_CATEGORIES = ["insurance", "payment", "registration", "permit", "toll", "parking", "wash", "other"] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export interface ExpenseForTotal {
  amount: number;
  /** The day it was paid, or for a monthly cost, the first payment. */
  incurredAt: Date;
  repeatsMonthly: boolean;
  /** For a monthly cost: the last day it applies. Null = still running. */
  endedAt: Date | null;
}

/** A span of time. Either end may be open. */
export interface Period {
  from?: Date;
  to?: Date;
}

/**
 * How many times a cost falls inside a period.
 *
 * One-time: once, if its date is inside. Monthly: once for the first payment
 * and once for each month after it, on the same day of the month, up to the
 * day it ended (or the end of the period). A payment dated the 31st falls on
 * the last day of shorter months.
 */
export function occurrencesIn(expense: ExpenseForTotal, period: Period, now: Date = new Date()): number {
  const from = period.from?.getTime() ?? Number.NEGATIVE_INFINITY;
  // Nothing in the future is counted: a monthly cost has only been paid up to today.
  const to = Math.min(period.to?.getTime() ?? Number.POSITIVE_INFINITY, now.getTime());
  const inside = (date: Date) => date.getTime() >= from && date.getTime() <= to;

  if (!expense.repeatsMonthly) return inside(expense.incurredAt) ? 1 : 0;

  const last = Math.min(expense.endedAt?.getTime() ?? Number.POSITIVE_INFINITY, to);
  const first = expense.incurredAt.getTime();
  if (last < first) return 0;
  // Worked out, not walked month by month: a cost dated decades back must not
  // cost more to add up than one from last week. Payment number k falls
  // `k` months after the first; these two find the first and last k inside.
  const lastIndex = lastPaymentAtOrBefore(expense.incurredAt, last);
  const firstIndex = from <= first ? 0 : lastPaymentAtOrBefore(expense.incurredAt, from - 1) + 1;
  return Math.max(0, lastIndex - firstIndex + 1);
}

/** The number of whole monthly steps from `start` that land at or before `limit` (ms). -1 when none. */
function lastPaymentAtOrBefore(start: Date, limit: number): number {
  if (!Number.isFinite(limit)) return limit > 0 ? 1200 : -1;
  if (limit < start.getTime()) return -1;
  const end = new Date(limit);
  // A first guess from the calendar months between them, then one step of correction.
  let months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + (end.getUTCMonth() - start.getUTCMonth());
  if (addMonthsClamped(start, months).getTime() > limit) months -= 1;
  // A hundred years of payments is the most that is ever counted.
  return Math.min(months, 1199);
}

/** The same day `months` later, or the month's last day when it is shorter. */
function addMonthsClamped(date: Date, months: number): Date {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const daysInMonth = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, daysInMonth));
  return result;
}

/** What a list of other costs adds up to inside a period. */
export function expenseTotal(expenses: ExpenseForTotal[], period: Period, now: Date = new Date()): number {
  return expenses.reduce((total, expense) => total + expense.amount * occurrencesIn(expense, period, now), 0);
}

/**
 * Miles driven in a period: the highest odometer reading in it minus the
 * lowest. Null with fewer than two readings, or when they don't differ:
 * there is nothing to divide a cost by.
 */
export function milesDriven(readings: { miles: number; recordedAt: Date }[], period: Period): number | null {
  const from = period.from?.getTime() ?? Number.NEGATIVE_INFINITY;
  const to = period.to?.getTime() ?? Number.POSITIVE_INFINITY;
  const inside = readings.filter((reading) => reading.recordedAt.getTime() >= from && reading.recordedAt.getTime() <= to);
  if (inside.length < 2) return null;
  // A loop, not Math.max(...list): spreading a very long list can overflow the stack.
  let low = Number.POSITIVE_INFINITY;
  let high = Number.NEGATIVE_INFINITY;
  for (const reading of inside) {
    if (reading.miles < low) low = reading.miles;
    if (reading.miles > high) high = reading.miles;
  }
  const miles = high - low;
  return miles > 0 ? miles : null;
}

export interface CostSummary {
  fuel: number;
  service: number;
  def: number;
  other: number;
  total: number;
  /** Miles driven in the period, from the odometer. Null when unknown. */
  miles: number | null;
  /** Dollars per mile, to three places. Null until there are miles. */
  perMile: number | null;
}

const cents = (value: number) => Math.round(value * 100) / 100;

/**
 * Put the four kinds of cost together, with cost per mile when miles are known.
 *
 * Cost per mile is the fuel figure from measured trips (full tank to full
 * tank) plus everything else spread over the miles driven. Fuel isn't spread
 * over all the miles, because fill-ups that were never logged would make it
 * look cheaper than it is, and the total would come out below fuel alone. The
 * website's analytics page (src/lib/analytics.ts) adds it up the same way.
 *
 * `fuelPerMile` is null until a trip has been measured; the fuel is then
 * spread over the miles like the rest, which is the best that can be said.
 */
export function costSummary(parts: {
  fuel: number;
  service: number;
  def: number;
  other: number;
  miles: number | null;
  fuelPerMile?: number | null;
}): CostSummary {
  const rest = parts.service + parts.def + parts.other;
  const hasMiles = parts.miles != null && parts.miles > 0;
  const fuelPerMile = parts.fuelPerMile ?? (hasMiles ? parts.fuel / parts.miles! : null);
  // With other costs but no miles to spread them over, there is no honest total.
  const perMile = fuelPerMile == null || (rest > 0 && !hasMiles) ? null : fuelPerMile + (hasMiles ? rest / parts.miles! : 0);
  const total = parts.fuel + parts.service + parts.def + parts.other;
  return {
    fuel: cents(parts.fuel),
    service: cents(parts.service),
    def: cents(parts.def),
    other: cents(parts.other),
    total: cents(total),
    miles: parts.miles,
    perMile: perMile != null ? Math.round(perMile * 1000) / 1000 : null,
  };
}

/** A service entry's cost: its total, or parts plus labor when no total was given. */
export function serviceCostOf(entry: { totalCost: number | null; partsCost: number | null; laborCost: number | null }): number {
  if (entry.totalCost != null) return entry.totalCost;
  return (entry.partsCost ?? 0) + (entry.laborCost ?? 0);
}
