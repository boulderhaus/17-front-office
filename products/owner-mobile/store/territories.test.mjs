// node --test store/  (no App Store Connect access needed)
import { test } from "node:test";
import assert from "node:assert/strict";
import { territoryVerdict } from "./territories.mjs";

const row = (territory, available) => ({ type: "territoryAvailabilities", attributes: { available }, relationships: { territory: { data: { type: "territories", id: territory } } } });
const listing = (rows) => ({ ok: true, status: 200, json: { data: rows } });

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
