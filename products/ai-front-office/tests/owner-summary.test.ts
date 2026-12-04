import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { InMemoryStore } from "../src/adapters/in-memory.js";
import { ResendEmailAdapter, resendFrom } from "../src/adapters/resend.js";
import { demoEnvironment } from "../src/config/environment.js";
import { liveSinceLock, OwnerSummaryService } from "../src/application/owner-summary-service.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { CallRecord, CallbackTask, OutboxNotification } from "../src/domain/models.js";
import type { Clock } from "../src/ports.js";

class FixedClock implements Clock {
  constructor(private readonly value: Date) {}
  now(): Date { return new Date(this.value); }
}

describe("owner summaries", () => {
  it("queues one idempotent daily SMS and Sunday week-ahead email", async () => {
    const store = new InMemoryStore();
    const now = new Date("2026-11-22T13:05:00.000Z");
    const config = {
      ...createDemoConfig("shop-summary"),
      timezone: "America/New_York",
      ownerDailySmsEnabled: true,
      ownerDailySmsHour: 7,
      ownerWeeklyEmailEnabled: true,
      ownerWeeklyEmailHour: 8,
    };
    await store.createOwnerWorkspace({
      config,
      ownerPhone: "+15555550100",
      account: {
        id: "00000000-0000-4000-8000-000000000001", tenantId: config.tenantId,
        email: "owner@synthetic.example", displayName: "Synthetic Owner", passwordHash: "synthetic",
        status: "active", createdAt: "2026-11-01T12:00:00.000Z", updatedAt: "2026-11-01T12:00:00.000Z",
      },
    });
    const call = syntheticCall(config.tenantId, now);
    await store.saveCall(call);
    await store.saveCallbackTask(syntheticTask(config.tenantId, call.id, now));
    const service = new OwnerSummaryService(store, new FixedClock(now), "https://front-office.example");

    expect(await service.runOnce()).toEqual({ smsQueued: 1, emailQueued: 1 });
    expect(await service.runOnce()).toEqual({ smsQueued: 0, emailQueued: 0 });
    const notifications = [...store.notifications.values()];
    expect(notifications.map((item) => item.channel).sort()).toEqual(["email", "sms"]);
    expect(notifications.find((item) => item.channel === "sms")?.body).toBe([
      "Otto: Your morning recap",
      "",
      "1 to call back",
      "No visits in the next 24 hrs",
      "",
      "Open Otto: https://front-office.example/app",
    ].join("\n"));
    expect(notifications.find((item) => item.channel === "email")?.body).toContain("Subject: Your week ahead: ");
  });

  it("sends the included daily recap only to live, paying shops", async () => {
    const now = new Date("2026-11-22T13:05:00.000Z");
    const run = async (accountStatus: "active" | "pending_activation", subscriptionStatus: "active" | "trialing" | "canceled" | "past_due" | null) => {
      const store = new InMemoryStore();
      const config = { ...createDemoConfig("shop-recap"), timezone: "America/New_York", ownerDailySmsEnabled: true, ownerDailySmsHour: 7 };
      await store.createOwnerWorkspace({
        config,
        ownerPhone: "+15555550100",
        account: {
          id: "00000000-0000-4000-8000-000000000002", tenantId: config.tenantId,
          email: "recap@synthetic.example", displayName: "Synthetic Owner", passwordHash: "synthetic",
          status: accountStatus, createdAt: "2026-11-01T12:00:00.000Z", updatedAt: "2026-11-01T12:00:00.000Z",
        },
      });
      if (subscriptionStatus) {
        await store.saveSubscription({
          tenantId: config.tenantId, providerCustomerId: "cus_synthetic", providerSubscriptionId: "sub_synthetic", status: subscriptionStatus,
          currentPeriodEnd: null, providerEventCreatedAt: "2026-11-01T12:00:00.000Z", createdAt: "2026-11-01T12:00:00.000Z", updatedAt: "2026-11-01T12:00:00.000Z",
        });
      }
      return (await new OwnerSummaryService(store, new FixedClock(now), "https://front-office.example").runOnce()).smsQueued;
    };
    expect(await run("active", "active")).toBe(1);
    expect(await run("active", "trialing")).toBe(1);
    expect(await run("active", null)).toBe(1);
    expect(await run("active", "canceled")).toBe(0);
    expect(await run("active", "past_due")).toBe(0);
    expect(await run("pending_activation", null)).toBe(0);
  });

  it("new shops get the morning recap and the Sunday email on at 9 AM; the email waits for 9, email being set up and a paying shop", async () => {
    const defaults = createDemoConfig("shop-defaults");
    expect(defaults).toMatchObject({ ownerDailySmsEnabled: true, ownerDailySmsHour: 9, ownerWeeklyEmailEnabled: true, ownerWeeklyEmailHour: 9 });
    const run = async (at: string, options: { emailAvailable?: boolean; accountStatus?: "active" | "pending_activation"; phone?: string | null } = {}) => {
      const store = new InMemoryStore();
      const config = { ...createDemoConfig("shop-defaults"), timezone: "America/New_York" };
      await store.createOwnerWorkspace({
        config,
        ownerPhone: options.phone === undefined ? "+15555550100" : options.phone,
        account: {
          id: "00000000-0000-4000-8000-000000000007", tenantId: config.tenantId,
          email: "defaults@synthetic.example", displayName: "Synthetic Owner", passwordHash: "synthetic",
          status: options.accountStatus ?? "active", createdAt: "2026-11-01T12:00:00.000Z", updatedAt: "2026-11-01T12:00:00.000Z",
        },
      });
      return new OwnerSummaryService(store, new FixedClock(new Date(at)), "https://front-office.example", options.emailAvailable === undefined ? {} : { emailAvailable: options.emailAvailable }).runOnce();
    };
    // Sunday Nov 22, 8:05 AM Eastern: too early for either.
    expect(await run("2026-11-22T13:05:00.000Z")).toEqual({ smsQueued: 0, emailQueued: 0 });
    // 9:05 AM Eastern: both.
    expect(await run("2026-11-22T14:05:00.000Z")).toEqual({ smsQueued: 1, emailQueued: 1 });
    // A Monday: the recap only.
    expect(await run("2026-11-23T14:05:00.000Z")).toEqual({ smsQueued: 1, emailQueued: 0 });
    // No email set up on the server: the Sunday email waits; an unpaid signup gets neither.
    expect(await run("2026-11-22T14:05:00.000Z", { emailAvailable: false })).toEqual({ smsQueued: 1, emailQueued: 0 });
    expect(await run("2026-11-22T14:05:00.000Z", { accountStatus: "pending_activation" })).toEqual({ smsQueued: 0, emailQueued: 0 });
  });

  /** A paying shop. `liveSince`: what go-live stamped when the line turned on (null: live before stamping existed). */
  const liveShop = async (id: string, input: { accountAt: string; subscriptionAt: string | null; liveSince: string | null }) => {
    const store = new InMemoryStore();
    const config = { ...createDemoConfig(id), timezone: "America/New_York" };
    await store.createOwnerWorkspace({ config, ownerPhone: "+15555550100", account: { id: "00000000-0000-4000-8000-000000000032", tenantId: config.tenantId, email: `${id}@synthetic.example`, displayName: "Synthetic Owner", passwordHash: "synthetic", status: "active", createdAt: input.accountAt, updatedAt: input.accountAt } });
    if (input.subscriptionAt) await store.saveSubscription({ tenantId: config.tenantId, providerCustomerId: "cus_synthetic", providerSubscriptionId: "sub_synthetic", status: "active", currentPeriodEnd: null, providerEventCreatedAt: input.subscriptionAt, createdAt: input.accountAt, updatedAt: input.subscriptionAt });
    if (input.liveSince) await store.saveIntegrationSecret(config.tenantId, "owner-summary", "live_since", input.liveSince);
    const run = (at: string) => new OwnerSummaryService(store, new FixedClock(new Date(at)), "https://front-office.example").runOnce();
    return { store, tenantId: config.tenantId, run };
  };

  it("iPhone walk 12-03: a shop never gets a recap on the day its line turns on; its first one is the next day's", async () => {
    // Signed up, paid and went live at 1:05 PM Eastern on a Thursday, long after the 9 AM recap hour: the next run
    // used to send "Your daily recap / Nothing to call back" two minutes later.
    const shop = await liveShop("shop-day-one", { accountAt: "2026-12-03T18:01:00.000Z", subscriptionAt: "2026-12-03T18:04:00.000Z", liveSince: "2026-12-03T18:05:00.000Z" });
    expect(await shop.run("2026-12-03T18:07:00.000Z")).toEqual({ smsQueued: 0, emailQueued: 0 });
    expect(await shop.run("2026-12-04T03:55:00.000Z")).toEqual({ smsQueued: 0, emailQueued: 0 });
    // The next morning before the hour: still nothing. At 9:05 AM: the first recap, once, with the approved wording.
    expect(await shop.run("2026-12-04T13:05:00.000Z")).toEqual({ smsQueued: 0, emailQueued: 0 });
    expect(await shop.run("2026-12-04T14:05:00.000Z")).toEqual({ smsQueued: 1, emailQueued: 0 });
    expect(await shop.run("2026-12-04T15:05:00.000Z")).toEqual({ smsQueued: 0, emailQueued: 0 });
    expect([...shop.store.notifications.values()].find((item) => item.channel === "sms")?.body).toMatch(/^Otto: Your morning recap\n/);
  });

  it("review: paid yesterday but the line turned on today is still day one (the line turning on is what counts)", async () => {
    const shop = await liveShop("shop-live-today", { accountAt: "2026-12-01T15:00:00.000Z", subscriptionAt: "2026-12-02T18:05:00.000Z", liveSince: "2026-12-03T13:30:00.000Z" });
    expect((await shop.run("2026-12-03T14:05:00.000Z")).smsQueued).toBe(0);
    expect((await shop.run("2026-12-03T22:05:00.000Z")).smsQueued).toBe(0);
    expect((await shop.run("2026-12-04T14:05:00.000Z")).smsQueued).toBe(1);
  });

  it("review: an existing live shop whose subscription changed today (a renewal, a new card) keeps today's recap", async () => {
    // Live for weeks, before go-live stamped anything: read as long live, never treated as new.
    const renewed = await liveShop("shop-renewed-today", { accountAt: "2026-11-01T12:00:00.000Z", subscriptionAt: "2026-12-03T10:00:00.000Z", liveSince: null });
    expect((await renewed.run("2026-12-03T14:05:00.000Z")).smsQueued).toBe(1);
    // Nothing is written for it: a missing stamp simply reads as long live (only go-live ever writes one).
    expect(await renewed.store.getIntegrationSecret(renewed.tenantId, "owner-summary", "live_since")).toBeNull();
    // Stamped weeks ago and renewed today: the same.
    const stamped = await liveShop("shop-stamped-renewed", { accountAt: "2026-11-01T12:00:00.000Z", subscriptionAt: "2026-12-03T10:00:00.000Z", liveSince: "2026-11-01T12:10:00.000Z" });
    expect((await stamped.run("2026-12-03T14:05:00.000Z")).smsQueued).toBe(1);
    // A shop set up by hand, with no subscription and no stamp: the same.
    const byHand = await liveShop("shop-by-hand", { accountAt: "2026-12-03T12:00:00.000Z", subscriptionAt: null, liveSince: null });
    expect((await byHand.run("2026-12-03T14:05:00.000Z")).smsQueued).toBe(1);
    // The service never reads the subscription or the account to decide this.
    const source = readFileSync(new URL("../src/application/owner-summary-service.ts", import.meta.url), "utf8");
    expect(source.slice(source.indexOf("private async liveSince"), source.indexOf("private dashboardUrl"))).not.toMatch(/subscription|createdAt|updatedAt/);
  });

  it("go-live stamps it before the account reads as active, both under the recap's lock", () => {
    const app = readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8");
    const block = app.slice(app.indexOf("await dependencies.store.withLock(liveSinceLock(account.tenantId), async () => {"), app.indexOf("if (account.status !== \"active\") await announceLineLive("));
    expect(block.indexOf('if (account.status !== "active") await dependencies.store.saveIntegrationSecret(account.tenantId, "owner-summary", "live_since", now);')).toBeGreaterThan(0);
    expect(block.indexOf('await dependencies.store.updateOwnerAccountStatus(account.id, "active", now);')).toBeGreaterThan(block.indexOf('"live_since", now);'));
    expect(liveSinceLock("shop-a")).toBe("owner-live-since:shop-a");
  });

  it("review round 2, race 1: a line turning on while the recap runs keeps its stamp (never backfilled over) and gets no day-one recap", async () => {
    // Read as a live shop with no stamp; go-live's stamp lands just before the recap takes the lock.
    const shop = await liveShop("shop-race-activation", { accountAt: "2026-12-03T18:01:00.000Z", subscriptionAt: "2026-12-03T18:04:00.000Z", liveSince: null });
    const withLock = shop.store.withLock.bind(shop.store);
    const locks: string[] = [];
    shop.store.withLock = (async (key: string, task: () => Promise<unknown>) => {
      locks.push(key);
      await shop.store.saveIntegrationSecret(shop.tenantId, "owner-summary", "live_since", "2026-12-03T18:05:00.000Z");
      return withLock(key, task);
    }) as typeof shop.store.withLock;
    expect(await shop.run("2026-12-03T18:07:00.000Z")).toEqual({ smsQueued: 0, emailQueued: 0 });
    expect(await shop.store.getIntegrationSecret(shop.tenantId, "owner-summary", "live_since")).toBe("2026-12-03T18:05:00.000Z");
    expect(locks).toEqual([liveSinceLock(shop.tenantId)]);
    shop.store.withLock = withLock;
    // The next day: the first recap.
    expect((await shop.run("2026-12-04T14:05:00.000Z")).smsQueued).toBe(1);
  });

  it("review round 2, race 2: a shop suspended while the recap runs gets no text and no backfill stamp", async () => {
    const shop = await liveShop("shop-race-suspended", { accountAt: "2026-11-01T12:00:00.000Z", subscriptionAt: "2026-11-01T12:10:00.000Z", liveSince: null });
    const account = (await shop.store.getOwnerAccountByTenant(shop.tenantId))!;
    const withLock = shop.store.withLock.bind(shop.store);
    shop.store.withLock = (async (key: string, task: () => Promise<unknown>) => {
      await shop.store.updateOwnerAccountStatus(account.id, "suspended", "2026-12-03T14:04:59.000Z");
      return withLock(key, task);
    }) as typeof shop.store.withLock;
    expect(await shop.run("2026-12-03T14:05:00.000Z")).toEqual({ smsQueued: 0, emailQueued: 0 });
    expect(await shop.store.getIntegrationSecret(shop.tenantId, "owner-summary", "live_since")).toBeNull();
    expect([...shop.store.notifications.values()]).toHaveLength(0);
  });

  it("the recap never writes the stamp at all: only go-live does", async () => {
    for (const liveSince of ["2026-11-20T15:00:00.000Z", null]) {
      const shop = await liveShop("shop-stamp-kept", { accountAt: "2026-11-01T12:00:00.000Z", subscriptionAt: null, liveSince });
      const writes: string[] = [];
      const save = shop.store.saveIntegrationSecret.bind(shop.store);
      shop.store.saveIntegrationSecret = (async (tenantId: string, provider: string, key: string, value: string) => { writes.push(`${provider}/${key}`); return save(tenantId, provider, key, value); }) as typeof shop.store.saveIntegrationSecret;
      expect((await shop.run("2026-12-03T14:05:00.000Z")).smsQueued).toBe(1);
      expect(writes).not.toContain("owner-summary/live_since");
      expect(await shop.store.getIntegrationSecret(shop.tenantId, "owner-summary", "live_since")).toBe(liveSince);
    }
  });

  it("the morning recap text still needs the owner's text consent: no consented number, no text", async () => {
    const store = new InMemoryStore();
    const at = "2026-11-23T14:05:00.000Z";
    const config = { ...createDemoConfig("shop-no-consent"), timezone: "America/New_York", ownerNotificationRefs: [] };
    await store.createOwnerWorkspace({
      config,
      ownerPhone: null,
      account: {
        id: "00000000-0000-4000-8000-000000000008", tenantId: config.tenantId,
        email: "noconsent@synthetic.example", displayName: "Synthetic Owner", passwordHash: "synthetic",
        status: "active", createdAt: "2026-11-01T12:00:00.000Z", updatedAt: "2026-11-01T12:00:00.000Z",
      },
    });
    expect(await new OwnerSummaryService(store, new FixedClock(new Date(at)), "https://front-office.example").runOnce()).toEqual({ smsQueued: 0, emailQueued: 0 });
  });

  it("counts visits the owner booked themselves (Done, then Booked) in the recap and the Sunday email, once each (review 11-30)", async () => {
    const store = new InMemoryStore();
    const now = new Date("2026-11-22T14:05:00.000Z"); // Sunday 9:05 AM Eastern
    const config = { ...createDemoConfig("shop-owner-booked"), timezone: "America/New_York" };
    await store.createOwnerWorkspace({
      config, ownerPhone: "+15555550100",
      account: { id: "00000000-0000-4000-8000-000000000021", tenantId: config.tenantId, email: "booked@synthetic.example", displayName: "Synthetic Owner", passwordHash: "synthetic", status: "active", createdAt: "2026-11-01T12:00:00.000Z", updatedAt: "2026-11-01T12:00:00.000Z" },
    });
    const inHours = (hours: number) => new Date(now.getTime() + hours * 3_600_000).toISOString();
    const base = syntheticCall(config.tenantId, now);
    const call = (n: number, patch: Partial<CallRecord>, requestedStart: string | null): CallRecord => ({ ...base, id: `00000000-0000-4000-8000-0000000001${String(n).padStart(2, "0")}`, providerCallId: `provider-${n}`, ...patch, fields: { ...base.fields, callerName: `Caller ${n}`, requestedStart } });
    const done = (n: number, callId: string, patch: Partial<CallbackTask>): CallbackTask => ({ ...syntheticTask(config.tenantId, callId, now), id: `00000000-0000-4000-8000-0000000002${String(n).padStart(2, "0")}`, status: "completed", completedAt: now.toISOString(), completionSource: "owner", ...patch });
    // 1: Otto booked it, 5 hours out. 2: a handoff the owner booked for 6 hours out (the caller had asked for
    // another time). 3: Otto booked it and the owner also marked it Booked (one visit, not two). 4: the owner booked
    // it with no time (no visit to count). 5: a handoff the owner closed as handled. 6: owner-booked, 3 days out.
    const calls = [
      call(1, { outcome: "booked" }, inHours(5)),
      call(2, { outcome: "handoff_queued" }, inHours(100)),
      call(3, { outcome: "booked" }, inHours(7)),
      call(4, { outcome: "handoff_queued" }, inHours(8)),
      call(5, { outcome: "handoff_queued" }, inHours(9)),
      call(6, { outcome: "handoff_queued" }, null),
    ];
    for (const item of calls) await store.saveCall(item);
    await store.saveCallbackTask(done(2, calls[1]!.id, { ownerOutcome: "booked", bookedFor: inHours(6) }));
    await store.saveCallbackTask(done(3, calls[2]!.id, { ownerOutcome: "booked", bookedFor: inHours(7) }));
    await store.saveCallbackTask(done(4, calls[3]!.id, { ownerOutcome: "booked", bookedFor: null }));
    await store.saveCallbackTask(done(5, calls[4]!.id, { ownerOutcome: "handled" }));
    await store.saveCallbackTask(done(6, calls[5]!.id, { ownerOutcome: "booked", bookedFor: inHours(72) }));
    expect(await new OwnerSummaryService(store, new FixedClock(now), "https://front-office.example").runOnce()).toEqual({ smsQueued: 1, emailQueued: 1 });
    const sent = [...store.notifications.values()];
    // Next 24 hours: calls 1, 2 and 3. Before the fix this said 2 (the owner's own booking was missing).
    expect(sent.find((item) => item.channel === "sms")?.body).toContain("\n3 visits in the next 24 hrs\n");
    const email = sent.find((item) => item.channel === "email")!.body;
    // Next seven days: 1, 2, 3 and 6, each once, at the time the owner picked.
    expect(email).toContain("Subject: Your week ahead: ");
    expect(email).toContain("4 visits booked");
    for (const name of ["Caller 1", "Caller 2", "Caller 3", "Caller 6"]) expect(email.split(`${name}:`).length - 1).toBe(1);
    expect(email).not.toContain("Caller 4:");
    expect(email).not.toContain("Caller 5:");
  });

  it("sends owner email as Call Otto from the configured address", () => {
    expect(demoEnvironment({ RESEND_API_KEY: "re_synthetic", RESEND_FROM_EMAIL: "hello@callotto.example" }).RESEND_FROM_NAME).toBe("Call Otto");
    expect(resendFrom("Call Otto", "hello@callotto.example")).toBe("Call Otto <hello@callotto.example>");
    expect(() => demoEnvironment({ RESEND_FROM_NAME: "Bad <name>" })).toThrow();
  });

  it("sends a plain-text Resend email with provider idempotency", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ id: "email_synthetic" }), { status: 200, headers: { "content-type": "application/json" } }));
    const fetcher = fetchMock as unknown as typeof fetch;
    const sender = new ResendEmailAdapter({ apiKey: "re_synthetic_key", from: "Call Otto <updates@example.com>", fetcher });
    const notification: OutboxNotification = {
      id: "00000000-0000-4000-8000-000000000005", tenantId: "shop-summary", callId: null,
      channel: "email", destinationRef: "email:owner@synthetic.example",
      body: "Subject: Week ahead\n\nTwo appointments.", priority: "normal", state: "pending", attempts: 0,
      nextAttemptAt: "2026-11-22T13:05:00.000Z", idempotencyKey: "weekly:synthetic",
      providerReceipt: null, lastError: null, createdAt: "2026-11-22T13:05:00.000Z", sentAt: null,
    };
    await expect(sender.send(notification)).resolves.toEqual({ providerReceipt: "email_synthetic" });
    const [, options] = fetchMock.mock.calls[0]!;
    expect(options?.headers).toMatchObject({ "idempotency-key": "weekly:synthetic" });
    expect(JSON.parse(String(options?.body))).toMatchObject({ to: ["owner@synthetic.example"], subject: "Week ahead", text: "Two appointments." });
  });
});

