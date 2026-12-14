"use client";

import Link from "next/link";
import { AuthLink, authUrl, useGuestGate } from "./GuestGate";
import { TRIAL_LINE, signUpCardState } from "../lib/premiumPlan";

/** Sign-up card for signed-out visitors on the public recipe pages (the pages search engines send people to). */
export function SignUpCard({ returnTo }: { returnTo: string }) {
  const state = signUpCardState(useGuestGate());
  if (state === "none") return null;
  const pending = state === "pending";
  return (
    <aside className={pending ? "signup-card signup-card--pending" : "signup-card"} aria-hidden={pending || undefined}>
      <div className="signup-card__copy">
        <p className="signup-card__title">Use up what you&apos;ve got</p>
        <p className="signup-card__text">Sign up free to track your fridge, plan your week and get one shopping list.</p>
        <p className="signup-card__trial">{TRIAL_LINE}</p>
      </div>
      <div className="signup-card__actions">
        <AuthLink href={authUrl("sign-up", returnTo)} className="signup-card__button">
          Sign up free
        </AuthLink>
        <Link href="/how-it-works#premium" className="signup-card__link">
          See Premium prices
        </Link>
      </div>
    </aside>
  );
}
