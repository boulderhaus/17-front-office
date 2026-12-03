/**
 * The final pricing (Brock, 2026-12-02) in Stripe: the three plans at their new monthly prices, the three paid add-ons
 * at their per-plan prices, and the first-month half-off coupon. Finds what is already there and creates only what is
 * missing; it never archives, deletes or changes anything that exists.
 *
 *   Plans:   Solo $49 (60 calls), Team $149 (250), Fleet $299 (500)      lookup_key otto_plan_<plan>_<cents>
 *   Add-ons: Call recordings, Chase, Shared text thread: $20/$40/$60    lookup_key otto_addon_<addon>_<plan>_<cents>
 *            (Solo/Team/Fleet), each price with metadata otto_addon=<addon>
 *   Coupon:  the intro coupon as it works today: front_office_first_month_<percent> (50% off, duration once, no product
 *            restriction, so it covers the whole first invoice)
 *
 * Products: a plan's price goes on its existing "Call Otto <Plan>" product (metadata front_office_product=<plan>, made by
 * scripts/create-stripe-plans.ts), an add-on's on its own product (metadata otto_addon=<addon>); a missing one is created.
 * Prices are found by lookup_key; a found price with another amount, currency, interval or product stops the run.
 * Every create carries an idempotency key, so a rerun after a failure never makes a second copy.
 *
 *   node --import tsx scripts/create-stripe-prices.ts            # dry run (the default): read-only if STRIPE_SECRET_KEY is set
 *   STRIPE_SECRET_KEY=sk_... node --import tsx scripts/create-stripe-prices.ts --apply
 *
 * Plan prices and calls follow PLAN_<ID>_PRICE_CENTS / PLAN_<ID>_CALLS / PLAN_<ID>_LABEL when set, else the defaults in
 * src/domain/plans.ts. It prints the env lines to set; every plan price it replaces goes in a legacy setting for its amount
 * (STRIPE_PRICE_ID_<PLAN>_LEGACY_<cents>, or STRIPE_PRICE_ID_TEAM_LEGACY for $179.99) so a subscription still on it keeps
 * its plan; a replaced price with no such setting stops the run. STRIPE_PRICE_ID is left as it is (still recognized).
 */
import { DEC_2026_LEGACY_PRICES, DEFAULT_PLANS, LEGACY_PRICE_CENTS, planPriceIds, SOLD_PLAN_IDS, type PlanId } from "../src/domain/plans.js";
import { isDirectRun, PRODUCT_METADATA_KEY, type StripeCall } from "./create-stripe-plans.js";

export type SoldPlan = "solo" | "team" | "fleet";
export type AddOnKey = "recordings" | "chase" | "thread";

/** The paid add-ons (Brock, 2026-12-02): each is tiered by plan. The text thread stays hidden in the app for now. */
export const ADDON_PRICES: Record<AddOnKey, { name: string; cents: Record<SoldPlan, number> }> = {
  recordings: { name: "Call recordings", cents: { solo: 2_000, team: 4_000, fleet: 6_000 } },
  chase: { name: "Chase", cents: { solo: 2_000, team: 4_000, fleet: 6_000 } },
  thread: { name: "Shared text thread", cents: { solo: 2_000, team: 4_000, fleet: 6_000 } },
};
/** The metadata key on an add-on's product and on each of its prices. */
export const ADDON_METADATA_KEY = "otto_addon";

export interface PriceProduct { kind: "plan" | "addon"; key: string; name: string; description: string | null }
export interface PlannedOttoPrice {
  kind: "plan" | "addon";
  plan: SoldPlan;
  /** The add-on, for an add-on price. */
  addOn: AddOnKey | null;
  /** The product's key: the plan id, or the add-on. */
  product: string;
  envName: string;
  label: string;
  unitAmount: number;
  /** Included calls, for a plan price. */
  includedCalls: number | null;
  lookupKey: string;
}
export interface OttoPricesSetup { products: PriceProduct[]; prices: PlannedOttoPrice[]; coupon: { id: string; percentOff: number } }

