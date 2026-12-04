// US storefront only. Guideline 3.1.3 (Oct 16, 2026) allows the app's Safari purchase link only on the United States
// storefront, so the listing must be available in the US and nowhere else. Apple's API: GET
// /v1/apps/{id}/appAvailabilityV2, then GET /v2/appAvailabilities/{id}/territoryAvailabilities (paged).

/** { ok, reason } from a territoryAvailabilities listing ({ ok, status, json }, all pages merged into json.data). */
export function territoryVerdict(listing) {
  const rows = listing?.ok ? listing.json?.data : null;
  if (!Array.isArray(rows) || rows.length === 0) return { ok: false, reason: `couldn't read territory availability (${listing?.status ?? "no answer"}); set United States only in App Store Connect (Pricing and Availability)` };
  // Each row must say yes or no for a named territory; a row that doesn't is unreadable, never "off".
  if (rows.some((row) => typeof row?.attributes?.available !== "boolean" || typeof row?.relationships?.territory?.data?.id !== "string")) return { ok: false, reason: "couldn't read every territory row; check Pricing and Availability in App Store Connect" };
  const on = rows.filter((row) => row.attributes.available).map((row) => row.relationships.territory.data.id).sort();
  if (!on.includes("USA")) return { ok: false, reason: "not available in the United States" };
  if (listing.json.availableInNewTerritories !== false) return { ok: false, reason: "new territories turn on automatically; turn that off in App Store Connect (Pricing and Availability)" };
  const others = on.filter((id) => id !== "USA");
  if (others.length) return { ok: false, reason: `available outside the US (${others.join(", ")}); 3.1.3 allows the Safari purchase link on the US storefront only. Turn the others off in App Store Connect` };
  return { ok: true, reason: "United States only" };
}

/** Reads every page of the app's territory availability with the store scripts' `api` (GETs are always real). */
export async function readTerritories(api, appId) {
  const availability = await api("GET", `/v1/apps/${appId}/appAvailabilityV2`);
  const id = availability.json?.data?.id;
  if (!availability.ok || !id) return { ok: false, status: availability.status, json: {} };
  const data = [];
  let path = `/v2/appAvailabilities/${id}/territoryAvailabilities?include=territory&limit=200`;
  while (path) {
    const page = await api("GET", path);
    // Every page must carry its list; a page without one is an unreadable answer, never an empty one.
    if (!page?.ok || !Array.isArray(page.json?.data)) return { ok: false, status: page?.status, json: {} };
    data.push(...page.json.data);
    const next = page.json?.links?.next;
    path = next ? next.replace("https://api.appstoreconnect.apple.com", "") : null;
  }
  return { ok: true, status: 200, json: { data, availableInNewTerritories: availability.json.data.attributes?.availableInNewTerritories } };
}
