import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemoryStore } from "../src/adapters/in-memory.js";
import { PostgresStore } from "../src/adapters/postgres-store.js";
import { Chase, saveChaseSettings } from "../src/application/chase.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { ChaseItem } from "../src/domain/chase.js";
import type { CallRecord } from "../src/domain/models.js";
import type { Store } from "../src/ports.js";
import { CryptoBox } from "../src/security/crypto-box.js";

// Explicit opt-in and localhost-only: never run this against a customer database.
const databaseUrl = process.env.TEST_DATABASE_URL;

function syntheticCall(tenantId: string, phone = "+15555550142"): CallRecord {
  const id = randomUUID();
  return {
    id, tenantId, providerCallId: `chase:${id}`, fromNumber: phone, fromNumberVerified: true,
    startedAt: "2026-12-02T15:00:00.000Z", endedAt: "2026-12-02T15:00:08.000Z", durationSeconds: 8,
    fields: { callerName: null, companyName: null, callbackNumber: phone, address: null, serviceCategory: null, serviceCategoryConfidence: 0, problemDescription: "", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0 },
    emergency: null, outcome: "pending_confirmation", transcript: "Caller: Hi, um", recordingUrl: null, consentState: "unknown",
    billingDisposition: "billable", qualityFlags: [], createdAt: "2026-12-02T15:00:08.000Z", updatedAt: "2026-12-02T15:00:08.000Z",
  };
}

function item(call: CallRecord, overrides: Partial<ChaseItem> = {}): ChaseItem {
  return {
    callId: call.id, tenantId: call.tenantId, phone: call.fromNumber, status: "waiting", reason: "short", mode: "intake", maxAttempts: 3, attempts: 0,
    dueAt: "2026-12-02T15:02:08.000Z", chaseCallId: null, outcome: null, dial: null, dials: 0, answered: false, redial: null,
    timeline: [{ at: "2026-12-02T15:00:08.000Z", kind: "queued" }], createdAt: "2026-12-02T15:00:08.000Z", updatedAt: "2026-12-02T15:00:08.000Z", ...overrides,
  };
}