/** What the script will find or make. Pure, so the dry-run plan is tested. */
export function planOttoPrices(env: Record<string, string | undefined>): OttoPricesSetup {
  const number = (value: string | undefined, fallback: number): number => {
    const parsed = value === undefined || value === "" ? fallback : Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`Expected a positive whole number, got ${value}`);
    return parsed;
  };
  const plans = (SOLD_PLAN_IDS as readonly PlanId[]).map((id) => {
    const plan = id as SoldPlan;
    const key = plan.toUpperCase();
    return { plan, key, label: env[`PLAN_${key}_LABEL`]?.trim() || DEFAULT_PLANS[plan].label, cents: number(env[`PLAN_${key}_PRICE_CENTS`], DEFAULT_PLANS[plan].priceCents), calls: number(env[`PLAN_${key}_CALLS`], DEFAULT_PLANS[plan].includedCalls) };
  });
  const addOns = Object.entries(ADDON_PRICES) as Array<[AddOnKey, (typeof ADDON_PRICES)[AddOnKey]]>;
  const products: PriceProduct[] = [
    ...plans.map((plan): PriceProduct => ({ kind: "plan", key: plan.plan, name: `Call Otto ${plan.label}`, description: null })),
    ...addOns.map(([key, addOn]): PriceProduct => ({ kind: "addon", key, name: addOn.name, description: null })),
  ];
  const prices: PlannedOttoPrice[] = [
    ...plans.map((plan): PlannedOttoPrice => ({
      kind: "plan", plan: plan.plan, addOn: null, product: plan.plan, envName: `STRIPE_PRICE_ID_${plan.key}`, label: plan.label,
      unitAmount: plan.cents, includedCalls: plan.calls, lookupKey: `otto_plan_${plan.plan}_${plan.cents}`,
    })),
    ...addOns.flatMap(([key, addOn]) => plans.map((plan): PlannedOttoPrice => ({
      kind: "addon", plan: plan.plan, addOn: key, product: key, envName: `STRIPE_PRICE_ID_${key.toUpperCase()}_${plan.key}`, label: `${addOn.name} (${plan.label})`,
      unitAmount: addOn.cents[plan.plan], includedCalls: null, lookupKey: `otto_addon_${key}_${plan.plan}_${addOn.cents[plan.plan]}`,
    }))),
  ];
  const percentOff = number(env.STRIPE_FIRST_MONTH_PERCENT_OFF, 50);
  if (percentOff > 100) throw new Error("STRIPE_FIRST_MONTH_PERCENT_OFF must be 1-100");
  return { products, prices, coupon: { id: `front_office_first_month_${percentOff}`, percentOff } };
}

/** The price body sent to Stripe for a missing price. */
export function ottoPriceBody(price: PlannedOttoPrice, productId: string): URLSearchParams {
  return new URLSearchParams({
    product: productId,
    currency: "usd",
    unit_amount: String(price.unitAmount),
    "recurring[interval]": "month",
    lookup_key: price.lookupKey,
    nickname: price.kind === "plan" ? `${price.label} · ${price.includedCalls} answered calls` : price.label,
    "metadata[plan]": price.plan,
    ...(price.kind === "plan" ? { "metadata[front_office]": "plan", "metadata[included_calls]": String(price.includedCalls) } : { [`metadata[${ADDON_METADATA_KEY}]`]: price.addOn! }),
  });
}

interface StripeProduct { id: string; name?: string; active?: boolean; metadata?: Record<string, string> }
interface StripePrice { id: string; product?: string; unit_amount?: number; currency?: string; recurring?: { interval?: string; interval_count?: number } | null; active?: boolean }
interface StripeCoupon { id?: string; percent_off?: number | null; amount_off?: number | null; duration?: string; valid?: boolean; applies_to?: { products?: string[] } | null }

async function listAll<T extends { id: string }>(stripe: StripeCall, path: string): Promise<T[]> {
  const items: T[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await stripe("GET", `${path}${path.includes("?") ? "&" : "?"}limit=100${after ? `&starting_after=${encodeURIComponent(after)}` : ""}`);
    const data = (page.json.data as T[] | undefined) ?? [];
    items.push(...data);
    if (!page.json.has_more || data.length === 0) return items;
    after = data[data.length - 1]!.id;
  }
}

export interface OttoPricesResult { productIds: Record<string, string>; priceIds: Record<string, string>; couponId: string | null; envLines: string[] }

/**
 * Finds or (with apply) creates every product, price and the coupon. Never archives, deletes or updates. current: the
 * plan price ids the app's env has now, so a replaced one is printed as its legacy env line.
 */
