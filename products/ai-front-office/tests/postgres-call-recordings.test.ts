import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemoryStore } from "../src/adapters/in-memory.js";
import { PostgresStore } from "../src/adapters/postgres-store.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { CallRecord } from "../src/domain/models.js";
import type { Store } from "../src/ports.js";
import { CryptoBox } from "../src/security/crypto-box.js";

// Explicit opt-in and localhost-only: never run this against a customer database.
const databaseUrl = process.env.TEST_DATABASE_URL;
const now = new Date("2026-12-02T15:00:00.000Z");

function syntheticCall(tenantId: string, startedAt: string, recordingExpected: boolean): CallRecord {
  const id = randomUUID();
  return {
    id, tenantId, providerCallId: `recordings:${id}`, fromNumber: "+15555550100", fromNumberVerified: true, startedAt, endedAt: startedAt, durationSeconds: 60,
    fields: { callerName: "Synthetic Caller", companyName: null, callbackNumber: "+15555550100", address: null, serviceCategory: null, serviceCategoryConfidence: 0, problemDescription: "No heat", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9 },
    emergency: null, outcome: "pending_confirmation", transcript: "", recordingUrl: null, ...(recordingExpected ? { recordingExpected: true } : {}), consentState: "unknown",
    billingDisposition: "billable", qualityFlags: [], createdAt: startedAt, updatedAt: startedAt,
  };
}

/** The same rules for the in-memory store the tests use and the PostgreSQL one production uses (migrations 025, 026). */
function contract(name: string, store: () => Store) {
  describe(name, () => {
    it("keeps recording_expected for good, and lists only recorded calls with no row, past any number of others", async () => {
      const tenantId = `shop_${randomUUID()}`;
      await store().saveConfig(createDemoConfig(tenantId));
      const base = now.getTime() - 60 * 60_000;
      const others: CallRecord[] = [];
      for (let index = 0; index < 30; index += 1) others.push(syntheticCall(tenantId, new Date(base + index * 1_000).toISOString(), false));
      for (const item of others) await store().saveCall(item);
      const recorded = syntheticCall(tenantId, new Date(base + 60_000).toISOString(), true);
      await store().saveCall(recorded);
      // A later save without the flag never clears it.
      await store().saveCall({ ...recorded, recordingExpected: false, transcript: "Caller: hi" });
      expect((await store().getCall(recorded.id))!.recordingExpected).toBe(true);
      expect((await store().getCall(others[0]!.id))!.recordingExpected).toBeUndefined();
      // The retention decided at the call's start is kept, never overwritten.
      const doomed = { ...syntheticCall(tenantId, new Date(base + 2_000).toISOString(), true), recordingRetention: "delete_now" as const };
      await store().saveCall(doomed);
      const { recordingRetention: _gone, ...without } = doomed;
      await store().saveCall({ ...without, transcript: "Caller: later" });
      expect((await store().getCall(doomed.id))!.recordingRetention).toBe("delete_now");
      // A page of 5 is never filled by the 30 that don't qualify.
      const page = (await store().listCallsWithoutRecordingTrack(new Date(base - 1_000).toISOString(), 5)).filter((item) => item.tenantId === tenantId);
      expect(page.map((item) => item.id)).toEqual([doomed.id, recorded.id]);
      await store().trackCallRecording({ callId: recorded.id, tenantId, providerCallId: recorded.providerCallId, endedAt: recorded.startedAt, keepUntil: null, state: "open", nextCheckAt: now.toISOString(), attempts: 0, lastError: null, createdAt: now.toISOString(), updatedAt: now.toISOString() });
      expect((await store().listCallsWithoutRecordingTrack(new Date(base - 1_000).toISOString(), 5)).filter((item) => item.tenantId === tenantId).map((item) => item.id)).toEqual([doomed.id]);
      expect(await store().getCallRecordingTrack(recorded.id)).toMatchObject({ state: "open", keepUntil: null });
      await store().deleteWorkspace(tenantId);
    });

    it("keeps one deletion job per call, past the call and the shop, and lists only unfinished due ones", async () => {
      const tenantId = `shop_${randomUUID()}`;
      await store().saveConfig(createDemoConfig(tenantId));
      const doomed = syntheticCall(tenantId, now.toISOString(), true);
      await store().saveCall(doomed);
      const job = { callId: doomed.id, tenantId, providerCallId: doomed.providerCallId, endedAt: now.toISOString(), giveUpAt: new Date(now.getTime() + 48 * 3_600_000).toISOString(), nextAttemptAt: new Date(now.getTime() + 900_000).toISOString(), attempts: 0, lastError: null, outcome: null, doneAt: null, createdAt: now.toISOString() };
      await store().enqueueRecordingDeletion(job);
      await store().enqueueRecordingDeletion({ ...job, nextAttemptAt: new Date(now.getTime() + 5 * 3_600_000).toISOString() });
      await store().deleteWorkspace(tenantId);
      const mine = async (at: number) => (await store().listDueRecordingDeletions(new Date(at).toISOString(), 100)).filter((item) => item.callId === doomed.id);
      expect(await mine(now.getTime())).toEqual([]);
      expect(await mine(now.getTime() + 900_000)).toEqual([job]);
      await store().saveRecordingDeletion({ ...job, attempts: 1, outcome: "deleted", doneAt: now.toISOString() });
      expect(await mine(now.getTime() + 10 * 3_600_000)).toEqual([]);
      // Finished a week ago or more: removed; the purge leaves unfinished jobs alone.
      expect(await store().purgeRecordingDeletions(now.toISOString())).toBe(0);
      expect(await store().purgeRecordingDeletions(new Date(now.getTime() + 1_000).toISOString())).toBeGreaterThanOrEqual(1);
      await store().saveRecordingDeletion({ ...job, outcome: null, doneAt: null });
      expect(await mine(now.getTime() + 10 * 3_600_000)).toEqual([]);
    });
  });
}

contract("call recordings, in memory", (() => { const memory = new InMemoryStore(); return () => memory; })());

describe.skipIf(!databaseUrl)("PostgreSQL call recordings (migrations 025, 026)", () => {
  let postgres: PostgresStore;
  beforeAll(() => {
    if (!databaseUrl || !["127.0.0.1", "localhost"].includes(new URL(databaseUrl).hostname)) throw new Error("Use a disposable local test database");
    postgres = new PostgresStore(databaseUrl, new CryptoBox(Buffer.alloc(32, 7).toString("base64")));
  });
  afterAll(async () => { await postgres?.close(); });
  contract("the store", () => postgres);
});