function syntheticCall(tenantId: string, now: Date): CallRecord {
  return {
    id: "00000000-0000-4000-8000-000000000002", tenantId, providerCallId: "provider-summary",
    fromNumber: "+15555550101", fromNumberVerified: true, startedAt: now.toISOString(), endedAt: now.toISOString(), durationSeconds: 90,
    fields: {
      callerName: "Synthetic Caller", companyName: null, callbackNumber: "+15555550101",
      address: "100 Main St, Springfield, IL 62701", serviceCategory: "HVAC repair", serviceCategoryConfidence: 0.98,
      problemDescription: "No cooling", equipmentDetails: null, accessNotes: null,
      requestedStart: new Date(now.getTime() + 24 * 60 * 60_000).toISOString(), explicitSlotConfirmation: true,
      diagnosticFeeAccepted: true, humanRequested: false, confidence: 0.98,
    },
    emergency: null, outcome: "booked", transcript: "Synthetic", recordingUrl: "https://example.invalid/recording",
    consentState: "disclosed", billingDisposition: "billable", qualityFlags: [], createdAt: now.toISOString(), updatedAt: now.toISOString(),
  };
}

function syntheticTask(tenantId: string, callId: string, now: Date): CallbackTask {
  return {
    id: "00000000-0000-4000-8000-000000000003", tenantId, callId, ownerRef: "owner-primary",
    reason: "Confirm access details", priority: "normal", status: "open", dueAt: now.toISOString(),
    completedAt: null, completionSource: null, createdAt: now.toISOString(), updatedAt: now.toISOString(),
  };
}
