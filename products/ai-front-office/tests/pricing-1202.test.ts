import { describe, expect, it } from "vitest";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { billedPlan, DEFAULT_PLANS, knownPlans, planCatalog, planForPriceIds } from "../src/domain/plans.js";
import { FREE_EXTRAS_LINE, renderMarketing } from "../src/admin/marketing.js";
import { renderOwnerSignup, renderTerms } from "../src/admin/render.js";
import { ADDON_METADATA_KEY, envNames, ottoPriceBody, planOttoPrices, reconcileOttoPrices } from "../scripts/create-stripe-prices.js";
import type { StripeCall } from "../scripts/create-stripe-plans.js";

const STRIPE = {
  STRIPE_SECRET_KEY: "sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_WEBHOOK_SECRET: "whsec_synthetic_abcdefghijklmnopqrstuvwxyz",
  STRIPE_PRICE_ID_SOLO: "price_solo_new", STRIPE_PRICE_ID_TEAM: "price_team_new", STRIPE_PRICE_ID_FLEET: "price_fleet_new",
  STRIPE_FIRST_MONTH_COUPON_ID: "front_office_first_month_50",
};
const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

describe("final pricing (Brock, 2026-12-02): Solo $49, Team $149, Fleet $299", () => {
  it("is the default, in code and in env", () => {
    expect([DEFAULT_PLANS.solo.priceCents, DEFAULT_PLANS.team.priceCents, DEFAULT_PLANS.fleet.priceCents]).toEqual([4_900, 14_900, 29_900]);
    const env = demoEnvironment();
    expect([env.PLAN_SOLO_PRICE_CENTS, env.PLAN_TEAM_PRICE_CENTS, env.PLAN_FLEET_PRICE_CENTS, env.OVERAGE_CENTS_PER_CALL]).toEqual([4_900, 14_900, 29_900, 75]);
    expect(planCatalog(demoEnvironment(STRIPE)).map((plan) => [plan.id, plan.priceCents, plan.firstMonthCents, plan.includedCalls, plan.overageCentsPerCall]))
      .toEqual([["solo", 4_900, 2_450, 60, 75], ["team", 14_900, 7_450, 250, 75], ["fleet", 29_900, 14_950, 500, 75]]);
  });

  it("the pricing page shows the three prices, half off the first month, 75¢ an extra call, never shuts off, and the free extras", () => {
    const page = renderMarketing(createDemoConfig(), [], { plans: planCatalog(demoEnvironment(STRIPE)) });
    for (const [first, full] of [["$24.50", "$49"], ["$74.50", "$149"], ["$149.50", "$299"]]) {
      expect(page).toContain(`<b>${first}</b><s><span class="vh">Regular price </span>${full}</s><small>first month, then ${full}/mo</small>`);
    }
    const words = text(page);
    expect(words).toContain("Otto never shuts off: past your plan’s calls, each extra call is 75¢.");
    expect(words).toContain("Free on every plan: backup number, Otto’s voice choice, landmark addresses, prices from your website.");
    expect(page).toContain(FREE_EXTRAS_LINE);
    expect(page).not.toMatch(/49\.99|149\.99|349\.99/);
    // No em dash in the new owner copy.
    expect(`${FREE_EXTRAS_LINE} Otto never shuts off:`).not.toContain("—");
    // Without the offer: the plain monthly price.
    const plain = renderMarketing(createDemoConfig(), [], { plans: planCatalog(demoEnvironment()) });
    for (const full of ["$49", "$149", "$299"]) expect(plain).toContain(`<span class="plan-price"><b>${full}</b><i>/mo</i></span>`);
  });

  it("signup plan cards and Terms show the same prices", () => {
    const plans = planCatalog(demoEnvironment(STRIPE)).map((plan) => ({ id: plan.id, label: plan.label, priceCents: plan.priceCents, firstMonthCents: plan.firstMonthCents, includedCalls: plan.includedCalls, blurb: plan.blurb, who: plan.who, chargeNote: "" }));
    const signup = renderOwnerSignup("", {}, { plans, verified: { email: "owner@synthetic.example", provider: "google" } });
    expect(signup).toContain('<b>$24.50</b><s><span class="vh">Regular price </span>$49</s></span><small>then $49/mo</small>');
    expect(signup).toContain('<b>$149.50</b><s><span class="vh">Regular price </span>$299</s></span><small>then $299/mo</small>');
    const terms = text(renderTerms(createDemoConfig(), planCatalog(demoEnvironment(STRIPE))));
    expect(terms).toContain("Solo is $49 per month and includes 60 answered calls; Team is $149 per month and includes 250 answered calls; Fleet is $299 per month and includes 500 answered calls.");
    expect(terms).toContain("75¢");
  });
});

