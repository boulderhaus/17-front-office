import { describe, expect, it } from "vitest";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { billedPlan, DEFAULT_PLANS, knownPlans, planCatalog, planForPriceIds } from "../src/domain/plans.js";
import { FREE_EXTRAS_LINE, renderMarketing } from "../src/admin/marketing.js";
import { renderOwnerSignup, renderTerms } from "../src/admin/render.js";
import { ADDON_METADATA_KEY, envNames, ottoPriceBody, planOttoPrices, reconcileOttoPrices } from "../scripts/create-stripe-prices.js";
import type { StripeCall } from "../scripts/create-stripe-plans.js";
import { createServer } from "node:http";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { createRequestHandler, PRICES_PAUSED } from "../src/http/app.js";
import { changedPrices, chargedPrices, createPriceGate, expectedPrices, isAddOnRemoval, planForChange, priceProblem, type StripePriceFacts } from "../src/application/price-gate.js";
import { StripeBillingClient } from "../src/adapters/stripe.js";
import { readFileSync } from "node:fs";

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
    // The extra-calls sentence stays word for word (walk 12 pins it next to every switch); never shuts off sits under the plans.
    expect(words).toContain("Past your plan’s calls, each extra call is 75¢.");
    expect(words).toContain("No setup fee. Cancel anytime. Otto never shuts off.");
    expect(words).toContain("Free on every plan: backup number, Otto’s voice choice, landmark addresses, prices from your website.");
    expect(page).toContain(FREE_EXTRAS_LINE);
    expect(page).not.toMatch(/49\.99|149\.99|349\.99/);
    // No em dash in the new owner copy.
    expect(`${FREE_EXTRAS_LINE} Otto never shuts off.`).not.toContain("—");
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
      ...setup.prices.map((price) => price.envName), "STRIPE_FIRST_MONTH_COUPON_ID", "STRIPE_FIRST_MONTH_PERCENT_OFF",
      "STRIPE_PRICE_ID_SOLO_LEGACY_4999", "STRIPE_PRICE_ID_TEAM_LEGACY_14999", "STRIPE_PRICE_ID_FLEET_LEGACY_34999", "STRIPE_PRICE_ID_TEAM_LEGACY",
    ]);
  });

  /** A fake Stripe: products, prices by lookup key, the coupon. Records every call. */
  const MONTHLY = { interval: "month", interval_count: 1 };
  const HALF_OFF = { percent_off: 50, amount_off: null, duration: "once", valid: true, applies_to: null };
  const fake = (seed: { products?: Array<Record<string, unknown>>; prices?: Array<Record<string, unknown>>; coupon?: boolean | Record<string, unknown> } = {}) => {
    const products = [...(seed.products ?? [])];
    const prices = [...(seed.prices ?? [])];
    let coupon: Record<string, unknown> | null = seed.coupon === true ? HALF_OFF : seed.coupon ? seed.coupon : null;
    const calls: Array<{ method: string; path: string; body?: URLSearchParams }> = [];
    const stripe: StripeCall = async (method, path, body) => {
      calls.push({ method, path, ...(body ? { body } : {}) });
      if (method === "GET" && path.startsWith("products?")) return { status: 200, json: { data: products, has_more: false } };
      if (method === "GET" && path.startsWith("prices?lookup_keys")) {
        const key = decodeURIComponent(/lookup_keys\[\]=([^&]+)/.exec(path)![1]!);
        return { status: 200, json: { data: prices.filter((price) => price.lookup_key === key) } };
      }
      if (method === "GET" && path.startsWith("prices/")) return { status: 200, json: prices.find((price) => price.id === decodeURIComponent(path.slice(7))) ?? {} };
      if (method === "GET" && path.startsWith("coupons/")) return coupon ? { status: 200, json: { id: decodeURIComponent(path.slice(8).split("?")[0]!), ...coupon } } : { status: 404, json: {} };
      if (method === "POST" && path === "products") { const id = `prod_${products.length}`; products.push({ id, metadata: Object.fromEntries([...body!].filter(([key]) => key.startsWith("metadata[")).map(([key, value]) => [key.slice(9, -1), value])) }); return { status: 200, json: { id } }; }
      if (method === "POST" && path === "prices") {
        const id = `price_${prices.length}`;
        prices.push({ id, product: body!.get("product"), unit_amount: Number(body!.get("unit_amount")), currency: "usd", recurring: MONTHLY, lookup_key: body!.get("lookup_key"), active: true });
        return { status: 200, json: { id } };
      }
      if (method === "POST" && path === "coupons") { coupon = HALF_OFF; return { status: 200, json: { id: body!.get("id") } }; }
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
    const stripe = fake({ products: [{ id: "prod_solo", metadata: { front_office_product: "solo" } }], coupon: true, prices: [{ id: "price_solo_4999", unit_amount: 4_999, currency: "usd", recurring: MONTHLY, lookup_key: "front_office_solo_4999_monthly", active: true }] });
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
    const stripe = fake({ prices: [{ id: "price_wrong", unit_amount: 5_000, currency: "usd", recurring: MONTHLY, lookup_key: "otto_plan_solo_4900", active: true }] });
    await expect(reconcileOttoPrices(planOttoPrices({}), stripe.stripe, { apply: true, log: quiet })).rejects.toThrow(/not 4900 usd monthly/);
  });

  it("review #173: a price billed every 12 months under the lookup key stops the run (interval_count must be 1)", async () => {
    const stripe = fake({ prices: [{ id: "price_yearly", unit_amount: 4_900, currency: "usd", recurring: { interval: "month", interval_count: 12 }, lookup_key: "otto_plan_solo_4900", active: true }] });
    await expect(reconcileOttoPrices(planOttoPrices({}), stripe.stripe, { apply: true, log: quiet })).rejects.toThrow(/not 4900 usd monthly/);
  });

  it("review #173: an existing coupon is used only if it is 50% off, once, valid and on every product", async () => {
    for (const [coupon, problem] of [
      [{ ...HALF_OFF, percent_off: 10, duration: "forever" }, /percent_off is 10; duration is forever/],
      [{ ...HALF_OFF, valid: false }, /no longer valid/],
      [{ ...HALF_OFF, applies_to: { products: ["prod_solo"] } }, /limited to prod_solo/],
      [{ ...HALF_OFF, percent_off: null, amount_off: 2_500 }, /amount_off is 2500/],
    ] as const) {
      const stripe = fake({ coupon });
      await expect(reconcileOttoPrices(planOttoPrices({}), stripe.stripe, { apply: true, log: quiet })).rejects.toThrow(problem);
      expect(stripe.calls.some((call) => call.method === "POST" && call.path === "coupons")).toBe(false);
    }
    // It is asked for with its product limits expanded, so a limit can't hide.
    const ok = fake({ coupon: true });
    await reconcileOttoPrices(planOttoPrices({}), ok.stripe, { apply: false, log: quiet });
    expect(ok.calls.find((call) => call.path.startsWith("coupons/"))!.path).toBe("coupons/front_office_first_month_50?expand[]=applies_to");
  });

  it("review #173: every plan price it replaces is printed as a legacy setting, Solo read through its STRIPE_PRICE_ID fallback", async () => {
    const old = (id: string, cents: number) => ({ id, unit_amount: cents, currency: "usd", recurring: MONTHLY, lookup_key: null, active: true });
    const stripe = fake({ coupon: true, prices: [old("price_solo_fallback", 4_999), old("price_team_179", 17_999), old("price_fleet_349", 34_999)] });
    // Solo only through STRIPE_PRICE_ID (no STRIPE_PRICE_ID_SOLO), Team still on the $179.99 price.
    const result = await reconcileOttoPrices(planOttoPrices({}), stripe.stripe, { apply: true, current: { STRIPE_PRICE_ID: "price_solo_fallback", STRIPE_PRICE_ID_TEAM: "price_team_179", STRIPE_PRICE_ID_FLEET: "price_fleet_349" }, log: quiet });
    expect(result.envLines).toEqual(expect.arrayContaining(["STRIPE_PRICE_ID_SOLO_LEGACY_4999=price_solo_fallback", "STRIPE_PRICE_ID_TEAM_LEGACY=price_team_179", "STRIPE_PRICE_ID_FLEET_LEGACY_34999=price_fleet_349"]));
    // STRIPE_PRICE_ID is never overwritten: left as it is, it stays recognized as the old Solo price.
    expect(result.envLines.some((line) => line.startsWith("STRIPE_PRICE_ID="))).toBe(false);
    // And the app reads those lines back as each plan, at what Stripe charges, the fallback id included.
    const plans = knownPlans(demoEnvironment({ ...STRIPE, STRIPE_PRICE_ID: "price_solo_fallback", ...Object.fromEntries(result.envLines.map((line) => line.split("=") as [string, string])) }));
    expect(planForPriceIds(plans, ["price_solo_fallback"])).toMatchObject({ id: "solo", priceCents: 4_999 });
    expect(planForPriceIds(plans, ["price_team_179"])).toMatchObject({ id: "team", priceCents: 17_999 });
  });

  it("review #173: a replaced price no legacy setting can hold stops the run, with nothing to set", async () => {
    const stripe = fake({ coupon: true, prices: [{ id: "price_solo_odd", unit_amount: 3_900, currency: "usd", recurring: MONTHLY, lookup_key: null, active: true }] });
    const lines: string[] = [];
    await expect(reconcileOttoPrices(planOttoPrices({}), stripe.stripe, { apply: true, current: { STRIPE_PRICE_ID_SOLO: "price_solo_odd" }, log: (line) => lines.push(line) })).rejects.toThrow(/would replace price_solo_odd \(3900 cents a month\)/);
    expect(lines.some((line) => line.includes("Set these env vars"))).toBe(false);
  });
});

