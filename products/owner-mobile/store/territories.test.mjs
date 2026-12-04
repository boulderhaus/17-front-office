// node --test store/  (no App Store Connect access needed)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readTerritories, territoryVerdict } from "./territories.mjs";

const row = (territory, available) => ({ type: "territoryAvailabilities", attributes: { available }, relationships: { territory: { data: { type: "territories", id: territory } } } });
const listing = (rows, availableInNewTerritories = false) => ({ ok: true, status: 200, json: { data: rows, availableInNewTerritories } });

test("US only: available in USA and nowhere else passes", () => {
  assert.equal(territoryVerdict(listing([row("USA", true), row("CAN", false), row("GBR", false)])).ok, true);
});

test("any other storefront on fails, naming it (3.1.3 allows the Safari purchase link on the US storefront only)", () => {
  const verdict = territoryVerdict(listing([row("USA", true), row("CAN", true), row("MEX", true)]));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /CAN, MEX/);
});

test("not available in the US, nothing set, or an unreadable answer is never a pass", () => {
  assert.equal(territoryVerdict(listing([row("USA", false)])).ok, false);
  assert.equal(territoryVerdict(listing([])).ok, false);
  assert.equal(territoryVerdict({ ok: false, status: 404, json: {} }).ok, false);
  assert.equal(territoryVerdict(undefined).ok, false);
});

test("new territories turning on automatically is not US only", () => {
  const verdict = territoryVerdict(listing([row("USA", true)], true));
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /new territories/);
});

test("a later page with no data fails the read instead of passing on the first page", async () => {
  const pages = {
    "/v1/apps/1/appAvailabilityV2": { ok: true, status: 200, json: { data: { id: "1", attributes: { availableInNewTerritories: false } } } },
    "/v2/appAvailabilities/1/territoryAvailabilities?include=territory&limit=200": { ok: true, status: 200, json: { data: [row("USA", true)], links: { next: "https://api.appstoreconnect.apple.com/page2" } } },
    "/page2": { ok: true, status: 200, json: {} },
  };
  const read = await readTerritories(async (_method, path) => pages[path], "1");
  assert.equal(territoryVerdict(read).ok, false);
});

test("a row without a yes/no or a territory is unreadable, never counted as off", () => {
  assert.equal(territoryVerdict(listing([row("USA", true), { type: "territoryAvailabilities", attributes: {}, relationships: { territory: { data: { type: "territories", id: "CAN" } } } }])).ok, false);
  assert.equal(territoryVerdict(listing([row("USA", true), { type: "territoryAvailabilities", attributes: { available: true } }])).ok, false);
});
