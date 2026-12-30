/**
 * The Premium offer text, shared so the /premium page and the confirmation email cannot drift apart.
 */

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
