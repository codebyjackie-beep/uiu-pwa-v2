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
  "Cook-mode AI assistant",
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
