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

/** Every price an owner can be sent to checkout or a plan change on, with the amount the pages show for it. */
export function expectedPrices(plans: Plan[]): ExpectedPrice[] {
  return plans.flatMap((plan) => [
    ...(plan.priceId ? [{ priceId: plan.priceId, cents: plan.priceCents, label: plan.label }] : []),
    ...(plan.unlimited?.priceId ? [{ priceId: plan.unlimited.priceId, cents: plan.unlimited.addOnCents, label: `${plan.label} add-on` }] : []),
  ]);
}

/** Why a price can't be sold as shown (empty: it can). */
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
 * Review #173 (P1): checkout and plan changes are allowed only once every price an owner can buy is, in Stripe,
 * exactly what the pages show. Fail closed: a mismatch, or Stripe not answering, refuses them. A pass holds for
 * okForMs; a failure is checked again after retryAfterMs (an env fix needs a redeploy anyway).
 */
export function createPriceGate(input: {
  prices: ExpectedPrice[];
  read: (priceId: string) => Promise<StripePriceFacts | null>;
  log: (entry: Record<string, unknown>) => void;
  now?: () => number;
  okForMs?: number;
  retryAfterMs?: number;
}): { problems: () => Promise<string[]> } {
  const now = input.now ?? Date.now;
  const okFor = input.okForMs ?? 10 * 60_000;
  const retryAfter = input.retryAfterMs ?? 30_000;
  let last: { at: number; problems: string[] } | null = null;
  let running: Promise<string[]> | null = null;
  const run = async (): Promise<string[]> => {
    const problems = (await Promise.all(input.prices.map(async (expected) => {
      const facts = await input.read(expected.priceId).catch(() => null);
      return priceProblem(expected, facts);
    }))).filter((problem): problem is string => problem !== null);
    last = { at: now(), problems };
    if (problems.length) input.log({ level: "error", event: "stripe_price_mismatch", detail: "Checkout and plan changes are refused until every price matches what the pages show.", problems });
    else input.log({ level: "info", event: "stripe_prices_verified", prices: input.prices.length });
    return problems;
  };
  return {
    problems: () => {
      if (last && now() - last.at < (last.problems.length ? retryAfter : okFor)) return Promise.resolve(last.problems);
      running ??= run().finally(() => { running = null; });
      return running;
    },
  };
}
