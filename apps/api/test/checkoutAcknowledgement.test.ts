/**
 * The Stripe Checkout page must state the obligation to pay beside the Subscribe button (DMCCA 2024 s.257(2)).
 * fetch is mocked: no Stripe call is made. Run with:
 *   npx tsx apps/api/test/checkoutAcknowledgement.test.ts
 */
import assert from "node:assert/strict";
import { createCheckoutSession } from "../src/services/stripe";

async function main() {
  for (const [interval, expected] of [
    ["month", "£2.99 now and every month until you cancel"],
    ["year", "£24.99 now and every year until you cancel"],
  ] as const) {
    let body = "";
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      body = String(init?.body);
      return new Response(JSON.stringify({ url: "https://checkout.example/s" }), { status: 200 });
    }) as typeof fetch;
    await createCheckoutSession(
      { STRIPE_SECRET_KEY: "test-key" },
      { userId: "user_test", priceId: "price_test", interval, webBaseUrl: "https://example.test" },
    );
    const message = new URLSearchParams(body).get("custom_text[submit][message]") ?? "";
    assert.ok(message.includes(expected), `${interval}: ${message}`);
  }
  console.log("checkout acknowledgement: ok");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
