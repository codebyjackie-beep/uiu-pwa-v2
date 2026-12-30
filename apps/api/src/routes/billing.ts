/**
 * Milestone 3 Phase B — Stripe billing endpoints (services/stripe.ts has the Stripe plumbing).
 *
 *   POST /api/billing/checkout  {interval: "month"|"year"} → {url}   signed-in, non-guest
 *   POST /api/billing/portal                               → {url}   signed-in, non-guest
 *   POST /api/billing/webhook                              Stripe → us, signature-verified, no auth
 *
 * Premium access is written ONLY by the webhook, as `users.premiumUntil` (max of what Stripe says).
 * planKind() in services/premium.ts already reads that field, so nothing else changes for the gate.
 * Cancelling keeps Premium until the period Stripe already paid for. Two things end access NOW: a deleted
 * subscription, and any refund (full or partial — Jackie 2026-11-05: a refund means the user is leaving), which
 * also cancels the Stripe subscription so it cannot renew and re-grant Premium.
 */
import { Hono } from "hono";
import type { ApiResponse } from "@uiu/shared";
import { withDb, type DbEnv } from "../db";
import { guestForbidden, requireUser } from "../clerkAuth";
import {
  StripeError,
  cancelSubscriptionNow,
  createCheckoutSession,
  createPortalSession,
  isAccessGranting,
  parseEvent,
  periodEndIso,
  priceIdFor,
  verifyWebhookSignature,
  type BillingInterval,
  type StripeEnv,
  type StripeSubscription,
} from "../services/stripe";
import type { EmailEnv } from "../services/email";
import { eventWork, noticeKind, sendSubscriptionNotice } from "../services/subscriptionEmails";

type BillingEnv = DbEnv & StripeEnv & EmailEnv & { CLERK_SECRET_KEY?: string };

export const billingRouter = new Hono<{ Bindings: BillingEnv }>();

const USERS = "users";
const STRIPE_EVENTS = "stripe_events";

function webBase(env: BillingEnv): string {
  return (env.WEB_BASE_URL ?? "https://useitup.uk").replace(/\/$/, "");
}

type FailStatus = 400 | 404 | 409 | 500 | 502 | 503;

function failure(c: { json: (body: unknown, status: FailStatus) => Response }, status: FailStatus, code: string, message: string) {
  return c.json({ ok: false, error: { code, message } } satisfies ApiResponse<never>, status);
}

function stripeFailure(c: { json: (body: unknown, status: FailStatus) => Response }, err: unknown) {
  if (err instanceof StripeError) {
    console.error("[uiu-api] stripe error:", err.status, err.message);
    return failure(c, err.status >= 500 ? 502 : 400, "stripe_error", "Payment provider error, please try again");
  }
  console.error("[uiu-api] billing error:", err instanceof Error ? err.message : String(err));
  return failure(c, 500, "server_error", "Billing failed");
}

// ---------------------------------------------------------------------------
// Checkout
// ---------------------------------------------------------------------------

billingRouter.post("/checkout", requireUser, guestForbidden, async (c) => {
  const body = (await c.req.json().catch(() => null)) as { interval?: unknown } | null;
  const interval = body?.interval;
  if (interval !== "month" && interval !== "year") {
    return failure(c, 400, "bad_request", "interval must be month or year");
  }
  const priceId = priceIdFor(c.env, interval as BillingInterval);
  if (!priceId) return failure(c, 503, "not_configured", "Premium pricing is not configured yet");

  const userId = c.get("clerkUserId");
  try {
    const user = await withDb(c.env, (db) =>
      db.collection(USERS).findOne({ clerkUserId: userId }, { projection: { stripeCustomerId: 1, stripeSubscriptionStatus: 1, premiumUntil: 1, email: 1 } }),
    );
    if (!user) return failure(c, 409, "sync_required", "Sign in again to finish setup");

    const url = await createCheckoutSession(c.env, {
      userId,
      priceId,
      interval,
      // The Clerk session token has no email claim today, so fall back to the synced users.email
      // (Jackie 2026-11-05: Stripe Checkout email box was empty).
      email: c.get("clerkTokenEmail") ?? (typeof user.email === "string" && user.email ? user.email : null),
      customerId: (user.stripeCustomerId as string | undefined) ?? null,
      webBaseUrl: webBase(c.env),
    });
    return c.json({ ok: true, data: { url } } satisfies ApiResponse<{ url: string }>);
  } catch (err) {
    return stripeFailure(c, err);
  }
});

