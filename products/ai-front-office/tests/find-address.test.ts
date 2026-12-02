import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { PLACES_FIELD_MASK, PLACES_TEXT_SEARCH_URL } from "../src/adapters/google-places.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { BusinessConfig } from "../src/domain/models.js";
import { createRequestHandler } from "../src/http/app.js";
import { planAssistantPushes } from "../scripts/configure-telnyx.js";
import { FIND_ADDRESS_FILLER, placesQuery, spokenHouseNumber, spokenStreet } from "../src/voice/find-address.js";
import { buildLabS2sPrompt, LAB_S2S_TOOLS, labS2sToolNames } from "../src/voice/lab-s2s.js";
import { buildLeanAssistantPayload, leanToolNames, leanTools, leanVoiceSettings } from "../src/voice/lean-voice.js";
import { buildTelnyxAssistantUpdate } from "../src/voice/system-prompt.js";
import { TOOL_ROUTES } from "../src/voice/tool-results.js";
import { telnyxVoiceFor } from "../src/voice/otto-voices.js";

const BASE = "https://front-office.example";
const toolToken = "tool-token-abcdefghijklmnopqrstuvwxyz";
const clock = { now: () => new Date("2026-12-02T15:00:00.000Z") };
const sarasota = (config: BusinessConfig = createDemoConfig()): BusinessConfig => ({ ...config, timezone: "America/New_York", serviceAreaTerms: ["Sarasota FL", "Bradenton FL", "34232"] });
const noAddress = (config: BusinessConfig): BusinessConfig => ({ ...config, callSteps: { ...config.callSteps, askAddress: false } });
const names = (tools: unknown) => (tools as Array<Record<string, unknown>>).map((tool) => tool.type === "webhook" ? String((tool.webhook as { name: string }).name) : String(tool.type));
const context = { callAccess: "allowed" as const, callerPhone: "+19415550188", localDate: "Wednesday, December 2, 2026", localTime: "10:00 AM", timezone: "America/New_York" };

/** Google's answer for "Publix on Honore and Fruitville near Sarasota FL" (live, Dec 2 2026), trimmed. */
const PUBLIX = {
  places: [
    {
      displayName: { text: "Publix Super Market at Sarasota Crossings", languageCode: "en" },
      formattedAddress: "5391 Fruitville Rd, Sarasota, FL 34232",
      addressComponents: [
        { longText: "5391", shortText: "5391", types: ["street_number"] },
        { longText: "Fruitville Road", shortText: "Fruitville Rd", types: ["route"] },
        { longText: "Sarasota", shortText: "Sarasota", types: ["locality", "political"] },
        { longText: "Florida", shortText: "FL", types: ["administrative_area_level_1", "political"] },
        { longText: "34232", shortText: "34232", types: ["postal_code"] },
      ],
    },
    {
      displayName: { text: "Publix Super Market at The Shoppes at Palmer Ranch" },
      formattedAddress: "8405 Honore Ave Unit 1, Sarasota, FL 34238",
      addressComponents: [
        { longText: "8405", shortText: "8405", types: ["street_number"] },
        { longText: "Honore Avenue", shortText: "Honore Ave", types: ["route"] },
        { longText: "Sarasota", shortText: "Sarasota", types: ["locality", "political"] },
      ],
    },
  ],
};

type Scenario = { status?: number; body?: unknown; hang?: boolean };

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function app(options: { config?: BusinessConfig; google?: Scenario; key?: string | null } = {}) {
  const store = new InMemoryStore();
  await store.saveConfig(options.config ?? sarasota());
  const requests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const logs: Array<Record<string, unknown>> = [];
  const google = options.google ?? { body: PUBLIX };
  const fetcher = (async (url: unknown, init?: RequestInit) => {
    requests.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    if (google.hang) {
      return await new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
    }
    return Response.json(google.body ?? {}, { status: google.status ?? 200 });
  }) as typeof fetch;
  const env = demoEnvironment({ TOOL_TOKEN: toolToken, PUBLIC_BASE_URL: "http://127.0.0.1:8787", ...(options.key === null ? {} : { GOOGLE_PLACES_API_KEY: options.key ?? "synthetic-places-key" }) });
  const server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, fetcher, logger: (entry) => { logs.push(entry); }, callSummarizer: null }));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  const find = async (body: Record<string, unknown>, callId = "call-find-1") => {
    const response = await fetch(`http://127.0.0.1:${address.port}/tools/find-address`, { method: "POST", headers: { authorization: `Bearer ${toolToken}`, "content-type": "application/json" }, body: JSON.stringify({ provider_call_id: callId, ...body }) });
    return { status: response.status, json: await response.json() as Record<string, unknown> };
  };
  return { find, requests, logs };
}

