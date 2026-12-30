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
  let count = 0;
  // 1,200 months is a hundred years: a guard against a bad date, never reached.
  for (let month = 0; month < 1200; month += 1) {
    const due = addMonthsClamped(expense.incurredAt, month);
    if (due.getTime() > last) break;
    if (inside(due)) count += 1;
  }
  return count;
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
  const miles = Math.max(...inside.map((reading) => reading.miles)) - Math.min(...inside.map((reading) => reading.miles));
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

/** Put the four kinds of cost together, with cost per mile when miles are known. */
export function costSummary(parts: { fuel: number; service: number; def: number; other: number; miles: number | null }): CostSummary {
  const total = parts.fuel + parts.service + parts.def + parts.other;
  return {
    fuel: cents(parts.fuel),
    service: cents(parts.service),
    def: cents(parts.def),
    other: cents(parts.other),
    total: cents(total),
    miles: parts.miles,
    perMile: parts.miles != null && parts.miles > 0 ? Math.round((total / parts.miles) * 1000) / 1000 : null,
  };
}

/** A service entry's cost: its total, or parts plus labor when no total was given. */
export function serviceCostOf(entry: { totalCost: number | null; partsCost: number | null; laborCost: number | null }): number {
  if (entry.totalCost != null) return entry.totalCost;
  return (entry.partsCost ?? 0) + (entry.laborCost ?? 0);
}
