/**
 * Any-two-of-three fill-up math. Given any two of {gallons, pricePerGallon,
 * totalCost}, derive the third. Local copy of @garage/shared's deriveFuelAmounts
 * — garage-app is standalone until the Phase 7 monorepo move, at which point
 * this file is deleted and the import switches to the shared package. Keep the
 * two in sync until then (they must round identically, or the same receipt
 * produces different totals on web vs mobile).
 */
export function deriveFuelAmounts(input: {
  gallons?: number;
  pricePerGallon?: number;
  totalCost?: number;
}): { gallons?: number; pricePerGallon?: number; totalCost?: number } {
  const { gallons, pricePerGallon, totalCost } = input;
  const known = [gallons, pricePerGallon, totalCost].filter((v) => v != null && v > 0).length;
  if (known !== 2) return { ...input };

  if (gallons != null && pricePerGallon != null && totalCost == null) {
    return { ...input, totalCost: round2(gallons * pricePerGallon) };
  }
  if (gallons != null && totalCost != null && pricePerGallon == null) {
    return { ...input, pricePerGallon: round3(totalCost / gallons) };
  }
  if (pricePerGallon != null && totalCost != null && gallons == null) {
    return { ...input, gallons: round3(totalCost / pricePerGallon) };
  }
  return { ...input };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
