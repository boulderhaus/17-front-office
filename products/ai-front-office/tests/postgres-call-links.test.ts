import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemoryStore } from "../src/adapters/in-memory.js";
import { PostgresStore } from "../src/adapters/postgres-store.js";
import { ownerCallLink } from "../src/application/call-links.js";
import { newCallLinkCode } from "../src/domain/call-links.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { CallRecord } from "../src/domain/models.js";
import type { Store } from "../src/ports.js";
import { CryptoBox } from "../src/security/crypto-box.js";

// Explicit opt-in and localhost-only: never run this against a customer database.
const databaseUrl = process.env.TEST_DATABASE_URL;

function syntheticCall(tenantId: string): CallRecord {
  const id = randomUUID();
  return {
    id, tenantId, providerCallId: `links:${id}`, fromNumber: "+15555550100", fromNumberVerified: true,
    startedAt: "2026-11-30T15:00:00.000Z", endedAt: "2026-11-30T15:03:00.000Z", durationSeconds: 180,
    fields: { callerName: "Synthetic Caller", companyName: null, callbackNumber: "+15555550100", address: null, serviceCategory: null, serviceCategoryConfidence: 0, problemDescription: "No heat", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9 },
    emergency: null, outcome: "pending_confirmation", transcript: "", recordingUrl: null, consentState: "disclosed",
    billingDisposition: "billable", qualityFlags: [], createdAt: "2026-11-30T15:00:00.000Z", updatedAt: "2026-11-30T15:03:00.000Z",
  };
}

/** The same rules for the in-memory store the tests use and the PostgreSQL one production uses (migration 022). */
function callLinkContract(name: string, store: () => Store) {
  describe(name, () => {
    it("stores a code for one call, never lets a second link take the same code, and forgets it with the call", async () => {
      const tenantId = `shop_${randomUUID()}`;
      await store().saveConfig(createDemoConfig(tenantId));
      const call = syntheticCall(tenantId);
      const other = syntheticCall(tenantId);
      await store().saveCall(call);
      await store().saveCall(other);
      const code = newCallLinkCode();
      const link = { code, tenantId, callId: call.id, createdAt: "2026-11-30T15:03:00.000Z", expiresAt: "2026-12-07T15:03:00.000Z" };
      expect(await store().saveCallLink(link)).toBe(true);
      expect(await store().saveCallLink({ ...link, callId: other.id })).toBe(false);
      expect(await store().getCallLink(code)).toEqual(link);
      expect(await store().getCallLink("Zz9Zz9Zz9Z")).toBeNull();
      // Only for a call that exists.
      await expect(store().saveCallLink({ ...link, code: "NoSuchCall", callId: randomUUID() })).rejects.toThrow();
      await store().deleteCall(tenantId, call.id);
      expect(await store().getCallLink(code)).toBeNull();
      // And every link of a deleted shop goes with it.
      expect(await store().saveCallLink({ ...link, code: "ShopGoneAa", callId: other.id })).toBe(true);
      await store().deleteWorkspace(tenantId);
      expect(await store().getCallLink("ShopGoneAa")).toBeNull();
    });

    it("an owner text's link is a 10-character code that opens that call for 7 days, one per call while it has six days left", async () => {
      const tenantId = `shop_${randomUUID()}`;
      await store().createOwnerWorkspace({
        account: { id: randomUUID(), tenantId, email: `owner-${randomUUID().slice(0, 8)}@example.test`, displayName: "Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: "2026-11-30T15:00:00.000Z", updatedAt: "2026-11-30T15:00:00.000Z" },
        config: createDemoConfig(tenantId),
        ownerPhone: "+15555550100",
      });
      const call = syntheticCall(tenantId);
      await store().saveCall(call);
      const now = new Date("2026-11-30T15:03:00.000Z");
      const first = await ownerCallLink(store(), { publicBaseUrl: "https://callotto.co", tenantId, callId: call.id, now });
      const second = await ownerCallLink(store(), { publicBaseUrl: "https://callotto.co", tenantId, callId: call.id, now });
      expect(first).toMatch(/^https:\/\/callotto\.co\/c\/[0-9A-Za-z]{10}$/);
      // A second text about the call the same day reuses the code: one link per call (review: every intake made a row).
      expect(second).toBe(first);
      expect(await store().getCallLink(first.slice(-10))).toEqual({ code: first.slice(-10), tenantId, callId: call.id, createdAt: "2026-11-30T15:03:00.000Z", expiresAt: "2026-12-07T15:03:00.000Z" });
      expect(await store().getCallLinkForCall(tenantId, call.id, "2026-12-06T15:00:00.000Z")).toEqual(await store().getCallLink(first.slice(-10)));
      expect(await store().getCallLinkForCall(tenantId, call.id, "2026-12-07T15:03:00.000Z")).toBeNull();
      expect(await store().getCallLinkForCall("shop_other", call.id, "2026-12-06T15:00:00.000Z")).toBeNull();
      // Another call gets its own code; a text more than a day later, a new one, so a link always opens for six days or more.
      const other = syntheticCall(tenantId);
      await store().saveCall(other);
      expect(await ownerCallLink(store(), { publicBaseUrl: "https://callotto.co", tenantId, callId: other.id, now })).not.toBe(first);
      const later = await ownerCallLink(store(), { publicBaseUrl: "https://callotto.co", tenantId, callId: call.id, now: new Date("2026-12-01T15:04:00.000Z") });
      expect(later).not.toBe(first);
      expect(await ownerCallLink(store(), { publicBaseUrl: "https://callotto.co", tenantId, callId: call.id, now: new Date("2026-12-01T16:00:00.000Z") })).toBe(later);
      await store().deleteWorkspace(tenantId);
    });
  });
}

callLinkContract("call links, in memory", (() => { const memory = new InMemoryStore(); return () => memory; })());

describe.skipIf(!databaseUrl)("PostgreSQL call links (migration 022)", () => {
  let postgres: PostgresStore;
  let pool: pg.Pool;
  beforeAll(() => {
    if (!databaseUrl || !["127.0.0.1", "localhost"].includes(new URL(databaseUrl).hostname)) throw new Error("Use a disposable local test database");
    postgres = new PostgresStore(databaseUrl, new CryptoBox(Buffer.alloc(32, 7).toString("base64")));
    pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  });
  afterAll(async () => { await Promise.all([postgres?.close(), pool?.end()]); });

  callLinkContract("the store", () => postgres);

  it("refuses a code that is not 10 letters and digits", async () => {
    const tenantId = `shop_${randomUUID()}`;
    await postgres.saveConfig(createDemoConfig(tenantId));
    const call = syntheticCall(tenantId);
    await postgres.saveCall(call);
    await expect(pool.query("INSERT INTO call_links(code,tenant_id,call_id,expires_at) VALUES($1,$2,$3,now())", ["short", tenantId, call.id])).rejects.toThrow();
    await expect(pool.query("INSERT INTO call_links(code,tenant_id,call_id,expires_at) VALUES($1,$2,$3,now())", ["abc_def-gh", tenantId, call.id])).rejects.toThrow();
    await postgres.deleteWorkspace(tenantId);
  });
});
