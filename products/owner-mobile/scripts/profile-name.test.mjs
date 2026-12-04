// node --test (no App Store Connect access needed)
import { test } from "node:test";
import assert from "node:assert/strict";
import { pickProfile, PROFILE_BASE } from "./profile-name.mjs";

const p = (name, state, certId = "cert-1") => ({ attributes: { name, profileState: state }, relationships: { certificates: { data: [{ id: certId }] } } });
const today = new Date("2026-12-04T15:00:00Z");

test("reuses an active profile of ours for this certificate", () => {
  const { reuse } = pickProfile([p("Call Otto App Store 2", "ACTIVE"), p("Call Otto App Store", "INVALID")], "cert-1", today);
  assert.equal(reuse.attributes.name, "Call Otto App Store 2");
});

test("a capability change made ours INVALID: a new dated name, never one already taken (Apple refuses duplicates)", () => {
  const { reuse, createName } = pickProfile([p("Call Otto App Store 2", "INVALID"), p("Call Otto App Store", "INVALID")], "cert-1", today);
  assert.equal(reuse, null);
  assert.equal(createName, `${PROFILE_BASE} 2026-12-04`);
  const again = pickProfile([p(`${PROFILE_BASE} 2026-12-04`, "INVALID")], "cert-1", today);
  assert.equal(again.createName, `${PROFILE_BASE} 2026-12-04 b`);
});

test("someone else's certificate or another app's profile is never reused", () => {
  assert.equal(pickProfile([p("Call Otto App Store 2", "ACTIVE", "cert-2")], "cert-1", today).reuse, null);
  assert.equal(pickProfile([p("Nitelite App Store", "ACTIVE")], "cert-1", today).reuse, null);
});
