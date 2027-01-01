/**
 * Stripe webhook events that arrive late or out of order.
 * The Mongo driver and fetch are faked: no database, no network. Run with:
 *   npx tsx apps/api/test/subscriptionEventOrder.test.ts
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { getMongoModule } from "../src/db";
import { billingRouter } from "../src/routes/billing";
import type { StripeSubscription } from "../src/services/stripe";

type Doc = Record<string, any>;

let user: Doc = {};
let events = new Set<string>();
let stripe: Record<string, StripeSubscription> = {};
let stripeStatus = 200;

const matches = (doc: Doc, filter: Doc) =>
  Object.entries(filter).every(([k, v]) => (v && typeof v === "object" && "$gt" in v ? doc[k] > v.$gt : doc[k] === v));

const collection = (name: string) => ({
  insertOne: async (doc: Doc) => {
    if (events.has(doc._id)) throw Object.assign(new Error("duplicate key"), { code: 11000 });
    events.add(doc._id);
  },
  deleteOne: async (filter: Doc) => void events.delete(filter._id),
  findOne: async (filter: Doc) => (name === "users" && matches(user, filter) ? { ...user } : null),
  updateOne: async (filter: Doc, update: Doc) => {
    if (name !== "users" || !matches(user, filter)) return { matchedCount: 0 };
    Object.assign(user, update.$set);
    for (const [k, v] of Object.entries((update.$max ?? {}) as Doc)) if (!(user[k] >= v)) user[k] = v;
    return { matchedCount: 1 };
  },
});

globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  const id = /api\.stripe\.com\/v1\/subscriptions\/(\w+)/.exec(String(url))?.[1];
  if (!id) throw new Error(`unexpected fetch: ${String(url)}`);
  if (stripeStatus !== 200) return Response.json({ error: { message: "down" } }, { status: stripeStatus });
  const sub = stripe[id];
  if (!sub) return Response.json({ error: { message: "No such subscription" } }, { status: 404 });
  if (init?.method === "DELETE") stripe[id] = { ...sub, status: "canceled" };
  return Response.json(stripe[id]);
}) as typeof fetch;

const env = { MONGODB_URI: "mongodb://fake.invalid", MONGODB_DB: "test", STRIPE_SECRET_KEY: "test-key", STRIPE_WEBHOOK_SECRET: "test-secret" };

let n = 0;
async function deliver(type: string, object: unknown): Promise<number> {
  const body = JSON.stringify({ id: `evt_${++n}`, type, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", env.STRIPE_WEBHOOK_SECRET).update(`${t}.${body}`).digest("hex");
  const res = await billingRouter.request("/webhook", { method: "POST", body, headers: { "Stripe-Signature": `t=${t},v1=${v1}` } }, env);
  return res.status;
}

const now = Math.floor(Date.now() / 1000);
const day = 86400;
const iso = (s: number) => new Date(s * 1000).toISOString();
const sub = (id: string, created: number, over: Partial<StripeSubscription> = {}): StripeSubscription => ({
  id,
  created,
  customer: "cus_test",
  status: "active",
  current_period_end: created + 30 * day,
  ...over,
});
const oldSub = sub("sub_old", now - 20 * day);
const newSub = sub("sub_new", now - day);
const oldCanceled = { ...oldSub, status: "canceled" };

function reset(live: StripeSubscription[], current?: StripeSubscription) {
  user = { clerkUserId: "user_test", stripeCustomerId: "cus_test" };
  if (current) Object.assign(user, { stripeSubscriptionId: current.id, stripeSubscriptionStatus: current.status, premiumUntil: iso(current.current_period_end!) });
  events = new Set();
  stripe = Object.fromEntries(live.map((s) => [s.id, s]));
  stripeStatus = 200;
}
const isNew = (msg: string) => {
  assert.equal(user.stripeSubscriptionId, "sub_new", msg);
  assert.equal(user.premiumUntil, iso(newSub.current_period_end!), msg);
};

async function main() {
  const { MongoClient } = await getMongoModule();
  Object.assign(MongoClient.prototype, { connect: async () => undefined, close: async () => undefined, db: () => ({ collection }) });
  console.error = () => undefined;

  reset([oldSub]);
  assert.equal(await deliver("customer.subscription.created", oldSub), 200);
  assert.equal(user.premiumUntil, iso(oldSub.current_period_end!), "first subscription");

  reset([oldCanceled], oldSub);
  await deliver("customer.subscription.deleted", oldCanceled);
  assert.equal(user.stripeSubscriptionStatus, "canceled", "cancel of the current subscription");
  assert.ok(user.premiumUntil <= new Date().toISOString(), "cancel ends access");

  reset([oldCanceled, newSub], newSub);
  await deliver("customer.subscription.deleted", oldCanceled);
  isNew("old subscription deleted after a re-subscribe");
  await deliver("customer.subscription.updated", oldSub);
  isNew("late update of a cancelled old subscription");

  reset([{ ...oldSub, status: "past_due" }, newSub], newSub);
  await deliver("customer.subscription.updated", oldSub);
  isNew("older subscription still in dunning");

  reset([oldCanceled, newSub], oldCanceled);
  await deliver("customer.subscription.created", newSub);
  isNew("re-subscribe replaces the cancelled one");

  reset([oldSub], oldSub);
  await deliver("charge.refunded", { customer: "cus_test", amount_refunded: 100 });
  const cut = user.premiumUntil;
  await deliver("customer.subscription.updated", oldSub);
  assert.equal(user.premiumUntil, cut, "late active event after a refund");

  reset([], oldSub);
  await deliver("customer.subscription.updated", oldCanceled);
  assert.equal(user.stripeSubscriptionStatus, "canceled", "Stripe 404: use the event");

  reset([oldSub]);
  stripeStatus = 500;
  assert.equal(await deliver("customer.subscription.created", oldSub), 500, "Stripe down: retry later");
  assert.equal(events.size, 0);
  assert.equal(user.stripeSubscriptionId, undefined);

  console.log("subscription event order: ok");
}

main().catch((err) => {
  console.log(err);
  process.exit(1);
});
