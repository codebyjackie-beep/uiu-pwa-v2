/**
 * Stripe webhook retries: what a redelivery replays, and when a subscription email is (not) sent again.
 * The Mongo driver and fetch are faked: no database, no network, no email. Run with:
 *   npx tsx apps/api/test/subscriptionWebhookRetry.test.ts
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { getMongoModule } from "../src/db";
import { billingRouter } from "../src/routes/billing";
import type { StripeSubscription } from "../src/services/stripe";
import { sendSubscriptionNotice, type StripeEvent } from "../src/services/subscriptionEmails";

type Doc = Record<string, any>;

// --- fake database ---------------------------------------------------------
let store: Record<string, Doc[]> = {};
let ops: string[] = [];
/** Throws to simulate a database error for "collection.method". */
let failOn: (op: string) => boolean = () => false;

const rows = (name: string) => (store[name] ??= []);
const matches = (doc: Doc, filter: Doc) =>
  Object.entries(filter).every(([k, v]) => (v && typeof v === "object" && "$gt" in v ? doc[k] > v.$gt : doc[k] === v));

function collection(name: string) {
  const run = <T>(method: string, fn: () => T): T => {
    const op = `${name}.${method}`;
    ops.push(op);
    if (failOn(op)) throw new Error(`db down: ${op}`);
    return fn();
  };
  return {
    insertOne: async (doc: Doc) =>
      run("insertOne", () => {
        if (rows(name).some((d) => d._id === doc._id)) throw Object.assign(new Error("duplicate key"), { code: 11000 });
        rows(name).push({ ...doc });
      }),
    findOne: async (filter: Doc) => run("findOne", () => rows(name).find((d) => matches(d, filter)) ?? null),
    find: (filter: Doc) => ({ toArray: async () => run("find", () => rows(name).filter((d) => matches(d, filter))) }),
    deleteOne: async (filter: Doc) => run("deleteOne", () => void (store[name] = rows(name).filter((d) => !matches(d, filter)))),
    updateOne: async (filter: Doc, update: Doc, options?: { upsert?: boolean }) =>
      run("updateOne", () => {
        let doc = rows(name).find((d) => matches(d, filter));
        if (!doc && options?.upsert) rows(name).push((doc = { ...filter }));
        if (!doc) return { matchedCount: 0 };
        Object.assign(doc, update.$set);
        for (const [k, v] of Object.entries((update.$max ?? {}) as Doc)) if (!(doc[k] >= v)) doc[k] = v;
        for (const k of Object.keys(update.$unset ?? {})) delete doc[k];
        return { matchedCount: 1 };
      }),
  };
}

// --- fake Stripe and Resend ------------------------------------------------
let liveSub: StripeSubscription;
let emails: { subject: string; text: string }[] = [];
let resendStatus = 200;

globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  const u = String(url);
  if (u.includes("api.stripe.com/v1/subscriptions/")) return Response.json(liveSub);
  if (u.includes("api.stripe.com/v1/customers/")) return Response.json({ email: "person@example.test" });
  if (u.includes("api.resend.com")) {
    if (resendStatus !== 200) return Response.json({ name: "internal_server_error" }, { status: resendStatus });
    emails.push(JSON.parse(String(init?.body)));
    return Response.json({ id: "msg_1" });
  }
  throw new Error(`unexpected fetch: ${u}`);
}) as typeof fetch;

const env = {
  MONGODB_URI: "mongodb://fake.invalid",
  MONGODB_DB: "test",
  STRIPE_SECRET_KEY: "test-key",
  STRIPE_WEBHOOK_SECRET: "test-secret",
  RESEND_API_KEY: "test-key",
};

async function deliver(ev: StripeEvent): Promise<number> {
  ops = [];
  const body = JSON.stringify(ev);
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", env.STRIPE_WEBHOOK_SECRET).update(`${t}.${body}`).digest("hex");
  const res = await billingRouter.request("/webhook", { method: "POST", body, headers: { "Stripe-Signature": `t=${t},v1=${v1}` } }, env);
  return res.status;
}

