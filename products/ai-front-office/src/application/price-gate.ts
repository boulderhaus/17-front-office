import type { Plan } from "../domain/plans.js";

/** What Stripe says a price charges. */
export interface StripePriceFacts {
  unitAmount: number | null;
  currency: string | null;
  interval: string | null;
  intervalCount: number | null;
  active: boolean;
}

/** One Stripe price the owner is shown, and what the page says it charges each month. */
export interface ExpectedPrice { priceId: string; cents: number; label: string }

/** Every price an owner can be sent to checkout or a plan change on, with the amount the pages show for it (the boot log). */
export function expectedPrices(plans: Plan[]): ExpectedPrice[] {
  return plans.flatMap((plan) => chargedPrices(plan, true));
}

/** The prices one checkout or plan change charges: the plan's, and its add-on's when the add-on is on. */
export function chargedPrices(plan: Plan, unlimited: boolean): ExpectedPrice[] {
  return [
    ...(plan.priceId ? [{ priceId: plan.priceId, cents: plan.priceCents, label: plan.label }] : []),
    ...(unlimited && plan.unlimited?.priceId ? [{ priceId: plan.unlimited.priceId, cents: plan.unlimited.addOnCents, label: `${plan.label} add-on` }] : []),
  ];
}

/** Why a price can't be sold as shown (null: it can). */
export function priceProblem(expected: ExpectedPrice, facts: StripePriceFacts | null): string | null {
  const name = `${expected.label} (${expected.priceId})`;
  if (!facts) return `${name}: Stripe did not return it`;
  if (!facts.active) return `${name}: archived in Stripe`;
  if (facts.unitAmount !== expected.cents) return `${name}: Stripe charges ${facts.unitAmount ?? "?"}, the pages show ${expected.cents}`;
  if (facts.currency !== "usd") return `${name}: currency ${facts.currency ?? "?"}, not usd`;
  if (facts.interval !== "month" || facts.intervalCount !== 1) return `${name}: billed every ${facts.intervalCount ?? "?"} ${facts.interval ?? "?"}, not monthly`;
  return null;
}

/**
 * Review #173 (P1): a checkout or plan change goes ahead only once every price it will charge is, in Stripe, exactly
 * what the pages show. Fail closed: a mismatch, or Stripe not answering, refuses it. Only the prices the operation
 * charges are checked (round 2: an unrelated archived add-on price blocked everything). Each price's answer holds for
 * okForMs when it matches; a failure is read again after retryAfterMs (an env fix needs a redeploy anyway).
 */
export function createPriceGate(input: {
  read: (priceId: string) => Promise<StripePriceFacts | null>;
  log: (entry: Record<string, unknown>) => void;
  now?: () => number;
  okForMs?: number;
  retryAfterMs?: number;
}): { problems: (prices: ExpectedPrice[]) => Promise<string[]> } {
  const now = input.now ?? Date.now;
  const okFor = input.okForMs ?? 10 * 60_000;
  const retryAfter = input.retryAfterMs ?? 30_000;
  const checked = new Map<string, { at: number; problem: string | null }>();
  const running = new Map<string, Promise<string | null>>();
  const check = (expected: ExpectedPrice): Promise<string | null> => {
    const key = `${expected.priceId}:${expected.cents}`;
    const last = checked.get(key);
    if (last && now() - last.at < (last.problem ? retryAfter : okFor)) return Promise.resolve(last.problem);
    const pending = running.get(key);
    if (pending) return pending;
    const run = (async () => {
      const facts = await input.read(expected.priceId).catch(() => null);
      const problem = priceProblem(expected, facts);
      checked.set(key, { at: now(), problem });
      if (problem) input.log({ level: "error", event: "stripe_price_mismatch", detail: "Checkout and plan changes on this price are refused until it matches what the pages show.", problems: [problem] });
      else input.log({ level: "info", event: "stripe_price_verified", priceId: expected.priceId });
      return problem;
    })().finally(() => running.delete(key));
    running.set(key, run);
    return run;
  };
  return {
    problems: async (prices) => (await Promise.all(prices.map(check))).filter((problem): problem is string => problem !== null),
  };
}
