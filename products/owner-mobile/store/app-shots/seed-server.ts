// The real owner app (ai-front-office/web, built into web/dist) served by the real request handler over an in-memory
// store seeded with a made-up shop and made-up callers (555-01xx numbers only), for the App Store screens.
// Run from products/ai-front-office: node --import tsx ../owner-mobile/store/app-shots/seed-server.ts
// GET /__login?next=/app/jobs signs the made-up owner in and opens the page. Local only; nothing leaves the machine.
import { createServer } from "node:http";
import { resolve } from "node:path";
import { InMemoryCalendar, InMemoryStore } from "../../../ai-front-office/src/adapters/in-memory.js";
import { demoEnvironment } from "../../../ai-front-office/src/config/environment.js";
import { createDemoConfig } from "../../../ai-front-office/src/domain/config.js";
import { createRequestHandler } from "../../../ai-front-office/src/http/app.js";
import { mintOwnerSession, ownerSessionCookie } from "../../../ai-front-office/src/security/owner-auth.js";
import type { CallRecord, CallbackTask } from "../../../ai-front-office/src/domain/models.js";

const PORT = Number(process.env.PORT || 48790);
// Monday Dec 7 2026, 9:41 AM in Sarasota.
const NOW = new Date("2026-12-07T14:41:00Z");
const clock = { now: () => new Date(NOW) };
const tenantId = "store-shots";
const at = (minutesFromNow: number) => new Date(NOW.getTime() + minutesFromNow * 60_000).toISOString();
const day = (days: number, hour: number, minute = 0) => new Date(Date.UTC(2026, 11, 7 + days, hour + 5, minute)).toISOString();
const env = demoEnvironment({ DEFAULT_TENANT_ID: tenantId, DEFAULT_BUSINESS_NAME: "Gulf Coast Air", DEFAULT_TIMEZONE: "America/New_York" });
const store = new InMemoryStore();
await store.saveConfig({
  ...createDemoConfig(tenantId), paused: false, businessName: "Gulf Coast Air", timezone: "America/New_York",
  greeting: "Thanks for calling Gulf Coast Air. This is Otto. How can I help?", serviceAreaTerms: ["Sarasota FL", "Venice FL"], operationMode: "overflow",
  customQuestions: ["How old is the system?", "Is anyone home to let us in?", "How did you hear about us?"],
  priceSnippets: [{ label: "Service call", text: "Service call" }, { label: "AC tune-up", text: "AC tune-up" }, { label: "Duct cleaning", text: "Duct cleaning" }],
  approvedKnowledge: [{ topic: "Hours", text: "Weekdays 8 to 5" }, { topic: "Brands", text: "We service every brand" }],
});
const account = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", tenantId, email: "owner@example.invalid", displayName: "Ray", passwordHash: "synthetic", status: "active" as const, emailVerifiedAt: at(-90_000), createdAt: at(-90_000), updatedAt: at(-90_000) };
await store.createOwnerWorkspace({ account, config: await store.getConfig(tenantId), ownerPhone: "+15555550100" } as never);
await store.saveSubscription({ tenantId, providerCustomerId: null, providerSubscriptionId: null, status: "active", currentPeriodEnd: at(30 * 1440), providerEventCreatedAt: at(-90_000), createdAt: at(-90_000), updatedAt: at(-90_000) } as never);
await store.saveIntegrationSecret(tenantId, "onboarding", "completed_at", at(-90_000));
await store.saveIntegrationSecret(tenantId, "onboarding", "hours_set_at", at(-90_000));

