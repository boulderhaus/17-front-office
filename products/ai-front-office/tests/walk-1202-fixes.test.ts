import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildAlerts, hungUpEarly } from "../web/src/lib/alerts.js";
import { createConnection, isNetworkFailure, OFFLINE_BANNER, OFFLINE_MESSAGE, PROBE_EVERY_MS } from "../web/src/lib/connection.js";
import { jobColumns, replyRank } from "../web/src/lib/jobs.js";
import type { ApiCall, ApiDashboard, ApiTask } from "../web/src/lib/types.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { renderErrorPage } from "../src/admin/error-page.js";
import { ICON_FILES, ICON_LINKS } from "../src/admin/icons.js";
import { renderMarketing } from "../src/admin/marketing.js";
import { renderForgotPassword, renderOwnerLogin, renderOwnerSignup, renderPrivacy } from "../src/admin/render.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import { demoEnvironment } from "../src/config/environment.js";
import { planCatalog, priceQuote } from "../src/domain/plans.js";

// derive.ts uses the web app's own import style, so it is loaded at run time (as tests/support/live-shop.ts does).
interface Derived { nowMs: number; actionable: ApiTask[]; snoozed: ApiTask[]; handled: ApiTask[]; callsById: Map<string, ApiCall> }
async function deriveLib() {
  const specifier: string = "../web/src/lib/derive.ts";
  return await import(specifier) as { derive: (data: ApiDashboard) => Derived; urgency: (task: ApiTask | undefined, call: ApiCall | undefined, nowMs?: number) => { label: string } };
}