/** The same rules for the in-memory store the tests use and the PostgreSQL one production uses (migration 028). */
function chaseContract(name: string, store: () => Store) {
  describe(name, () => {
    it("starts one chase per call, saves, lists what is due, counts a number's chases, links the call back, and forgets it with the call", async () => {
      const tenantId = `shop_${randomUUID()}`;
      await store().saveConfig(createDemoConfig(tenantId));
      const call = syntheticCall(tenantId);
      await store().saveCall(call);
      expect(await store().insertChase(item(call))).toBe(true);
      expect(await store().insertChase(item(call, { status: "done" }))).toBe(false);
      expect(await store().getChase(call.id)).toEqual(item(call));
      expect((await store().listDueChases("2026-12-02T15:02:08.000Z", 500)).map((entry) => entry.callId)).toContain(call.id);
      expect((await store().listDueChases("2026-12-02T15:02:07.000Z", 500)).map((entry) => entry.callId)).not.toContain(call.id);
      expect(await store().countChasesForNumberSince(tenantId, "+15555550142", "2026-12-01T00:00:00.000Z")).toBe(1);
      expect(await store().countChasesForNumberSince(tenantId, "+15555550199", "2026-12-01T00:00:00.000Z")).toBe(0);
      expect(await store().countChasesForNumberSince(tenantId, "+15555550142", "2026-12-03T00:00:00.000Z")).toBe(0);
      // The call back's own record: linked, found by it, and only unlinked when it is deleted.
      const callBack = { ...syntheticCall(tenantId), qualityFlags: ["chase_call"] };
      await store().saveCall(callBack);
      const linked = item(call, { status: "done", outcome: "talked", attempts: 3, dueAt: null, chaseCallId: callBack.id, dial: { attempt: 3, generation: 4, claimedAt: "2026-12-03T14:00:00.000Z", callControlId: "v3:x", claims: 1 }, dials: 4, answered: true, updatedAt: "2026-12-03T14:05:00.000Z" });
      await store().saveChase(linked);
      expect(await store().getChase(call.id)).toEqual(linked);
      expect((await store().getChaseByChaseCall(callBack.id))?.callId).toBe(call.id);
      // Another shop can't write over this one's row.
      await store().saveChase({ ...linked, tenantId: `shop_${randomUUID()}`, status: "stopped" });
      expect((await store().getChase(call.id))?.status).toBe("done");
      expect(await store().deleteCall(tenantId, callBack.id)).toBe(true);
      expect((await store().getChase(call.id))?.chaseCallId).toBeNull();
      expect(await store().deleteCall(tenantId, call.id)).toBe(true);
      expect(await store().getChase(call.id)).toBeNull();
      // A save for a call that no longer exists writes nothing.
      await store().saveChase(linked);
      expect(await store().getChase(call.id)).toBeNull();
    });

    it("keeps the do-not-call list for good: not evicted, kept when calls go, per shop, gone with the shop", async () => {
      const tenantId = `shop_${randomUUID()}`;
      await store().saveConfig(createDemoConfig(tenantId));
      const call = syntheticCall(tenantId);
      await store().saveCall(call);
      expect(await store().addChaseDoNotCall(tenantId, "+15555550142", "2026-12-02T15:00:00.000Z")).toBe(true);
      expect(await store().addChaseDoNotCall(tenantId, "+15555550142", "2026-12-02T15:00:00.000Z")).toBe(false);
      expect(await store().isChaseDoNotCall(tenantId, "+15555550142")).toBe(true);
      expect(await store().isChaseDoNotCall(tenantId, "+15555550143")).toBe(false);
      expect(await store().isChaseDoNotCall(`shop_${randomUUID()}`, "+15555550142")).toBe(false);
      await store().deleteCall(tenantId, call.id);
      expect(await store().isChaseDoNotCall(tenantId, "+15555550142")).toBe(true);
      await store().deleteWorkspace(tenantId);
      expect(await store().isChaseDoNotCall(tenantId, "+15555550142")).toBe(false);
    });

    it("two replicas sweeping at once dial a due chase once", async () => {
      const tenantId = `shop_${randomUUID()}`;
      await store().saveConfig({ ...createDemoConfig(tenantId), timezone: "America/New_York", bookableHours: { weekdayStart: "08:00", weekdayEnd: "17:00", weekends: false } });
      await store().saveIntegrationSecret(tenantId, "telnyx", "inbound_number", "+15555550177");
      await saveChaseSettings(store(), tenantId, { on: true, reach: "call", attempts: 2, mode: "intake" });
      const call = syntheticCall(tenantId, `+1555555${String(Math.floor(Math.random() * 9_000) + 1_000)}`);
      await store().saveCall(call);
      const nowMs = Date.parse("2026-12-02T15:00:08.000Z");
      const clock = { now: () => new Date(nowMs) };
      let dials = 0;
      const replica = () => new Chase(store(), clock, { available: async () => true, dial: async () => { dials += 1; return { kind: "placed", callControlId: `v3:${randomUUID()}` }; } });
      await replica().afterCall(call);
      const due = (await store().getChase(call.id))!;
      const later = { now: () => new Date(Date.parse(due.dueAt!)) };
      const sweep = () => new Chase(store(), later, { available: async () => true, dial: async () => { dials += 1; return { kind: "placed", callControlId: `v3:${randomUUID()}` }; } }).runOnce(500);
      await Promise.all([sweep(), sweep()]);
      expect(dials).toBe(1);
      expect(await store().getChase(call.id)).toMatchObject({ status: "calling", attempts: 1 });
      await store().deleteWorkspace(tenantId);
    });
  });
}

chaseContract("chase queue, in memory", (() => { const memory = new InMemoryStore(); return () => memory; })());

describe.skipIf(!databaseUrl)("PostgreSQL chase queue (migration 028)", () => {
  let postgres: PostgresStore;
  beforeAll(() => {
    if (!databaseUrl || !["127.0.0.1", "localhost"].includes(new URL(databaseUrl).hostname)) throw new Error("Use a disposable local test database");
    postgres = new PostgresStore(databaseUrl, new CryptoBox(Buffer.alloc(32, 7).toString("base64")));
  });
  afterAll(async () => { await postgres?.close(); });

  chaseContract("the store", () => postgres);
});
