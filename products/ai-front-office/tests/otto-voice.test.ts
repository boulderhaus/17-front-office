import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { saveAssistantConfig } from "../src/adapters/assistant-config.js";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import { apiSettings, settingsForm } from "../src/http/owner-api-model.js";
import { buildLeanAssistantPayload, leanVoiceSettings } from "../src/voice/lean-voice.js";
import { DEFAULT_OTTO_VOICE, OTTO_VOICES, ottoVoiceKeyFor, telnyxVoiceFor } from "../src/voice/otto-voices.js";
import { buildTelnyxAssistantUpdate } from "../src/voice/system-prompt.js";
import { planAssistantPushes } from "../scripts/configure-telnyx.js";
import { DEFAULT_VOICE_CHOICE, OTTO_VOICE_CHOICES, shownVoice } from "../web/src/lib/voices.js";

const BASE = "https://front-office.example";
const TESSA = "Telnyx.Ultra.6ccbfb76-1fc6-48f7-b71d-91ac6298247b";
const KATIE = "Telnyx.Ultra.f786b574-daa5-4673-aa0c-cbe3e8534c02";
const KEITH = "Telnyx.Ultra.9fa83ce3-c3a8-4523-accc-173904582ced";
const JOEY = "Telnyx.Ultra.34575e71-908f-4ab6-ab54-b08c95d6597d";
const stamp = "2026-12-02T00:00:00.000Z";
const voiceOf = (payload: Record<string, unknown> | null | undefined) => (payload?.voice_settings as { voice?: string } | undefined)?.voice;
const web = (file: string): string => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");

describe("Otto's voice: the catalog", () => {
  it("Tessa (default), Katie, Keith and Joey, all Telnyx Ultra", () => {
    expect(OTTO_VOICES.map((voice) => [voice.key, voice.telnyxVoice])).toEqual([["tessa", TESSA], ["katie", KATIE], ["keith", KEITH], ["joey", JOEY]]);
    expect(DEFAULT_OTTO_VOICE).toBe("tessa");
  });

  it("the owner app lists the same keys, in the same order, with the same default", () => {
    expect(OTTO_VOICE_CHOICES.map((voice) => voice.key)).toEqual(OTTO_VOICES.map((voice) => voice.key));
    expect(OTTO_VOICE_CHOICES.map((voice) => voice.name)).toEqual(OTTO_VOICES.map((voice) => voice.name));
    expect(DEFAULT_VOICE_CHOICE).toBe(DEFAULT_OTTO_VOICE);
    // Shown as picked: the saved pick, else the deployment's default (Codex on #168: LEAN_VOICE=Katie showed Tessa).
    expect(shownVoice("", "tessa")).toBe("tessa");
    expect(shownVoice("", "katie")).toBe("katie");
    expect(shownVoice("joey", "katie")).toBe("joey");
    expect(shownVoice("", null)).toBeNull();
    expect(shownVoice("nobody", "keith")).toBe("keith");
    expect(ottoVoiceKeyFor(KATIE)).toBe("katie");
    expect(ottoVoiceKeyFor("Telnyx.Other")).toBeNull();
  });
});