export async function reconcileOttoPrices(setup: OttoPricesSetup, stripe: StripeCall, options: { apply: boolean; current?: Record<string, string | undefined>; log?: (line: string) => void }): Promise<OttoPricesResult> {
  const log = options.log ?? console.log;
  const { apply } = options;
  const result: OttoPricesResult = { productIds: {}, priceIds: {}, couponId: null, envLines: [] };

  const products = await listAll<StripeProduct>(stripe, "products?active=true");
  for (const planned of setup.products) {
    const metaKey = planned.kind === "plan" ? PRODUCT_METADATA_KEY : ADDON_METADATA_KEY;
    const found = products.filter((item) => item.metadata?.[metaKey] === planned.key);
    if (found.length > 1) throw new Error(`More than one active product has ${metaKey}=${planned.key}: ${found.map((item) => item.id).join(", ")}. Fix it by hand.`);
    if (found[0]) { result.productIds[planned.key] = found[0].id; log(`Found product ${planned.name}: ${found[0].id}`); continue; }
    if (!apply) { log(`Would create product "${planned.name}" (metadata ${metaKey}=${planned.key}).`); continue; }
    const body = new URLSearchParams({ name: planned.name, [`metadata[${metaKey}]`]: planned.key });
    const created = await stripe("POST", "products", body, `otto-product-${metaKey}-${planned.key}`);
    if (!created.json.id) throw new Error(`Stripe did not return an id for product ${planned.name}`);
    result.productIds[planned.key] = created.json.id;
    log(`Created product ${planned.name}: ${created.json.id}`);
  }

  for (const price of setup.prices) {
    const productId = result.productIds[price.product];
    const found = await stripe("GET", `prices?lookup_keys[]=${encodeURIComponent(price.lookupKey)}&limit=1`);
    const existing = (found.json.data as StripePrice[] | undefined)?.[0];
    if (existing) {
      if (existing.unit_amount !== price.unitAmount || existing.currency !== "usd" || existing.recurring?.interval !== "month" || existing.recurring?.interval_count !== 1) throw new Error(`Price ${existing.id} has lookup_key ${price.lookupKey} but is not ${price.unitAmount} usd monthly. Fix it by hand.`);
      if (productId && existing.product !== productId) throw new Error(`Price ${existing.id} (${price.lookupKey}) is on ${existing.product}, not ${productId}. Fix it by hand.`);
      if (existing.active === false) throw new Error(`Price ${existing.id} (${price.lookupKey}) is archived. Reactivate it in Stripe, then rerun.`);
      result.priceIds[price.envName] = existing.id;
      log(`Found ${price.label}: ${existing.id}`);
      continue;
    }
    if (!apply || !productId) { log(`Would create ${price.label} at $${(price.unitAmount / 100).toFixed(2)}/month (${price.lookupKey}).`); continue; }
    const created = await stripe("POST", "prices", ottoPriceBody(price, productId), `otto-price-${price.lookupKey}-${productId}`);
    if (!created.json.id) throw new Error(`Stripe did not return an id for price ${price.lookupKey}`);
    result.priceIds[price.envName] = created.json.id;
    log(`Created ${price.label}: ${created.json.id}`);
  }

  // The intro coupon, by its own id (as scripts/create-stripe-plans.ts makes it). Never changed once it exists, and
  // used only if it really is what the pages promise: percent off, once, valid, on every product.
  const coupon = await stripe("GET", `coupons/${encodeURIComponent(setup.coupon.id)}?expand[]=applies_to`);
  result.couponId = coupon.status === 200 ? coupon.json.id ?? null : null;
  if (result.couponId) {
    const found = coupon.json as StripeCoupon;
    const problems = [
      found.percent_off !== setup.coupon.percentOff ? `percent_off is ${found.percent_off ?? "unset"}` : null,
      found.amount_off ? `amount_off is ${found.amount_off}` : null,
      found.duration !== "once" ? `duration is ${found.duration ?? "unset"}` : null,
      found.valid === false ? "it is no longer valid" : null,
      found.applies_to?.products?.length ? `it is limited to ${found.applies_to.products.join(", ")}` : null,
    ].filter((problem): problem is string => problem !== null);
    if (problems.length) throw new Error(`Coupon ${result.couponId} exists but is not ${setup.coupon.percentOff}% off once on everything: ${problems.join("; ")}. Fix it by hand.`);
    log(`Found coupon ${result.couponId}`);
  }
  else if (!apply) log(`Would create coupon ${setup.coupon.id} (${setup.coupon.percentOff}% off, duration once).`);
  else {
    const created = await stripe("POST", "coupons", new URLSearchParams({
      id: setup.coupon.id, percent_off: String(setup.coupon.percentOff), duration: "once", name: `First month ${setup.coupon.percentOff}% off`, "metadata[front_office]": "first_month",
    }), `front-office-coupon-${setup.coupon.id}`);
    result.couponId = created.json.id ?? null;
    log(`Created coupon ${result.couponId}`);
  }

  // Review #173: every plan price the app charges now that this run replaces stays recognized, as a legacy setting
  // with its amount, so a subscription on it keeps its plan and its price. The current ids are read the way the app
  // reads them (planPriceIds: Solo falls back to STRIPE_PRICE_ID). STRIPE_PRICE_ID is never printed: left as it is, it
  // stays recognized as an old Solo price. A replaced price with no legacy setting for its amount stops the run.
  const legacyLines: string[] = [];
  const env = options.current ?? {};
  const current = planPriceIds(env as Parameters<typeof planPriceIds>[0]);
  const claimed = new Map<string, string>();
  for (const price of setup.prices.filter((item) => item.kind === "plan")) {
    const next = result.priceIds[price.envName];
    const now = current[price.plan];
    if (!next || !now || now === next) continue;
    const old = await stripe("GET", `prices/${encodeURIComponent(now)}`);
    const cents = old.status === 200 ? (old.json as StripePrice).unit_amount : undefined;
    const target = cents === DEC_2026_LEGACY_PRICES[price.plan].cents ? DEC_2026_LEGACY_PRICES[price.plan].env
      : price.plan === "team" && cents === LEGACY_PRICE_CENTS.team ? "STRIPE_PRICE_ID_TEAM_LEGACY" : null;
    const taken = target ? claimed.get(target) ?? (env[target] && env[target] !== now ? env[target] : undefined) : undefined;
    if (!target || taken) {
      throw new Error(`${price.envName} would replace ${now} (${cents ?? "unknown"} cents a month), and ${target ? `${target} already holds ${taken}` : "no legacy setting takes that amount"}. Keep it recognized by hand before switching. Nothing was printed to set.`);
    }
    claimed.set(target, now);
    legacyLines.push(`${target}=${now}`);
  }
  for (const price of setup.prices) if (result.priceIds[price.envName]) result.envLines.push(`${price.envName}=${result.priceIds[price.envName]}`);
  if (result.couponId) result.envLines.push(`STRIPE_FIRST_MONTH_COUPON_ID=${result.couponId}`, `STRIPE_FIRST_MONTH_PERCENT_OFF=${setup.coupon.percentOff}`);
  result.envLines.push(...legacyLines);
  if (result.envLines.length) log(`\nSet these env vars:\n${result.envLines.join("\n")}\n`);
  return result;
}