// --- data ------------------------------------------------------------------
const at = (iso: string) => Date.parse(iso) / 1000;
const periodEnd = at("2027-02-05T10:00:00Z");
const active: StripeSubscription = {
  id: "sub_test",
  customer: "cus_test",
  status: "active",
  start_date: at("2027-01-05T10:00:00Z"),
  items: { data: [{ current_period_start: at("2027-01-05T10:00:00Z"), current_period_end: periodEnd, price: { recurring: { interval: "month" } } }] },
};
const cancelling: StripeSubscription = { ...active, cancel_at_period_end: true, cancel_at: periodEnd, canceled_at: at("2027-01-10T09:00:00Z") };
const expired: StripeSubscription = { ...cancelling, status: "canceled", ended_at: periodEnd };
const event = (id: string, type: string, object: unknown, previous_attributes?: Doc): StripeEvent => ({ id, type, data: { object: object as Doc, previous_attributes } });
const cancelEvent = (id = "evt_cancel", sub = cancelling) => event(id, "customer.subscription.updated", sub, { cancel_at_period_end: false, cancel_at: null });
const deletedEvent = (sub: StripeSubscription) => event("evt_deleted", "customer.subscription.deleted", sub);
const checkoutEvent = event("evt_checkout", "checkout.session.completed", {
  mode: "subscription",
  subscription: "sub_test",
  customer: "cus_test",
  client_reference_id: "user_test",
  customer_details: { email: "person@example.test" },
});
const scheduledNotice = { _id: "evt_cancel", kind: "cancel_scheduled", subscriptionId: "sub_test", canceledAt: cancelling.canceled_at, endsAt: periodEnd };

function reset(sub: StripeSubscription, notices: Doc[] = []) {
  store = { users: [{ clerkUserId: "user_test", stripeCustomerId: "cus_test" }], stripe_events: [], subscription_notices: notices.map((n) => ({ ...n })) };
  liveSub = sub;
  emails = [];
  resendStatus = 200;
  failOn = () => false;
}
const eventRow = () => store.stripe_events[0];
const userWrites = () => ops.filter((op) => op === "users.updateOne").length;
const send = (ev: StripeEvent, name = "Test Trader") => sendSubscriptionNotice(env, ev, name);

async function webhookRetries() {
  // The email fails: 500, the row stays, and retries never touch the user again.
  reset(cancelling);
  resendStatus = 500;
  assert.equal(await deliver(cancelEvent()), 500);
  assert.equal(userWrites(), 1);
  assert.equal(eventRow().noticePending, true);
  // A newer subscription must survive the retry of the old event.
  Object.assign(store.users[0], { stripeSubscriptionId: "sub_newer", stripeCancelAtPeriodEnd: false });
  assert.equal(await deliver(cancelEvent()), 500);
  assert.equal(userWrites(), 0);
  assert.equal(store.users[0].stripeSubscriptionId, "sub_newer");

  // Database errors during a noticePending retry keep the row.
  for (const op of ["stripe_events.findOne", "stripe_events.insertOne", "subscription_notices.find"]) {
    failOn = (o) => o === op;
    assert.equal(await deliver(cancelEvent()), 500, op);
    assert.equal(eventRow()?.noticePending, true, op);
    assert.equal(userWrites(), 0, op);
  }

  // Once nothing is owed any more the retry succeeds, and later deliveries are duplicates.
  failOn = () => false;
  store.subscription_notices.push({ ...scheduledNotice });
  assert.equal(await deliver(cancelEvent()), 200);
  assert.equal(eventRow().noticePending, undefined);
  assert.equal(await deliver(cancelEvent()), 200);
  assert.deepEqual(ops, ["stripe_events.insertOne", "stripe_events.findOne"]);
  assert.equal(emails.length, 0);

  // Every later write to the event row fails: the pending email is still known, and access is not replayed.
  reset(cancelling);
  resendStatus = 500;
  failOn = (o) => o === "stripe_events.updateOne";
  assert.equal(await deliver(cancelEvent()), 500);
  assert.equal(eventRow().noticePending, true);

  // The access write fails: this delivery's row goes, and the retry does the write.
  reset(active, [{ _id: "evt_checkout", kind: "confirmation", subscriptionId: "sub_test" }]);
  failOn = (o) => o === "users.updateOne";
  assert.equal(await deliver(checkoutEvent), 500);
  assert.equal(store.stripe_events.length, 0);
  failOn = () => false;
  assert.equal(await deliver(checkoutEvent), 200);
  assert.equal(userWrites(), 1);

  // An event with no email is not marked pending.
  reset(active);
  assert.equal(await deliver(event("evt_created", "customer.subscription.created", active)), 200);
  assert.equal("noticePending" in eventRow(), false);
}

