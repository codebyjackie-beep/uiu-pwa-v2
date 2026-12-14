/**
 * Premium offer copy + guest redirect — standalone assertion script (no vitest/jest in this repo). Run with:
 *   npx tsx apps/web/app/lib/premiumPlan.test.ts
 */
import { PREMIUM_TRIAL_DAYS } from "@uiu/shared";
import { PREMIUM_PERKS, PREMIUM_PRICES, TRIAL_LINE, guestWelcomePath, signUpCardState } from "./premiumPlan";

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`ok   ${name}`);
  else {
    failures++;
    console.log(`FAIL ${name}`, detail ?? "");
  }
}

// "/" → welcome page must keep campaign parameters, or social traffic can't be attributed.
check("no query → plain path", guestWelcomePath(undefined) === "/how-it-works", guestWelcomePath(undefined));
check("empty query → plain path", guestWelcomePath({}) === "/how-it-works", guestWelcomePath({}));
const utm = guestWelcomePath({ utm_source: "pinterest", utm_medium: "social", utm_campaign: "brown-banana-pancakes" });
check(
  "utm parameters are kept",
  utm === "/how-it-works?utm_source=pinterest&utm_medium=social&utm_campaign=brown-banana-pancakes",
  utm,
);

// Offer facts must match the real plan (terms page + Stripe prices).
check("trial line states the trial length", TRIAL_LINE.includes(`${PREMIUM_TRIAL_DAYS} days`), TRIAL_LINE);
check("trial line says no card", /no card/i.test(TRIAL_LINE), TRIAL_LINE);
check("monthly price", PREMIUM_PRICES.month.label === "£2.99");
check("yearly price", PREMIUM_PRICES.year.label === "£24.99");
const amount = (label: string) => Number(label.replace("£", ""));
const saving = Math.round((1 - amount(PREMIUM_PRICES.year.label) / (amount(PREMIUM_PRICES.month.label) * 12)) * 100);
check("yearly saving note matches the arithmetic", PREMIUM_PRICES.year.note === `Save ${saving}%`, saving);
check("perks are listed", PREMIUM_PERKS.length === 7, PREMIUM_PERKS.length);
// Cook mode has steps and timers only — there is no AI assistant to sell.
check("no perk advertises a cook-mode assistant", !PREMIUM_PERKS.some((p) => /cook.?mode/i.test(p)), PREMIUM_PERKS);

// Same rule as the guest banner: space is reserved (invisible) while Clerk is still loading, so nothing shifts.
check("signed-out, resolved → shown", signUpCardState({ isSignedIn: false, authResolved: true }) === "shown");
check("signed in → not rendered", signUpCardState({ isSignedIn: true, authResolved: true }) === "none");
check("unknown yet → space reserved", signUpCardState({ isSignedIn: false, authResolved: false }) === "pending");

if (failures) {
  console.log(`${failures} failure(s)`);
  process.exit(1);
}
console.log("all passed");