let n = 0;
const id = () => `${String(++n).padStart(8, "0")}-0000-4000-8000-000000000000`;
type Job = { name: string; phone: string; address: string; kind: string; problem: string; ago: number; length: number; visit?: string; state: "reply" | "waiting" | "booked" | "done"; summary?: string; transcript?: string };
const jobs: Job[] = [
  { name: "Maria Gonzalez", phone: "+19415550142", address: "41 Palm Ave, Sarasota, FL 34236", kind: "AC repair", problem: "AC not cooling, house is 85 degrees", ago: 38, length: 184, visit: day(0, 13), state: "booked",
    summary: "Maria’s AC is running but blowing warm air, and the house is at 85. Otto booked a repair visit for today at 1 PM.",
    transcript: "Otto: Thanks for calling Gulf Coast Air. This is Otto. How can I help?\nCaller: Hi, my AC is running but it’s blowing warm air. It’s 85 in here.\nOtto: Sorry about that. What’s the address?\nCaller: 41 Palm Ave in Sarasota.\nOtto: I have a technician open today at 1 PM. Does that work?\nCaller: Yes, perfect.\nOtto: You’re booked for today at 1 PM. You’ll get a text to confirm." },
  { name: "Dan Whitaker", phone: "+19415550117", address: "1208 Bay Rd, Venice, FL 34285", kind: "Furnace tune-up", problem: "Furnace tune-up before the cold snap", ago: 75, length: 151, visit: day(0, 15, 30), state: "booked" },
  { name: "Priya Shah", phone: "+19415550163", address: "77 Gulf Stream Ave, Sarasota, FL 34236", kind: "AC maintenance", problem: "Yearly AC tune-up", ago: 190, length: 132, visit: day(1, 9), state: "booked" },
  { name: "Rosa Delgado", phone: "+19415550128", address: "5 Lemon Ave, Sarasota, FL 34236", kind: "Mini split repair", problem: "Mini split clicking at night", ago: 480, length: 166, visit: day(2, 11, 30), state: "booked" },
  { name: "James Carter", phone: "+19415550135", address: "310 Siesta Dr, Sarasota, FL 34242", kind: "Heat pump estimate", problem: "Wants a quote for a new heat pump", ago: 600, length: 203, visit: day(1, 14), state: "booked" },
  { name: "Emily Nguyen", phone: "+19415550151", address: "92 Venice Ave, Venice, FL 34285", kind: "Thermostat install", problem: "Smart thermostat install", ago: 1300, length: 118, visit: day(3, 10), state: "booked" },
  { name: "Marcus Hill", phone: "+19415550174", address: "18 Osprey Ave, Sarasota, FL 34236", kind: "Duct cleaning", problem: "Duct cleaning for a new house", ago: 1500, length: 142, visit: day(4, 9, 30), state: "booked" },
  { name: "Kevin Brooks", phone: "+19415550186", address: "640 Hudson Ave, Sarasota, FL 34236", kind: "AC repair", problem: "Upstairs AC blowing warm air", ago: 12, length: 97, state: "reply" },
  { name: "Linda Park", phone: "+19415550119", address: "23 Shell Rd, Venice, FL 34285", kind: "Thermostat", problem: "Thermostat blank after power outage", ago: 300, length: 88, state: "waiting" },
  { name: "Sam Ortiz", phone: "+19415550193", address: "8 Main St, Sarasota, FL 34236", kind: "AC repair", problem: "Outdoor unit humming, fan not spinning", ago: 4300, length: 156, visit: day(-2, 10), state: "done" },
  { name: "Grace Lee", phone: "+19415550147", address: "120 Bird Key Dr, Sarasota, FL 34236", kind: "AC maintenance", problem: "Yearly AC tune-up", ago: 5800, length: 101, visit: day(-3, 14), state: "done" },
  { name: "Owen Patel", phone: "+19415550158", address: "55 Pine St, Venice, FL 34285", kind: "Furnace repair", problem: "Furnace won’t light", ago: 7200, length: 175, visit: day(-4, 9), state: "done" },
];
// Only 555-01xx numbers on screen: every phone above is (941) 555-01xx.
for (const job of jobs) {
  const callId = id();
  const call: CallRecord = {
    id: callId, tenantId, providerCallId: `store-${callId}`, fromNumber: job.phone, fromNumberVerified: true,
    startedAt: at(-job.ago), endedAt: at(-job.ago + Math.ceil(job.length / 60)), durationSeconds: job.length,
    fields: {
      callerName: job.name, companyName: null, callbackNumber: job.phone, address: job.address, serviceCategory: job.kind,
      serviceCategoryConfidence: 0.97, problemDescription: job.problem, equipmentDetails: null, accessNotes: null,
      requestedStart: job.visit ?? null, explicitSlotConfirmation: Boolean(job.visit), diagnosticFeeAccepted: true,
      humanRequested: false, confidence: 0.96, ...(job.summary ? { summary: job.summary } : {}),
    },
    emergency: { emergency: false, severity: "routine", score: 0.05, evidence: [], immediateInstruction: null },
    outcome: job.visit ? "booked" : "handoff_queued",
    transcript: job.transcript ?? null, recordingUrl: null, consentState: "disclosed", billingDisposition: "billable", qualityFlags: [],
    createdAt: at(-job.ago), updatedAt: at(-job.ago + 3),
  };
  await store.saveCall(call);
  const task: CallbackTask = {
    id: id(), tenantId, callId, ownerRef: "owner-primary", reason: job.state === "reply" ? "Call back" : "Confirm requested appointment",
    priority: "normal", status: job.state === "reply" ? "open" : job.state === "waiting" ? "snoozed" : "completed",
    dueAt: job.state === "waiting" ? at(120) : at(-job.ago + 10), completedAt: job.state === "booked" || job.state === "done" ? at(-job.ago + 3) : null,
    completionSource: job.state === "booked" || job.state === "done" ? "verified_booking" : null,
    ownerOutcome: job.state === "waiting" ? "callback_later" : null, createdAt: at(-job.ago + 3), updatedAt: at(-job.ago + 3),
  };
  await store.saveCallbackTask(task);
  if (job.visit) await store.saveBooking({ id: id(), tenantId, callId, requestedStart: job.visit, requestedEnd: new Date(Date.parse(job.visit) + 3_600_000).toISOString(), status: "confirmed", providerEventId: `evt-${callId}`, writeVerifiedAt: at(-job.ago + 3), confirmationNotificationId: null, verificationFailures: [], failureReason: null, createdAt: at(-job.ago + 3), updatedAt: at(-job.ago + 3) } as never);
}
console.log(JSON.stringify(Object.fromEntries((await store.listCalls(tenantId, 50)).map((c) => [c.fields.callerName, c.id]))));

const handler = createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, ownerWeb: { dir: resolve(process.cwd(), "web/dist") } });
createServer((request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
  if (url.pathname === "/__login") {
    const session = mintOwnerSession(account, env.SESSION_SIGNING_KEY!, clock.now().getTime());
    response.writeHead(302, { "set-cookie": ownerSessionCookie(session, false), location: url.searchParams.get("next") || "/app" });
    return response.end();
  }
  return handler(request, response);
}).listen(PORT, "127.0.0.1", () => console.log(`http://127.0.0.1:${PORT}`));
