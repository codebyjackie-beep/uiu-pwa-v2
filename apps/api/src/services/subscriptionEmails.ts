/**
 * The emails the law requires for a subscription (DMCCA 2024 Part 4 Chapter 2, in force 1 Jan 2027):
 *   - after subscribing: the full pre-contract information on a durable medium (s.257(9), Sch 23)
 *   - after cancelling: an end of contract notice, within 24 hours for online cancellations (s.261; SI 2026/1275 reg 35)
 * Sent from the Stripe webhook. Each send is recorded in `subscription_notices` without the email address,
 * because the trader has to prove the notice was given (s.272(6)).
 */
import { KEY_SUBSCRIPTION_INFO, PREMIUM_PERKS } from "@uiu/shared";
import { withDb, type DbEnv } from "../db";
import { sendEmail, type EmailEnv } from "./email";
import { periodEndIso, stripeRequest, type StripeEnv, type StripeSubscription } from "./stripe";

/** Sch 23 para 15: the trader's own name, if it differs from "UseItUp". TODO: must be filled in before this goes live. */
export const TRADER_LEGAL_NAME = "";

const CONTACT_EMAIL = "useitup.uk@gmail.com";
const POSTAL_ADDRESS = "UseItUp, 3F1 Third floor, 3 Hill Street, Edinburgh EH2 3JP, United Kingdom";
const NOTICES = "subscription_notices";
const COOLING_OFF_DAYS = 14;
const DAY = 86_400;

type NoticeEnv = DbEnv & StripeEnv & EmailEnv;

export interface StripeEvent {
  id: string;
  type: string;
  data: { object: Record<string, unknown>; previous_attributes?: Record<string, unknown> };
}

export type NoticeKind = "confirmation" | "cancel_scheduled" | "ended";

/** What a webhook delivery still has to do, given the stored row for this event id (null = first delivery). */
export function eventWork(stored: { noticePending?: unknown } | null): "process" | "notice_only" | "duplicate" {
  if (!stored) return "process";
  return stored.noticePending === true ? "notice_only" : "duplicate";
}

// ---------------------------------------------------------------------------
// Which event needs which email
// ---------------------------------------------------------------------------

function scheduledEnd(sub: StripeSubscription): number | null {
  if (sub.cancel_at) return sub.cancel_at;
  const periodEnd = periodEndIso(sub);
  return sub.cancel_at_period_end && periodEnd ? Date.parse(periodEnd) / 1000 : null;
}

export function noticeKind(ev: StripeEvent): NoticeKind | null {
  if (ev.type === "checkout.session.completed") {
    const s = ev.data.object as { mode?: string; subscription?: unknown };
    return s.mode === "subscription" && typeof s.subscription === "string" ? "confirmation" : null;
  }
  const sub = ev.data.object as unknown as StripeSubscription;
  if (ev.type === "customer.subscription.updated") {
    const prev = ev.data.previous_attributes ?? {};
    const turnedOn = "cancel_at_period_end" in prev && !prev.cancel_at_period_end && sub.cancel_at_period_end === true;
    const dated = "cancel_at" in prev && !prev.cancel_at && Boolean(sub.cancel_at);
    // Setting cancel_at_period_end also sets cancel_at: one event, one email.
    return (turnedOn || dated) && sub.status !== "canceled" ? "cancel_scheduled" : null;
  }
  if (ev.type === "customer.subscription.deleted") {
    if (sub.status === "incomplete_expired") return null; // never paid, no contract
    const planned = scheduledEnd(sub);
    // Ending on the date already notified needs no second email; ending earlier (e.g. refund) does.
    if (planned && (sub.ended_at ?? planned) >= planned - 60) return null;
    return "ended";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Dates (UK calendar days)
// ---------------------------------------------------------------------------

const ukDay = (seconds: number): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(seconds * 1000));

const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY * 1000).toISOString().slice(0, 10);

const longDay = (day: string): string =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" }).format(new Date(`${day}T00:00:00Z`));

const intervalOf = (sub: StripeSubscription): "month" | "year" => (sub.items?.data?.[0]?.price?.recurring?.interval === "year" ? "year" : "month");