describe("find_address route (Google Places Text Search)", () => {
  it("a landmark: the real address in words, the area check, one allowlisted request biased to the shop's area", async () => {
    const { find, requests, logs } = await app();
    const result = await find({ place: "Publix on Honore and Fruitville" });
    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({
      status: "found",
      candidates: [
        { name: "Publix Super Market at Sarasota Crossings", address: "5391 Fruitville Rd, Sarasota, FL 34232", say: "fifty-three ninety-one Fruitville Road in Sarasota", town: "Sarasota", in_area: true },
        { address: "8405 Honore Ave Unit 1, Sarasota, FL 34238", say: "eighty-four-oh-five Honore Avenue in Sarasota", in_area: true },
      ],
    });
    expect(String(result.json.instruction)).toMatch(/Never say an address this tool didn't return/);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(PLACES_TEXT_SEARCH_URL);
    expect(requests[0]!.headers["x-goog-fieldmask"]).toBe("places.displayName,places.formattedAddress,places.addressComponents");
    expect(requests[0]!.headers["x-goog-fieldmask"]).toBe(PLACES_FIELD_MASK);
    expect(requests[0]!.headers["x-goog-api-key"]).toBe("synthetic-places-key");
    expect(requests[0]!.body).toEqual({ textQuery: "Publix on Honore and Fruitville near Sarasota FL", pageSize: 2, regionCode: "us", languageCode: "en" });
    // No caller content in the log: the outcome only.
    const logged = JSON.stringify(logs);
    expect(logged).not.toMatch(/Publix|Honore|Fruitville|5391|Sarasota|synthetic-places-key/);
    expect(logs.find((entry) => entry.event === "find_address")).toMatchObject({ status: "found", candidates: 2, inArea: [true, true] });
  });

  it("the caller's own town is searched instead of the shop's", async () => {
    const { find, requests } = await app();
    await find({ place: "the Walmart on Tamiami Trail", town: "Venice" });
    expect(requests[0]!.body.textQuery).toBe("the Walmart on Tamiami Trail, Venice");
  });

  it("out of the area: found, with in_area false and the owner-checks line", async () => {
    const { find } = await app({ config: { ...createDemoConfig(), serviceAreaTerms: ["Springfield IL", "62701"] } });
    const result = await find({ place: "Publix on Honore and Fruitville" });
    expect(result.json).toMatchObject({ status: "found", candidates: [{ in_area: false }, { in_area: false }] });
    expect(String(result.json.instruction)).toContain("outside the shop's towns");
  });

  it("a shop that doesn't check its area gets no in_area at all", async () => {
    const config = sarasota();
    const { find } = await app({ config: { ...config, callSteps: { ...config.callSteps, checkServiceArea: false } } });
    const result = await find({ place: "Publix on Honore and Fruitville" });
    expect((result.json.candidates as Array<Record<string, unknown>>).every((candidate) => !("in_area" in candidate))).toBe(true);
    expect(String(result.json.instruction)).not.toContain("outside the shop's towns");
  });

  it("not found: nothing back, an error status or an unreadable answer all ask for the street address", async () => {
    for (const google of [{ body: {} }, { body: { places: [] } }, { status: 429, body: { error: { status: "RESOURCE_EXHAUSTED" } } }, { status: 403, body: {} }, { body: { places: "nope" } }]) {
      const { find } = await app({ google });
      const result = await find({ place: "the old water tower" });
      expect(result.status).toBe(200);
      expect(result.json).toMatchObject({ status: "not_found" });
      expect(String(result.json.instruction)).toContain("ask the caller for the street address with the town");
      expect(result.json).not.toHaveProperty("candidates");
    }
  });

  it("timeout: Google is cut off at 1.5 s and the answer is not found, well inside the tool deadline", async () => {
    const { find, logs } = await app({ google: { hang: true } });
    const started = Date.now();
    const result = await find({ place: "Publix on Honore and Fruitville" });
    const elapsed = Date.now() - started;
    expect(result.json).toMatchObject({ status: "not_found" });
    expect(elapsed).toBeGreaterThanOrEqual(1_400);
    expect(elapsed).toBeLessThan(3_000);
    expect(logs.find((entry) => entry.event === "find_address")).toMatchObject({ status: "not_found", reason: "timeout" });
  });

  it("a shop that takes no address: nothing is looked up", async () => {
    const { find, requests } = await app({ config: noAddress(sarasota()) });
    const result = await find({ place: "Publix on Honore and Fruitville" });
    expect(result.json).toMatchObject({ status: "switched_off" });
    expect(requests).toHaveLength(0);
  });

  it("no Places key on the server: not found, nothing sent", async () => {
    const { find, requests } = await app({ key: null });
    expect((await find({ place: "Publix on Honore and Fruitville" })).json).toMatchObject({ status: "not_found" });
    expect(requests).toHaveLength(0);
  });

  it("two looks per call; the third is take-a-message and never reaches Google", async () => {
    const { find, requests } = await app();
    await find({ place: "Publix on Honore and Fruitville" }, "call-budget");
    await find({ place: "the Publix by the mall" }, "call-budget");
    const third = await find({ place: "the other Publix" }, "call-budget");
    expect(third.json).toMatchObject({ ok: false, status: "limit_reached" });
    expect(requests).toHaveLength(2);
  });

  it("bad arguments answer 200 with the ask-for-the-address failure", async () => {
    const { find, requests } = await app();
    const result = await find({ place: "" });
    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({ ok: false, status: "unavailable" });
    expect(String(result.json.say)).toMatch(/^What's the street address there, with the town\?/);
    expect(requests).toHaveLength(0);
  });
});

describe("find_address registration", () => {
  it("lean payload: the tool only for a shop that asks for an address, before transfer and hang-up", () => {
    const settings = leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*" });
    const on = buildLeanAssistantPayload(sarasota(), BASE, settings, null);
    const tools = on.tools as Array<Record<string, unknown>>;
    const tool = tools.find((item) => item.type === "webhook" && (item.webhook as { name: string }).name === "find_address")!;
    expect(tool).toMatchObject({ type: "webhook", timeout_ms: 5_000, webhook: { url: `${BASE}/tools/find-address`, method: "POST", preset_body_fields: { provider_call_id: "{{call_control_id}}" }, messages: [{ type: "request_start", content: FIND_ADDRESS_FILLER }] } });
    expect((tool.webhook as { body_parameters: { required: string[] } }).body_parameters.required).toEqual(["place"]);
    expect(names(tools).slice(-2)).toEqual(["transfer", "hangup"]);
    expect(names(buildLeanAssistantPayload(noAddress(sarasota()), BASE, settings, null).tools)).not.toContain("find_address");
    expect(leanToolNames(sarasota(), BASE)).toContain("find_address");
    expect(leanToolNames(noAddress(sarasota()), BASE)).not.toContain("find_address");
    expect(leanTools(noAddress(sarasota()), BASE).length).toBe(leanTools(sarasota(), BASE).length - 1);
  });

  it("lean payload keeps the owner's voice pick (#168) alongside find_address", () => {
    const payload = buildLeanAssistantPayload({ ...sarasota(), ottoVoice: "keith" }, BASE, leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*" }), null);
    expect((payload.voice_settings as { voice: string }).voice).toBe(telnyxVoiceFor("keith"));
    expect(names(payload.tools)).toContain("find_address");
  });

  it("the standard stack never has it, and its routes are unchanged", () => {
    for (const config of [sarasota(), noAddress(sarasota()), createDemoConfig()]) {
      expect(names(buildTelnyxAssistantUpdate(config, BASE).tools)).not.toContain("find_address");
      expect(String(buildTelnyxAssistantUpdate(config, BASE).instructions)).not.toContain("find_address");
    }
    expect(Object.values(TOOL_ROUTES)).not.toContain("find_address");
  });

  it("LEAN_VOICE_TENANT_IDS unset: configure-telnyx pushes exactly today's payload to every shop", async () => {
    const store = new InMemoryStore();
    const stamp = clock.now().toISOString();
    for (const tenantId of ["demo", "shop_a", "shop_b"]) {
      await store.saveConfig({ ...sarasota(createDemoConfig(tenantId)), paused: false });
      if (tenantId !== "demo") await store.saveProviderRoute({ provider: "telnyx", externalId: `assistant-${tenantId}`, tenantId, createdAt: stamp, updatedAt: stamp });
    }
    const unset = await planAssistantPushes({ store, defaultTenantId: "demo", demoAssistantId: "assistant-demo", publicBaseUrl: BASE, readAssistant: async () => ({}) });
    for (const push of unset) {
      expect(push.mode).not.toBe("lean");
      expect(JSON.stringify(push.update)).not.toContain("find_address");
      expect(names(push.update.tools)).toEqual(names(buildTelnyxAssistantUpdate(await store.getConfig(push.tenantId), BASE).tools));
    }
    const listed = await planAssistantPushes({ store, defaultTenantId: "demo", demoAssistantId: "assistant-demo", publicBaseUrl: BASE, lean: leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "shop_a" }), readAssistant: async () => ({}) });
    expect(listed.map((push) => [push.tenantId, names(push.update.tools).includes("find_address")])).toEqual([["demo", false], ["shop_a", true], ["shop_b", false]]);
  });

  it("the lab assistant: book_slot and triage_call, plus find_address for a shop that asks for an address", () => {
    expect(labS2sToolNames(sarasota())).toEqual([...LAB_S2S_TOOLS, "find_address"]);
    expect(labS2sToolNames(noAddress(sarasota()))).toEqual([...LAB_S2S_TOOLS]);
  });
});

describe("find_address prompt rule", () => {
  it("named only where the tool is: lean and lab shops that ask for an address", () => {
    const lean = buildLabS2sPrompt(sarasota(), context, { openTimes: null, towns: ["Sarasota FL"] }, leanToolNames(sarasota(), BASE));
    // Under the address step, under Tools, and one example turn.
    expect(lean).toContain(`If they describe a place instead (a store, a landmark, cross streets, part of an address): call find_address, then confirm once from its say line: "The Publix at fifty-three ninety-one Fruitville Road in Sarasota, that right?" Never say an address it didn't return; if it finds nothing, ask for the street address with the town.`);
    expect(lean).toContain("- find_address only when the caller gives a place instead of a street address, with their words and the town if they said one");
    expect(lean).toContain("- No lookups besides find_address: everything else you can know is in this prompt.");
    expect(lean).toContain("and the town if they said one, and no words before it: a short line plays while it looks.");
    expect(lean).toContain("Call book_slot, triage_call or save_intake with no words before it");
    expect(lean).toContain("Otto (after find_address): The hardware store at twelve-oh-five Oak Street in Lakeview, that right?");
    expect(lean).toContain("Write every number in words");
    // The example turn keeps the thirty-word cap and has no digits.
    const turn = lean.split("\n").find((line) => line.startsWith("Otto (after find_address):"))!.replace("Otto (after find_address): ", "");
    expect(turn.split(/\s+/).length).toBeLessThanOrEqual(30);
    expect(turn).not.toMatch(/\d/);
    const lab = buildLabS2sPrompt(sarasota(), context, { openTimes: null, towns: [] }, labS2sToolNames(sarasota()));
    expect(lab).toContain("call find_address, then confirm once from its say line");
    expect(lab).toContain("- find_address only when the caller gives a place");
    for (const without of [
      buildLabS2sPrompt(sarasota(), context, { openTimes: null, towns: [] }),
      buildLabS2sPrompt(noAddress(sarasota()), context, { openTimes: null, towns: [] }, leanToolNames(noAddress(sarasota()), BASE)),
      buildLabS2sPrompt(noAddress(sarasota()), context, { openTimes: null, towns: [] }, [...LAB_S2S_TOOLS, "find_address"]),
    ]) {
      expect(without).not.toContain("find_address");
      expect(without).toContain("- No lookups: everything you can know is in this prompt.");
    }
  });
});

describe("addresses in words", () => {
  it("house numbers the way people say them", () => {
    expect(["7", "41", "100", "105", "480", "1000", "1001", "1205", "1420", "2010", "3100", "5391", "8405", "13451", "13045", "12000", "1234567", "0123"].map(spokenHouseNumber)).toEqual([
      "seven", "forty-one", "one hundred", "one-oh-five", "four-eighty", "one thousand", "one thousand one", "twelve-oh-five", "fourteen twenty", "twenty ten", "thirty-one hundred", "fifty-three ninety-one", "eighty-four-oh-five", "thirteen four fifty-one", "thirteen oh forty-five", "twelve thousand", "one two three four five six seven", "zero one two three",
    ]);
  });

  it("streets: numbers, ordinals, a trailing suffix and directions in words, never a digit", () => {
    expect(spokenStreet("5391 Fruitville Rd")).toBe("fifty-three ninety-one Fruitville Road");
    expect(spokenStreet("1420 N Tamiami Trl")).toBe("fourteen twenty North Tamiami Trail");
    expect(spokenStreet("22 W 17th St")).toBe("twenty-two West seventeenth Street");
    expect(spokenStreet("4100 US-41")).toBe("forty-one hundred US forty-one");
    expect(spokenStreet("12 St Armands Cir")).toBe("twelve St Armands Circle");
    for (const street of ["5391 Fruitville Rd", "1420 N Tamiami Trl", "22 W 17th St", "4100 US-41", "101st Ave"]) expect(spokenStreet(street)).not.toMatch(/\d/);
  });

  it("the query keeps the caller's words and adds the area only once", () => {
    const config = sarasota();
    expect(placesQuery("Publix on Honore and Fruitville", undefined, config)).toBe("Publix on Honore and Fruitville near Sarasota FL");
    expect(placesQuery("Publix in Sarasota", undefined, config)).toBe("Publix in Sarasota");
    expect(placesQuery("Main and Fifth", "Bradenton", config)).toBe("Main and Fifth, Bradenton");
    expect(placesQuery("Main and Fifth", undefined, { serviceAreaTerms: ["34232", "FL"] })).toBe("Main and Fifth near 34232");
    expect(placesQuery("Main and Fifth", undefined, { serviceAreaTerms: [] })).toBe("Main and Fifth");
  });
});
