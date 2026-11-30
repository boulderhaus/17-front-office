import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresStore } from "../src/adapters/postgres-store.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { CallRecord } from "../src/domain/models.js";
import { CryptoBox } from "../src/security/crypto-box.js";

// Explicit opt-in and localhost-only: never run this against a customer database.
const databaseUrl = process.env.TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)("PostgreSQL owner outcomes on a follow-up (migration 020)", () => {
  let store: PostgresStore;
  const box = new CryptoBox(Buffer.alloc(32, 7).toString("base64"));
  beforeAll(() => {
    if (!databaseUrl || !["127.0.0.1", "localhost"].includes(new URL(databaseUrl).hostname)) throw new Error("Use a disposable local test database");
    store = new PostgresStore(databaseUrl, box);
  });
  afterAll(async () => { await store?.close(); });

  it("keeps what the owner said happened and the visit time, and clears them on Undo", async () => {
    const tenantId = `shop_${randomUUID()}`;
    await store.saveConfig(createDemoConfig(tenantId));
    const callId = randomUUID();
    const call: CallRecord = {
      id: callId, tenantId, providerCallId: `v3:${callId}`, fromNumber: "+15555550100", fromNumberVerified: true,
      startedAt: "2026-11-30T15:00:00.000Z", endedAt: "2026-11-30T15:03:00.000Z", durationSeconds: 180,
      fields: { callerName: "Synthetic Caller", companyName: null, callbackNumber: "+15555550100", address: null, serviceCategory: null, serviceCategoryConfidence: 0, problemDescription: "No heat", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9 },
      emergency: null, outcome: "handoff_queued", transcript: "", recordingUrl: null, consentState: "disclosed",
      billingDisposition: "billable", qualityFlags: [], createdAt: "2026-11-30T15:00:00.000Z", updatedAt: "2026-11-30T15:03:00.000Z",
    };
    await store.saveCall(call);
    const task = { id: randomUUID(), tenantId, callId, ownerRef: "owner-primary", reason: "Call back", priority: "normal" as const, status: "completed" as const, dueAt: "2026-11-30T15:30:00.000Z", completedAt: "2026-11-30T16:00:00.000Z", completionSource: "owner" as const, ownerOutcome: "booked" as const, bookedFor: "2026-12-02T14:00:00.000Z", createdAt: "2026-11-30T15:03:00.000Z", updatedAt: "2026-11-30T16:00:00.000Z" };
    await store.saveCallbackTask(task);
    expect(await store.getCallbackTaskForCall(callId)).toMatchObject({ ownerOutcome: "booked", bookedFor: "2026-12-02T14:00:00.000Z" });
    await store.saveCallbackTask({ ...task, status: "open", completedAt: null, completionSource: null, ownerOutcome: null, bookedFor: null });
    expect(await store.getCallbackTaskForCall(callId)).toMatchObject({ status: "open", ownerOutcome: null, bookedFor: null });
    await store.deleteWorkspace(tenantId);
  });
});
