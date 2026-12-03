// node --test store/  (no App Store Connect access needed)
import { test } from "node:test";
import assert from "node:assert/strict";
import { screenshotVerdict } from "./screenshot-state.mjs";

const ids = ["a", "b", "c", "d", "e", "f"];
const shot = (id, state, errors) => ({ id, attributes: { fileName: `callotto-${id}.png`, assetDeliveryState: { state, ...(errors ? { errors } : {}) } } });
const listing = (items) => ({ ok: true, status: 200, json: { data: items } });

test("complete only when the read succeeded and all six uploaded screenshots are COMPLETE", () => {
  assert.equal(screenshotVerdict(listing(ids.map((id) => shot(id, "COMPLETE"))), ids).state, "complete");
});

test("a failed status read is never success (review round on #181: a 503 used to exit 0)", () => {
  assert.equal(screenshotVerdict({ ok: false, status: 503, json: {} }, ids).state, "pending");
  assert.equal(screenshotVerdict({ ok: true, status: 200, json: {} }, ids).state, "pending");
  assert.equal(screenshotVerdict(undefined, ids).state, "pending");
});

test("an empty or partial listing is not success", () => {
  assert.equal(screenshotVerdict(listing([]), ids).state, "pending");
  assert.equal(screenshotVerdict(listing(ids.slice(0, 5).map((id) => shot(id, "COMPLETE"))), ids).state, "pending");
  // Someone else's COMPLETE screenshots in the slot don't stand in for ours.
  assert.equal(screenshotVerdict(listing(["x", "y", "z", "u", "v", "w"].map((id) => shot(id, "COMPLETE"))), ids).state, "pending");
});

test("still processing is pending; one FAILED is a failure with Apple's reason", () => {
  assert.equal(screenshotVerdict(listing(ids.map((id, i) => shot(id, i ? "COMPLETE" : "UPLOAD_COMPLETE"))), ids).state, "pending");
  const failed = screenshotVerdict(listing(ids.map((id, i) => shot(id, i === 2 ? "FAILED" : "COMPLETE", i === 2 ? [{ code: "IMAGE_BAD_DIMENSIONS", description: "wrong size" }] : null))), ids);
  assert.equal(failed.state, "failed");
  assert.match(failed.lines[2], /FAILED wrong size/);
});

test("nothing uploaded is a failure, not a vacuous pass", () => {
  assert.equal(screenshotVerdict(listing([]), []).state, "failed");
});