describe("review #173: legacy amounts and plans", () => {
  it("an explicit legacy amount wins when STRIPE_PRICE_ID is the same $49.99 price", () => {
    const plans = knownPlans(demoEnvironment({ ...STRIPE, STRIPE_PRICE_ID: "price_solo_4999", STRIPE_PRICE_ID_SOLO_LEGACY_4999: "price_solo_4999" }));
    expect(planForPriceIds(plans, ["price_solo_4999"])).toMatchObject({ id: "solo", priceCents: 4_999 });
    expect(billedPlan(plans, { planId: "solo", flatMonthlyPriceCents: 4_999 }).priceCents).toBe(4_999);
  });

  it("a Team or Fleet subscription keeps its plan before that plan's new price is set; it just isn't for sale", () => {
    const env = demoEnvironment({ STRIPE_SECRET_KEY: STRIPE.STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET: STRIPE.STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID_SOLO: "price_solo_new", STRIPE_PRICE_ID_TEAM_LEGACY_14999: "price_team_old", STRIPE_PRICE_ID_FLEET_LEGACY_34999: "price_fleet_old" });
    const known = knownPlans(env);
    expect(known.map((plan) => plan.id)).toEqual(["solo", "team", "fleet"]);
    expect(planCatalog(env).map((plan) => plan.id)).toEqual(["solo"]);
    expect(planForPriceIds(known, ["price_team_old"])).toMatchObject({ id: "team", priceCents: 14_999 });
    expect(billedPlan(known, { planId: "fleet", flatMonthlyPriceCents: 34_999 })).toMatchObject({ id: "fleet", priceCents: 34_999 });
  });
});