/** Last day of the cooling-off period that is open at `at`, or null. Initial period, or a yearly renewal. */
export function coolingOffDeadline(sub: StripeSubscription, at: number): string | null {
  const start = sub.start_date;
  const periodStart = sub.current_period_start ?? sub.items?.data?.[0]?.current_period_start;
  const anchors = [start, intervalOf(sub) === "year" && start && periodStart && periodStart > start + DAY ? periodStart : undefined];
  for (const anchor of anchors) {
    if (!anchor) continue;
    const last = addDays(ukDay(anchor), COOLING_OFF_DAYS);
    if (ukDay(at) <= last) return last;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Email text
// ---------------------------------------------------------------------------

const trader = (): string[] => [
  ...(TRADER_LEGAL_NAME ? [`Trader: ${TRADER_LEGAL_NAME}, trading as UseItUp`] : ["Trader: UseItUp"]),
  `Address: ${POSTAL_ADDRESS} (post only, not open to visitors)`,
  `Email: ${CONTACT_EMAIL}`,
  "Website: https://useitup.uk",
];

export function confirmationEmail(sub: StripeSubscription): { subject: string; text: string } {
  const interval = intervalOf(sub);
  const start = ukDay(sub.start_date ?? Date.now() / 1000);
  const periodEnd = periodEndIso(sub);
  const lines = [
    "Thank you for subscribing to UseItUp Premium. Please keep this email.",
    "",
    "YOUR SUBSCRIPTION",
    `Plan: ${interval === "year" ? "Yearly, £24.99 every year" : "Monthly, £2.99 every month"}`,
    `Started: ${longDay(start)}`,
    ...(periodEnd ? [`Next payment: ${longDay(ukDay(Date.parse(periodEnd) / 1000))}`] : []),
    "",
    "KEY INFORMATION",
    ...KEY_SUBSCRIPTION_INFO.map((line) => `- ${line}`),
    "",
    "WHAT YOU GET",
    `UseItUp Premium includes: ${PREMIUM_PERKS.join(", ")}.`,
    "Some features have monthly usage limits. Your limits and use are shown on the Premium page.",
    "UseItUp runs in a web browser on a phone or computer and needs an internet connection. Camera features need your permission to use the camera.",
    "AI results and prices are a guide only and are not medical or dietary advice.",
    "",
    "PAYMENT AND DELIVERY",
    "You pay by card through Stripe. There are no delivery charges or other costs from us. Premium is available online as soon as payment succeeds. No deposit is needed.",
    "",
    "YOUR RIGHT TO CANCEL (14-DAY COOLING-OFF PERIOD)",
    `You can cancel for a full refund from today until the end of ${longDay(addDays(start, COOLING_OFF_DAYS))}.`,
    "On the yearly plan you can also cancel for a full refund until the end of the 14th day after the day of each renewal payment. Monthly renewals are not refunded.",
    `To cancel with a refund, email ${CONTACT_EMAIL} from the address on your account with a clear statement that you want to cancel.`,
    "We refund within 14 days, to the payment method you used. Premium ends when the refund is made.",
    "Using Premium during this time does not end this right or reduce your refund.",
    "",
    "CANCELLING AT OTHER TIMES",
    "Use the Premium page (Manage or cancel subscription) at https://useitup.uk/premium, or email us. No notice period and no fee. You keep Premium until the end of the period you have paid for.",
    "",
    "YOUR LEGAL RIGHTS AND COMPLAINTS",
    "Under the Consumer Rights Act 2015, digital content and services must be as described and provided with reasonable care and skill.",
    `For help or to complain, email ${CONTACT_EMAIL} and we will reply and try to put it right.`,
    "Full terms: https://useitup.uk/terms",
    "",
    ...trader(),
  ];
  return { subject: "Your UseItUp Premium subscription", text: lines.join("\n") };
}

export function endEmail(kind: "cancel_scheduled" | "ended", sub: StripeSubscription, now = Date.now() / 1000): { subject: string; text: string } {
  const requested = sub.canceled_at ?? now;
  const endsAt = kind === "ended" ? (sub.ended_at ?? now) : (scheduledEnd(sub) ?? now);
  const endDay = longDay(ukDay(endsAt));
  const paymentFailed = sub.cancellation_details?.reason === "payment_failed" || sub.cancellation_details?.reason === "payment_disputed";
  const first =
    kind === "cancel_scheduled"
      ? `We have received your cancellation. Your UseItUp Premium subscription will end on ${endDay}.`
      : paymentFailed
        ? `Your UseItUp Premium subscription ended on ${endDay} because of a problem with a payment.`
        : `Your UseItUp Premium subscription has been cancelled. It ended on ${endDay}.`;
  const lines = [first, "", "You will not be charged again for this subscription."];
  if (kind === "cancel_scheduled") lines.push("You keep Premium until that date.");
  if (!paymentFailed && coolingOffDeadline(sub, requested)) {
    lines.push(
      "",
      "You cancelled within the 14-day cooling-off period, so you can have a full refund. If you have not had it yet, reply to this email.",
    );
  }
  lines.push("", "Your account stays open on the free plan unless you deleted it.", "", ...trader());
  const subject = kind === "cancel_scheduled" ? `Cancellation received: UseItUp Premium ends on ${endDay}` : `Your UseItUp Premium subscription ended on ${endDay}`;
  return { subject, text: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

async function customerEmail(env: NoticeEnv, customerId: string): Promise<string | null> {
  // Stripe first: it still has the address after an account deletion has removed it from `users`.
  const customer = await stripeRequest<{ email?: string | null }>(env, "GET", `/customers/${encodeURIComponent(customerId)}`);
  if (customer.email) return customer.email;
  const user = await withDb(env, (db) => db.collection("users").findOne({ stripeCustomerId: customerId }, { projection: { email: 1 } }));
  return typeof user?.email === "string" && user.email ? user.email : null;
}

export async function sendSubscriptionNotice(env: NoticeEnv, ev: StripeEvent): Promise<void> {
  const kind = noticeKind(ev);
  if (!kind) return;

  let sub: StripeSubscription;
  let to: string | null;
  if (kind === "confirmation") {
    const session = ev.data.object as { subscription: string; customer?: string; customer_details?: { email?: string | null } | null };
    sub = await stripeRequest<StripeSubscription>(env, "GET", `/subscriptions/${encodeURIComponent(session.subscription)}`);
    to = session.customer_details?.email || (await customerEmail(env, sub.customer));
  } else {
    sub = ev.data.object as unknown as StripeSubscription;
    to = await customerEmail(env, sub.customer);
  }
  if (!to) throw new Error(`no email address for subscription ${sub.id}`);

  const content = kind === "confirmation" ? confirmationEmail(sub) : endEmail(kind, sub);
  const messageId = await sendEmail(env, { to, ...content, idempotencyKey: ev.id });
  // The email has gone: a failed record must not make Stripe retry and send it twice.
  await withDb(env, (db) =>
    db.collection(NOTICES).updateOne(
      { _id: ev.id as never },
      { $set: { kind, subscriptionId: sub.id, messageId, sentAt: new Date().toISOString() } },
      { upsert: true },
    ),
  ).catch((err) => console.error("[uiu-api] notice record failed:", ev.id, err instanceof Error ? err.name : "error"));
}