async function whatIsStillOwed() {
  reset(active);
  await send(checkoutEvent);
  await send(checkoutEvent);
  assert.equal(emails.length, 1, "own record stops a second confirmation");
  assert.equal(store.subscription_notices.length, 1);
  assert.ok(!JSON.stringify(store.subscription_notices).includes("@"));

  reset(cancelling);
  await send(checkoutEvent);
  assert.ok(!emails[0].text.includes("Next payment"), "late confirmation of a cancelled subscription");

  reset(active);
  await send(cancelEvent());
  assert.equal(emails.length, 0, "resumed before the retry");

  reset(expired);
  await send(cancelEvent());
  assert.equal(emails.length, 0, "already ended: left to the deleted event");
  await send(deletedEvent(expired));
  assert.equal(emails.length, 1, "natural end that was never notified");
  assert.ok(emails[0].subject.includes("ended on 5 February 2027"));

  reset(cancelling);
  await send(cancelEvent());
  liveSub = expired;
  await send(deletedEvent(expired));
  assert.equal(emails.length, 1, "natural end already notified");

  const endedEarly = { ...expired, ended_at: at("2027-01-12T09:00:00Z") };
  reset(endedEarly, [scheduledNotice]);
  await send(deletedEvent(endedEarly));
  assert.equal(emails.length, 1, "ended before the notified date");

  // Cancel (notified), resume, cancel again: same end date, but a new cancellation.
  const second = { ...cancelling, canceled_at: at("2027-01-20T09:00:00Z") };
  reset(second, [scheduledNotice]);
  await send(cancelEvent("evt_cancel_2", second));
  assert.equal(emails.length, 1, "second cancellation");
  reset({ ...second, status: "canceled", ended_at: periodEnd }, [scheduledNotice]);
  await send(deletedEvent(liveSub));
  assert.equal(emails.length, 1, "second cancellation was never notified");

  reset(active);
  failOn = (o) => o === "subscription_notices.find";
  await assert.rejects(send(checkoutEvent), /db down/);
  assert.equal(emails.length, 0, "no blind send when the record cannot be read");

  for (const [sub, ev] of [[active, checkoutEvent], [cancelling, cancelEvent()], [expired, deletedEvent(expired)]] as const) {
    reset(sub);
    await assert.rejects(send(ev, ""), /TRADER_LEGAL_NAME/);
    assert.equal(emails.length, 0, "no legal name, no email");
  }
}

async function main() {
  const { MongoClient } = await getMongoModule();
  Object.assign(MongoClient.prototype, { connect: async () => undefined, close: async () => undefined, db: () => ({ collection }) });
  console.error = () => undefined; // the failures below are deliberate
  await webhookRetries();
  await whatIsStillOwed();
  console.log("subscription webhook retries: ok");
}

main().catch((err) => {
  console.log(err);
  process.exit(1);
});
