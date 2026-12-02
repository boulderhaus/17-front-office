import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderOwnerSignup } from "../src/admin/render.js";
import { demoEnvironment } from "../src/config/environment.js";
import { planCatalog, priceQuote, withoutAddOn } from "../src/domain/plans.js";

const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_WEBHOOK_SECRET: "whsec_synthetic_abcdefghijklmnopqrstuvwxyz",
  STRIPE_PRICE_ID_SOLO: "price_solo_synthetic", STRIPE_PRICE_ID_TEAM: "price_team_synthetic", STRIPE_PRICE_ID_FLEET: "price_fleet_synthetic",
  STRIPE_PRICE_ID_UNLIMITED_SOLO: "price_unl_solo", STRIPE_PRICE_ID_UNLIMITED_TEAM: "price_unl_team", STRIPE_PRICE_ID_UNLIMITED_FLEET: "price_unl_fleet",
  STRIPE_FIRST_MONTH_COUPON_ID: "front_office_first_month_50",
};

/**
 * Busy season boost is not sold to new shops (owner decision 2026-12-02). Taking it off the sign-up form must not move
 * a single byte of the SMS opt-in a carrier campaign was approved against: the rendered block is pinned to what
 * origin/main rendered before the change (both unchecked and checked).
 */
describe("retiring the add-on leaves the signup SMS opt-in byte-identical", () => {
  const frozen = readFileSync(new URL("./fixtures/signup-sms-optin.rendered-origin-main.txt", import.meta.url), "utf8").split("\n---\n").filter(Boolean);
  const optInBlock = (html: string): string => html.slice(html.indexOf('<div class="optin">'), html.indexOf('<label class="trap"'));

  it("renders the opt-in block exactly as origin/main did, with the real plans on the page", () => {
    expect(frozen).toHaveLength(2);
    const plans = withoutAddOn(planCatalog(demoEnvironment(STRIPE_ENV))).map((plan) => ({ ...plan, chargeNote: "", quote: priceQuote({ plan, unlimited: false, now: new Date("2026-12-02T12:00:00.000Z") }) }));
    const verified = { email: "owner@synthetic.example", provider: "google" } as const;
    const rendered = [{}, { ownerSmsConsent: "yes" }].map((values) => optInBlock(renderOwnerSignup("", values, { plans, chargeNote: "", verified })));
    expect(rendered[0]).toBe(frozen[0]);
    expect(rendered[1]).toBe(frozen[1]);
    expect(rendered[1]).toContain('name="ownerSmsConsent" type="checkbox" value="yes" checked>');
  });
});