// ---------------------------------------------------------------------------
// Billing portal (change card, cancel)
// ---------------------------------------------------------------------------

billingRouter.post("/portal", requireUser, guestForbidden, async (c) => {
  const userId = c.get("clerkUserId");
  try {
    const user = await withDb(c.env, (db) =>
      db.collection(USERS).findOne({ clerkUserId: userId }, { projection: { stripeCustomerId: 1 } }),
    );
    const customerId = user?.stripeCustomerId as string | undefined;
    if (!customerId) return failure(c, 404, "no_subscription", "No subscription to manage yet");

    const url = await createPortalSession(c.env, customerId, webBase(c.env));
    return c.json({ ok: true, data: { url } } satisfies ApiResponse<{ url: string }>);
  } catch (err) {
    return stripeFailure(c, err);
  }
});

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

/** Writes premiumUntil only ever forwards, so a late or replayed event cannot shorten access. */
async function applySubscription(env: BillingEnv, sub: StripeSubscription): Promise<void> {
  const periodEnd = periodEndIso(sub);
  const set: Record<string, unknown> = {
    stripeCustomerId: sub.customer,
    stripeSubscriptionId: sub.id,
    stripeSubscriptionStatus: sub.status,
    stripeCancelAtPeriodEnd: Boolean(sub.cancel_at_period_end || sub.cancel_at),
  };
  const update: Record<string, unknown> = { $set: set };
  if (isAccessGranting(sub) && periodEnd) {
    update.$max = { premiumUntil: periodEnd };
  }
  await withDb(env, async (db) => {
    const users = db.collection(USERS);
    const byCustomer = await users.updateOne({ stripeCustomerId: sub.customer }, update);
    if (byCustomer.matchedCount > 0) return;
    const clerkUserId = sub.metadata?.clerkUserId;
    if (clerkUserId) {
      await users.updateOne({ clerkUserId }, update);
    } else {
      console.error("[uiu-api] stripe subscription with no matching user:", sub.id, sub.status);
    }
  });
}

/**
 * A deleted subscription ends access NOW. premiumUntil otherwise only moves forward, so an immediate cancel (Stripe
 * dashboard, refund, chargeback) used to leave the user Premium until the old period end (M3 B3 test, 2026-10-30).
 * Only the user's CURRENT subscription is cut — an old sub deleted after a re-subscribe must not end the new one.
 * For a normal end-of-period cancel the deleted event arrives at the period end, so this is a no-op.
 */
async function endAccessNow(env: BillingEnv, sub: StripeSubscription): Promise<void> {
  const nowIso = new Date().toISOString();
  await withDb(env, (db) =>
    db.collection(USERS).updateOne({ stripeCustomerId: sub.customer, stripeSubscriptionId: sub.id, premiumUntil: { $gt: nowIso } }, { $set: { premiumUntil: nowIso } }),
  );
}

/**
 * A refund (full or partial) ends Premium NOW and cancels the user's current subscription immediately, so it cannot
 * renew. Keyed on the Stripe customer. The cancel fires customer.subscription.deleted, which is then a no-op here.
 * Throws on a Stripe error so the webhook returns 500 and Stripe retries.
 */
async function endAccessForRefund(env: BillingEnv, customerId: string): Promise<void> {
  const nowIso = new Date().toISOString();
  const user = await withDb(env, async (db) => {
    const users = db.collection(USERS);
    const doc = await users.findOne({ stripeCustomerId: customerId }, { projection: { stripeSubscriptionId: 1 } });
    if (doc) await users.updateOne({ stripeCustomerId: customerId, premiumUntil: { $gt: nowIso } }, { $set: { premiumUntil: nowIso } });
    return doc;
  });
  if (!user) {
    console.error("[uiu-api] stripe refund with no matching user:", customerId);
    return;
  }
  const subId = typeof user.stripeSubscriptionId === "string" ? user.stripeSubscriptionId : "";
  if (subId) await cancelSubscriptionNow(env, subId);
}

