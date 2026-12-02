import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemoryStore } from "../src/adapters/in-memory.js";
import { PostgresStore } from "../src/adapters/postgres-store.js";
import { EmergencyBackup, recordBackupAgreement, saveBackup } from "../src/application/emergency-backup.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { EmergencyFollowup } from "../src/domain/emergency-backup.js";
import type { CallRecord } from "../src/domain/models.js";
import type { Store } from "../src/ports.js";
import { CryptoBox } from "../src/security/crypto-box.js";

// Explicit opt-in and localhost-only: never run this against a customer database.
const databaseUrl = process.env.TEST_DATABASE_URL;

function syntheticCall(tenantId: string): CallRecord {
  const id = randomUUID();
  return {
    id, tenantId, providerCallId: `followups:${id}`, fromNumber: "+15555550100", fromNumberVerified: true,
    startedAt: "2026-12-02T15:00:00.000Z", endedAt: "2026-12-02T15:03:00.000Z", durationSeconds: 180,
    fields: { callerName: "Synthetic Caller", companyName: null, callbackNumber: "+15555550100", address: "1 Test St, Sampletown, FL", serviceCategory: null, serviceCategoryConfidence: 0, problemDescription: "No heat", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9 },
    emergency: { emergency: true, severity: "urgent", score: 0.9, evidence: ["no heat"], immediateInstruction: null }, outcome: "pending_confirmation", transcript: "", recordingUrl: null, consentState: "disclosed",
    billingDisposition: "billable", qualityFlags: [], createdAt: "2026-12-02T15:00:00.000Z", updatedAt: "2026-12-02T15:03:00.000Z",
  };
}

function followup(call: CallRecord, overrides: Partial<EmergencyFollowup> = {}): EmergencyFollowup {
  return {
    callId: call.id, tenantId: call.tenantId, status: "waiting", dueAt: "2026-12-02T15:06:00.000Z", waitMinutes: 3, backupName: "Dana", backupStamp: "2026-12-01T00:00:00.000Z",
    backupAttempts: 0, backupCall: "none", handledBy: null, timeline: [{ at: "2026-12-02T15:03:00.000Z", kind: "alerted" }], dial: null, ownerCallAnswered: false, nobodyEmailed: false,
    createdAt: "2026-12-02T15:03:00.000Z", updatedAt: "2026-12-02T15:03:00.000Z", ...overrides,
  };
}