const NOW = Date.parse("2026-12-02T22:40:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
type Severity = "life_safety" | "urgent";
const call = (id: string, minutesAgo: number, more: { severity?: Severity; duration?: number; outcome?: string; problem?: string } = {}): ApiCall => ({
  id, phone: `+1212555010${id.length}${id.charCodeAt(0) % 10}`, startedAt: ago(minutesAgo + 3), endedAt: ago(minutesAgo), durationSeconds: more.duration ?? 120,
  outcome: more.outcome ?? "handoff_queued",
  fields: { callerName: `Sample ${id}`, problemDescription: more.problem ?? `Problem ${id}`, address: `${id.length} ${id} St`, serviceCategory: "HVAC repair", equipmentDetails: null, accessNotes: null, requestedStart: null },
  emergency: more.severity ? { emergency: true, severity: more.severity, immediateInstruction: null } : null,
} as unknown as ApiCall);
const task = (callId: string, minutesAgo: number, priority: "high" | "normal" = "normal"): ApiTask => ({
  id: `t-${callId}`, callId, priority, status: "open", dueAt: ago(minutesAgo - 13), reason: "Call back", completedAt: null, updatedAt: ago(minutesAgo), ownerOutcome: null,
} as unknown as ApiTask);
const dashboard = (calls: ApiCall[], tasks: ApiTask[]) => ({ now: new Date(NOW).toISOString(), shop: { timezone: "America/New_York" }, calls, tasks, usage: { countedCalls: 0, includedCalls: 60, fairUseCalls: null, extraCalls: 0 } } as unknown as ApiDashboard);

describe("1. emergencies sit at the top of Needs reply (walk 12-02: a gas smell sat under a no-heat call)", () => {
  // The walk's data: the emergency is newer, so its call back is due later than the urgent one's.
  const calls = [call("gas", 4, { severity: "life_safety" }), call("heat", 18, { severity: "urgent" }), call("quote", 45)];
  const tasks = [task("heat", 18, "high"), task("quote", 45), task("gas", 4, "high")];

  it("ranks an emergency, then urgent, then the rest", () => {
    expect(replyRank({ priority: "high" }, { emergency: { emergency: true, severity: "life_safety" } })).toBe(0);
    expect(replyRank({ priority: "normal" }, { emergency: { emergency: true, severity: "life_safety" } })).toBe(0);
    expect(replyRank({ priority: "high" }, null as never)).toBe(1);
    expect(replyRank({ priority: "normal" }, { emergency: { emergency: true, severity: "urgent" } })).toBe(1);
    expect(replyRank({ priority: "normal" }, { emergency: null })).toBe(2);
  });

  it("orders Calls' Needs reply and the Jobs column the same way: emergency, urgent, then the others", async () => {
    const d = (await deriveLib()).derive(dashboard(calls, tasks));
    expect(d.actionable.map((one) => one.callId)).toEqual(["gas", "heat", "quote"]);
    const reply = jobColumns({ callsById: d.callsById, actionable: d.actionable, snoozed: [], handled: [], nowMs: NOW, date: (iso) => iso })[0]!;
    expect(reply.cards.map((card) => [card.call.id, card.label])).toEqual([["gas", "Emergency"], ["heat", "Urgent"], ["quote", "Call back"]]);
  });

  it("puts an older emergency above a newer urgent call too, and the bell lists the emergency first", async () => {
    const older = [call("gas", 40, { severity: "life_safety" }), call("heat", 5, { severity: "urgent" })];
    const open = [task("heat", 5, "high"), task("gas", 40, "high")];
    const d = (await deriveLib()).derive(dashboard(older, open));
    expect(d.actionable.map((one) => one.callId)).toEqual(["gas", "heat"]);
    expect(jobColumns({ callsById: d.callsById, actionable: d.actionable, snoozed: [], handled: [], nowMs: NOW, date: (iso) => iso })[0]!.cards.map((card) => card.call.id)).toEqual(["gas", "heat"]);
    expect(buildAlerts({ calls, tasks, nowMs: NOW })[0]!.title).toBe("Emergency: Sample gas");
  });
});

describe("2. a caller who hung up early reads \"Hung up early\" everywhere (walk 12-02: Answered, Took a message and Hung up early for one 9-second call)", () => {
  // Nothing captured: no name, no problem, no address.
  const short = { ...call("hang", 30, { duration: 9, problem: "" }), fields: { ...call("hang", 30).fields, callerName: null, problemDescription: "", address: null } } as ApiCall;
  // Short, but Otto got something: it keeps its normal label (review on #187).
  const brief = (fields: Partial<ApiCall["fields"]>) => ({ ...short, id: "brief", fields: { ...short.fields, ...fields } }) as ApiCall;
  const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");

  it("is a call that ended under 20 seconds with nothing captured, never a booking, spam, a live call or an urgent one", () => {
    expect(hungUpEarly(short)).toBe(true);
    // A 15-second call that got a problem, an address or a name is not "hung up early".
    expect(hungUpEarly({ ...brief({ problemDescription: "Water heater leaking" }), durationSeconds: 15 })).toBe(false);
    expect(hungUpEarly(brief({ address: "12 Elm St" }))).toBe(false);
    expect(hungUpEarly(brief({ callerName: "Pat" }))).toBe(false);
    expect(hungUpEarly(brief({ problemDescription: "   " }))).toBe(true);
    expect(hungUpEarly(call("long", 30, { duration: 20 }))).toBe(false);
    expect(hungUpEarly(call("spam", 30, { duration: 9, outcome: "ignored_spam" }))).toBe(false);
    expect(hungUpEarly(call("book", 30, { duration: 9, outcome: "booked" }))).toBe(false);
    expect(hungUpEarly(call("hot", 30, { duration: 9, severity: "urgent" }))).toBe(false);
    expect(hungUpEarly({ ...short, endedAt: null } as ApiCall)).toBe(false);
  });

  it("says Hung up early on the Calls badge (with or without a follow-up), in Jobs and in the bell", async () => {
    const { urgency } = await deriveLib();
    expect(urgency(undefined, short, NOW).label).toBe("Hung up early");
    expect(urgency(task("hang", 30), short, NOW).label).toBe("Hung up early");
    expect(urgency(task("ok", 30), call("ok", 30), NOW).label).toBe("Call back");
    expect(urgency(undefined, call("ok", 30), NOW).label).toBe("Answered");
    const reply = jobColumns({ callsById: new Map([["hang", short]]), actionable: [task("hang", 30)], snoozed: [], handled: [], nowMs: NOW, date: (iso) => iso })[0]!;
    expect(reply.cards[0]!.label).toBe("Hung up early");
    expect(buildAlerts({ calls: [short], tasks: [], nowMs: NOW })[0]).toMatchObject({ kind: "short", title: "Hung up early: Unknown caller", detail: "Ended before Otto got the details" });
  });

  it("keeps a short call that captured details on its normal label and job type in Calls, Jobs, the call page and the bell", async () => {
    const { urgency } = await deriveLib();
    const got = { ...brief({ callerName: "Pat", problemDescription: "Water heater leaking" }), durationSeconds: 15 } as ApiCall;
    expect(urgency(task("brief", 30), got, NOW).label).toBe("Call back");
    expect(urgency(undefined, got, NOW).label).toBe("Answered");
    const reply = jobColumns({ callsById: new Map([["brief", got]]), actionable: [task("brief", 30)], snoozed: [], handled: [], nowMs: NOW, date: (iso) => iso })[0]!;
    expect(reply.cards[0]!.label).toBe("Call back");
    expect(buildAlerts({ calls: [got], tasks: [task("brief", 30)], nowMs: NOW })[0]).toMatchObject({ kind: "callback", title: "Call back Pat" });
    // One rule: Jobs and the call page use lib/alerts' hungUpEarly (job type hidden only when it is true), not a copy.
    expect(web("lib/jobs.ts")).toContain('import { HUNG_UP_EARLY, hungUpEarly } from "./alerts.js"');
    expect(web("lib/jobs.ts")).not.toContain("function shortCall");
    expect(web("pages/call.tsx")).toContain("const hungUp = hungUpEarly(call)");
  });

  it("on the call page: Outcome Hung up early, no made-up job type, and the bell's line under the name", () => {
    const page = web("pages/call.tsx");
    // A call the owner put off keeps "Waiting", as on Calls and Jobs (review #187).
    expect(page).toContain('if (hungUp && status.outcome[0] === "Outcome" && status.outcome[1] !== "Waiting") status.outcome = ["Outcome", HUNG_UP_EARLY]');
    expect(page).toContain('...(spam || hungUp ? [] : [["Job type"');
    expect(web("components/app/call-parts.tsx")).toContain("hungUpEarly(call) ? HUNG_UP_EARLY_LINE");
    expect(web("pages/today.tsx")).toContain('hungUpEarly(call) ? HUNG_UP_EARLY_LINE : "No summary"');
  });
});

describe("4. a dropped call's badge says Call dropped, as its page does (walk 12-02: the list said Call back)", () => {
  it("reads Call dropped on Calls and in Jobs, while it waits for a call back and after", async () => {
    const { urgency } = await deriveLib();
    const dropped = call("drop", 300, { duration: 40, outcome: "failed" });
    expect(urgency(task("drop", 300), dropped, NOW).label).toBe("Call dropped");
    expect(urgency(undefined, dropped, NOW).label).toBe("Call dropped");
    const reply = jobColumns({ callsById: new Map([["drop", dropped]]), actionable: [task("drop", 300)], snoozed: [], handled: [], nowMs: NOW, date: (iso) => iso })[0]!;
    expect(reply.cards[0]!.label).toBe("Call dropped");
  });
});

describe("3. when Call Otto can't be reached, it says so plainly (walk 12-02: \"Failed to fetch\", and stale calls shown as live)", () => {
  const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");

  it("marks the app offline when a request gets no answer, and back online on the next answer of any kind", () => {
    const state = createConnection();
    const seen: boolean[] = [];
    const stop = state.subscribe((offline) => seen.push(offline));
    expect(state.isOffline()).toBe(false);
    state.failed();
    state.failed();
    expect(state.isOffline()).toBe(true);
    state.reached();
    expect(state.isOffline()).toBe(false);
    stop();
    state.failed();
    // Told once per change, and not after unsubscribing.
    expect(seen).toEqual([true, false]);
  });

  it("asks again every 12 seconds and on the browser's online event while offline, clears on the first answer, then stops", async () => {
    const timers: { tick: (() => void) | null; online: (() => void) | null } = { tick: null, online: null };
    const answers = [false, false, true];
    let asked = 0;
    const state = createConnection({
      probe: async () => { asked += 1; return answers.shift() ?? true; },
      every: (run, ms) => { expect(ms).toBe(PROBE_EVERY_MS); timers.tick = run; return () => { timers.tick = null; }; },
      onOnline: (run) => { timers.online = run; return () => { timers.online = null; }; },
    });
    expect(PROBE_EVERY_MS).toBeGreaterThanOrEqual(10_000);
    expect(PROBE_EVERY_MS).toBeLessThanOrEqual(15_000);
    expect(timers).toEqual({ tick: null, online: null });
    state.failed();
    expect(timers.tick).not.toBeNull();
    expect(timers.online).not.toBeNull();
    await state.check();
    timers.online!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.isOffline()).toBe(true);
    timers.tick!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.isOffline()).toBe(false);
    expect([timers.tick, timers.online, asked]).toEqual([null, null, 3]);
    await state.check();
    expect(asked).toBe(3);
  });

  it("tells a network failure from any other error", () => {
    expect(isNetworkFailure(new TypeError("Failed to fetch"))).toBe(true);
    expect(isNetworkFailure(new TypeError("Load failed"))).toBe(true);
    expect(isNetworkFailure(new Error("NetworkError when attempting to fetch resource."))).toBe(true);
    expect(isNetworkFailure(new Error("Something went wrong. Please try again."))).toBe(false);
  });

  it("never shows the browser's words: every request goes through one catch, and one banner shows while offline", () => {
    expect(OFFLINE_MESSAGE).toBe("Can’t reach Call Otto. Check your connection and try again.");
    for (const words of [OFFLINE_MESSAGE, OFFLINE_BANNER]) expect(words).not.toMatch(/—|fetch/i);
    const api = web("lib/api.ts");
    expect(api).toContain("connection.failed()\n    throw new ApiError(OFFLINE_MESSAGE, 0)");
    expect(api).toContain("connection.reached()");
    expect(web("App.tsx")).toContain("<OfflineBanner />");
    expect(web("components/app/offline-banner.tsx")).toContain('role="status"');
    expect(web("lib/api.ts")).toContain('fetch("/healthz", { cache: "no-store", credentials: "omit" })');
  });
});