describe("review #173: checkout only when Stripe charges what the pages show (fail closed)", () => {
  const solo = { priceId: "price_solo_new", cents: 4_900, label: "Solo" };
  const monthly = (unitAmount: number, intervalCount = 1): StripePriceFacts => ({ unitAmount, currency: "usd", interval: "month", intervalCount, active: true });

  it("names every way a price can differ from the page", () => {
    expect(priceProblem(solo, monthly(4_900))).toBeNull();
    expect(priceProblem(solo, monthly(4_999))).toMatch(/Stripe charges 4999, the pages show 4900/);
    expect(priceProblem(solo, monthly(4_900, 12))).toMatch(/not monthly/);
    expect(priceProblem(solo, { ...monthly(4_900), currency: "eur" })).toMatch(/not usd/);
    expect(priceProblem(solo, { ...monthly(4_900), active: false })).toMatch(/archived/);
    expect(priceProblem(solo, null)).toMatch(/did not return/);
    expect(expectedPrices(planCatalog(demoEnvironment(STRIPE))).map((price) => [price.priceId, price.cents])).toEqual([["price_solo_new", 4_900], ["price_team_new", 14_900], ["price_fleet_new", 29_900]]);
  });

  it("refuses while a price differs or Stripe can't be read, logs why, and checks again later", async () => {
    let clock = 0;
    const logs: Array<Record<string, unknown>> = [];
    let answer: StripePriceFacts | Error = monthly(4_999);
    const gate = createPriceGate({ read: async () => { if (answer instanceof Error) throw answer; return answer; }, log: (entry) => logs.push(entry), now: () => clock, okForMs: 1_000, retryAfterMs: 100 });
    expect(await gate.problems([solo])).toHaveLength(1);
    expect(logs.at(-1)).toMatchObject({ level: "error", event: "stripe_price_mismatch" });
    answer = new Error("network down");
    clock = 200;
    expect(await gate.problems([solo])).toEqual([expect.stringMatching(/did not return/)]);
    answer = monthly(4_900);
    clock = 400;
    expect(await gate.problems([solo])).toEqual([]);
    expect(logs.at(-1)).toMatchObject({ event: "stripe_price_verified" });
  });

  it("round 2: checks only the prices the operation charges, so an archived add-on price never blocks a plain Solo checkout", async () => {
    const env = demoEnvironment({ ...STRIPE, STRIPE_PRICE_ID_UNLIMITED_SOLO: "price_unl_solo_archived" });
    const soloPlan = planCatalog(env).find((plan) => plan.id === "solo")!;
    expect(chargedPrices(soloPlan, false).map((price) => price.priceId)).toEqual(["price_solo_new"]);
    expect(chargedPrices(soloPlan, true).map((price) => price.priceId)).toEqual(["price_solo_new", "price_unl_solo_archived"]);
    const reads: string[] = [];
    const gate = createPriceGate({ read: async (priceId) => { reads.push(priceId); return priceId === "price_unl_solo_archived" ? { ...monthly(5_000), active: false } : monthly(4_900); }, log: () => undefined });
    expect(await gate.problems(chargedPrices(soloPlan, false))).toEqual([]);
    expect(reads).toEqual(["price_solo_new"]);
    expect(await gate.problems(chargedPrices(soloPlan, true))).toEqual([expect.stringMatching(/archived/)]);
  });

  it("round 2: a Stripe read whose body stalls is aborted at the deadline, so the gate never hangs", async () => {
    const stalled = (async () => new Response(new ReadableStream({ start() { /* never sends, never closes */ } }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    const client = new StripeBillingClient("sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", { base: "price_solo_new" }, stalled, 50);
    const started = Date.now();
    await expect(client.priceFacts("price_solo_new")).rejects.toThrow(/timed out after 50 ms/);
    expect(Date.now() - started).toBeLessThan(2_000);
    const gate = createPriceGate({ read: (priceId) => client.priceFacts(priceId), log: () => undefined });
    expect(await gate.problems([solo])).toEqual([expect.stringMatching(/did not return/)]);
  });

  it("round 2: taking a dropped add-on off deletes only the add-on item, never the plan item or its older price", async () => {
    const requests: Array<{ method: string; url: string; body: URLSearchParams }> = [];
    const fetcher = (async (input: string | URL, init?: RequestInit) => {
      requests.push({ method: init?.method ?? "GET", url: String(input), body: new URLSearchParams(typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : "") });
      if ((init?.method ?? "GET") === "GET") return Response.json({ id: "sub_1", items: { data: [{ id: "si_plan", price: { id: "price_solo_4999_legacy" } }, { id: "si_addon", price: { id: "price_unl_solo" }, created: 1 }] } });
      return Response.json({ id: "sub_1", items: { data: [{ id: "si_plan", price: { id: "price_solo_4999_legacy" } }] } });
    }) as typeof fetch;
    const client = new StripeBillingClient("sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", { base: "price_solo_new", legacy: ["price_solo_4999_legacy"], unlimited: { solo: "price_unl_solo" } }, fetcher);
    expect(await client.removeAddOn("sub_1")).toEqual({ addOnItems: [] });
    const post = requests.find((request) => request.method === "POST")!.body;
    expect([...post.keys()].filter((key) => key.startsWith("items["))).toEqual(["items[0][id]", "items[0][deleted]"]);
    expect([post.get("items[0][id]"), post.get("items[0][deleted]")]).toEqual(["si_addon", "true"]);
    expect(post.toString()).not.toContain("price_solo_new");
    expect(post.has("metadata[plan]")).toBe(false);
    // The webhook's clean-up uses it (not a plan change, which would move the plan item onto today's price, ungated).
    const app = readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8");
    const cleanup = app.slice(app.indexOf("async function syncPlan("), app.indexOf("addon_dropped_refund_due"));
    expect(cleanup).toContain("stripeClient.removeAddOn(live.id)");
    expect(cleanup).not.toContain("stripeClient.changePlan(");
  });

  /** A shop over HTTP against a fake Stripe whose Solo price charges soloCents (checkout, its expiry and the portal answered). */
  const shopAgainst = async (soloCents: number) => {
    const logs: Array<Record<string, unknown>> = [];
    const stripeCalls: string[] = [];
    let sessions = 0;
    // Stripe's idempotency, as it behaves: a key reused with other parameters is refused; with the same ones, replayed.
    const keys = new Map<string, { body: string; response: Record<string, unknown> }>();
    const checkoutPosts: Array<{ key: string; body: URLSearchParams }> = [];
    const control = { failNext: false, rejectExpiresOnce: false };
    const clock = { at: new Date("2026-12-02T15:00:00.000Z") };
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      stripeCalls.push(`${method} ${url}`);
      if (url.includes("/v1/prices/")) return Response.json({ id: url.split("/").at(-1), unit_amount: url.includes("price_team_new") ? 14_900 : soloCents, currency: "usd", recurring: { interval: "month", interval_count: 1 }, active: true });
      if (method === "POST" && url.endsWith("/v1/checkout/sessions")) {
        const key = (init?.headers as Record<string, string>)["idempotency-key"]!;
        const body = String(init?.body);
        checkoutPosts.push({ key, body: new URLSearchParams(body) });
        const seen = keys.get(key);
        if (seen && seen.body !== body) return Response.json({ error: { message: "Keys for idempotent requests can only be used with the same parameters they were first used with." } }, { status: 400 });
        if (seen) return Response.json(seen.response);
        if (control.failNext) { control.failNext = false; return Response.json({ error: { message: "synthetic timeout" } }, { status: 500 }); }
        // Stripe's rule: a session must expire at least 30 minutes from now.
        const expiresAt = Number(new URLSearchParams(body).get("expires_at"));
        if (control.rejectExpiresOnce || expiresAt * 1_000 < clock.at.getTime() + 30 * 60_000) {
          control.rejectExpiresOnce = false;
          return Response.json({ error: { message: "The `expires_at` timestamp must be at least 30 minutes from session creation." } }, { status: 400 });
        }
        sessions += 1;
        const response = { id: `cs_${sessions}`, url: `https://checkout.stripe.com/c/pay/cs_${sessions}` };
        keys.set(key, { body, response });
        return Response.json(response);
      }
      if (method === "POST" && /\/v1\/checkout\/sessions\/[^/]+\/expire$/.test(url)) return Response.json({ status: "expired" });
      if (url.includes("/v1/billing_portal/configurations")) return method === "GET" ? Response.json({ data: [] }) : Response.json({ id: "bpc_1" });
      if (method === "POST" && url.endsWith("/v1/billing_portal/sessions")) return Response.json({ url: "https://billing.stripe.com/p/session/synthetic" });
      return Response.json({ error: { message: "not in this fake" } }, { status: 500 });
    }) as typeof fetch;
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "http://127.0.0.1:8787", STRIPE_SECRET_KEY: STRIPE.STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET: STRIPE.STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID: "price_solo_old", STRIPE_PRICE_ID_TEAM: "price_team_new" });
    const server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => clock.at }, integrations: {}, logger: (entry) => logs.push(entry), fetcher }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const email = `owner-${soloCents}-${Math.random().toString(36).slice(2, 8)}@synthetic.example`;
    const signup = await fetch(`${base}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Synthetic Plumbing", email, password: "long-password-for-tests", phone: "(941) 555-0142", trade: "plumbing" }) });
    const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const tenantId = (await store.getOwnerAccountByEmail(email))!.tenantId;
    const settings = await (await fetch(`${base}/app/settings`, { headers: { cookie } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(settings)?.[1] ?? "";
    const tap = async (plan?: string) => (await fetch(`${base}/app/billing/checkout`, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...(plan ? { plan } : {}) }) }));
    return { logs, stripeCalls, checkoutPosts, control, clock, signupLocation: signup.headers.get("location") ?? "", store, tenantId, tap, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  };

  it("over HTTP: an old Solo price left in env ($49.99 under a $49 page) refuses the card step with a clear log line; nothing reaches Checkout", async () => {
    const shop = await shopAgainst(4_999);
    try {
      expect(shop.logs.some((entry) => entry.event === "stripe_price_mismatch" && JSON.stringify(entry.problems).includes("Stripe charges 4999, the pages show 4900"))).toBe(true);
      expect(shop.logs.some((entry) => entry.event === "signup_checkout_failed" && JSON.stringify(entry).includes("Checkout is paused"))).toBe(true);
      expect(shop.stripeCalls.some((call) => call.includes("/v1/checkout/sessions"))).toBe(false);
      expect(shop.signupLocation).toBe("/app/start");
      expect(PRICES_PAUSED).not.toContain("—");
    } finally { await shop.close(); }
  });

  it("over HTTP: with Stripe charging what the page shows, the card step goes on to Checkout", async () => {
    const shop = await shopAgainst(4_900);
    try {
      expect(shop.logs.some((entry) => entry.event === "stripe_price_verified")).toBe(true);
      expect(shop.signupLocation).toBe("https://checkout.stripe.com/c/pay/cs_1");
    } finally { await shop.close(); }
  });

  it("round 2: a session opened before a price change is expired, never handed back; the new one is keyed by its prices", async () => {
    const shop = await shopAgainst(4_900);
    try {
      // As if cs_1 were made before the deploy: its record has no prices (or other ones).
      const open = JSON.parse((await shop.store.getIntegrationSecret(shop.tenantId, "stripe", "open_checkout"))!) as Record<string, unknown>;
      expect(open.charges).toBe("price_solo_old|||0");
      await shop.store.saveIntegrationSecret(shop.tenantId, "stripe", "open_checkout", JSON.stringify({ ...open, charges: undefined }));
      expect((await shop.tap()).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_2");
      expect(shop.stripeCalls).toContain("POST https://api.stripe.com/v1/checkout/sessions/cs_1/expire");
      // The same prices again: the open session is reused.
      expect((await shop.tap()).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_2");
      expect(shop.stripeCalls.filter((call) => call === "POST https://api.stripe.com/v1/checkout/sessions")).toHaveLength(2);
      // Each of the two sessions came from its own attempt key.
      expect(new Set(shop.checkoutPosts.map((post) => post.key)).size).toBe(2);
    } finally { await shop.close(); }
  });

  it("round 2: a shop with an unpaid bill still reaches the billing portal while prices are paused", async () => {
    const shop = await shopAgainst(4_999);
    try {
      const stamp = "2026-12-01T00:00:00.000Z";
      await shop.store.saveSubscription({ tenantId: shop.tenantId, providerCustomerId: "cus_1", providerSubscriptionId: "sub_1", status: "unpaid", currentPeriodEnd: null, providerEventCreatedAt: stamp, createdAt: stamp, updatedAt: stamp } as never);
      expect((await shop.tap()).headers.get("location")).toBe("https://billing.stripe.com/p/session/synthetic");
    } finally { await shop.close(); }
  });

  it("round 4: Solo, then Team, then Solo again in one half hour opens a fresh session each time, each with its own key", async () => {
    const shop = await shopAgainst(4_900);
    try {
      expect(shop.signupLocation).toBe("https://checkout.stripe.com/c/pay/cs_1");
      shop.clock.at = new Date("2026-12-02T15:05:00.000Z");
      expect((await shop.tap("team")).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_2");
      shop.clock.at = new Date("2026-12-02T15:10:00.000Z");
      const back = await shop.tap("solo");
      expect(back.status).toBe(303);
      expect(back.headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_3");
      expect(shop.checkoutPosts.map((post) => post.body.get("line_items[0][price]"))).toEqual(["price_solo_old", "price_team_new", "price_solo_old"]);
      expect(new Set(shop.checkoutPosts.map((post) => post.key)).size).toBe(3);
      expect(shop.stripeCalls).toEqual(expect.arrayContaining(["POST https://api.stripe.com/v1/checkout/sessions/cs_1/expire", "POST https://api.stripe.com/v1/checkout/sessions/cs_2/expire"]));
    } finally { await shop.close(); }
  });

  it("round 4: a retry after a failed attempt resends exactly the same request under the same key; any change rotates it", async () => {
    const shop = await shopAgainst(4_900);
    try {
      shop.control.failNext = true;
      shop.clock.at = new Date("2026-12-02T15:02:00.000Z");
      expect((await shop.tap("team")).status).toBeGreaterThanOrEqual(500);
      shop.clock.at = new Date("2026-12-02T15:03:00.000Z");
      expect((await shop.tap("team")).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_2");
      const [, failed, retried] = shop.checkoutPosts;
      expect(retried!.key).toBe(failed!.key);
      expect(retried!.body.toString()).toBe(failed!.body.toString());
      // Past that attempt's expiry the same choice is a new attempt, with a new key and a new expires_at.
      await shop.store.saveIntegrationSecret(shop.tenantId, "stripe", "open_checkout", "");
      shop.clock.at = new Date("2026-12-02T15:40:00.000Z");
      expect((await shop.tap("team")).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_3");
      const last = shop.checkoutPosts.at(-1)!;
      expect(last.key).not.toBe(failed!.key);
      expect(last.body.get("expires_at")).not.toBe(failed!.body.get("expires_at"));
    } finally { await shop.close(); }
  });

  it("round 5: an attempt expires 35 minutes out; a retry two minutes later is a fresh attempt, and a refused expires_at rotates once", async () => {
    const shop = await shopAgainst(4_900);
    try {
      const signupPost = shop.checkoutPosts[0]!;
      expect(Number(signupPost.body.get("expires_at"))).toBe(Date.parse("2026-12-02T15:00:00.000Z") / 1_000 + 35 * 60);
      // A request that never got an answer, then the owner taps again two minutes later.
      shop.control.failNext = true;
      shop.clock.at = new Date("2026-12-02T15:02:00.000Z");
      expect((await shop.tap("team")).status).toBeGreaterThanOrEqual(500);
      shop.clock.at = new Date("2026-12-02T15:04:00.000Z");
      expect((await shop.tap("team")).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_2");
      const [, failed, later] = shop.checkoutPosts;
      expect(later!.key).not.toBe(failed!.key);
      expect(Number(later!.body.get("expires_at"))).toBe(Date.parse("2026-12-02T15:04:00.000Z") / 1_000 + 35 * 60);
      // Stripe refuses an expires_at: one fresh attempt, and the owner still lands on Checkout.
      shop.control.rejectExpiresOnce = true;
      shop.clock.at = new Date("2026-12-02T15:06:00.000Z");
      expect((await shop.tap("solo")).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_3");
      const [refused, rotated] = shop.checkoutPosts.slice(-2);
      expect(rotated!.key).not.toBe(refused!.key);
    } finally { await shop.close(); }
  });

  it("round 3: an earlier session with under a minute left is expired before a new one opens; a matching one that close to the end is not reused", async () => {
    const shop = await shopAgainst(4_900);
    try {
      const now = Date.parse("2026-12-02T15:00:00.000Z");
      const open = JSON.parse((await shop.store.getIntegrationSecret(shop.tenantId, "stripe", "open_checkout"))!) as Record<string, unknown>;
      // Old prices, 30 seconds left: still payable, so it is expired first.
      await shop.store.saveIntegrationSecret(shop.tenantId, "stripe", "open_checkout", JSON.stringify({ ...open, charges: "price_solo_4999|||0", expiresAt: new Date(now + 30_000).toISOString() }));
      expect((await shop.tap()).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_2");
      expect(shop.stripeCalls).toContain("POST https://api.stripe.com/v1/checkout/sessions/cs_1/expire");
      // Same prices but 30 seconds left: not reused (it could lapse mid-payment), and expired before the next one.
      const second = JSON.parse((await shop.store.getIntegrationSecret(shop.tenantId, "stripe", "open_checkout"))!) as Record<string, unknown>;
      await shop.store.saveIntegrationSecret(shop.tenantId, "stripe", "open_checkout", JSON.stringify({ ...second, expiresAt: new Date(now + 30_000).toISOString() }));
      expect((await shop.tap()).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_3");
      expect(shop.stripeCalls).toContain("POST https://api.stripe.com/v1/checkout/sessions/cs_2/expire");
      // Each new session came only after the earlier one was expired.
      const order = shop.stripeCalls.filter((call) => call.startsWith("POST") && call.includes("/v1/checkout/sessions"));
      expect(order).toEqual([
        "POST https://api.stripe.com/v1/checkout/sessions",
        "POST https://api.stripe.com/v1/checkout/sessions/cs_1/expire",
        "POST https://api.stripe.com/v1/checkout/sessions",
        "POST https://api.stripe.com/v1/checkout/sessions/cs_2/expire",
        "POST https://api.stripe.com/v1/checkout/sessions",
      ]);
    } finally { await shop.close(); }
  });
});

describe("review #173 round 3: legacy amounts from Stripe, and changes gate only what they add", () => {
  const env = demoEnvironment({ ...STRIPE, STRIPE_PRICE_ID: "price_solo_pr16" });

  it("a subscription on a legacy price with no configured amount is saved at what Stripe charges for it", async () => {
    const plans = knownPlans(env);
    expect(plans.find((plan) => plan.id === "solo")!.legacyPriceIds).toEqual(["price_solo_pr16"]);
    expect(planForPriceIds(plans, ["price_solo_pr16"], { price_solo_pr16: 4_999 })).toMatchObject({ id: "solo", priceCents: 4_999 });
    // Stripe's amount wins over a configured one; without either, today's price (as before).
    expect(planForPriceIds(knownPlans(demoEnvironment({ ...STRIPE, STRIPE_PRICE_ID_TEAM_LEGACY: "price_team_older" })), ["price_team_older"], { price_team_older: 18_999 })).toMatchObject({ id: "team", priceCents: 18_999 });
    expect(planForPriceIds(plans, ["price_solo_pr16"])).toMatchObject({ priceCents: 4_900 });
    // The subscription read carries each item's amount.
    const fetcher = (async () => Response.json({ id: "sub_1", status: "active", customer: "cus_1", items: { data: [{ id: "si_1", price: { id: "price_solo_pr16", unit_amount: 4_999 } }] } })) as unknown as typeof fetch;
    const live = await new StripeBillingClient("sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", { base: "price_solo_new", legacy: ["price_solo_pr16"] }, fetcher).retrieveSubscription("sub_1");
    expect(live.priceAmounts).toEqual({ price_solo_pr16: 4_999 });
    expect(planForPriceIds(plans, live.priceIds, live.priceAmounts)).toMatchObject({ priceCents: 4_999 });
    const app = readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8");
    expect(app).toContain("const plan = planForPriceIds(known, priceIds, live.priceAmounts);");
    // And what the paying shop is shown follows that saved amount; a shop not paying yet sees today's price.
    expect(billedPlan(plans, { planId: "solo", flatMonthlyPriceCents: 4_999 }, { live: true }).priceCents).toBe(4_999);
    expect(billedPlan(plans, { planId: "solo", flatMonthlyPriceCents: 4_999 }).priceCents).toBe(4_900);
  });

  it("a plan change gates only the prices it adds or replaces; taking the add-on off gates nothing", () => {
    const withAddOn = demoEnvironment({ ...STRIPE, STRIPE_PRICE_ID_UNLIMITED_SOLO: "price_unl_solo", STRIPE_PRICE_ID_UNLIMITED_TEAM: "price_unl_team" });
    const catalog = planCatalog(withAddOn);
    const solo = catalog.find((plan) => plan.id === "solo")!;
    const team = catalog.find((plan) => plan.id === "team")!;
    const ids = (prices: Array<{ priceId: string }>) => prices.map((price) => price.priceId);
    // Solo with the add-on, turning it off: nothing is added, so an archived Solo price can't block it.
    expect(changedPrices({ planId: "solo", flatMonthlyPriceCents: 4_900, unlimitedCalls: true }, solo, false)).toEqual([]);
    // A move to Team: Team's price; with the add-on kept, Team's add-on too.
    expect(ids(changedPrices({ planId: "solo", flatMonthlyPriceCents: 4_900, unlimitedCalls: false }, team, false))).toEqual(["price_team_new"]);
    expect(ids(changedPrices({ planId: "solo", flatMonthlyPriceCents: 4_900, unlimitedCalls: true }, team, true))).toEqual(["price_team_new", "price_unl_team"]);
    // Round 4: a $49.99 Solo shop taking the add-on off keeps its plan item and price, so nothing is checked either.
    expect(ids(changedPrices({ planId: "solo", flatMonthlyPriceCents: 4_999, unlimitedCalls: true }, solo, false))).toEqual([]);
    expect(isAddOnRemoval({ planId: "solo", flatMonthlyPriceCents: 4_999, unlimitedCalls: true }, solo, false)).toBe(true);
    expect(isAddOnRemoval({ planId: "solo", flatMonthlyPriceCents: 4_999, unlimitedCalls: true }, team, false)).toBe(false);
    const app = readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8");
    expect(app).toContain("await requireMatchingPrices(changedPrices(config, plan, unlimited));");
    expect(app).toContain("if (priceGate && prices.length > 0 &&");
  });
});

describe("review #173 round 5: taking the add-on off touches only the add-on item, on any plan", () => {
  it("only the add-on item is deleted: the legacy plan item and the recordings item keep their prices, with no current Team price needed", async () => {
    const requests: Array<{ method: string; url: string; body: URLSearchParams }> = [];
    const fetcher = (async (input: string | URL, init?: RequestInit) => {
      requests.push({ method: init?.method ?? "GET", url: String(input), body: new URLSearchParams(typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : "") });
      if ((init?.method ?? "GET") === "GET") return Response.json({ id: "sub_1", items: { data: [
        { id: "si_plan", price: { id: "price_team_old" } },
        { id: "si_unl", price: { id: "price_unl_team" } },
        { id: "si_rec", price: { id: "price_rec_team_old" }, metadata: { otto_addon: "recordings" } },
      ] } });
      if (String(input).endsWith("/v1/invoices/create_preview")) return Response.json({ lines: { data: [{ amount: -2_000, proration: true }] } });
      return Response.json({ id: "sub_1", items: { data: [{ id: "si_plan", price: { id: "price_team_old" } }, { id: "si_rec", price: { id: "price_rec_team_old" } }] } });
    }) as typeof fetch;
    // No Team price for sale (legacy-only Team), and today's recordings price differs from the one on the subscription.
    const client = new StripeBillingClient("sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", { base: "price_solo_new", legacy: ["price_team_old"], unlimited: { team: "price_unl_team" }, recordings: { team: "price_rec_team_new" } }, fetcher);
    await client.previewChange("sub_1", "team", { unlimited: false, prorationDate: 1_800_000_000, keepPlan: true });
    await client.changePlan("sub_1", "team", { unlimited: false, keepPlan: true });
    const posts = requests.filter((request) => request.method === "POST");
    expect(posts).toHaveLength(2);
    for (const post of posts) {
      const items = [...post.body.entries()].filter(([key]) => key.includes("items]") || key.startsWith("items["));
      expect(items).toEqual(expect.arrayContaining([[expect.stringMatching(/items\]?\[0\]\[id\]$/), "si_unl"], [expect.stringMatching(/items\]?\[0\]\[deleted\]$/), "true"]]));
      expect(post.body.toString()).not.toMatch(/price_rec_team_new|price_team_old|price_solo_new|%5B1%5D/);
    }
    // And the change skips the recordings settlement for it.
    const app = readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8");
    expect(app).toContain("if (live && !isAddOnRemoval(config, plan, unlimited)) await settleRecordings(");
  });

  it("a legacy-only Team or Fleet shop can name its own plan to take the add-on off, and only that", () => {
    const env = demoEnvironment({ STRIPE_SECRET_KEY: STRIPE.STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET: STRIPE.STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID_SOLO: "price_solo_new", STRIPE_PRICE_ID_TEAM_LEGACY_14999: "price_team_old" });
    const forSale = planCatalog(env);
    const known = knownPlans(env);
    expect(forSale.map((plan) => plan.id)).toEqual(["solo"]);
    const team = { planId: "team", flatMonthlyPriceCents: 14_999, unlimitedCalls: true };
    expect(planForChange(forSale, known, team, "team", false)?.id).toBe("team");
    // Keeping the add-on, or another shop's plan: not for sale, refused as before.
    expect(planForChange(forSale, known, team, "team", true)).toBeUndefined();
    expect(planForChange(forSale, known, { ...team, planId: "solo" }, "team", false)).toBeUndefined();
    expect(planForChange(forSale, known, { ...team, unlimitedCalls: false }, "team", false)).toBeUndefined();
    // A plan for sale is always found.
    expect(planForChange(forSale, known, team, "solo", false)?.id).toBe("solo");
    const app = readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8");
    expect(app.match(/planForChange\(plans, known, /g)).toHaveLength(2);
  });
});