describe("the replaced prices stay recognized on live subscriptions (the legacy mechanism)", () => {
  const legacy = { STRIPE_PRICE_ID_SOLO_LEGACY_4999: "price_solo_old", STRIPE_PRICE_ID_TEAM_LEGACY_14999: "price_team_old", STRIPE_PRICE_ID_FLEET_LEGACY_34999: "price_fleet_old", STRIPE_PRICE_ID_TEAM_LEGACY: "price_team_older" };

  it("a subscription on an old price keeps its plan, at what that price charges", () => {
    const plans = knownPlans(demoEnvironment({ ...STRIPE, ...legacy }));
    expect(["price_solo_old", "price_team_old", "price_fleet_old", "price_team_older"].map((id) => { const plan = planForPriceIds(plans, [id])!; return [plan.id, plan.priceCents, plan.firstMonthCents]; }))
      .toEqual([["solo", 4_999, 4_999], ["team", 14_999, 14_999], ["fleet", 34_999, 34_999], ["team", 17_999, 17_999]]);
    // Today's prices are today's plans, intro offer and all.
    expect(planForPriceIds(plans, ["price_team_new"])).toMatchObject({ id: "team", priceCents: 14_900, firstMonthCents: 7_450 });
    // What a shop is billed follows its saved price.
    expect(billedPlan(plans, { planId: "solo", flatMonthlyPriceCents: 4_999 }).priceCents).toBe(4_999);
    expect(billedPlan(plans, { planId: "fleet", flatMonthlyPriceCents: 34_999 }).priceCents).toBe(34_999);
    expect(billedPlan(plans, { planId: "solo", flatMonthlyPriceCents: 4_900 }).priceCents).toBe(4_900);
  });

  it("without the legacy settings an old price is not ours, and a legacy id equal to today's price is not legacy", () => {
    const plain = knownPlans(demoEnvironment(STRIPE));
    expect(planForPriceIds(plain, ["price_solo_old"])).toBeNull();
    expect(billedPlan(plain, { planId: "solo", flatMonthlyPriceCents: 4_999 }).priceCents).toBe(4_900);
    const same = knownPlans(demoEnvironment({ ...STRIPE, STRIPE_PRICE_ID_SOLO_LEGACY_4999: "price_solo_new" }));
    expect(same.find((plan) => plan.id === "solo")!.legacyPriceIds).toEqual([]);
  });

  it("an old price id alone (no Stripe key) is refused like every other Stripe price", () => {
    expect(() => demoEnvironment({ STRIPE_PRICE_ID_SOLO_LEGACY_4999: "price_solo_old" })).toThrow(/require the base Stripe configuration/);
  });
});

