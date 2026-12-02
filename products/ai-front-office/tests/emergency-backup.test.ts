import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { backupCallClientState, backupCallNotification, backupCallState, TelnyxBackupCallSender, type BackupCallState } from "../src/adapters/telnyx-backup-call.js";
import { ownerAlertClientState, ownerAlertState, TelnyxOwnerCallSender, type OwnerAlertState } from "../src/adapters/telnyx-owner-call.js";
import { CallService } from "../src/application/call-service.js";
import { backupDialGuard, EmergencyBackup, readBackup, recordBackupAgreement, removeBackup, saveBackup } from "../src/application/emergency-backup.js";
import { urgentOwnerCallNotification } from "../src/application/owner-alerts.js";
import { loadEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { backupAlertSpeech, townOf, type BackupPerson } from "../src/domain/emergency-backup.js";
import type { CallRecord, CollectedCallFields } from "../src/domain/models.js";
import { OWNER_CALL_CONSENT_KEY } from "../src/domain/owner-call-consent.js";
import { createRequestHandler } from "../src/http/app.js";
import { NotificationHeldError } from "../src/ports.js";
import { backupSaveLabel } from "../web/src/lib/backup.js";

// Synthetic people and 555-01xx numbers only.
const start = Date.parse("2026-12-02T19:14:00.000Z");
let nowMs = start;
const clock = { now: () => new Date(nowMs) };
const minutes = (count: number) => { nowMs += count * 60_000; };
const OWNER_MOBILE = "+15555550100";
const BACKUP_MOBILE = "+15555550123";

const fields: CollectedCallFields = {
  callerName: "Casey Example", companyName: null, callbackNumber: "+15555550142", address: "12 Test Lane, Sampletown, FL 34000", serviceCategory: "Plumbing", serviceCategoryConfidence: 0.9,
  problemDescription: "burst pipe flooding the kitchen", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9,
};

function emergencyCall(tenantId: string, emergency = true): CallRecord {
  const id = randomUUID();
  const at = new Date(nowMs).toISOString();
  return {
    id, tenantId, providerCallId: `backup-test:${id}`, fromNumber: "+15555550142", fromNumberVerified: true, startedAt: at, endedAt: at, durationSeconds: 120,
    fields, emergency: emergency ? { emergency: true, severity: "urgent", score: 0.95, evidence: ["burst pipe"], immediateInstruction: null } : null,
    outcome: "pending_confirmation", transcript: "", recordingUrl: null, consentState: "disclosed", billingDisposition: "billable", qualityFlags: [], createdAt: at, updatedAt: at,
  };
}

async function shop(store: InMemoryStore, tenantId = `shop_${randomUUID()}`): Promise<string> {
  const at = new Date(nowMs).toISOString();
  await store.createOwnerWorkspace({
    account: { id: randomUUID(), tenantId, email: "owner@example.test", displayName: "Sam Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: at, updatedAt: at },
    config: { ...createDemoConfig(tenantId), businessName: "Sample Plumbing", timezone: "America/New_York", ownerNotificationRefs: [] },
    ownerPhone: OWNER_MOBILE,
  });
  return tenantId;
}

async function agreed(store: InMemoryStore, tenantId: string, waitMinutes = 3): Promise<BackupPerson> {
  const { person } = await saveBackup(store, tenantId, { name: "Dana", phone: BACKUP_MOBILE, waitMinutes, at: new Date(nowMs).toISOString() });
  await recordBackupAgreement(store, tenantId, { stamp: person.addedAt, at: new Date(nowMs).toISOString(), callControlId: "v3:confirm" });
  return (await readBackup(store, tenantId))!;
}

const backupCalls = (store: InMemoryStore) => [...store.notifications.values()].filter((item) => item.channel === "voice" && item.idempotencyKey.startsWith("backup-call:"));

describe("backup for emergencies: the follow-up", () => {
  it("never contacts a backup who hasn't agreed yet", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    await saveBackup(store, tenantId, { name: "Dana", phone: BACKUP_MOBILE, waitMinutes: 3, at: new Date(nowMs).toISOString() });
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    const backup = new EmergencyBackup(store, clock);
    expect(await backup.start(call)).toBe(false);
    minutes(30);
    await backup.runOnce();
    expect(backupCalls(store)).toHaveLength(0);
    expect(await store.getEmergencyFollowup(call.id)).toBeNull();
  });

  it("calls an agreed backup once the wait passes, saying the shop, the owner, the problem and the town", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    const person = await agreed(store, tenantId, 3);
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    const backup = new EmergencyBackup(store, clock);
    expect(await backup.start(call)).toBe(true);
    expect(await backup.start(call)).toBe(false);
    minutes(2);
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 0 });
    minutes(1);
    expect(await backup.runOnce()).toEqual({ calledBackup: 1, flagged: 0 });
    const [placed] = backupCalls(store);
    expect(placed).toMatchObject({ idempotencyKey: `backup-call:${call.id}:1:${person.addedAt}`, destinationRef: `emergency-backup:alert:1:${person.addedAt}`, priority: "high" });
    expect(placed!.body).toBe("This is Otto, the virtual assistant for Sample Plumbing. An emergency call came in from Casey and Sam hasn't picked it up. Burst pipe flooding the kitchen, in Sampletown.");
    const followup = (await store.getEmergencyFollowup(call.id))!;
    expect(followup).toMatchObject({ status: "calling_backup", backupAttempts: 1, backupCall: "dialing" });
    expect(followup.timeline.map((entry) => entry.kind)).toEqual(["alerted", "backup_called"]);
    // Never a text to anyone in this feature.
    expect([...store.notifications.values()].some((item) => item.channel === "sms")).toBe(false);
  });

  it("never calls the backup when the owner has it first, and cancels a call still queued", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    await agreed(store, tenantId);
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    const backup = new EmergencyBackup(store, clock);
    await backup.start(call);
    minutes(1);
    await backup.acknowledge(tenantId, call.id, { how: "opened", by: null });
    minutes(10);
    await backup.runOnce();
    expect(backupCalls(store)).toHaveLength(0);
    expect(await store.getEmergencyFollowup(call.id)).toMatchObject({ status: "handled", handledBy: "owner", dueAt: null });

    // Acknowledged after the backup call was queued but before it was sent: the call is cancelled.
    const second = emergencyCall(tenantId);
    await store.saveCall(second);
    await backup.start(second);
    minutes(3);
    await backup.runOnce();
    expect(backupCalls(store).filter((item) => item.callId === second.id)[0]!.state).toBe("pending");
    await backup.acknowledge(tenantId, second.id, { how: "button", by: null });
    expect(backupCalls(store).filter((item) => item.callId === second.id)[0]!.state).toBe("cancelled");
  });

  it("goes to the backup at once when the owner's alert call fails", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    await agreed(store, tenantId, 10);
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    const backup = new EmergencyBackup(store, clock);
    await backup.start(call);
    minutes(0.5);
    await backup.ownerCallFailed(tenantId, call.id);
    expect(await backup.runOnce()).toEqual({ calledBackup: 1, flagged: 0 });
    const followup = (await store.getEmergencyFollowup(call.id))!;
    expect(followup.timeline.map((entry) => entry.kind)).toEqual(["alerted", "owner_call_failed", "backup_called"]);
    expect(followup.timeline[2]).toMatchObject({ reason: "failed" });
  });

  it("hands the emergency to the backup when they press 1", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    await agreed(store, tenantId);
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    const backup = new EmergencyBackup(store, clock);
    await backup.start(call);
    minutes(3);
    await backup.runOnce();
    await backup.backupAnswered(tenantId, call.id, 1);
    expect(await backup.backupGotIt(tenantId, call.id)).toEqual({ alreadyHandled: false, ownerFirstName: "Sam" });
    expect(await backup.backupGotIt(tenantId, call.id)).toEqual({ alreadyHandled: true, ownerFirstName: "Sam" });
    minutes(10);
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 0 });
    const followup = (await store.getEmergencyFollowup(call.id))!;
    expect(followup).toMatchObject({ status: "handled", handledBy: "backup" });
    expect(followup.timeline.map((entry) => entry.kind)).toEqual(["alerted", "backup_called", "backup_got_it"]);
  });

  it("retries a backup call that didn't connect once, a minute later, then flags it and emails the owner", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    const person = await agreed(store, tenantId);
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    // The owner's alert email for this call, as call-service queues it.
    await store.enqueueNotification({
      id: randomUUID(), tenantId, callId: call.id, channel: "email", destinationRef: "email:owner@example.test",
      body: "Subject: Otto: URGENT - Casey wants you\nCasey: burst pipe", priority: "high", state: "sent", attempts: 1,
      nextAttemptAt: new Date(nowMs).toISOString(), idempotencyKey: `human-handoff:${call.id}:urgent:email`, providerReceipt: "r", lastError: null, createdAt: new Date(nowMs).toISOString(), sentAt: new Date(nowMs).toISOString(),
    });
    const backup = new EmergencyBackup(store, clock, { publicBaseUrl: "https://front-office.example", emailAvailable: true });
    await backup.start(call);
    minutes(3);
    await backup.runOnce();
    await backup.backupCallFailed(tenantId, call.id, 1);
    // A second report of the same failed attempt changes nothing.
    await backup.backupCallFailed(tenantId, call.id, 1);
    minutes(0.9);
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 0 });
    minutes(0.1);
    expect(await backup.runOnce()).toEqual({ calledBackup: 1, flagged: 0 });
    expect(backupCalls(store).map((item) => item.idempotencyKey)).toEqual([`backup-call:${call.id}:1:${person.addedAt}`, `backup-call:${call.id}:2:${person.addedAt}`]);
    await backup.backupCallFailed(tenantId, call.id, 2);
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 1 });
    expect(backupCalls(store)).toHaveLength(2);
    const followup = (await store.getEmergencyFollowup(call.id))!;
    expect(followup).toMatchObject({ status: "nobody", dueAt: null });
    expect(followup.timeline.map((entry) => entry.kind)).toEqual(["alerted", "backup_called", "backup_no_answer", "backup_called", "backup_no_answer", "nobody"]);
    const email = [...store.notifications.values()].find((item) => item.idempotencyKey === `emergency-nobody:${call.id}:email`)!;
    expect(email.destinationRef).toBe("email:owner@example.test");
    expect(email.body).toMatch(/^Subject: Nobody picked this up: Otto: URGENT - Casey wants you\n/);
    expect(email.body).toContain("Otto alerted you and called Dana, and nobody said they had it.");
    // Flagged until someone has it: never closed by itself, and one email only.
    minutes(120);
    await backup.runOnce();
    expect(await store.listOpenEmergencyFollowups(tenantId, 10)).toHaveLength(1);
    expect([...store.notifications.values()].filter((item) => item.idempotencyKey.startsWith("emergency-nobody:"))).toHaveLength(1);
    await backup.acknowledge(tenantId, call.id, { how: "button", by: null });
    expect(await store.listOpenEmergencyFollowups(tenantId, 10)).toHaveLength(0);
  });

  it("flags it when the backup picks up and presses nothing", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    await agreed(store, tenantId);
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    const backup = new EmergencyBackup(store, clock);
    await backup.start(call);
    minutes(3);
    await backup.runOnce();
    await backup.backupAnswered(tenantId, call.id, 1);
    await backup.backupNoPress(tenantId, call.id, 1);
    // At once, not on the next sweep.
    expect(await store.getEmergencyFollowup(call.id)).toMatchObject({ status: "nobody", dueAt: null });
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 0 });
    // Answered calls are never retried.
    expect(backupCalls(store)).toHaveLength(1);
  });

  it("survives a restart between the alert and the end of the wait (the due time is in the store)", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    await agreed(store, tenantId, 5);
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    await new EmergencyBackup(store, clock).start(call);
    // The process that queued it is gone; a new one (another replica, or after a deploy) only reads the store.
    minutes(5);
    expect(await new EmergencyBackup(store, clock).runOnce()).toEqual({ calledBackup: 1, flagged: 0 });
    expect(await new EmergencyBackup(store, clock).runOnce()).toEqual({ calledBackup: 0, flagged: 0 });
    expect(backupCalls(store)).toHaveLength(1);
  });

  it("stops using a backup who presses 9 or is removed, tells the owner, and still flags the emergency", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    const person = await agreed(store, tenantId);
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    const backup = new EmergencyBackup(store, clock, { publicBaseUrl: "https://front-office.example", emailAvailable: true });
    await backup.start(call);
    minutes(3);
    await backup.runOnce();
    await backup.backupAnswered(tenantId, call.id, 1);
    await backup.backupStopped(tenantId, { callId: call.id, stamp: person.addedAt });
    expect(await readBackup(store, tenantId)).toBeNull();
    expect(await store.getIntegrationSecret(tenantId, "notifications", "emergency_backup_log")).toContain("keypad");
    const told = [...store.notifications.values()].find((item) => item.idempotencyKey.startsWith("backup-stopped:"))!;
    expect(told.channel).toBe("email");
    expect(told.body).toMatch(/^Subject: Dana is no longer your backup/);
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 1 });

    // Removed in Settings before the wait ended: nobody to call, so it is flagged for the owner, never dropped.
    const next = await agreed(store, tenantId);
    const second = emergencyCall(tenantId);
    await store.saveCall(second);
    await backup.start(second);
    await removeBackup(store, tenantId, { at: new Date(nowMs).toISOString(), source: "owner" });
    // A late keypad webhook for an old backup never removes a newer one.
    await saveBackup(store, tenantId, { name: "Robin", phone: "+15555550124", waitMinutes: 3, at: new Date(nowMs + 1).toISOString() });
    expect(await removeBackup(store, tenantId, { at: new Date(nowMs).toISOString(), source: "keypad", stamp: next.addedAt })).toBeNull();
    expect(await readBackup(store, tenantId)).toMatchObject({ name: "Robin", agreedAt: null });
    minutes(3);
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 1 });
    expect((await store.getEmergencyFollowup(second.id))!.timeline.map((entry) => entry.kind)).toEqual(["alerted", "no_backup", "nobody"]);
  });

  it("changes nothing for a shop without a backup: no follow-up, and the owner's alert call reads as before", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    await store.saveIntegrationSecret(tenantId, "notifications", OWNER_CALL_CONSENT_KEY, JSON.stringify({ at: new Date(nowMs).toISOString(), phone: OWNER_MOBILE }));
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example", { urgentCallAvailable: true });
    await service.queueHumanHandoff({ tenantId, providerCallId: "no-backup-1", fromNumber: "+15555550142", callerName: "Casey Example", problemDescription: "Gas smell in the kitchen", urgent: { emergency: true, severity: "life_safety", score: 1, evidence: ["gas smell"], immediateInstruction: null } });
    const call = await store.getCallByProviderId("no-backup-1");
    expect(call).not.toBeNull();
    expect(await store.getEmergencyFollowup(call!.id)).toBeNull();
    expect([...store.notifications.values()].filter((item) => item.channel === "voice").map((item) => item.idempotencyKey)).toEqual([`urgent-owner-call:${call!.id}`]);

    // With an agreed backup, the same emergency starts the wait.
    await agreed(store, tenantId);
    await service.queueHumanHandoff({ tenantId, providerCallId: "with-backup-1", fromNumber: "+15555550142", callerName: "Casey Example", problemDescription: "Gas smell in the kitchen", urgent: { emergency: true, severity: "life_safety", score: 1, evidence: ["gas smell"], immediateInstruction: null } });
    const withBackup = (await store.getCallByProviderId("with-backup-1"))!;
    expect(await store.getEmergencyFollowup(withBackup.id)).toMatchObject({ status: "waiting", waitMinutes: 3 });
  });

  it("ignores a replaced backup's late \"stop\": the current backup and the emergency carry on", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    const dana = await agreed(store, tenantId);
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    const backup = new EmergencyBackup(store, clock, { publicBaseUrl: "https://front-office.example", emailAvailable: true });
    await backup.start(call);
    minutes(1);
    const robin = await saveBackup(store, tenantId, { name: "Robin", phone: "+15555550124", waitMinutes: 3, at: new Date(nowMs).toISOString() });
    await recordBackupAgreement(store, tenantId, { stamp: robin.person.addedAt, at: new Date(nowMs).toISOString(), callControlId: null });
    await backup.backupStopped(tenantId, { callId: call.id, stamp: dana.addedAt });
    expect(await readBackup(store, tenantId)).toMatchObject({ name: "Robin" });
    expect((await store.getEmergencyFollowup(call.id))!.timeline.map((entry) => entry.kind)).toEqual(["alerted"]);
    expect([...store.notifications.values()].some((item) => item.idempotencyKey.startsWith("backup-stopped:"))).toBe(false);
    minutes(2);
    expect(await backup.runOnce()).toEqual({ calledBackup: 1, flagged: 0 });
    expect(backupCalls(store)[0]!.destinationRef).toBe(`emergency-backup:alert:1:${robin.person.addedAt}`);
  });

  it("keeps a flagged emergency due until its email is queued, so a failure or crash never loses it", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    await agreed(store, tenantId);
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    const backup = new EmergencyBackup(store, clock, { publicBaseUrl: "https://front-office.example", emailAvailable: true });
    await backup.start(call);
    await removeBackup(store, tenantId, { at: new Date(nowMs).toISOString(), source: "owner" });
    const enqueue = store.enqueueNotification.bind(store);
    let fail = true;
    store.enqueueNotification = async (item) => {
      if (fail && item.idempotencyKey.startsWith("emergency-nobody:")) { fail = false; throw new Error("database blip"); }
      return enqueue(item);
    };
    minutes(3);
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 1 });
    expect(await store.getEmergencyFollowup(call.id)).toMatchObject({ status: "nobody", nobodyEmailed: false });
    expect((await store.getEmergencyFollowup(call.id))!.dueAt).not.toBeNull();
    minutes(1);
    await backup.runOnce();
    expect(await store.getEmergencyFollowup(call.id)).toMatchObject({ status: "nobody", nobodyEmailed: true, dueAt: null });
    expect([...store.notifications.values()].filter((item) => item.idempotencyKey.startsWith("emergency-nobody:"))).toHaveLength(1);
    // A crash after saving "nobody" but before the email: the next sweep queues it, once.
    const second = emergencyCall(tenantId);
    await store.saveCall(second);
    await store.insertEmergencyFollowup({ ...(await store.getEmergencyFollowup(call.id))!, callId: second.id, status: "nobody", nobodyEmailed: false, dueAt: new Date(nowMs).toISOString() });
    await backup.runOnce();
    await backup.runOnce();
    expect([...store.notifications.values()].filter((item) => item.idempotencyKey === `emergency-nobody:${second.id}:email`)).toHaveLength(1);
  });

  it("never puts a caller's phone number in a push, an email subject or the backup's call", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    await agreed(store, tenantId);
    await store.saveIntegrationSecret(tenantId, "push", "subscriptions", JSON.stringify([{ endpoint: "https://push.example/1", p256dh: "x", auth: "y" }]));
    const call = { ...emergencyCall(tenantId), fields: { ...fields, callerName: "Casey 2025550123", problemDescription: "Burst pipe, call me back at 202-555-0123 asap" } };
    await store.saveCall(call);
    const backup = new EmergencyBackup(store, clock, { publicBaseUrl: "https://front-office.example", emailAvailable: true, pushAvailable: true });
    await backup.start(call);
    minutes(3);
    await backup.runOnce();
    const speech = backupCalls(store)[0]!.body;
    expect(speech).not.toMatch(/\d{3}/);
    expect(speech).toContain("Burst pipe, call me back at");
    await backup.backupGotIt(tenantId, call.id);
    const texts = [...store.notifications.values()].filter((item) => item.channel !== "voice").map((item) => item.body);
    for (const body of texts) expect(body).not.toMatch(/555.?0123/);
    // The owner-only email (no earlier alert email to resend) too.
    const other = { ...call, id: randomUUID(), providerCallId: `x:${randomUUID()}` };
    await store.saveCall(other);
    await backup.start(other);
    await removeBackup(store, tenantId, { at: new Date(nowMs).toISOString(), source: "owner" });
    minutes(3);
    await backup.runOnce();
    const email = [...store.notifications.values()].find((item) => item.idempotencyKey === `emergency-nobody:${other.id}:email`)!;
    expect(email.body.split("\n")[0]).toBe("Subject: Nobody picked this up: emergency from Casey");
    expect(email.body).not.toMatch(/555.?0123/);
  });

  it("closes a follow-up quietly when its call is gone, with no email", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    await agreed(store, tenantId);
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    const backup = new EmergencyBackup(store, clock, { publicBaseUrl: "https://front-office.example", emailAvailable: true });
    await backup.start(call);
    // The call record goes (deleted) while its follow-up is still waiting.
    store.calls.delete(call.id);
    minutes(3);
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 0 });
    expect(await store.getEmergencyFollowup(call.id)).toBeNull();
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 0 });
    expect(store.notifications.size).toBe(0);
    // With the store's own delete, the follow-up goes with the call.
    const second = emergencyCall(tenantId);
    await store.saveCall(second);
    await backup.start(second);
    await store.deleteCall(tenantId, second.id);
    expect(await store.getEmergencyFollowup(second.id)).toBeNull();
  });

  it("labels Save plainly unless saving places a call", () => {
    expect(backupSaveLabel(null, "(555) 555-0123")).toBe("Save and call them");
    expect(backupSaveLabel({ phone: "(555) 555-0123" }, "555-555-0123")).toBe("Save");
    expect(backupSaveLabel({ phone: "(555) 555-0123" }, "(555) 555-0124")).toBe("Save and call them");
    expect(backupSaveLabel({ phone: "(555) 555-0123" }, "")).toBe("Save");
  });

  it("reads the town from an address", () => {
    expect(townOf("12 Test Lane, Sampletown, FL 34000")).toBe("Sampletown");
    expect(townOf("12 Test Lane, Sampletown, Florida")).toBe("Sampletown");
    expect(townOf("12 Test Lane")).toBeNull();
    expect(backupAlertSpeech({ shop: "Sample Plumbing", ownerFirstName: null, call: { fields: { ...fields, callerName: null, address: null, problemDescription: "" }, emergency: null } }))
      .toBe("This is Otto, the virtual assistant for Sample Plumbing. An emergency call came in and the owner hasn't picked it up.");
  });
});