describe("Otto's voice on the lean assistant", () => {
  const lean = leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*" });

  it("a shop that never picked gets Tessa; LEAN_VOICE still sets that default", () => {
    expect(lean.voice).toBe(TESSA);
    expect(voiceOf(buildLeanAssistantPayload(createDemoConfig("shop"), BASE, lean, null))).toBe(TESSA);
    expect(voiceOf(buildLeanAssistantPayload(createDemoConfig("shop"), BASE, leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*", LEAN_VOICE: KATIE }), null))).toBe(KATIE);
  });

  it("a shop's pick wins over the default; an unknown pick falls back to it", () => {
    expect(voiceOf(buildLeanAssistantPayload({ ...createDemoConfig("shop"), ottoVoice: "keith" }, BASE, lean, null))).toBe(KEITH);
    expect(voiceOf(buildLeanAssistantPayload({ ...createDemoConfig("shop"), ottoVoice: "joey" }, BASE, leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*", LEAN_VOICE: KATIE }), null))).toBe(JOEY);
    expect(voiceOf(buildLeanAssistantPayload({ ...createDemoConfig("shop"), ottoVoice: "Telnyx.Other" }, BASE, lean, null))).toBe(TESSA);
  });
});

describe("Otto's voice: the owner save pushes it (saveAssistantConfig)", () => {
  const baseEnv = { ...demoEnvironment(), DEMO_MODE: false, TELNYX_API_KEY: "synthetic-provider-key", TELNYX_ASSISTANT_ID: "synthetic-assistant", PUBLIC_BASE_URL: BASE };
  const provider = () => {
    const calls: Array<{ method: string; body: Record<string, unknown> | null }> = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ method, body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null });
      return method === "GET" ? Response.json({ model: "zai-org/GLM-5.2", instructions: "old", tools: [] }) : Response.json({ id: "synthetic-assistant" });
    }) as unknown as typeof fetch;
    return { calls, fetcher, posted: () => calls.filter((call) => call.method === "POST").map((call) => call.body!) };
  };

  it("a lean shop's save sends its picked voice", async () => {
    for (const [pick, voice] of [["keith", KEITH], ["joey", JOEY], ["katie", KATIE], ["tessa", TESSA]] as const) {
      const store = new InMemoryStore();
      const config = createDemoConfig();
      await store.saveConfig(config);
      const telnyx = provider();
      await saveAssistantConfig(store, { ...baseEnv, LEAN_VOICE_TENANT_IDS: "*" }, { ...config, ottoVoice: pick }, telnyx.fetcher, () => undefined);
      expect(telnyx.posted()).toHaveLength(1);
      expect(voiceOf(telnyx.posted()[0]), pick).toBe(voice);
      expect((await store.getConfig(config.tenantId)).ottoVoice).toBe(pick);
    }
  });

  it("a lean shop with no pick gets Tessa", async () => {
    const store = new InMemoryStore();
    const config = createDemoConfig();
    await store.saveConfig(config);
    const telnyx = provider();
    await saveAssistantConfig(store, { ...baseEnv, LEAN_VOICE_TENANT_IDS: "demo" }, { ...config, businessName: "Changed" }, telnyx.fetcher, () => undefined);
    expect(voiceOf(telnyx.posted()[0])).toBe(TESSA);
  });

  it("a shop not on the lean voice is unchanged: its pick is stored, today's payload and voice are sent", async () => {
    const store = new InMemoryStore();
    const config = createDemoConfig();
    await store.saveConfig(config);
    const telnyx = provider();
    await saveAssistantConfig(store, { ...baseEnv, LEAN_VOICE_TENANT_IDS: "another_shop" }, { ...config, ottoVoice: "keith" }, telnyx.fetcher, () => undefined);
    expect(telnyx.calls.map((call) => call.method)).toEqual(["POST"]);
    expect(telnyx.posted()[0]).toEqual(JSON.parse(JSON.stringify(buildTelnyxAssistantUpdate(config, BASE, { voice: baseEnv.TELNYX_VOICE }))));
    expect(voiceOf(telnyx.posted()[0])).toBe(baseEnv.TELNYX_VOICE);
  });
});

describe("Otto's voice: configure-telnyx and the demo line", () => {
  it("with '*' the demo assistant goes lean in Tessa, and each shop in its own pick", async () => {
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig("demo"), paused: false });
    await store.saveConfig({ ...createDemoConfig("shop_a"), paused: false, ottoVoice: "joey" });
    await store.saveProviderRoute({ provider: "telnyx", externalId: "assistant-shop_a", tenantId: "shop_a", createdAt: stamp, updatedAt: stamp });
    const pushes = await planAssistantPushes({ store, defaultTenantId: "demo", demoAssistantId: "assistant-demo", publicBaseUrl: BASE, lean: leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*" }), readAssistant: async () => ({}) });
    expect(pushes.map((push) => [push.assistantId, push.mode, voiceOf(push.update)])).toEqual([["assistant-demo", "lean", TESSA], ["assistant-shop_a", "lean", JOEY]]);
  });

  it("an explicit list covers the demo line only when it names the default tenant", async () => {
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig("demo"), paused: false });
    const plan = (ids: string) => planAssistantPushes({ store, defaultTenantId: "demo", demoAssistantId: "assistant-demo", publicBaseUrl: BASE, lean: leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: ids }), readAssistant: async () => ({}) });
    expect((await plan("shop_a"))[0]!.mode).not.toBe("lean");
    expect((await plan("shop_a, demo"))[0]!.mode).toBe("lean");
  });
});

