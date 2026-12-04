import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { loadEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { forwardingPlan, type CarrierFamily } from "../src/domain/forwarding.js";
import { createRequestHandler } from "../src/http/app.js";
import { RING_SEQ_STORAGE_KEY } from "../web/src/lib/ring-codes.js";

/**
 * The regression net for setup's forwarding step (review 12-03). One table: every carrier family x how calls work x
 * what happened last. For each row the shop's forwarding state is written the way the server stores it, the real
 * server builds the dashboard, the real forwarding card is rendered from it (as an iPhone), and "Call me now" is
 * really asked of the server. Each row says what must be on screen: the step shown, whether the test can be
 * started, the code shown, and whether "Call me now" is held. A change that opens a dead end changes a row here.
 * Synthetic numbers only; Telnyx is a recording fake. Needs web/node_modules (CI installs it before the check).
 */
const hasWeb = existsSync(new URL("../web/node_modules/react-dom/package.json", import.meta.url));
if (!hasWeb && process.env.CI) throw new Error("web/node_modules is missing: run npm ci in products/ai-front-office/web before the check");

const LINE = "+19415550123";
const MOBILE = "+19415550142";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 27_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.1 Mobile/15E148 Safari/604.1";

type Carrier = "verizon" | "att" | "tmobile" | "fi" | "office";
type Mode = "every" | "ring";
type Outcome = "never" | "passed" | "phone" | "voicemail" | "help" | "relaunch";

const CARRIERS: Record<Carrier, { name: string; lineType: string; family: CarrierFamily }> = {
  verizon: { name: "Verizon Wireless", lineType: "mobile", family: "verizon" },
  att: { name: "AT&T Mobility", lineType: "mobile", family: "gsm" },
  tmobile: { name: "T-Mobile USA", lineType: "mobile", family: "gsm" },
  fi: { name: "Google Fi", lineType: "mobile", family: "office" },
  office: { name: "Comcast Business", lineType: "fixed line", family: "office" },
};

/** What must be on screen, and whether the server holds "Call me now". */
interface Expected {
  /** The forwarding step's title, or "Forwarding works" once the passed view shows instead of the steps. */
  step: string;
  /** The Test button: "on", "off" (disabled), "again" (the passed view's link), or "none" (no test for this choice). */
  test: "on" | "off" | "again" | "none";
  /** The code on screen, "settings <digits>" for the iPhone switch's Forward To number, or "none". */
  code: string;
  /** "Call me now" is held by the server (our call would only reach Otto). */
  held: boolean;
}

const TYPE = "Type this code into your Phone keypad";
const SWITCH = "Turn on Call Forwarding in Settings";
const PLAIN = "Turn forwarding on";
const CLEAR = "Clear the old forwarding first";
const TOGETHER = "Let’s set it up together";
const WORKS = "Forwarding works";
const NO_RING_FIRST = "Google Fi has no ring first";

const CODE_1 = "**61*19415550123**10#";
const CODE_2 = "**62*19415550123#";
const CODE_3 = "**67*19415550123#";
const SETTINGS = "settings 9415550123";

// Outcomes: never (no test yet), passed, phone (the phone answered our test itself), voicemail (the test ended in
// voicemail), help (ring first only: three tests in a row reached Otto with no ring), relaunch (never tested; the
// app was closed and opened again after every code was marked typed).
// prettier-ignore
const TABLE: Array<[Carrier, Mode, Outcome, Expected]> = [
  // ---- Verizon: one typed code per choice, no iPhone switch, no three-code sequence.
  ["verizon", "every", "never",     { step: TYPE,  test: "on",    code: "*729415550123", held: false }],
  ["verizon", "every", "passed",    { step: WORKS, test: "again", code: "none",          held: true }],
  ["verizon", "every", "phone",     { step: TYPE,  test: "on",    code: "*729415550123", held: false }],
  ["verizon", "every", "voicemail", { step: TYPE,  test: "on",    code: "*729415550123", held: false }],
  ["verizon", "every", "relaunch",  { step: TYPE,  test: "on",    code: "*729415550123", held: false }],
  ["verizon", "ring",  "never",     { step: TYPE,  test: "on",    code: "*719415550123", held: false }],
  ["verizon", "ring",  "passed",    { step: WORKS, test: "again", code: "none",          held: false }],
  ["verizon", "ring",  "phone",     { step: TYPE,  test: "on",    code: "*719415550123", held: false }],
  ["verizon", "ring",  "voicemail", { step: TYPE,  test: "on",    code: "*719415550123", held: false }],
  // Reached Otto with no ring: every call is still forwarded, so *73 first, and our call would only reach Otto.
  ["verizon", "ring",  "help",      { step: CLEAR, test: "on",    code: "*73",           held: true }],
  ["verizon", "ring",  "relaunch",  { step: TYPE,  test: "on",    code: "*719415550123", held: false }],

  // ---- AT&T family: every call leads with the iPhone switch; ring first is three typed codes.
  ["att", "every", "never",     { step: SWITCH, test: "on",    code: SETTINGS, held: false }],
  ["att", "every", "passed",    { step: WORKS,  test: "again", code: "none",   held: true }],
  // The walk: every call picked, the iPhone answered our test. Nothing is held.
  ["att", "every", "phone",     { step: SWITCH, test: "on",    code: SETTINGS, held: false }],
  ["att", "every", "voicemail", { step: SWITCH, test: "on",    code: SETTINGS, held: false }],
  ["att", "every", "relaunch",  { step: SWITCH, test: "on",    code: SETTINGS, held: false }],
  // Nothing marked typed yet: the test waits.
  ["att", "ring",  "never",     { step: TYPE,   test: "off",   code: CODE_1,   held: false }],
  // Passed, and nothing marked on this device: the reminder offers code 2.
  ["att", "ring",  "passed",    { step: WORKS,  test: "again", code: CODE_2,   held: false }],
  ["att", "ring",  "phone",     { step: TYPE,   test: "off",   code: CODE_1,   held: false }],
  // A voicemail miss: clear and retry. The codes are hidden behind the clear step, so the test is on.
  ["att", "ring",  "voicemail", { step: CLEAR,  test: "on",    code: "##002#", held: false }],
  // The help stage: no codes on screen, so the test is ALWAYS on (the round-3 dead end).
  ["att", "ring",  "help",      { step: TOGETHER, test: "on",  code: "none",   held: true }],
  // Relaunched with all three marked: code 3 on screen, the test on.
  ["att", "ring",  "relaunch",  { step: TYPE,   test: "on",    code: CODE_3,   held: false }],

  // ---- T-Mobile family: the same shape as AT&T (the two differ only in the other form after a second miss).
  ["tmobile", "every", "never",     { step: SWITCH, test: "on",    code: SETTINGS, held: false }],
  ["tmobile", "every", "passed",    { step: WORKS,  test: "again", code: "none",   held: true }],
  ["tmobile", "every", "phone",     { step: SWITCH, test: "on",    code: SETTINGS, held: false }],
  ["tmobile", "every", "voicemail", { step: SWITCH, test: "on",    code: SETTINGS, held: false }],
  ["tmobile", "every", "relaunch",  { step: SWITCH, test: "on",    code: SETTINGS, held: false }],
  ["tmobile", "ring",  "never",     { step: TYPE,   test: "off",   code: CODE_1,   held: false }],
  ["tmobile", "ring",  "passed",    { step: WORKS,  test: "again", code: CODE_2,   held: false }],
  ["tmobile", "ring",  "phone",     { step: TYPE,   test: "off",   code: CODE_1,   held: false }],
  ["tmobile", "ring",  "voicemail", { step: CLEAR,  test: "on",    code: "##002#", held: false }],
  ["tmobile", "ring",  "help",      { step: TOGETHER, test: "on",  code: "none",   held: true }],
  ["tmobile", "ring",  "relaunch",  { step: TYPE,   test: "on",    code: CODE_3,   held: false }],

  // ---- Google Fi: its own app, never a code or the iPhone switch; no ring first at all, so nothing to test there.
  ["fi", "every", "never",     { step: PLAIN, test: "on",    code: "none", held: false }],
  ["fi", "every", "passed",    { step: WORKS, test: "again", code: "none", held: true }],
  ["fi", "every", "phone",     { step: PLAIN, test: "on",    code: "none", held: false }],
  ["fi", "every", "voicemail", { step: PLAIN, test: "on",    code: "none", held: false }],
  ["fi", "every", "relaunch",  { step: PLAIN, test: "on",    code: "none", held: false }],
  ["fi", "ring",  "never",     { step: NO_RING_FIRST, test: "none",  code: "none", held: false }],
  // A recorded ring-first pass (a line wrongly placed as Fi) still shows as working.
  ["fi", "ring",  "passed",    { step: WORKS,         test: "again", code: "none", held: false }],
  ["fi", "ring",  "phone",     { step: NO_RING_FIRST, test: "none",  code: "none", held: false }],
  ["fi", "ring",  "voicemail", { step: NO_RING_FIRST, test: "none",  code: "none", held: false }],
  // Whatever a test found, the refusal stays; the test that reached Otto with no ring still holds the help call.
  ["fi", "ring",  "help",      { step: NO_RING_FIRST, test: "none",  code: "none", held: true }],
  ["fi", "ring",  "relaunch",  { step: NO_RING_FIRST, test: "none",  code: "none", held: false }],

  // ---- Office and landline: set in the phone company's website; no code on screen.
  ["office", "every", "never",     { step: PLAIN, test: "on",    code: "none", held: false }],
  ["office", "every", "passed",    { step: WORKS, test: "again", code: "none", held: true }],
  ["office", "every", "phone",     { step: PLAIN, test: "on",    code: "none", held: false }],
  ["office", "every", "voicemail", { step: PLAIN, test: "on",    code: "none", held: false }],
  ["office", "every", "relaunch",  { step: PLAIN, test: "on",    code: "none", held: false }],
  ["office", "ring",  "never",     { step: PLAIN, test: "on",    code: "none", held: false }],
  ["office", "ring",  "passed",    { step: WORKS, test: "again", code: "none", held: false }],
  ["office", "ring",  "phone",     { step: PLAIN, test: "on",    code: "none", held: false }],
  ["office", "ring",  "voicemail", { step: PLAIN, test: "on",    code: "none", held: false }],
  ["office", "ring",  "help",      { step: PLAIN, test: "on",    code: "none", held: true }],
  ["office", "ring",  "relaunch",  { step: PLAIN, test: "on",    code: "none", held: false }],
];
/** "help" is the end of ring first's retry ladder; "Otto answers every call" has no ladder, so those five are not rows. */
const NOT_A_SCENARIO = (mode: Mode, outcome: Outcome): boolean => mode === "every" && outcome === "help";

interface Row { carrier: Carrier; mode: Mode; outcome: Outcome; expected: Expected }
const ROWS: Row[] = TABLE.map(([carrier, mode, outcome, expected]) => ({ carrier, mode, outcome, expected }));

describe.skipIf(!hasWeb)("forwarding scenarios: carrier x choice x what happened last", () => {
  const store = new InMemoryStore();
  const clock = { at: new Date("2026-12-03T18:10:00.000Z"), now() { return this.at; } };
  const dials: string[] = [];
  let server: Server;
  let handler: (request: IncomingMessage, response: ServerResponse) => unknown;
  let baseUrl = "";
  let cookie = "";
  let tenantId = "";
  let make: () => typeof handler;

  beforeAll(async () => {
    await store.saveConfig(createDemoConfig());
    const fetcher = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v2/calls") && (init?.method ?? "GET") === "POST") { dials.push(String((JSON.parse(String(init?.body)) as { to?: string }).to)); return new Response(JSON.stringify({ data: { call_control_id: "v3:help-call" } })); }
      return new Response(JSON.stringify({ data: {} }));
    }) as typeof fetch;
    const env = loadEnvironment({
      NODE_ENV: "production", DEMO_MODE: "false", PROVIDER_TEST_MODE: "false",
      PUBLIC_BASE_URL: "https://front-office.example", ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz",
      SESSION_SIGNING_KEY: "session-signing-key-abcdefghijklmnopqrstuvwxyz", DATABASE_URL: "postgresql://synthetic", DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
      TELNYX_API_KEY: "KEY_synthetic", TELNYX_PUBLIC_KEY: Buffer.alloc(32).toString("base64"), TELNYX_FROM_NUMBER: "+15555550199",
      TELNYX_MESSAGING_PROFILE_ID: "00000000-0000-4000-8000-000000000001", TELNYX_ASSISTANT_ID: "template-assistant",
      TELNYX_CAMPAIGN_ID: "campaign-synthetic", TELNYX_MESSAGING_APPROVED: "true", LIVE_PROVIDER_PROOF_AT: "2026-11-01T00:00:00Z",
      STRIPE_SECRET_KEY: "sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_PRICE_ID: "price_synthetic", STRIPE_WEBHOOK_SECRET: "whsec_synthetic_abcdefghijklmnopqrstuvwxyz",
      GOOGLE_CLIENT_ID: "synthetic", GOOGLE_CLIENT_SECRET: "synthetic", OWNER_DESTINATIONS_JSON: "{\"owner-primary\":\"+15555550100\"}",
      TELNYX_CHECK_CONNECTION_ID: "check-connection", TELNYX_TEMPLATE_ASSISTANT_ID: "template-assistant",
    });
    // A fresh handler per row: the per-shop tap limits live in the handler, and every row asks "Call me now" once.
    make = () => createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined, fetcher });
    handler = make();
    server = createServer((request, response) => { void handler(request, response); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    baseUrl = `http://127.0.0.1:${address.port}`;
    // One shop whose owner mobile is the business number (the only case where a help call can loop back).
    const signup = await fetch(`${baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Gulf Coast Air", email: "scenarios@synthetic.example", password: "synthetic-password-42", consent: "yes", phone: "9415550142", ownerSmsConsent: "yes" }) });
    cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const account = (await store.getOwnerAccountByEmail("scenarios@synthetic.example"))!;
    tenantId = account.tenantId;
    const stamp = "2026-11-20T14:00:00.000Z";
    await store.saveSubscription({ tenantId, providerCustomerId: "cus_1", providerSubscriptionId: "sub_1", status: "active", currentPeriodEnd: null, providerEventCreatedAt: stamp, createdAt: stamp, updatedAt: stamp });
    await store.updateOwnerAccountStatus(account.id, "active", stamp);
    await store.saveIntegrationSecret(tenantId, "telnyx", "inbound_number", LINE);
  });
  afterAll(async () => { vi.unstubAllGlobals(); await new Promise<void>((resolve) => server.close(() => resolve())); });

  const set = (key: string, value: unknown) => store.saveIntegrationSecret(tenantId, "forwarding", key, typeof value === "string" ? value : JSON.stringify(value));
  let lastHtml = "";
  const at = (seconds: number) => new Date(clock.at.getTime() - 60_000 + seconds * 1_000).toISOString();

  /** Writes the shop's forwarding state for one row, the way the server stores it. Returns what the app kept on the device. */
  async function arrange(row: Row): Promise<Map<string, string>> {
    for (const key of ["business_number", "carrier", "confirmed_at", "check", "previous_check", "help_requested_at", "setup_call", "setup_calls_placed", "tested_for", "ring_first_misses"]) await store.deleteIntegrationSecret(tenantId, "forwarding", key);
    const carrier = CARRIERS[row.carrier];
    const mode = row.mode === "every" ? "always" : "overflow";
    await store.saveConfig({ ...await store.getConfig(tenantId), operationMode: mode });
    await set("business_number", MOBILE);
    await set("carrier", { ...carrier, chosen: false });
    const choice = row.mode === "every" ? "every-call" : "ring-first";
    const plan = (misses: number) => forwardingPlan(carrier.family, LINE, mode, 2, { carrierName: carrier.name, misses });
    const device = new Map<string, string>();
    if (row.outcome === "passed") {
      await set("check", { startedAt: at(0), method: "auto", endedAt: at(15), choice, code: plan(0).on, forwardedAfterMs: row.mode === "ring" ? 12_000 : 3_000 });
      await set("confirmed_at", at(12));
      await set("tested_for", { mode: choice, code: plan(0).on, at: at(12), timed: true, rangSeconds: row.mode === "ring" ? 10 : null });
    } else if (row.outcome === "phone") {
      // The phone's own screening picked our test up two seconds in.
      await set("check", { startedAt: at(0), method: "auto", screenedAt: at(2), answeredAt: at(2), endedAt: at(8), choice, code: plan(0).on });
    } else if (row.outcome === "voicemail") {
      // Voicemail picked up at 25 seconds. For ring first the server counts that as one miss.
      if (row.mode === "ring") await set("ring_first_misses", "1");
      await set("check", { startedAt: at(0), method: "auto", answeredAt: at(25), endedAt: at(40), amdResult: "machine", choice, code: plan(row.mode === "ring" ? 0 : 0).on });
    } else if (row.outcome === "help") {
      // Three ring-first tests in a row reached Otto with no ring: the last step of the ladder.
      await set("ring_first_misses", "3");
      await set("check", { startedAt: at(0), method: "auto", endedAt: at(5), choice, code: plan(3).on, forwardedAfterMs: 3_000, atOnce: true });
      await set("confirmed_at", at(3));
      await set("tested_for", { mode: "every-call", code: null, at: at(3) });
    } else if (row.outcome === "relaunch") {
      // Never tested; the app was closed and opened again after the owner marked every code typed.
      const codes = [plan(0).on, ...(row.mode === "ring" ? plan(0).extras ?? [] : [])].filter((code): code is string => Boolean(code));
      if (codes.length > 1) device.set(RING_SEQ_STORAGE_KEY, JSON.stringify({ key: codes[0], index: codes.length - 1, typed: codes.map((_, index) => index) }));
    }
    return device;
  }

  /** The real dashboard from the server, the real card rendered from it as an iPhone, and a real "Call me now". */
  async function observe(row: Row): Promise<Expected> {
    const device = await arrange(row);
    handler = make();
    dials.length = 0;
    const dashboard = await (await fetch(`${baseUrl}/api/app/dashboard`, { headers: { cookie } })).json() as { csrf: string; line: { helpCall: { outcome: string | null } | null } };
    vi.resetModules();
    vi.stubGlobal("navigator", { userAgent: IPHONE });
    vi.stubGlobal("localStorage", { getItem: (key: string) => device.get(key) ?? null, setItem: () => undefined, removeItem: () => undefined });
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
    const load = <T>(path: string): Promise<T> => import(/* @vite-ignore */ path) as Promise<T>;
    const React = await load<{ createElement: (type: unknown, props: unknown) => unknown }>("../web/node_modules/react/index.js");
    const { renderToStaticMarkup } = await load<{ renderToStaticMarkup: (node: unknown) => string }>("../web/node_modules/react-dom/server.node.js");
    const { ForwardingCard } = await load<{ ForwardingCard: unknown }>("../web/src/components/app/forwarding-card.tsx");
    const html = renderToStaticMarkup(React.createElement(ForwardingCard, { dashboard }));
    lastHtml = html;
    const plain = (fragment: string) => fragment.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "’").replace(/\s+/g, " ").trim();
    const part = (step: string) => new RegExp(`<li[^>]*data-step="${step}"[^>]*>([\\s\\S]*?)</li>`).exec(html)?.[1] ?? null;
    const forward = part("forward");
    const title = forward ? plain(/<p data-step-title[^>]*>([\s\S]*?)<\/p>/.exec(forward)?.[1] ?? "").replace(/^Done: /, "") : null;
    const testStep = part("test");
    const testButton = testStep ? /<button\b([^>]*)>(?:(?!<\/button>)[\s\S])*?Test (?:it|again)<\/button>/.exec(testStep) : null;
    const code = /data-code="([^"]*)"/.exec(forward ?? html)?.[1] ?? null;
    const number = /data-otto-number="([^"]*)"/.exec(forward ?? "")?.[1] ?? null;
    const help = await fetch(`${baseUrl}/api/app/line/help`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": dashboard.csrf }, body: JSON.stringify({ device: "iphone", dialed: null }) });
    expect(help.status).toBe(200);
    const after = await (await fetch(`${baseUrl}/api/app/dashboard`, { headers: { cookie } })).json() as { line: { helpCall: { outcome: string | null } | null } };
    const held = dials.length === 0 && after.line.helpCall?.outcome === "looped";
    // W3-11: the screen after a held "Call me now" (rendered at the server's time) never points at a code that isn't
    // on it. The help stage of ring first shows no code, yet said "Dial the code above".
    if (held) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(clock.at.getTime() + 5_000));
      try {
        const heldHtml = renderToStaticMarkup(React.createElement(ForwardingCard, { dashboard: after }));
        const heldText = plain(heldHtml);
        // A passed test shows "Forwarding works" instead of the help card; every other held row says why.
        if (row.outcome !== "passed") expect(heldText, `${row.carrier}/${row.mode}/${row.outcome}: the held reason`).toContain("our call would reach Otto, not you");
        if (/code above/i.test(heldText)) expect(heldHtml, `${row.carrier}/${row.mode}/${row.outcome}: "code above" with no code shown`).toMatch(/data-code="[^"]+"/);
        // Never "test again" where the screen has no Test button (Grok on #204: Fi with ring first held).
        if (/test again/i.test(heldText)) expect(heldHtml, `${row.carrier}/${row.mode}/${row.outcome}: "test again" with no Test button`).toMatch(/Test (?:it|again)<\/button>/);
        // Google Fi can't ring the phone first: its held card never offers that, or a Call me that can't lift.
        if (row.carrier === "fi" && row.outcome !== "passed") expect(heldHtml, `${row.carrier}/${row.mode}/${row.outcome}: a button Fi can't use`).not.toMatch(/<button\b[^>]*>(?:(?!<\/button>)[\s\S])*?(?:Ring my phone first|Call me (?:now|again))<\/button>/);
      } finally { vi.useRealTimers(); }
    }
    // Held means no dial and the screen's reason; placed means exactly one dial, to the owner's mobile.
    if (!held) expect(dials).toEqual([MOBILE]);
    return {
      step: title ?? (html.includes("Forwarding works") ? WORKS : "none"),
      test: testButton ? (/\sdisabled(=""|\s|$)/.test(testButton[1]!) ? "off" : "on") : html.includes(">Test it again</button>") ? "again" : "none",
      code: code ? code.replace(/&amp;/g, "&") : number ? `settings ${number}` : "none",
      held,
    };
  }

  it("W3-11: after the held help stage, forwarding off plus a test that rings the phone lets Call me now call", async () => {
    for (const carrier of ["verizon", "att", "tmobile", "office"] as Carrier[]) {
      const row: Row = { carrier, mode: "ring", outcome: "help", expected: TABLE.find(([c, m, o]) => c === carrier && m === "ring" && o === "help")![3] };
      expect((await observe(row)).held, `${carrier}: held first`).toBe(true);
      // The owner turned forward-all off and tested again: the phone answered, so the line no longer sends every call.
      await set("check", { startedAt: at(30), method: "auto", screenedAt: at(32), answeredAt: at(32), endedAt: at(38), choice: "ring-first", code: null });
      await store.deleteIntegrationSecret(tenantId, "forwarding", "setup_call");
      handler = make();
      dials.length = 0;
      const dashboard = await (await fetch(`${baseUrl}/api/app/dashboard`, { headers: { cookie } })).json() as { csrf: string };
      const help = await fetch(`${baseUrl}/api/app/line/help`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": dashboard.csrf }, body: JSON.stringify({ device: "iphone", dialed: null }) });
      expect(help.status).toBe(200);
      expect(dials, `${carrier}: Call me now after the new test`).toEqual([MOBILE]);
    }
  }, 60_000);

  it("the table covers every carrier family x choice x outcome exactly once", () => {
    const carriers: Carrier[] = ["verizon", "att", "tmobile", "fi", "office"];
    const outcomes: Outcome[] = ["never", "passed", "phone", "voicemail", "help", "relaunch"];
    const wanted = carriers.flatMap((carrier) => (["every", "ring"] as Mode[]).flatMap((mode) => outcomes.filter((outcome) => !NOT_A_SCENARIO(mode, outcome)).map((outcome) => `${carrier}/${mode}/${outcome}`)));
    expect(ROWS.map((row) => `${row.carrier}/${row.mode}/${row.outcome}`)).toEqual(wanted);
    expect(ROWS).toHaveLength(55);
  });

  it("gsm ring passed with only code 1: no 'decline' claim", async () => {
    // A pass proves no answer (**61) only; busy and unreachable (**67, **62) are never tested.
    for (const carrier of ["att", "tmobile"] as Carrier[]) {
      const row = ROWS.find((r) => r.carrier === carrier && r.mode === "ring" && r.outcome === "passed")!;
      await observe(row);
      expect(lastHtml, carrier).toContain("Forwarding works");
      expect(lastHtml, carrier).not.toMatch(/decline/i);
    }
    const plan = forwardingPlan("gsm", LINE, "overflow", 2, { carrierName: CARRIERS.att.name });
    expect(plan.what).not.toMatch(/decline/i);
  }, 60_000);

  it("every scenario shows the step, test button, code and Call me now hold the table says", async () => {
    const seen: Array<[Carrier, Mode, Outcome, Expected]> = [];
    for (const row of ROWS) seen.push([row.carrier, row.mode, row.outcome, await observe(row)]);
    // One comparison of the whole table, so a failure shows every row that moved.
    expect(seen).toEqual(TABLE);
    // No dead end anywhere: wherever a test exists and is disabled, the code to type is on screen (so "I typed it" is there).
    for (const [carrier, mode, outcome, shown] of seen) {
      if (shown.test === "off") expect(shown.code, `${carrier}/${mode}/${outcome}`).not.toBe("none");
      if (shown.step === TOGETHER) expect(shown.test, `${carrier}/${mode}/${outcome}`).toBe("on");
    }
  }, 120_000);
});
