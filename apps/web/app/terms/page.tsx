import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Terms of service · UseItUp",
  description: "The terms that apply when you use the UseItUp app and website.",
};

/** cc_prompt_terms_page.md — public terms. Content limited to what Jackie confirmed on 2026-10-31
 * (prices, 7-day trial, end-of-period cancellation, 14-day refund, contact, England and Wales). Reuses the privacy-page styles. */
const LAST_UPDATED = "29 December 2026";

export default function TermsPage() {
  return (
    <div className="privacy-page">
      <h1>Terms of service</h1>
      <p className="privacy-page__updated">Last updated {LAST_UPDATED}</p>

      <h2>About UseItUp</h2>
      <p>
        UseItUp (useitup.uk) is a meal planning and food-waste app run from the UK. These terms cover your use of the app and of UseItUp
        Premium. Questions? Email <a href="mailto:useitup.uk@gmail.com">useitup.uk@gmail.com</a>.
      </p>
      <p>
        Postal address: UseItUp, 3F1 Third floor, 3 Hill Street, Edinburgh EH2 3JP, United Kingdom. Postal address only, not open to
        visitors, no returns.
      </p>

      <h2>Your account</h2>
      <p>
        You can browse and try the app as a guest. Guest data is not saved to an account and is deleted after 7 days (see our{" "}
        <Link href="/privacy">privacy policy</Link>). Sign up for a free account to keep your data. Keep your sign-in details to yourself and
        tell us if you think someone else has used your account.
      </p>

      <h2>Free plan, free trial and Premium</h2>
      <ul>
        <li>
          <strong>Free plan:</strong> a free account can use the app without the Premium features.
        </li>
        <li>
          <strong>Free trial:</strong> when you sign up you get 7 days of full Premium. No card is needed. You get one trial per account. When
          the trial ends your account goes back to the free plan and you are not charged.
        </li>
        <li>
          <strong>Premium:</strong> £2.99 per month or £24.99 per year. Some Premium features have monthly usage limits; your limits and
          what you have used are shown on the Premium page.
        </li>
      </ul>

      <h2>Billing</h2>
      <p>
        Payments are taken by Stripe, which handles your card details directly. Premium renews automatically at the end of each billing period
        (monthly or yearly) until you cancel. The price you see on the Premium page when you subscribe is the price you pay.
      </p>

      <h2>What Premium includes</h2>
      <p>
        AI Nutrition Coach, AI meal plan wizard, barcode scanning, fridge photo and receipt scanning, recipe import from links, photos and
        videos, Fridge-to-recipe and meal photo logging. UseItUp runs in a web browser on a phone or computer and needs an internet
        connection. Camera features need your permission to use the camera.
      </p>

      <h2>Cancelling</h2>
      <p>
        You can cancel at any time from the Premium page (Manage or cancel subscription), or by emailing{" "}
        <a href="mailto:useitup.uk@gmail.com">useitup.uk@gmail.com</a> with a clear statement that you want to cancel. There is no notice
        period and no cancellation fee. Cancelling stops the next renewal. Outside a cooling-off period you keep Premium until the end of the
        period you have already paid for, then your account goes back to the free plan.
      </p>

      <h2>14-day cooling-off and refunds</h2>
      <ul>
        <li>
          <strong>When you subscribe:</strong> you can cancel for a full refund until the end of the 14th day after the day you subscribed.
        </li>
        <li>
          <strong>Yearly renewals:</strong> you can cancel for a full refund until the end of the 14th day after the day of the renewal
          payment.
        </li>
        <li>
          <strong>Monthly renewals:</strong> these are not refunded; cancel any time to stop the next one.
        </li>
      </ul>
      <p>
        To use the cooling-off right, email <a href="mailto:useitup.uk@gmail.com">useitup.uk@gmail.com</a> from the address on your account.
        We refund within 14 days, to the payment method you used. Premium ends when the refund is made. This does not affect your legal
        rights.
      </p>

      <h2>Reminders</h2>
      <p>
        We will email you a reminder at least 7 days before a renewal payment: every six months on the monthly plan, and before each yearly
        renewal.
      </p>

      <h2>Your legal rights and complaints</h2>
      <p>
        Under the Consumer Rights Act 2015, digital content and services must be as described and provided with reasonable care and skill. If
        something is wrong, or you want to complain, email <a href="mailto:useitup.uk@gmail.com">useitup.uk@gmail.com</a> and we will reply
        and try to put it right.
      </p>

      <h2>Food, nutrition and price information</h2>
      <p>
        Recipes, nutrition estimates, costs per serving and supermarket prices are a guide only. Prices change often and may not match what you
        pay in store. The AI features can make mistakes. Nothing in UseItUp is medical or dietary advice; check allergens and food safety yourself, and
        talk to a health professional about your own needs.
      </p>

      <h2>Using the app fairly</h2>
      <p>
        Please do not misuse the service, try to break or overload it, or use it to do anything unlawful. We may suspend an account that does.
      </p>

      <h2>Changes to these terms</h2>
      <p>We may update these terms. The date at the top shows when they last changed.</p>

      <h2>Governing law</h2>
      <p>These terms are governed by the law of England and Wales.</p>

      <p className="privacy-page__back">
        <Link href="/">Back to UseItUp</Link>
      </p>
    </div>
  );
}