describe("Otto's voice: the settings API", () => {
  it("reads \"\" until the owner picks; only a pick (or nothing) passes the form", () => {
    expect(apiSettings(createDemoConfig()).ottoVoice).toBe("");
    expect(apiSettings({ ...createDemoConfig(), ottoVoice: "keith" }).ottoVoice).toBe("keith");
    expect(settingsForm({ ottoVoice: "joey" }).get("ottoVoice")).toBe("joey");
  });

  const servers: Server[] = [];
  let store: InMemoryStore;
  const start = async (extra: Record<string, string>) => {
    store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "http://127.0.0.1:8787", ...extra });
    const server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => new Date("2026-12-02T15:00:00.000Z") }, integrations: {}, logger: () => undefined }));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const email = `owner-${Math.random().toString(36).slice(2, 8)}@synthetic.example`;
    const signup = await fetch(`${baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Synthetic Plumbing", email, password: "long-password-for-tests", phone: "(941) 555-0142", trade: "plumbing" }) });
    expect(signup.status).toBe(303);
    const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const tenantId = (await store.getOwnerAccountByEmail(email))!.tenantId;
    const read = async () => await (await fetch(`${baseUrl}/api/app/settings`, { headers: { cookie } })).json() as { csrf: string; values: Record<string, unknown>; integrations: { voiceChoiceAvailable?: boolean; defaultVoice?: string | null } };
    const csrf = (await read()).csrf;
    const put = (body: Record<string, unknown>) => fetch(`${baseUrl}/api/app/settings`, { method: "PUT", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(body) });
    return { tenantId, read, put };
  };
  afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve())))); });

  it("a lean shop sees the card, saves a pick on its own, and an unknown voice is refused", async () => {
    const shop = await start({ LEAN_VOICE_TENANT_IDS: "*" });
    const before = await shop.read();
    expect(before.integrations.voiceChoiceAvailable).toBe(true);
    expect(before.values.ottoVoice).toBe("");
    const saved = await shop.put({ ottoVoice: "keith", changedFrom: { ottoVoice: "" } });
    expect(saved.status).toBe(200);
    expect((await store.getConfig(shop.tenantId)).ottoVoice).toBe("keith");
    expect((await shop.read()).values.ottoVoice).toBe("keith");
    const refused = await shop.put({ ottoVoice: "Telnyx.Ultra.someone-else" });
    expect(refused.status).toBe(400);
    expect((await store.getConfig(shop.tenantId)).ottoVoice).toBe("keith");
    // Another save leaves the pick alone, and a save with no pick never records one.
    expect((await shop.put({ businessName: "Renamed Plumbing" })).status).toBe(200);
    expect((await store.getConfig(shop.tenantId)).ottoVoice).toBe("keith");
  });

  it("LEAN_VOICE=Katie: the card shows Katie for a shop with no pick, and picking Tessa saves", async () => {
    const shop = await start({ LEAN_VOICE_TENANT_IDS: "*", LEAN_VOICE: KATIE });
    const before = await shop.read();
    expect(before.integrations.defaultVoice).toBe("katie");
    expect(shownVoice(String(before.values.ottoVoice), before.integrations.defaultVoice)).toBe("katie");
    expect((await shop.put({ ottoVoice: "tessa", changedFrom: { ottoVoice: "" } })).status).toBe(200);
    expect((await store.getConfig(shop.tenantId)).ottoVoice).toBe("tessa");
    expect(voiceOf(buildLeanAssistantPayload(await store.getConfig(shop.tenantId), BASE, leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*", LEAN_VOICE: KATIE }), null))).toBe(TESSA);
    // A default outside the four shows none picked.
    const other = await start({ LEAN_VOICE_TENANT_IDS: "*", LEAN_VOICE: "Telnyx.Other" });
    expect((await other.read()).integrations.defaultVoice).toBeNull();
    // And with no LEAN_VOICE, the default shown is Tessa.
    expect((await (await start({ LEAN_VOICE_TENANT_IDS: "*" })).read()).integrations.defaultVoice).toBe("tessa");
  });

  it("a save from a shop that never picked records no voice", async () => {
    const shop = await start({ LEAN_VOICE_TENANT_IDS: "*" });
    expect((await shop.put({ businessName: "Renamed Plumbing", ottoVoice: "" })).status).toBe(200);
    expect((await store.getConfig(shop.tenantId)).ottoVoice).toBeUndefined();
  });

  it("a shop not on the lean voice doesn't see the card", async () => {
    const shop = await start({});
    expect((await shop.read()).integrations.voiceChoiceAvailable).toBe(false);
  });
});

describe("Otto's voice: the owner app card", () => {
  it("sits under Your business, shows only where the pick is heard, and saves on its own", () => {
    const sections = web("pages/settings-sections.tsx");
    expect(sections).toMatch(/<Field label="What Otto says when it picks up">[^\n]*\n\s*<\/SettingsCard>\n\s*<OttoVoiceCard \/>/);
    expect(sections).toContain("if (!settings.integrations.voiceChoiceAvailable) return null");
    expect(sections).toContain('saveField("ottoVoice", key)');
    // The shown voice comes from the server's default, and tapping it saves (only the saved pick is a no-op).
    expect(sections).toContain('shownVoice(text("ottoVoice"), settings.integrations.defaultVoice)');
    expect(sections).toContain('if (pending !== null || key === text("ottoVoice")) return');
    expect(sections).toContain('title="Otto’s voice"');
  });

  it("ships a short clip for every voice, played from the app's own assets", () => {
    const picker = web("components/app/voice-picker.tsx");
    for (const voice of OTTO_VOICE_CHOICES) {
      const clip = new URL(`../web/src/assets/voices/${voice.key}.mp3`, import.meta.url);
      expect(existsSync(clip), voice.key).toBe(true);
      expect(statSync(clip).size).toBeLessThan(64_000);
      expect(picker).toContain(`import ${voice.key} from "@/assets/voices/${voice.key}.mp3"`);
    }
    // Each row's own click is the pick (Radix fires no value change for the row already checked).
    expect(picker).toContain("onClick={() => onPick(voice.key)}");
    expect(picker).not.toContain("onValueChange");
    // Play sits outside each row's label: hearing a voice never picks it.
    expect(picker).toMatch(/<\/label>\s*<Button[^>]*aria-label=\{`\$\{playing === voice\.key \? "Stop" : "Play"\} \$\{voice\.name\}`\}/);
  });

  it("the server serves the built clips as audio", () => {
    expect(readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8")).toContain('mp3: "audio/mpeg"');
  });
});