describe("backup for emergencies: the calls", () => {
  it("dials only an agreed, unchanged backup, once, on the owner-alert connection", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    const posted: Array<Record<string, unknown>> = [];
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      posted.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ data: { call_control_id: `v3:backup-${posted.length}` } }), { status: 200 });
    }) as unknown as typeof fetch;
    const backup = new EmergencyBackup(store, clock);
    const options = { apiKey: "KEY", connectionId: "check-connection", from: "+15555550199", webhookUrl: "https://front-office.example/webhooks/telnyx", clock, fetcher, guard: backupDialGuard(store, backup) };
    const sender = new TelnyxBackupCallSender(options);
    // The confirmation call goes out before they agree, once per request.
    const { person } = await saveBackup(store, tenantId, { name: "Dana", phone: BACKUP_MOBILE, waitMinutes: 3, at: new Date(nowMs).toISOString() });
    const confirm = backupCallNotification({ tenantId, callId: null, kind: "confirm", attempt: 1, stamp: person.addedAt, speech: "This is Otto, the virtual assistant for Sample Plumbing.", now: new Date(nowMs).toISOString(), key: "backup-confirm:1" });
    await sender.send(confirm);
    await expect(sender.send(confirm)).rejects.toThrow("already dialed");
    expect(posted[0]).toMatchObject({ connection_id: "check-connection", to: BACKUP_MOBILE, from: "+15555550199", webhook_url: "https://front-office.example/webhooks/telnyx" });
    expect(backupCallState(posted[0]!.client_state)).toMatchObject({ tenantId, callId: null, kind: "confirm", stamp: person.addedAt, phase: "dial" });
    await recordBackupAgreement(store, tenantId, { stamp: person.addedAt, at: new Date(nowMs).toISOString(), callControlId: "v3:backup-1" });
    // An emergency reaches the backup call: dialed once, with the call and attempt in its state.
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    await backup.start(call);
    minutes(3);
    await backup.runOnce();
    const queued = backupCalls(store)[0]!;
    await sender.send(queued);
    expect(backupCallState(posted[1]!.client_state)).toMatchObject({ callId: call.id, kind: "alert", attempt: 1 });
    expect((await store.getEmergencyFollowup(call.id))!.dial).toMatchObject({ attempt: 1, callControlId: "v3:backup-2", claims: 1 });
    await expect(sender.send(queued)).rejects.toThrow("already dialed");
    expect(posted).toHaveLength(2);
  });

  it("re-checks the backup and the emergency under the owner's locks right before dialing (removed, replaced, or acknowledged)", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    await agreed(store, tenantId);
    const posted: string[] = [];
    let duringDial: (() => Promise<unknown>) | null = null;
    let finishedDuringDial = false;
    const fetcher = (async (_url: string, init?: RequestInit) => {
      posted.push(String(JSON.parse(String(init?.body)).to));
      // The owner removes the backup while the request is in flight: that waits for the dial to finish.
      if (duringDial) { const pending = duringDial(); await new Promise((resolve) => setTimeout(resolve, 20)); finishedDuringDial = await Promise.race([pending.then(() => true), Promise.resolve(false)]); }
      return new Response(JSON.stringify({ data: { call_control_id: `v3:${posted.length}` } }), { status: 200 });
    }) as unknown as typeof fetch;
    const backup = new EmergencyBackup(store, clock, { publicBaseUrl: "https://front-office.example", emailAvailable: true });
    const sender = new TelnyxBackupCallSender({ apiKey: "KEY", connectionId: "c", from: "+15555550199", webhookUrl: "https://front-office.example/webhooks/telnyx", clock, fetcher, guard: backupDialGuard(store, backup) });
    const emergency = async () => { const call = emergencyCall(tenantId); await store.saveCall(call); await backup.start(call); minutes(3); await backup.runOnce(); return { call, queued: backupCalls(store).filter((item) => item.callId === call.id).at(-1)! }; };

    // Removed after the call was queued, before it went out: never dialed, no "didn't pick up", no retry, back to the owner.
    const first = await emergency();
    await removeBackup(store, tenantId, { at: new Date(nowMs).toISOString(), source: "owner" });
    await expect(sender.send(first.queued)).rejects.toThrow("removed or changed");
    expect(posted).toHaveLength(0);
    let followup = (await store.getEmergencyFollowup(first.call.id))!;
    expect(followup).toMatchObject({ status: "waiting", backupAttempts: 0, backupCall: "none" });
    expect(followup.timeline.map((entry) => entry.kind)).toEqual(["alerted"]);
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 1 });
    followup = (await store.getEmergencyFollowup(first.call.id))!;
    expect(followup.timeline.map((entry) => entry.kind)).toEqual(["alerted", "no_backup", "nobody"]);
    expect(followup.nobodyEmailed).toBe(true);

    // Replaced by another agreed backup before it went out: the old number is never rung; the new backup is.
    await agreed(store, tenantId);
    const second = await emergency();
    minutes(0.01);
    const robin = await saveBackup(store, tenantId, { name: "Robin", phone: "+15555550124", waitMinutes: 3, at: new Date(nowMs).toISOString() });
    await recordBackupAgreement(store, tenantId, { stamp: robin.person.addedAt, at: new Date(nowMs).toISOString(), callControlId: null });
    await expect(sender.send(second.queued)).rejects.toThrow("removed or changed");
    expect(await backup.runOnce()).toEqual({ calledBackup: 1, flagged: 0 });
    await sender.send(backupCalls(store).filter((item) => item.callId === second.call.id).at(-1)!);
    expect(posted).toEqual(["+15555550124"]);

    // Acknowledged while its notification was already claimed for sending: the sender's own check stops it.
    const third = await emergency();
    await store.saveNotification({ ...third.queued, state: "sending" });
    await backup.acknowledge(tenantId, third.call.id, { how: "button", by: null });
    await expect(sender.send(third.queued)).rejects.toThrow("handled or moved on");
    expect(posted).toHaveLength(1);

    // A removal that arrives mid-dial waits for the dial's record, so it never races the provider request.
    const fourth = await emergency();
    duringDial = () => removeBackup(store, tenantId, { at: new Date(nowMs).toISOString(), source: "owner" });
    await sender.send(fourth.queued);
    expect(finishedDuringDial).toBe(false);
    expect(await readBackup(store, tenantId)).toBeNull();
  });

  it("retries a dial lost between its claim and the provider request once, after 30 s, and never twice", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    const person = await agreed(store, tenantId);
    const posted: string[] = [];
    const fetcher = (async (_url: string, init?: RequestInit) => {
      posted.push(String(JSON.parse(String(init?.body)).to));
      return new Response(JSON.stringify({ data: { call_control_id: `v3:${posted.length}` } }), { status: 200 });
    }) as unknown as typeof fetch;
    const backup = new EmergencyBackup(store, clock);
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    await backup.start(call);
    minutes(3);
    await backup.runOnce();
    // The process died right after saving the claim and before the request: the claim is there, no call id.
    const claimed = (await store.getEmergencyFollowup(call.id))!;
    await store.saveEmergencyFollowup({ ...claimed, dial: { attempt: 1, claimedAt: new Date(nowMs).toISOString(), callControlId: null, claims: 1 }, dueAt: new Date(nowMs + 45_000).toISOString() });
    const next = new EmergencyBackup(store, clock);
    const sender = new TelnyxBackupCallSender({ apiKey: "KEY", connectionId: "c", from: "+15555550199", webhookUrl: "https://x.example/w", clock, fetcher, guard: backupDialGuard(store, next) });
    // The outbox redelivers within 30 s: not yet (it may still be in flight).
    minutes(0.25);
    await expect(sender.send(backupCalls(store)[0]!)).rejects.toThrow("moments ago");
    // The sweep finds the claim stale with no provider call id: one more try of the same attempt.
    minutes(0.5);
    expect(await next.runOnce()).toEqual({ calledBackup: 1, flagged: 0 });
    const again = backupCalls(store).find((item) => item.idempotencyKey === `backup-call:${call.id}:1:${person.addedAt}:again`)!;
    await sender.send(again);
    expect(posted).toEqual([BACKUP_MOBILE]);
    // Never a third dial for this attempt, whatever is redelivered.
    await expect(sender.send(again)).rejects.toThrow("already dialed");
    await expect(sender.send(backupCalls(store)[0]!)).rejects.toThrow("already dialed");
    expect(posted).toHaveLength(1);
  });

  it("never redials a claimed call the provider already reported (a webhook arrived)", async () => {
    nowMs = start;
    const store = new InMemoryStore();
    const tenantId = await shop(store);
    await agreed(store, tenantId);
    const backup = new EmergencyBackup(store, clock);
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    await backup.start(call);
    minutes(3);
    await backup.runOnce();
    const followup = (await store.getEmergencyFollowup(call.id))!;
    await store.saveEmergencyFollowup({ ...followup, dial: { attempt: 1, claimedAt: new Date(nowMs).toISOString(), callControlId: null, claims: 1 }, dueAt: new Date(nowMs + 45_000).toISOString() });
    await backup.backupCallSeen(tenantId, call.id, 1, "v3:seen");
    minutes(1);
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 0 });
    expect(backupCalls(store).some((item) => item.idempotencyKey.endsWith(":again"))).toBe(false);
  });

  it("offers the owner \"press 1\" only while a backup is waiting on the emergency, and reports a failed dial", async () => {
    const posted: Array<Record<string, unknown>> = [];
    const fetcher = (async (_url: string, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ data: { call_control_id: "v3:owner" } }), { status: posted.length === 3 ? 503 : 200 });
    }) as unknown as typeof fetch;
    const claims = new InMemoryStore();
    const failed: string[] = [];
    const sender = new TelnyxOwnerCallSender({
      apiKey: "KEY", connectionId: "check-connection", from: "+15555550199", webhookUrl: "https://front-office.example/webhooks/telnyx", clock, fetcher,
      resolveDestination: async () => OWNER_MOBILE, claimDial: (key) => claims.claimWebhook(key), hasConsent: async () => true,
      offerAck: async (_tenantId, callId) => callId === "with-backup", onDialFailed: async (_tenantId, callId) => { failed.push(callId); },
    });
    const note = (callId: string) => urgentOwnerCallNotification({ tenantId: "shop", callId, speech: "Otto here: urgent call.", now: new Date(nowMs).toISOString() });
    await sender.send(note("no-backup"));
    await sender.send(note("with-backup"));
    expect(ownerAlertState(posted[0]!.client_state)).toEqual({ tenantId: "shop", speech: "Otto here: urgent call.", phase: "dial", callId: "no-backup" });
    expect(ownerAlertState(posted[1]!.client_state)).toEqual({ tenantId: "shop", speech: "Otto here: urgent call.", phase: "dial", callId: "with-backup", offerAck: true });
    await expect(sender.send(note("refused"))).rejects.toBeInstanceOf(NotificationHeldError);
    expect(failed).toEqual(["refused"]);
  });
});

