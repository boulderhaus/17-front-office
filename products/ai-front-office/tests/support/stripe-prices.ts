import { DEFAULT_PLANS, type PlanId } from "../../src/domain/plans.js";

/**
 * The price gate (review #173, application/price-gate.ts) reads each price for sale from Stripe before checkout or a
 * plan change. Fake Stripes in tests answer it here: a synthetic price id is the plan its name says (solo, team,
 * fleet, pro or the old plus; anything else is the Solo fallback), at today's default amount, the add-on ("unl") at
 * its own. Other requests go to the test's own fake, and these reads are never recorded there.
 */
export function withCatalogPrices(fetcher: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const match = (init?.method ?? "GET") === "GET" ? /^https:\/\/api\.stripe\.com\/v1\/prices\/([^/?]+)$/.exec(url) : null;
    if (!match) return fetcher(input, init);
    const id = decodeURIComponent(match[1]!);
    const plan: PlanId = id.includes("team") ? "team" : id.includes("fleet") ? "fleet" : id.includes("pro") || id.includes("plus") ? "pro" : "solo";
    const cents = id.includes("unl") ? DEFAULT_PLANS[plan].unlimitedAddOnCents : DEFAULT_PLANS[plan].priceCents;
    return Response.json({ id, unit_amount: cents, currency: "usd", recurring: { interval: "month", interval_count: 1 }, active: true });
  }) as typeof fetch;
}