describe("6. /signup?plan=team says which plan is picked, and how to change it (walk 12-02)", () => {
  const STRIPE = { STRIPE_SECRET_KEY: "sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_WEBHOOK_SECRET: "whsec_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_PRICE_ID_SOLO: "price_solo", STRIPE_PRICE_ID_TEAM: "price_team", STRIPE_PRICE_ID_FLEET: "price_fleet", STRIPE_FIRST_MONTH_COUPON_ID: "first_month_50" };
  // As the server builds them: each plan's quote is priceQuote's, the same one checkout charges.
  const signupPlans = (trialDays = 0) => planCatalog(demoEnvironment(STRIPE)).map((plan) => ({ id: plan.id, label: plan.label, priceCents: plan.priceCents, firstMonthCents: plan.firstMonthCents, includedCalls: plan.includedCalls, blurb: plan.blurb, who: plan.who, chargeNote: "", quote: priceQuote({ plan, unlimited: false, now: new Date(NOW), trialDays }) }));
  const plans = signupPlans();
  const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

  it("names the plan and its catalog price on the first screen, with a link back to the plans", () => {
    const page = renderOwnerSignup("", { plan: "team" }, { plans });
    expect(text(page)).toContain("Your plan: Team , $74.50 first month, then $149/mo. Change plan");
    expect(page).toContain('<a href="/#pricing">Change plan</a>');
    expect(text(renderOwnerSignup("", { plan: "fleet" }, { plans }))).toContain("Your plan: Fleet , $149.50 first month, then $299/mo.");
  });

  it("with a free trial says the trial, never \"$0 first month\", and with no quote names the plan without a price", () => {
    const trial = text(renderOwnerSignup("", { plan: "solo" }, { plans: signupPlans(7) }));
    expect(trial).toContain("Your plan: Solo , 7 days free, then $49/mo. Change plan");
    expect(trial).not.toContain("$0");
    expect(trial).not.toContain("first month");
    const bare = plans.map(({ quote: _quote, ...plan }) => plan);
    expect(text(renderOwnerSignup("", { plan: "team" }, { plans: bare }))).toContain("Your plan: Team . Change plan");
  });

  it("says nothing about a plan when none was picked, or the pick isn't sold", () => {
    expect(renderOwnerSignup("", {}, { plans })).not.toContain('class="pickedplan"');
    expect(renderOwnerSignup("", { plan: "pro" }, { plans })).not.toContain('class="pickedplan"');
  });

  it("checks that plan on the shop screen, and the checked card stands out", () => {
    const shop = renderOwnerSignup("", { plan: "team" }, { plans, verified: { email: "owner@synthetic.example", provider: "google" } });
    expect(shop).toContain('id="plan-team" value="team" checked');
    expect(shop).toContain("label.plan:has(input:checked){border:2px solid #0b2545;padding:11px 13px;box-shadow:none;background:#f4f8c9}");
  });
});