/** Sends the email owed for this event. A failure keeps the event row (noticePending) and returns 500 so Stripe retries. */
async function deliverNotice(env: BillingEnv, ev: NonNullable<ReturnType<typeof parseEvent>>): Promise<Response> {
  try {
    await sendSubscriptionNotice(env, ev);
  } catch (err) {
    console.error("[uiu-api] subscription email failed:", ev.type, ev.id, err instanceof Error ? err.message : String(err));
    return Response.json({ ok: false, error: { code: "email_failed" } }, { status: 500 });
  }
  await withDb(env, (db) => db.collection(STRIPE_EVENTS).updateOne({ _id: ev.id as never }, { $unset: { noticePending: "" } })).catch(() =>
    console.error("[uiu-api] could not clear noticePending:", ev.id),
  );
  return Response.json({ ok: true });
}

billingRouter.post("/webhook", async (c) => {
  const secret = c.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return c.json({ ok: false }, 503);

  const rawBody = await c.req.text();
  const valid = await verifyWebhookSignature(rawBody, c.req.header("Stripe-Signature"), secret);
  if (!valid) return c.json({ ok: false, error: { code: "bad_signature" } }, 400);

  const ev = parseEvent(rawBody);
  if (!ev) return c.json({ ok: false, error: { code: "bad_event" } }, 400);

  // Marks the row as ours, so that a failure below never deletes a row written by another delivery.
  const delivery = crypto.randomUUID();
  // Set from the start: once the access writes are done nothing more has to be saved for the email to be retried.
  const owed = noticeKind(ev) ? { noticePending: true } : {};
  let work: ReturnType<typeof eventWork>;
  try {
    // Idempotency: Stripe retries. Event ids are unique, so a duplicate insert is a no-op.
    work = await withDb(c.env, async (db) => {
      const events = db.collection(STRIPE_EVENTS);
      try {
        await events.insertOne({ _id: ev.id as never, type: ev.type, at: new Date().toISOString(), delivery, ...owed } as never);
        return eventWork(null);
      } catch (err) {
        if ((err as { code?: number }).code !== 11000) throw err;
        const stored = (await events.findOne({ _id: ev.id as never })) as { noticePending?: unknown } | null;
        return eventWork(stored ?? {});
      }
    });
    if (work === "duplicate") return c.json({ ok: true, data: { duplicate: true } });

    // notice_only: an earlier delivery did the access writes. Replaying them days later could undo a newer subscription.
    if (work === "process") switch (ev.type) {
      case "checkout.session.completed": {
        const s = ev.data.object as { mode?: string; client_reference_id?: string; customer?: string };
        if (s.mode === "subscription" && s.client_reference_id && typeof s.customer === "string") {
          await withDb(c.env, (db) =>
            db.collection(USERS).updateOne({ clerkUserId: s.client_reference_id }, { $set: { stripeCustomerId: s.customer } }),
          );
        }
        break;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
        await applySubscription(c.env, ev.data.object as unknown as StripeSubscription);
        break;
      case "customer.subscription.deleted": {
        const sub = ev.data.object as unknown as StripeSubscription;
        await applySubscription(c.env, sub);
        await endAccessNow(c.env, sub);
        break;
      }
      case "charge.refunded": {
        const ch = ev.data.object as { customer?: unknown; amount_refunded?: unknown };
        if (typeof ch.customer === "string" && Number(ch.amount_refunded) > 0) {
          await endAccessForRefund(c.env, ch.customer);
        }
        break;
      }
      default:
        break;
    }
  } catch (err) {
    // 500 → Stripe retries the event later. The access writes did not complete, so drop the row this delivery inserted
    // (no other), otherwise the retry skips them. The email is sent outside this try: its failure keeps the row.
    await withDb(c.env, (db) => db.collection(STRIPE_EVENTS).deleteOne({ _id: ev.id as never, delivery })).catch(() => undefined);
    console.error("[uiu-api] stripe webhook error:", ev.type, err instanceof Error ? err.message : String(err));
    return c.json({ ok: false, error: { code: "server_error" } }, 500);
  }
  return noticeKind(ev) ? deliverNotice(c.env, ev) : c.json({ ok: true });
});

