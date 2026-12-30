/**
 * Subscription confirmation and cancellation emails: which Stripe event sends what, and how the send fails.
 * fetch is mocked: nothing leaves the machine. Run with:
 *   npx tsx apps/api/test/subscriptionEmails.test.ts
 */
import assert from "node:assert/strict";
import { sendEmail } from "../src/services/email";
import { confirmationEmail, coolingOffDeadline, endEmail, eventWork, noticeKind } from "../src/services/subscriptionEmails";
import type { StripeSubscription } from "../src/services/stripe";

const NAME = "Test Trader";
const at = (iso: string) => Date.parse(iso) / 1000;
const base: StripeSubscription = {
  id: "sub_test",
  customer: "cus_test",
  status: "active",
  start_date: at("2027-01-05T10:00:00Z"),
  items: { data: [{ current_period_start: at("2027-01-05T10:00:00Z"), current_period_end: at("2027-02-05T10:00:00Z"), price: { recurring: { interval: "month" } } }] },
};
const event = (type: string, object: unknown, previous_attributes?: Record<string, unknown>) => ({
  id: "evt_test",
  type,
  data: { object: object as Record<string, unknown>, previous_attributes },
});
const periodEnd = at("2027-02-05T10:00:00Z");

async function main() {
  const updated = "customer.subscription.updated";
  const deleted = "customer.subscription.deleted";
  assert.equal(noticeKind(event("checkout.session.completed", { mode: "subscription", subscription: "sub_test" })), "confirmation");
  assert.equal(noticeKind(event("checkout.session.completed", { mode: "payment" })), null);
  assert.equal(noticeKind(event("customer.subscription.created", base)), null);
  const cancelling = { ...base, cancel_at_period_end: true, cancel_at: periodEnd };
  assert.equal(noticeKind(event(updated, cancelling, { cancel_at_period_end: false, cancel_at: null })), "cancel_scheduled");
  assert.equal(noticeKind(event(updated, { ...base, cancel_at: periodEnd }, { cancel_at: null })), "cancel_scheduled");
  assert.equal(noticeKind(event(updated, base, { cancel_at_period_end: true, cancel_at: periodEnd })), null, "resume");
  assert.equal(noticeKind(event(updated, cancelling, { default_payment_method: "pm_old" })), null, "unrelated update");
  assert.equal(noticeKind(event(deleted, { ...cancelling, status: "canceled", ended_at: periodEnd })), "ended", "natural end: the send step checks whether it was notified");
  assert.equal(noticeKind(event(deleted, { ...base, status: "canceled", ended_at: at("2027-01-06T09:00:00Z") })), "ended");
  assert.equal(noticeKind(event(deleted, { ...cancelling, status: "canceled", ended_at: at("2027-01-07T09:00:00Z") })), "ended", "early end");
  assert.equal(noticeKind(event(deleted, { ...base, status: "incomplete_expired" })), null);

  assert.equal(coolingOffDeadline(base, at("2027-01-19T23:00:00Z")), "2027-01-19");
  assert.equal(coolingOffDeadline(base, at("2027-01-20T01:00:00Z")), null);
  const renewedYearly: StripeSubscription = {
    ...base,
    items: { data: [{ current_period_start: at("2028-01-05T10:00:00Z"), current_period_end: at("2029-01-05T10:00:00Z"), price: { recurring: { interval: "year" } } }] },
  };
  assert.equal(coolingOffDeadline(renewedYearly, at("2028-01-10T10:00:00Z")), "2028-01-19");

  const confirmation = confirmationEmail(base, NAME).text;
  for (const part of ["£2.99 every month", "until the end of 19 January 2027", "Next payment: 5 February 2027", `Trader: ${NAME}, trading as UseItUp`, "Edinburgh", "useitup.uk@gmail.com"]) {
    assert.ok(confirmation.includes(part), part);
  }

  const confirmationCancelling = confirmationEmail(cancelling, NAME).text;
  assert.ok(!confirmationCancelling.includes("Next payment") && confirmationCancelling.includes("It ends on 5 February 2027."));
  const noPeriod = confirmationEmail({ ...base, items: undefined, cancel_at_period_end: true }, NAME).text;
  assert.ok(!noPeriod.includes("Next payment") && noPeriod.includes("will not renew"));
  const confirmationEnded = confirmationEmail({ ...base, status: "canceled", ended_at: at("2027-01-06T09:00:00Z") }, NAME).text;
  assert.ok(!confirmationEnded.includes("Next payment") && confirmationEnded.includes("Ended: 6 January 2027."));
  assert.throws(() => confirmationEmail(base, ""), /TRADER_LEGAL_NAME/);
  assert.throws(() => endEmail("ended", base, " "), /TRADER_LEGAL_NAME/);

  const early = endEmail("cancel_scheduled", { ...cancelling, canceled_at: at("2027-01-06T09:00:00Z") }, NAME);
  assert.ok(early.text.startsWith("We have received your cancellation. Your UseItUp Premium subscription will end on 5 February 2027."));
  assert.ok(early.text.includes("full refund") && early.text.includes("reply to this email"));
  const late = endEmail("cancel_scheduled", { ...cancelling, canceled_at: at("2027-01-25T09:00:00Z") }, NAME);
  assert.ok(!late.text.includes("full refund"));
  const failed = endEmail("ended", { ...base, ended_at: at("2027-01-06T09:00:00Z"), cancellation_details: { reason: "payment_failed" } }, NAME);
  assert.ok(failed.text.includes("problem with a payment") && !failed.text.includes("cancel"), failed.text);

  assert.equal(eventWork(null), "process");
  assert.equal(eventWork({ noticePending: true }), "notice_only");
  assert.equal(eventWork({}), "duplicate");

  const message = { to: "person@example.test", subject: "s", text: "t", idempotencyKey: "evt_test" };
  await assert.rejects(sendEmail({}, message), /RESEND_API_KEY/);

  let headers: Record<string, string> = {};
  const respond = (status: number, body: unknown) => {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      headers = init?.headers as Record<string, string>;
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
  };
  respond(200, { id: "msg_1" });
  assert.equal(await sendEmail({ RESEND_API_KEY: "test-key" }, message), "msg_1");
  assert.equal(headers["Idempotency-Key"], "evt_test");
  respond(409, { name: "invalid_idempotent_request" });
  assert.equal(await sendEmail({ RESEND_API_KEY: "test-key" }, message), null);
  respond(500, { name: "internal_server_error", message: "person@example.test" });
  await assert.rejects(sendEmail({ RESEND_API_KEY: "test-key" }, message), (err: Error) => !err.message.includes("@"));
  console.log("subscription emails: ok");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