/** The same rules for the in-memory store the tests use and the PostgreSQL one production uses (migration 023). */
function followupContract(name: string, store: () => Store) {
  describe(name, () => {
    it("starts one follow-up per call, saves, lists what is due and open, and forgets it with the call or the shop", async () => {
      const tenantId = `shop_${randomUUID()}`;
      await store().saveConfig(createDemoConfig(tenantId));
      const call = syntheticCall(tenantId);
      const other = syntheticCall(tenantId);
      await store().saveCall(call);
      await store().saveCall(other);
      const first = followup(call);
      expect(await store().insertEmergencyFollowup(first)).toBe(true);
      expect(await store().insertEmergencyFollowup({ ...first, status: "nobody" })).toBe(false);
      expect(await store().getEmergencyFollowup(call.id)).toEqual(first);
      // Only for a call that exists.
      await expect(store().insertEmergencyFollowup(followup({ ...call, id: randomUUID() }))).rejects.toThrow();
      const saved = { ...first, status: "calling_backup" as const, backupAttempts: 1, backupCall: "dialing" as const, dial: { attempt: 1, claimedAt: "2026-12-02T15:06:00.000Z", callControlId: null, claims: 1 }, ownerCallAnswered: true, dueAt: "2026-12-02T15:09:00.000Z", updatedAt: "2026-12-02T15:06:00.000Z" };
      await store().saveEmergencyFollowup(saved);
      expect(await store().getEmergencyFollowup(call.id)).toEqual(saved);
      // Another shop can't write over it.
      await store().saveEmergencyFollowup({ ...saved, tenantId: "shop_other", status: "handled" });
      expect((await store().getEmergencyFollowup(call.id))!.status).toBe("calling_backup");
      await store().insertEmergencyFollowup(followup(other, { status: "nobody", dueAt: null, createdAt: "2026-12-02T15:04:00.000Z" }));
      const due = (await store().listDueEmergencyFollowups("2026-12-02T15:10:00.000Z", 100)).filter((item) => item.tenantId === tenantId);
      expect(due.map((item) => item.callId)).toEqual([call.id]);
      expect(await store().listDueEmergencyFollowups("2026-12-02T15:08:59.000Z", 100).then((rows) => rows.filter((item) => item.tenantId === tenantId))).toEqual([]);
      expect((await store().listEmergencyFollowupsForCalls(tenantId, [call.id, other.id])).map((item) => item.callId).sort()).toEqual([call.id, other.id].sort());
      expect(await store().listEmergencyFollowupsForCalls("shop_other", [call.id])).toEqual([]);
      expect((await store().listOpenEmergencyFollowups(tenantId, 10)).map((item) => item.callId)).toEqual([other.id, call.id]);
      await store().saveEmergencyFollowup({ ...saved, status: "handled", handledBy: "owner", dueAt: null });
      expect((await store().listOpenEmergencyFollowups(tenantId, 10)).map((item) => item.callId)).toEqual([other.id]);
      await store().deleteCall(tenantId, call.id);
      expect(await store().getEmergencyFollowup(call.id)).toBeNull();
      // Saving after the call is gone never brings it back.
      await store().saveEmergencyFollowup(saved);
      expect(await store().getEmergencyFollowup(call.id)).toBeNull();
      await store().deleteWorkspace(tenantId);
      expect(await store().getEmergencyFollowup(other.id)).toBeNull();
    });

    it("survives a restart: a new service over the same store calls the backup once the wait passes, once", async () => {
      const tenantId = `shop_${randomUUID()}`;
      const at = "2026-12-02T15:00:00.000Z";
      await store().createOwnerWorkspace({
        account: { id: randomUUID(), tenantId, email: `owner-${randomUUID().slice(0, 8)}@example.test`, displayName: "Sam Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: at, updatedAt: at },
        config: { ...createDemoConfig(tenantId), businessName: "Sample Plumbing" }, ownerPhone: "+15555550100",
      });
      const { person } = await saveBackup(store(), tenantId, { name: "Dana", phone: "+15555550123", waitMinutes: 3, at });
      await recordBackupAgreement(store(), tenantId, { stamp: person.addedAt, at, callControlId: null });
      const call = syntheticCall(tenantId);
      await store().saveCall(call);
      let nowMs = Date.parse("2026-12-02T15:03:00.000Z");
      const clock = { now: () => new Date(nowMs) };
      expect(await new EmergencyBackup(store(), clock).start(call)).toBe(true);
      nowMs += 3 * 60_000;
      const replica = new EmergencyBackup(store(), clock);
      const [one, two] = await Promise.all([replica.runOnce(500), new EmergencyBackup(store(), clock).runOnce(500)]);
      expect(one.calledBackup + two.calledBackup).toBe(1);
      expect((await store().listNotifications(call.id)).filter((item) => item.channel === "voice")).toHaveLength(1);
      expect(await store().getEmergencyFollowup(call.id)).toMatchObject({ status: "calling_backup", backupAttempts: 1 });
      await store().deleteWorkspace(tenantId);
    });
  });
}

followupContract("emergency follow-ups, in memory", (() => { const memory = new InMemoryStore(); return () => memory; })());

describe.skipIf(!databaseUrl)("PostgreSQL emergency follow-ups (migration 023)", () => {
  let postgres: PostgresStore;
  beforeAll(() => {
    if (!databaseUrl || !["127.0.0.1", "localhost"].includes(new URL(databaseUrl).hostname)) throw new Error("Use a disposable local test database");
    postgres = new PostgresStore(databaseUrl, new CryptoBox(Buffer.alloc(32, 7).toString("base64")));
  });
  afterAll(async () => { await postgres?.close(); });

  followupContract("the store", () => postgres);
});