/** Every env var name the script can print, in order (for the dry run without a key, and the handover). */
export function envNames(setup: OttoPricesSetup): string[] {
  return [
    ...setup.prices.map((price) => price.envName),
    "STRIPE_FIRST_MONTH_COUPON_ID",
    "STRIPE_FIRST_MONTH_PERCENT_OFF",
    ...Object.values(DEC_2026_LEGACY_PRICES).map((legacy) => legacy.env),
    "STRIPE_PRICE_ID_TEAM_LEGACY",
  ];
}

async function main(): Promise<void> {
  const setup = planOttoPrices(process.env);
  const key = process.env.STRIPE_SECRET_KEY ?? "";
  const apply = process.argv.includes("--apply");
  const live = /^(sk|rk)_live_/.test(key);
  console.log(`${key ? (live ? "LIVE" : "test") : "no key"} mode · ${apply ? "APPLY" : "dry run"}`);
  for (const price of setup.prices) console.log(`${price.kind === "plan" ? "Plan" : "Add-on"}: ${price.label} $${(price.unitAmount / 100).toFixed(2)}/month${price.includedCalls ? `, ${price.includedCalls} answered calls` : ""} · lookup_key ${price.lookupKey} · ${price.envName}`);
  console.log(`Coupon: ${setup.coupon.id} · ${setup.coupon.percentOff}% off, duration once`);
  if (apply && !key) throw new Error("Set STRIPE_SECRET_KEY");
  if (!key) {
    console.log(`\nDry run without a key. With STRIPE_SECRET_KEY it looks up what exists (read-only); --apply creates what is missing.\nThe env vars it prints:\n${envNames(setup).join("\n")}`);
    return;
  }
  const stripe: StripeCall = async (method, path, body, idempotencyKey) => {
    if (method !== "GET" && !apply) throw new Error("Dry run: refusing to write to Stripe");
    const response = await fetch(`https://api.stripe.com/v1/${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
      ...(body ? { body } : {}),
    });
    const json = await response.json().catch(() => ({})) as Record<string, unknown> & { id?: string; error?: { message?: string } };
    if (!response.ok && !(method === "GET" && response.status === 404)) throw new Error(`Stripe ${method} /${path.split("?")[0]} failed with HTTP ${response.status}: ${json.error?.message ?? "unknown error"}`);
    return { status: response.status, json };
  };
  await reconcileOttoPrices(setup, stripe, { apply, current: process.env });
  if (!apply) console.log("\nDry run: nothing changed. Pass --apply to create what is missing.");
}

if (isDirectRun(import.meta.url, process.argv[1])) await main();