describe("scripts/create-stripe-prices.ts", () => {
  it("plans the three plans and nine add-on prices by lookup key, and today's half-off coupon", () => {
    const setup = planOttoPrices({});
    expect(setup.prices.map((price) => [price.envName, price.unitAmount, price.lookupKey])).toEqual([
      ["STRIPE_PRICE_ID_SOLO", 4_900, "otto_plan_solo_4900"],
      ["STRIPE_PRICE_ID_TEAM", 14_900, "otto_plan_team_14900"],
      ["STRIPE_PRICE_ID_FLEET", 29_900, "otto_plan_fleet_29900"],
      ["STRIPE_PRICE_ID_RECORDINGS_SOLO", 2_000, "otto_addon_recordings_solo_2000"],
      ["STRIPE_PRICE_ID_RECORDINGS_TEAM", 4_000, "otto_addon_recordings_team_4000"],
      ["STRIPE_PRICE_ID_RECORDINGS_FLEET", 6_000, "otto_addon_recordings_fleet_6000"],
      ["STRIPE_PRICE_ID_CHASE_SOLO", 2_000, "otto_addon_chase_solo_2000"],
      ["STRIPE_PRICE_ID_CHASE_TEAM", 4_000, "otto_addon_chase_team_4000"],
      ["STRIPE_PRICE_ID_CHASE_FLEET", 6_000, "otto_addon_chase_fleet_6000"],
      ["STRIPE_PRICE_ID_THREAD_SOLO", 2_000, "otto_addon_thread_solo_2000"],
      ["STRIPE_PRICE_ID_THREAD_TEAM", 4_000, "otto_addon_thread_team_4000"],
      ["STRIPE_PRICE_ID_THREAD_FLEET", 6_000, "otto_addon_thread_fleet_6000"],
    ]);
    expect(setup.coupon).toEqual({ id: "front_office_first_month_50", percentOff: 50 });
    expect(setup.products.map((product) => product.name)).toEqual(["Call Otto Solo", "Call Otto Team", "Call Otto Fleet", "Call recordings", "Chase", "Shared text thread"]);
    const addOn = ottoPriceBody(setup.prices[6]!, "prod_chase");
    expect([addOn.get("metadata[otto_addon]"), addOn.get("metadata[plan]"), addOn.get("unit_amount"), addOn.get("recurring[interval]"), addOn.get("lookup_key")]).toEqual(["chase", "solo", "2000", "month", "otto_addon_chase_solo_2000"]);
    expect(ADDON_METADATA_KEY).toBe("otto_addon");
    expect(envNames(setup)).toEqual([
      ...setup.prices.map((price) => price.envName), "STRIPE_PRICE_ID", "STRIPE_FIRST_MONTH_COUPON_ID", "STRIPE_FIRST_MONTH_PERCENT_OFF",
      "STRIPE_PRICE_ID_SOLO_LEGACY_4999", "STRIPE_PRICE_ID_TEAM_LEGACY_14999", "STRIPE_PRICE_ID_FLEET_LEGACY_34999",
    ]);
  });

  /** A fake Stripe: products, prices by lookup key, the coupon. Records every call. */
  const fake = (seed: { products?: Array<Record<string, unknown>>; prices?: Array<Record<string, unknown>>; coupon?: boolean } = {}) => {
    const products = [...(seed.products ?? [])];
    const prices = [...(seed.prices ?? [])];
    let coupon = seed.coupon ?? false;
    const calls: Array<{ method: string; path: string; body?: URLSearchParams }> = [];
    const stripe: StripeCall = async (method, path, body) => {
      calls.push({ method, path, ...(body ? { body } : {}) });
      if (method === "GET" && path.startsWith("products?")) return { status: 200, json: { data: products, has_more: false } };
      if (method === "GET" && path.startsWith("prices?lookup_keys")) {
        const key = decodeURIComponent(/lookup_keys\[\]=([^&]+)/.exec(path)![1]!);
        return { status: 200, json: { data: prices.filter((price) => price.lookup_key === key) } };
      }
      if (method === "GET" && path.startsWith("prices/")) return { status: 200, json: prices.find((price) => price.id === decodeURIComponent(path.slice(7))) ?? {} };
      if (method === "GET" && path.startsWith("coupons/")) return coupon ? { status: 200, json: { id: decodeURIComponent(path.slice(8)) } } : { status: 404, json: {} };
      if (method === "POST" && path === "products") { const id = `prod_${products.length}`; products.push({ id, metadata: Object.fromEntries([...body!].filter(([key]) => key.startsWith("metadata[")).map(([key, value]) => [key.slice(9, -1), value])) }); return { status: 200, json: { id } }; }
      if (method === "POST" && path === "prices") {
        const id = `price_${prices.length}`;
        prices.push({ id, product: body!.get("product"), unit_amount: Number(body!.get("unit_amount")), currency: "usd", recurring: { interval: "month" }, lookup_key: body!.get("lookup_key"), active: true });
        return { status: 200, json: { id } };
      }
      if (method === "POST" && path === "coupons") { coupon = true; return { status: 200, json: { id: body!.get("id") } }; }
      throw new Error(`unexpected ${method} ${path}`);
    };
    return { stripe, calls };
  };
  const quiet = () => undefined;

  it("dry run: reads only, writes nothing", async () => {
    const stripe = fake();
    const lines: string[] = [];
    const result = await reconcileOttoPrices(planOttoPrices({}), stripe.stripe, { apply: false, log: (line) => lines.push(line) });
    expect(stripe.calls.every((call) => call.method === "GET")).toBe(true);
    expect(result.envLines).toEqual([]);
    expect(lines.filter((line) => line.startsWith("Would create"))).toHaveLength(6 + 12 + 1);
  });

  it("apply: creates what is missing, finds the plan products the old script made, prints the env lines; a rerun creates nothing and nothing is ever archived", async () => {
    const stripe = fake({ products: [{ id: "prod_solo", metadata: { front_office_product: "solo" } }], coupon: true, prices: [{ id: "price_solo_4999", unit_amount: 4_999, currency: "usd", recurring: { interval: "month" }, lookup_key: "front_office_solo_4999_monthly", active: true }] });
    const first = await reconcileOttoPrices(planOttoPrices({}), stripe.stripe, { apply: true, current: { STRIPE_PRICE_ID_SOLO: "price_solo_4999" }, log: quiet });
    const posts = stripe.calls.filter((call) => call.method === "POST");
    expect(posts.filter((call) => call.path === "products")).toHaveLength(5);
    expect(posts.filter((call) => call.path === "prices")).toHaveLength(12);
    expect(posts.filter((call) => call.path === "coupons")).toHaveLength(0);
    expect(posts.some((call) => call.body?.get("active") === "false" || call.method === "DELETE" as never)).toBe(false);
    // The Solo plan price goes on the existing Solo product.
    expect(posts.find((call) => call.body?.get("lookup_key") === "otto_plan_solo_4900")!.body!.get("product")).toBe("prod_solo");
    expect(first.envLines).toContain(`STRIPE_PRICE_ID_SOLO=${first.priceIds.STRIPE_PRICE_ID_SOLO}`);
    expect(first.envLines).toContain(`STRIPE_PRICE_ID_THREAD_FLEET=${first.priceIds.STRIPE_PRICE_ID_THREAD_FLEET}`);
    expect(first.envLines).toContain("STRIPE_FIRST_MONTH_COUPON_ID=front_office_first_month_50");
    // The replaced $49.99 Solo price is printed as its legacy setting, so a subscription on it keeps its plan.
    expect(first.envLines).toContain("STRIPE_PRICE_ID_SOLO_LEGACY_4999=price_solo_4999");
    const before = stripe.calls.length;
    const second = await reconcileOttoPrices(planOttoPrices({}), stripe.stripe, { apply: true, log: quiet });
    expect(stripe.calls.slice(before).filter((call) => call.method === "POST")).toEqual([]);
    expect(second.priceIds).toEqual(first.priceIds);
  });

  it("stops on a price whose lookup key carries another amount, instead of changing it", async () => {
    const stripe = fake({ prices: [{ id: "price_wrong", unit_amount: 5_000, currency: "usd", recurring: { interval: "month" }, lookup_key: "otto_plan_solo_4900", active: true }] });
    await expect(reconcileOttoPrices(planOttoPrices({}), stripe.stripe, { apply: true, log: quiet })).rejects.toThrow(/not 4900 usd monthly/);
  });
});