describe("7. every page has Call Otto's icon in the tab (walk 12-02: no icon link, /favicon.ico was a 404)", () => {
  it("links the icons from the homepage, sign-up, sign-in, password reset, error pages and the owner app", () => {
    const pages = {
      landing: renderMarketing(createDemoConfig(), [], { plans: planCatalog(demoEnvironment()) }),
      signup: renderOwnerSignup(),
      login: renderOwnerLogin(),
      forgot: renderForgotPassword({ emailEnabled: true }),
      error: renderErrorPage({ status: 404, title: "Page not found", message: "Gone.", back: { href: "/", label: "Home" } }),
      privacy: renderPrivacy(createDemoConfig()),
    };
    for (const [name, html] of Object.entries(pages)) expect(html, name).toContain(`<head><meta charset="utf-8">${ICON_LINKS}`);
    const app = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
    expect(app).toContain('<link rel="icon" href="/favicon.ico" sizes="48x48" />');
    expect(app).toContain('<link rel="icon" type="image/png" sizes="32x32" href="/assets/favicon-32.png" />');
  });

  it("serves the icon files, made from the mascot on brand yellow", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const handler = createRequestHandler({ env: demoEnvironment(), store, calendar: new InMemoryCalendar(), clock: { now: () => new Date(NOW) }, integrations: {}, logger: () => undefined });
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      for (const [path, type] of [["/favicon.ico", "image/x-icon"], ["/assets/favicon-32.png", "image/png"], ["/assets/apple-touch-icon.png", "image/png"], ["/assets/icon-192.png", "image/png"], ["/assets/icon-512-maskable.png", "image/png"]] as const) {
        const response = await fetch(`http://127.0.0.1:${port}${path}`);
        expect([path, response.status, response.headers.get("content-type")]).toEqual([path, 200, type]);
        expect((await response.arrayBuffer()).byteLength, path).toBeGreaterThan(1_000);
      }
      // The offline probe's GET answers without a sign-in.
      expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const png = readFileSync(new URL("../public/assets/favicon-32.png", import.meta.url));
    expect(png.subarray(1, 4).toString()).toBe("PNG");
  });
});

describe("8. one brand mark from the homepage to the app: the mascot's head, never \"CO\" (walk 12-02)", () => {
  const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");

  it("shows the mascot's head beside the wordmark on sign-up, sign-in, error pages and the app", () => {
    for (const html of [renderOwnerSignup(), renderOwnerLogin(), renderErrorPage({ status: 404, title: "Page not found", message: "Gone.", back: { href: "/", label: "Home" } })]) {
      expect(html).toContain('<img src="/assets/otto-head.png" alt=""');
      expect(html).not.toMatch(/>CO</);
    }
    const bits = web("components/app/bits.tsx");
    expect(bits).toContain('<img src="/assets/otto-head.png" alt="" width={32} height={32}');
    expect(bits).not.toMatch(/>CO</);
    expect(ICON_FILES["/assets/otto-head.png"]).toEqual({ file: "assets/otto-head.png", type: "image/png" });
  });
});
