/**
 * Garlic clove pricing: standalone assertion script (no vitest/jest in this repo). Run with:
 *   npx tsx apps/api/test/recipeCostGarlicClove.test.ts
 */
import { CLOVES_PER_BULB, priceLine } from "../src/services/recipeCost";
import { estimateValueWithCanonical } from "../src/services/fridgeImpact";

let fails = 0;
const ok = (c: boolean, m: string, detail?: unknown) => { if (!c) { fails++; console.error("FAIL", m, detail ?? ""); } else console.log("ok  ", m); };

const BULB = 0.22;
const price = { per_unit_count: { value: BULB, unit: "each", n: 1 }, per_unit_metric: { value: 0.0096, unit: "g", n: 1 } };
const line = (canonical: string, name: string, quantity: number, unit: string) =>
  priceLine(
    { name, quantity, unit },
    () => ({ canonical_name: canonical, method: "exact" }),
    new Map([[canonical, { canonical_name: canonical } as never]]),
    new Map([[canonical, price as never]]),
  );
const near = (a: number | undefined, b: number) => a != null && Math.abs(a - b) < 1e-9;

// Priced by the clove (name / unit forms seen in live recipes)
for (const [canonical, name, unit] of [
  ["garlic", "garlic", "clove"], ["garlic", "garlic", "cloves"], ["garlic", "garlic", "Clove"],
  ["garlic", "garlic", "cloves, minced"], ["garlic", "Garlic", "cloves minced"], ["garlic", "garlic", "large cloves"],
  ["garlic", "garlic", "garlic clove"], ["garlic", "garlic cloves", ""], ["garlic", "cloves of garlic", "large"],
  ["garlic clove", "garlic clove", "clove"], ["garlic clove", "Garlic Cloves, minced", "cloves"],
  ["garlic clove", "garlic cloves", ""], ["garlic clove", "garlic cloves", "large"],
  ["garlic clove", "garlic clove", "each"], ["garlic clove", "garlic clove", "unit"], ["garlic clove", "garlic clove", "pieces"],
] as const) {
  const r = line(canonical, name, 3, unit);
  ok(near(r.lineCost, (3 * BULB) / CLOVES_PER_BULB), `3 "${unit}" ${name} [${canonical}] -> 3/${CLOVES_PER_BULB} of a bulb`, r);
  ok(r.normValue === 3 && r.normUnit === "pc" && near(r.lineCost, r.normValue * r.perUnit!), `  "${unit}" ${name}: shown as whole cloves, lineCost = normValue x perUnit`, r);
}

// Unchanged: whole price per piece
for (const [canonical, name, unit] of [
  ["garlic", "garlic", ""], ["garlic", "garlic", "small pieces"], ["garlic", "garlic bulb, cloves separated", ""],
  ["garlic clove", "garlic bulb", ""], ["cloves", "cloves", ""], ["cloves", "cloves", "whole"], ["cloves", "ground cloves", "cloves"],
  ["onion", "onion", ""], ["egg", "egg", "each"],
] as const) {
  const r = line(canonical, name, 3, unit);
  ok(near(r.lineCost, 3 * BULB), `3 "${unit}" ${name} [${canonical}] unchanged`, r);
}
ok(near(line("garlic", "garlic", 10, "g").lineCost, 0.096), "garlic in grams unchanged");

// Fridge £ estimate uses the same rule
const garlicDoc = { canonical_name: "garlic" };
ok(estimateValueWithCanonical(garlicDoc, price, 5, "cloves") === 0.11, "fridge: 5 cloves = half a bulb");
ok(estimateValueWithCanonical(garlicDoc, price, 2, "pc") === 0.44, "fridge: 2 pc garlic = 2 bulbs, unchanged");
process.exit(fails ? 1 : 0);
