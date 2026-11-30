import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig, normalizeBusinessConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import type { Clock } from "../src/ports.js";

class FixedClock implements Clock {
  now(): Date { return new Date("2026-11-30T15:00:00.000Z"); }
}

describe("morning recap and Sunday email defaults (walk 11-30)", () => {
  it("a new shop is created with both on at 9 AM, written out so they are stored", () => {
    expect(createDemoConfig("new")).toMatchObject({ ownerDailySmsEnabled: true, ownerDailySmsHour: 9, ownerWeeklyEmailEnabled: true, ownerWeeklyEmailHour: 9 });
    expect(normalizeBusinessConfig(createDemoConfig("new"))).toMatchObject({ ownerDailySmsEnabled: true, ownerDailySmsHour: 9, ownerWeeklyEmailEnabled: true, ownerWeeklyEmailHour: 9 });
  });

  it("a shop that already exists keeps exactly what is stored: nothing is switched on when it is read (review 11-30)", () => {
    // Off before the new defaults, never touched since: stays off, at its own hour. No daily text starts by itself.
    const legacy = { ...createDemoConfig("legacy"), ownerDailySmsEnabled: false, ownerDailySmsHour: 7, ownerWeeklyEmailEnabled: false } as Record<string, unknown>;
    delete legacy.ownerWeeklyEmailHour;
    delete legacy.ownerDailySmsSetByOwner;
    delete legacy.ownerWeeklyEmailSetByOwner;
    expect(normalizeBusinessConfig(legacy as never)).toMatchObject({ ownerDailySmsEnabled: false, ownerDailySmsHour: 7, ownerWeeklyEmailEnabled: false, ownerWeeklyEmailHour: 7 });
    // The owner who turned "Text me about each new call" off gets no recap either.
    expect(normalizeBusinessConfig({ ...legacy, ownerRealtimeSmsEnabled: false, ownerRealtimeSmsSetByOwner: true } as never)).toMatchObject({ ownerDailySmsEnabled: false, ownerWeeklyEmailEnabled: false });
    // A shop saved before the settings existed at all: off, as it was then.
    expect(normalizeBusinessConfig({ tenantId: "oldest" })).toMatchObject({ ownerDailySmsEnabled: false, ownerDailySmsHour: 7, ownerWeeklyEmailEnabled: false, ownerWeeklyEmailHour: 7 });
    // Reading twice (a save of what was read) changes nothing.
    const once = normalizeBusinessConfig(legacy as never);
    expect(normalizeBusinessConfig(once)).toEqual(once);
  });

  it("an owner's own choice stays: switched off or on, and the time they picked", () => {
    const base = createDemoConfig("chosen");
    expect(normalizeBusinessConfig({ ...base, ownerDailySmsEnabled: false, ownerDailySmsSetByOwner: true, ownerWeeklyEmailEnabled: false, ownerWeeklyEmailSetByOwner: true }))
      .toMatchObject({ ownerDailySmsEnabled: false, ownerWeeklyEmailEnabled: false });
    expect(normalizeBusinessConfig({ ...base, ownerDailySmsEnabled: false, ownerDailySmsHour: 6 })).toMatchObject({ ownerDailySmsEnabled: false, ownerDailySmsHour: 6 });
    expect(normalizeBusinessConfig({ ...base, ownerDailySmsEnabled: true, ownerDailySmsHour: 7 })).toMatchObject({ ownerDailySmsEnabled: true, ownerDailySmsHour: 7 });
    // A broken stored hour falls back to the hour it always went out, 7 AM.
    expect(normalizeBusinessConfig({ ...base, ownerWeeklyEmailHour: 31 }).ownerWeeklyEmailHour).toBe(7);
  });
});

describe("morning recap and Sunday email in Settings", () => {
  let server: Server;
  let baseUrl: string;
  let store: InMemoryStore;

  const start = async (extra: Record<string, string> = {}) => {
    store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "http://127.0.0.1:8787", TELNYX_API_KEY: "synthetic", ...extra });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: new FixedClock(), integrations: { Demo: true }, logger: () => undefined, fetcher: () => Promise.reject(new Error("no network in tests")) }));
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind");
    baseUrl = `http://127.0.0.1:${address.port}`;
  };
  beforeEach(async () => { await start(); });
  afterEach(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  async function owner(): Promise<{ cookie: string; tenantId: string; csrf: string }> {
    const response = await fetch(`${baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Synthetic Air", email: "recap@synthetic.example", password: "long-password-for-tests", phone: "5555550123", consent: "yes" }) });
    expect(response.status).toBe(303);
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    const account = await store.getOwnerAccountByEmail("recap@synthetic.example");
    const dashboard = await (await fetch(`${baseUrl}/api/app/dashboard`, { headers: { cookie } })).json() as { csrf: string };
    return { cookie, tenantId: account!.tenantId, csrf: dashboard.csrf };
  }
  const read = async (who: { cookie: string }) => (await (await fetch(`${baseUrl}/api/app/settings`, { headers: { cookie: who.cookie } })).json() as { values: Record<string, string | boolean> }).values;
  const put = (who: { cookie: string; csrf: string }, body: unknown) => fetch(`${baseUrl}/api/app/settings`, { method: "PUT", headers: { cookie: who.cookie, "content-type": "application/json", "x-csrf-token": who.csrf }, body: JSON.stringify(body) });

  it("a new shop starts with both on at 9 AM, and saving another setting keeps them (even with no email set up)", async () => {
    const who = await owner();
    const values = await read(who);
    expect(values).toMatchObject({ ownerDailySmsEnabled: true, ownerDailySmsHour: "9", ownerWeeklyEmailEnabled: true, ownerWeeklyEmailHour: "9" });
    expect((await put(who, { ...values, greeting: "Thanks for calling Synthetic Air." })).status).toBe(200);
    const config = await store.getConfig(who.tenantId);
    expect(config).toMatchObject({ ownerDailySmsEnabled: true, ownerDailySmsHour: 9, ownerWeeklyEmailEnabled: true, ownerWeeklyEmailHour: 9 });
    expect(config.ownerDailySmsSetByOwner).toBe(false);
    expect(config.ownerWeeklyEmailSetByOwner).toBe(false);
  });

  it("switching them off sticks, and the owner's times are kept", async () => {
    const who = await owner();
    const values = await read(who);
    expect((await put(who, { ...values, ownerDailySmsEnabled: false, ownerWeeklyEmailEnabled: false })).status).toBe(200);
    expect(await read(who)).toMatchObject({ ownerDailySmsEnabled: false, ownerWeeklyEmailEnabled: false });
    expect(await store.getConfig(who.tenantId)).toMatchObject({ ownerDailySmsSetByOwner: true, ownerWeeklyEmailSetByOwner: true });

    const again = await read(who);
    expect((await put(who, { ...again, ownerDailySmsEnabled: true, ownerDailySmsHour: "6" })).status).toBe(200);
    expect(await read(who)).toMatchObject({ ownerDailySmsEnabled: true, ownerDailySmsHour: "6" });
    expect((await put(who, { ...(await read(who)), ownerWeeklyEmailHour: "25" })).status).toBe(400);
  });

  it("turning the Sunday email on without email set up is still refused", async () => {
    const who = await owner();
    const values = await read(who);
    expect((await put(who, { ...values, ownerWeeklyEmailEnabled: false })).status).toBe(200);
    expect((await put(who, { ...(await read(who)), ownerWeeklyEmailEnabled: true })).status).toBe(503);
  });
});
