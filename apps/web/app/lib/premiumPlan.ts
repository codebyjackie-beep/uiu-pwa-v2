/**
 * The Premium offer as shown to visitors — one source for /premium, /how-it-works and the sign-up card.
 * The prices mirror the Stripe prices and /terms; change them together.
 */
import { PREMIUM_TRIAL_DAYS } from "@uiu/shared";
import { queryStringFrom } from "./recipeSlug";

export const PREMIUM_PRICES: Record<"month" | "year", { label: string; per: string; note?: string }> = {
  month: { label: "£2.99", per: "per month" },
  year: { label: "£24.99", per: "per year", note: "Save 30%" },
};

export const PREMIUM_PERKS = [
  "AI Nutrition Coach",
  "AI meal plan wizard",
  "Barcode scanning",
  "Fridge photo and receipt scanning",
  "Recipe import from links, photos and videos",
  "Fridge-to-recipe",
  "Meal photo logging",
];

/**
 * Key information shown directly above the Subscribe buttons (DMCCA 2024 Sch 23 Part 1, in force 1 Jan 2027).
 * It must all stay visible together, with no link or tap needed to read it. The reminder timing below is a
 * promise: the reminder emails have to be sent on that schedule.
 */
export const KEY_SUBSCRIPTION_INFO: string[] = [
  "Premium is a continuing subscription. It renews and you keep paying until you cancel.",
  "Monthly plan: £2.99 every month. Minimum total: £2.99.",
  "Yearly plan: £24.99 every year (about £2.08 a month). Minimum total: £24.99.",
  "The price does not change during a billing period. We will tell you before any price change.",
  "Cancel any time: Premium page, Manage or cancel subscription, or email useitup.uk@gmail.com. No notice period and no cancellation fee.",
  "We will email you a reminder at least 7 days before a renewal: every six months on the monthly plan, and before each yearly renewal.",
  "You can cancel for a full refund within 14 days of subscribing, and within 14 days of each yearly renewal.",
  "For that refund, email useitup.uk@gmail.com. Cancelling on the Premium page does not refund you automatically.",
];

export const TRIAL_LINE = `Every new account gets ${PREMIUM_TRIAL_DAYS} days of full Premium. No card needed.`;

/** Where "/" sends a first-time guest. Keeps the query string so campaign (UTM) parameters survive the redirect. */
export function guestWelcomePath(searchParams: Record<string, string | string[] | undefined> | undefined): string {
  return `/how-it-works${queryStringFrom(searchParams)}`;
}

/** "pending" = Clerk still loading for a server-side guest: render the card invisible so its space is reserved. */
export function signUpCardState(gate: { isSignedIn: boolean; authResolved: boolean }): "none" | "pending" | "shown" {
  if (gate.isSignedIn) return "none";
  return gate.authResolved ? "shown" : "pending";
}