describe("backup for emergencies: Settings, the call card and the webhooks", () => {
  let server: Server | null = null;
  afterEach(async () => { if (server) await new Promise<void>((resolve) => server!.close(() => resolve())); server = null; });

  it("saves a backup, calls them to agree, and runs an emergency through press 1, the call card and press 9", async () => {
    nowMs = start;
    const keys = generateKeyPairSync("ed25519");
    const rawPublicKey = (keys.publicKey.export({ type: "spki", format: "der" }) as Buffer).subarray(-32).toString("base64");
    const actions: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetcher = (async (input: string | URL, init?: RequestInit) => {
      actions.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify({ data: { result: "ok" } }), { status: 200 });
    }) as typeof fetch;
    const env = loadEnvironment({
      NODE_ENV: "production", DEMO_MODE: "false", PUBLIC_BASE_URL: "https://front-office.example",
      ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", SESSION_SIGNING_KEY: "session-signing-key-abcdefghijklmnopqrstuvwxyz",
      DATABASE_URL: "postgresql://synthetic", DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
      TELNYX_API_KEY: "KEY_synthetic", TELNYX_PUBLIC_KEY: rawPublicKey, TELNYX_FROM_NUMBER: "+15555550199", TELNYX_CHECK_CONNECTION_ID: "check-connection",
    });
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined, fetcher }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    const base = `http://127.0.0.1:${address.port}`;
    const signup = await fetch(`${base}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Sample Plumbing", email: "backup@owner.example", password: "synthetic-password-42", consent: "yes", phone: "5555550100" }) });
    const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const tenantId = (await store.getOwnerAccountByEmail("backup@owner.example"))!.tenantId;
    type Settings = { csrf: string; backup: { available: boolean; person: null | { name: string; phone: string; waitMinutes: number; agreed: boolean } } };
    const settings = await (await fetch(`${base}/api/app/settings`, { headers: { cookie } })).json() as Settings;
    expect(settings.backup).toMatchObject({ available: true, person: null, waitChoices: [2, 3, 5, 10], defaultWait: 3 });
    const api = (path: string, method: string, body: unknown = {}) => fetch(`${base}${path}`, { method, headers: { cookie, "content-type": "application/json", "x-csrf-token": settings.csrf }, body: JSON.stringify(body) });

    // Bad input names the fix; the owner's own mobile is refused.
    expect(await (await api("/api/app/alerts/backup", "POST", { name: "Dana", phone: "555", waitMinutes: 3 })).json()).toMatchObject({ error: expect.stringContaining("valid US mobile") });
    expect((await api("/api/app/alerts/backup", "POST", { name: "Dana", phone: "(555) 555-0100", waitMinutes: 3 })).status).toBe(400);
    expect((await api("/api/app/alerts/backup", "POST", { name: "Dana", phone: "(555) 555-0123", waitMinutes: 7 })).status).toBe(400);
    const saved = await (await api("/api/app/alerts/backup", "POST", { name: "Dana", phone: "(555) 555-0123", waitMinutes: 5 })).json() as Settings;
    expect(saved.backup.person).toEqual({ name: "Dana", phone: "(555) 555-0123", waitMinutes: 5, agreed: false, agreedAt: null });
    const confirm = [...store.notifications.values()].find((item) => item.idempotencyKey.startsWith("backup-confirm:"))!;
    expect(confirm).toMatchObject({ channel: "voice", callId: null });
    expect(confirm.body).toBe("This is Otto, the virtual assistant for Sample Plumbing. The owner listed you as the backup for emergency calls.");
    const person = (await readBackup(store, tenantId))!;
    // Not agreed yet, same number, a new name or wait: a plain save, no second call (the button says "Save").
    const queuedBefore = store.notifications.size;
    expect((await (await api("/api/app/alerts/backup", "POST", { name: "Dana R", phone: "(555) 555-0123", waitMinutes: 5 })).json() as Settings).backup.person).toMatchObject({ name: "Dana R", agreed: false });
    expect(store.notifications.size).toBe(queuedBefore);
    await api("/api/app/alerts/backup", "POST", { name: "Dana", phone: "(555) 555-0123", waitMinutes: 5 });

    const post = (state: string, eventType: string, id: string, digits?: string, extra: Record<string, unknown> = {}) => {
      const body = JSON.stringify({ data: { record_type: "event", event_type: eventType, id, occurred_at: new Date(nowMs).toISOString(), payload: { call_control_id: "v3:backup-1", client_state: state, ...(digits === undefined ? {} : { digits }), ...extra } } });
      const timestamp = String(Math.floor(nowMs / 1_000));
      return fetch(`${base}/webhooks/telnyx`, { method: "POST", headers: { "content-type": "application/json", "telnyx-timestamp": timestamp, "telnyx-signature-ed25519": sign(null, Buffer.from(`${timestamp}|${body}`), keys.privateKey).toString("base64") }, body });
    };
    const backupState = (fields: Partial<BackupCallState>) => backupCallClientState({ tenantId, callId: null, kind: "confirm", attempt: 1, stamp: person.addedAt, speech: confirm.body, phase: "dial", ...fields });

    // The confirmation call: the words and "Press 1 to agree"; hanging up leaves them waiting to agree.
    expect((await post(backupState({}), "call.answered", "evt-confirm-answered")).status).toBe(200);
    expect(actions.at(-1)!.url).toMatch(/\/actions\/gather_using_speak$/);
    expect(String(actions.at(-1)!.body.payload)).toContain("Press 1 to agree, or just hang up.");
    expect(actions.at(-1)!.body.valid_digits).toBe("1");
    await post(backupState({ phase: "gather" }), "call.gather.ended", "evt-confirm-none", "");
    expect((await readBackup(store, tenantId))!.agreedAt).toBeNull();
    await post(backupState({ phase: "gather" }), "call.gather.ended", "evt-confirm-1", "1");
    expect((await readBackup(store, tenantId))!.agreedHow).toEqual({ method: "keypad", callControlId: "v3:backup-1" });
    expect(((await (await fetch(`${base}/api/app/settings`, { headers: { cookie } })).json()) as Settings).backup.person).toMatchObject({ agreed: true });
    // A new wait keeps the agreement; nothing is called again.
    const before = store.notifications.size;
    expect((await (await api("/api/app/alerts/backup", "POST", { name: "Dana", phone: "5555550123", waitMinutes: 2 })).json() as Settings).backup.person).toMatchObject({ agreed: true, waitMinutes: 2 });
    expect(store.notifications.size).toBe(before);

    // An emergency: the owner's alert call offers press 1 while the backup waits. The owner answers, listens and hangs
    // up without a key (the hang-up still carries the "dial" state): not a yes and not a failure, the wait runs on.
    const call = emergencyCall(tenantId);
    await store.saveCall(call);
    const backup = new EmergencyBackup(store, clock);
    await backup.start(call);
    const ownerState = (phase: OwnerAlertState["phase"]) => ownerAlertClientState({ tenantId, speech: "Otto here: urgent call from Casey.", phase, callId: call.id, offerAck: true });
    await post(ownerState("dial"), "call.answered", "evt-owner-answered");
    expect(String(actions.at(-1)!.body.payload)).toMatch(/If you've got it, press 1\. To stop these calls, press 9\.$/);
    expect(actions.at(-1)!.body.valid_digits).toBe("19");
    await post(ownerState("dial"), "call.hangup", "evt-owner-hangup");
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 0 });
    expect(await store.getEmergencyFollowup(call.id)).toMatchObject({ status: "waiting", ownerCallAnswered: true });
    minutes(2);
    expect(await backup.runOnce()).toEqual({ calledBackup: 1, flagged: 0 });
    const alertBody = backupCalls(store)[0]!.body;
    const alertState = (phase: BackupCallState["phase"]) => backupState({ callId: call.id, kind: "alert", speech: alertBody, phase });
    await post(alertState("dial"), "call.answered", "evt-alert-answered");
    expect(String(actions.at(-1)!.body.payload)).toMatch(/If you've got it, press 1 and I'll let the owner know\. To stop these calls, press 9\.$/);
    await post(alertState("gather"), "call.gather.ended", "evt-alert-1", "1");
    expect(String(actions.at(-1)!.body.payload)).toBe("Thanks. I'll let the owner know you've got it. Goodbye.");
    // The call card's timeline and the dashboard.
    const dashboard = await (await fetch(`${base}/api/app/dashboard`, { headers: { cookie } })).json() as { emergencies: Array<{ callId: string; state: string; open: boolean; timeline: Array<{ text: string }> }> };
    expect(dashboard.emergencies.find((item) => item.callId === call.id)).toMatchObject({ state: "got_it", open: false });
    expect(dashboard.emergencies.find((item) => item.callId === call.id)!.timeline.map((entry) => entry.text)).toEqual(["Otto alerted you", "No answer, Otto called Dana", "Dana’s got it"]);

    // The owner's alert call rings out unanswered: the backup is called now. The backup answers, then hangs up during
    // the prompt without a key: "Nobody picked this up" at once, no retry.
    const rangOut = emergencyCall(tenantId);
    await store.saveCall(rangOut);
    await backup.start(rangOut);
    const rangOutOwner = ownerAlertClientState({ tenantId, speech: "Otto here: urgent call from Casey.", phase: "dial", callId: rangOut.id, offerAck: true });
    await post(rangOutOwner, "call.hangup", "evt-rangout-hangup", undefined, { hangup_cause: "timeout" });
    expect(await backup.runOnce()).toEqual({ calledBackup: 1, flagged: 0 });
    const rangOutState = (phase: BackupCallState["phase"]) => backupState({ callId: rangOut.id, kind: "alert", speech: "This is Otto.", phase });
    await post(rangOutState("dial"), "call.answered", "evt-rangout-backup-answered");
    await post(rangOutState("gather"), "call.hangup", "evt-rangout-backup-hangup", undefined, { hangup_cause: "normal_clearing" });
    expect(await store.getEmergencyFollowup(rangOut.id)).toMatchObject({ status: "nobody", backupAttempts: 1 });
    expect((await store.getEmergencyFollowup(rangOut.id))!.timeline.map((entry) => entry.kind)).toEqual(["alerted", "owner_call_failed", "backup_called", "nobody"]);
    await backup.acknowledge(tenantId, rangOut.id, { how: "button", by: null });

    // A second emergency: opening the call in the app is the owner having it.
    const opened = emergencyCall(tenantId);
    await store.saveCall(opened);
    await backup.start(opened);
    const detail = await (await fetch(`${base}/api/app/calls/${opened.id}`, { headers: { cookie } })).json() as { emergency: { state: string; timeline: Array<{ text: string }> } };
    expect(detail.emergency).toMatchObject({ state: "got_it" });
    expect(detail.emergency.timeline.at(-1)!.text).toBe("You opened it");
    minutes(30);
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 0 });

    // A third: "I've got it" on the card; another shop's call is not found.
    const third = emergencyCall(tenantId);
    await store.saveCall(third);
    await backup.start(third);
    expect(await (await api(`/api/app/calls/${third.id}/got-it`, "POST")).json()).toMatchObject({ emergency: { state: "got_it", open: false } });
    const elsewhere = emergencyCall("shop_elsewhere");
    await store.saveCall(elsewhere);
    expect((await api(`/api/app/calls/${elsewhere.id}/got-it`, "POST")).status).toBe(404);

    // A fourth: Done on the call counts too.
    const fourth = emergencyCall(tenantId);
    await store.saveCall(fourth);
    await store.saveCallbackTask({ id: randomUUID(), tenantId, callId: fourth.id, ownerRef: "owner", reason: "Call back now", priority: "high", status: "open", dueAt: new Date(nowMs).toISOString(), completedAt: null, completionSource: null, ownerOutcome: null, bookedFor: null, createdAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString() } as never);
    await backup.start(fourth);
    expect((await api(`/api/app/calls/${fourth.id}/task`, "POST", { action: "complete" })).status).toBe(200);
    expect(await store.getEmergencyFollowup(fourth.id)).toMatchObject({ status: "handled", handledBy: "owner" });

    // A fifth: the backup presses 9 on the emergency call. They're removed, the owner is told, and it's flagged.
    const fifth = emergencyCall(tenantId);
    await store.saveCall(fifth);
    await backup.start(fifth);
    minutes(2);
    await backup.runOnce();
    const fifthState = (phase: BackupCallState["phase"]) => backupState({ callId: fifth.id, kind: "alert", attempt: 1, speech: "This is Otto.", phase });
    await post(fifthState("gather"), "call.gather.ended", "evt-fifth-9", "9");
    expect(String(actions.at(-1)!.body.payload)).toBe("Done. Otto won't call you about emergencies anymore. Goodbye.");
    expect(await readBackup(store, tenantId)).toBeNull();
    expect(await backup.runOnce()).toEqual({ calledBackup: 0, flagged: 1 });
    const flagged = await (await fetch(`${base}/api/app/dashboard`, { headers: { cookie } })).json() as { emergencies: Array<{ callId: string; state: string; open: boolean }> };
    expect(flagged.emergencies.find((item) => item.callId === fifth.id)).toMatchObject({ state: "nobody", open: true });

    // Remove in Settings works any time (and is a no-op when there is none).
    expect(await (await api("/api/app/alerts/backup", "DELETE")).json()).toMatchObject({ backup: { person: null } });
  });
});
