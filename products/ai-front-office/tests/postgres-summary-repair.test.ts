import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresStore } from "../src/adapters/postgres-store.js";
import { createDemoConfig } from "../src/domain/config.js";
import { CryptoBox } from "../src/security/crypto-box.js";
import type { BusinessConfig, OwnerAccount } from "../src/domain/models.js";

// Explicit opt-in and localhost-only: never run this against a customer database.
const databaseUrl = process.env.TEST_DATABASE_URL;
describe.skipIf(!databaseUrl)("PostgreSQL one-time repair of recap settings switched on by the 11-30 read", () => {
  let store: PostgresStore;
  let pool: pg.Pool;
  beforeAll(() => {
    if (!databaseUrl || !["127.0.0.1", "localhost"].includes(new URL(databaseUrl).hostname)) throw new Error("Use a disposable local test database");
    store = new PostgresStore(databaseUrl, new CryptoBox(Buffer.alloc(32, 7).toString("base64")));
    pool = new pg.Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 3000 });
  });
  afterAll(async () => { await Promise.all([store?.close(), pool?.end()]); });

  const BEFORE = "2026-11-20T15:00:00.000Z";
  const AFTER = "2026-11-30T20:00:00.000Z";
  type Summary = Pick<BusinessConfig, "ownerDailySmsEnabled" | "ownerDailySmsHour" | "ownerWeeklyEmailEnabled" | "ownerWeeklyEmailHour"> & Partial<Pick<BusinessConfig, "ownerDailySmsSetByOwner" | "ownerWeeklyEmailSetByOwner">>;
  const SWITCHED_ON: Summary = { ownerDailySmsEnabled: true, ownerDailySmsHour: 9, ownerWeeklyEmailEnabled: true, ownerWeeklyEmailHour: 9 };

  async function shop(createdAt: string, summary: Summary, queuedBefore: Array<"owner-daily-digest" | "owner-weekly-email"> = []): Promise<string> {
    const tenantId = `shop_${randomUUID()}`;
    const account: OwnerAccount = { id: randomUUID(), tenantId, email: `${tenantId}@example.test`, displayName: "Owner", passwordHash: "hash", status: "active", createdAt, updatedAt: createdAt };
    expect(await store.createOwnerWorkspace({ account, config: { ...createDemoConfig(tenantId), ...summary }, ownerPhone: null })).toBe(true);
    for (const kind of queuedBefore) {
      expect(await store.enqueueNotification({
        id: randomUUID(), tenantId, callId: null, channel: kind === "owner-daily-digest" ? "sms" : "email", destinationRef: "owner-primary", body: "x", priority: "normal", state: "sent", attempts: 1,
        nextAttemptAt: BEFORE, idempotencyKey: `${kind}:${tenantId}:2026-11-29${kind === "owner-daily-digest" ? ":owner-primary" : ""}`, providerReceipt: null, lastError: null, createdAt: "2026-11-29T14:00:00.000Z", sentAt: "2026-11-29T14:00:05.000Z",
      })).toBe(true);
    }
    return tenantId;
  }
  const summaryOf = async (tenantId: string) => {
    const config = await store.getConfig(tenantId);
    return [config.ownerDailySmsEnabled, config.ownerDailySmsHour, config.ownerWeeklyEmailEnabled, config.ownerWeeklyEmailHour];
  };

  it("puts back off/7 AM only for older shops that never had them on, and leaves new shops and owners' choices alone", async () => {
    const switchedOn = await shop(BEFORE, SWITCHED_ON);
    const newShop = await shop(AFTER, SWITCHED_ON);
    const ownerChose = await shop(BEFORE, { ...SWITCHED_ON, ownerDailySmsSetByOwner: true, ownerWeeklyEmailSetByOwner: true });
    const hadRecap = await shop(BEFORE, SWITCHED_ON, ["owner-daily-digest"]);
    const hadEmail = await shop(BEFORE, SWITCHED_ON, ["owner-weekly-email"]);
    const otherHour = await shop(BEFORE, { ownerDailySmsEnabled: true, ownerDailySmsHour: 7, ownerWeeklyEmailEnabled: true, ownerWeeklyEmailHour: 8 });
    const alreadyOff = await shop(BEFORE, { ownerDailySmsEnabled: false, ownerDailySmsHour: 7, ownerWeeklyEmailEnabled: false, ownerWeeklyEmailHour: 7 });
    const sql = await readFile(new URL("../migrations/021_summary_defaults_repair.sql", import.meta.url), "utf8");
    await pool.query(sql);
    expect(await summaryOf(switchedOn)).toEqual([false, 7, false, 7]);
    expect(await summaryOf(newShop)).toEqual([true, 9, true, 9]);
    expect(await summaryOf(ownerChose)).toEqual([true, 9, true, 9]);
    expect(await summaryOf(hadRecap)).toEqual([true, 9, false, 7]);
    expect(await summaryOf(hadEmail)).toEqual([false, 7, true, 9]);
    expect(await summaryOf(otherHour)).toEqual([true, 7, true, 8]);
    expect(await summaryOf(alreadyOff)).toEqual([false, 7, false, 7]);
    // Nothing else about a repaired shop changed.
    const repaired = await store.getConfig(switchedOn);
    expect({ ...repaired, ...SWITCHED_ON }).toEqual({ ...createDemoConfig(switchedOn), ...SWITCHED_ON });
    // Running it again changes nothing.
    await pool.query(sql);
    expect(await summaryOf(newShop)).toEqual([true, 9, true, 9]);
    expect(await summaryOf(hadRecap)).toEqual([true, 9, false, 7]);
  });
});
