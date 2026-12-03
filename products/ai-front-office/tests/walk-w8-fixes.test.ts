import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { InMemoryStore } from "../src/adapters/in-memory.js";
import { urgentOwnerCallsConfigured } from "../src/adapters/telnyx-owner-call.js";
import { renderMarketing } from "../src/admin/marketing.js";
import { TeamService } from "../src/application/team-service.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { OwnerAccount } from "../src/domain/models.js";
import { FAIR_USE_LINE, planCatalog } from "../src/domain/plans.js";
import { demoEnvironment } from "../src/config/environment.js";
import { maskedPhone, ownerMobileShown } from "../src/http/owner-api-model.js";
import { SERVICE_WORKER } from "../src/http/pwa.js";
import { ownerTextDraft } from "../src/domain/owner-text-draft.js";
import { setupCardLine, setupCardSteps, testProven } from "../web/src/lib/dial-done.js";
import { nextStepAdds, outcomeWords, visitWords } from "../web/src/lib/format.js";
import { alertsProblem, SlowCheck } from "../web/src/lib/install.js";
import { jobColumns } from "../web/src/lib/jobs.js";
import { setupProven } from "../web/src/lib/line-status.js";
import { OUTCOME_CHOICES, outcomeLabel } from "../web/src/lib/outcome.js";
import { askWorker, currentWorker, pushCardState, rememberEndpoint, rememberedEndpoint } from "../web/src/lib/push-worker.js";
import { applyDraft, draftOf, readDraft, writeDraft } from "../web/src/lib/settings-draft.js";
import { alertPercents } from "../web/src/lib/settings-picks.js";
import { initials, personLabel } from "../web/src/lib/team.js";
import { pendingWords, readPendingWords, rowsFrom, WORD_NEEDS_SOUND, writePendingWords } from "../web/src/lib/words.js";

const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");
const draftFor = (input: { callerName?: string | null; problem?: string | null; category?: string | null; shop?: string; outcome?: "booked" | "handoff_queued"; requestedStart?: string | null; task?: { status: string } | null; emergency?: boolean }) => ownerTextDraft({
  shop: input.shop ?? "Sample Plumbing", timeZone: "America/New_York", now: new Date("2026-11-30T15:00:00.000Z"), phone: "+15555550142",
  booking: null, task: input.task ?? null,
  call: { outcome: input.outcome ?? "handoff_queued", durationSeconds: 90, emergency: input.emergency ? { emergency: true, severity: "life_safety", category: "gas", confidence: 0.9, evidence: ["gas"], immediateInstruction: "Leave now" } as never : null,
    fields: { callerName: input.callerName ?? null, companyName: null, callbackNumber: "+15555550142", address: "12 Elm St, Springfield, IL", serviceCategory: input.category ?? null, serviceCategoryConfidence: 0.9, problemDescription: input.problem ?? "", equipmentDetails: null, accessNotes: null, requestedStart: input.requestedStart ?? null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9 } },
})!.body;

const memory = () => { const data = new Map<string, string>(); return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value), removeItem: (key: string) => void data.delete(key) }; };

describe("1. the phone-alerts card can't freeze the page (walk 11-30)", () => {
  // Root cause, reproduced in WebKit: pushManager.getSubscription() on the page returned its promise, then the page
  // ran nothing again (no timer, no frame), so no promise timeout could ever fire. The page now never calls it.
  it("never calls the push manager's getSubscription on the page: the service worker answers instead", () => {
    const card = web("components/app/call-alerts.tsx");
    expect(card).not.toContain("getSubscription");
    expect(card).toContain('askWorker(await currentWorker(');
    // subscribe (the tap) only runs after the worker's own push manager answered.
    expect(card.indexOf('const known = await askWorker(await currentWorker(registration), "state")')).toBeGreaterThan(0);
    expect(card.indexOf("pushManager.subscribe")).toBeGreaterThan(card.indexOf('const known = await askWorker(await currentWorker(registration), "state")'));
    expect(SERVICE_WORKER).toContain('data.type !== "otto-push"');
    expect(SERVICE_WORKER).toContain("self.registration.pushManager.getSubscription()");
    // Still no fetch handler: a slow worker can never hold up a page load.
    expect(SERVICE_WORKER).not.toContain('addEventListener("fetch"');
  });

  it("asks nothing at all without permission, and falls back to what this phone remembers when the worker is quiet", async () => {
    let asked = 0;
    const ask = async () => { asked += 1; return { ok: true, subscription: { endpoint: "https://push.example/1" } }; };
    expect(await pushCardState({ permission: "default", ask, remembered: true })).toBe("off");
    expect(await pushCardState({ permission: "denied", ask, remembered: true })).toBe("blocked");
    expect(asked).toBe(0);
    expect(await pushCardState({ permission: "granted", ask, remembered: false })).toBe("on");
    expect(await pushCardState({ permission: "granted", ask: async () => ({ ok: true, subscription: null }), remembered: true })).toBe("off");
    const quiet = async () => { throw new SlowCheck("slow"); };
    expect(await pushCardState({ permission: "granted", ask: quiet, remembered: true })).toBe("on");
    expect(await pushCardState({ permission: "granted", ask: quiet, remembered: false })).toBe("off");
  });

  it("times out a worker that never answers, takes its answer when it does, and treats a refusal as no answer", async () => {
    const channel = () => { const port1 = { onmessage: null as ((event: MessageEvent) => void) | null, close: () => undefined }; return { port1, port2: {}, channel: () => ({ port1, port2: {} }) as unknown as MessageChannel }; };
    const silent = channel();
    await expect(askWorker({ postMessage: () => undefined }, "state", 20, silent.channel)).rejects.toBeInstanceOf(SlowCheck);
    const answering = channel();
    const sent: unknown[] = [];
    const answer = askWorker({ postMessage: (message) => { sent.push(message); queueMicrotask(() => answering.port1.onmessage?.({ data: { ok: true, subscription: { endpoint: "https://push.example/2" } } } as MessageEvent)); } }, "state", 200, answering.channel);
    await expect(answer).resolves.toEqual({ ok: true, subscription: { endpoint: "https://push.example/2" } });
    expect(sent).toEqual([{ type: "otto-push", op: "state" }]);
    const refusing = channel();
    await expect(askWorker({ postMessage: () => queueMicrotask(() => refusing.port1.onmessage?.({ data: { ok: false } } as MessageEvent)) }, "state", 200, refusing.channel)).rejects.toBeInstanceOf(SlowCheck);
  });

  it("waits for an updated worker to take over, and never waits forever for one", async () => {
    const active = { state: "activated", postMessage: () => undefined };
    expect(await currentWorker({ active, installing: null, waiting: null, update: async () => undefined }, 20)).toBe(active);
    let listener: (() => void) | null = null;
    const next = { state: "installing", postMessage: () => undefined, addEventListener: (_type: "statechange", run: () => void) => { listener = run; } };
    const registration = { active: active as typeof active | typeof next, installing: next as typeof next | null, waiting: null, update: async () => undefined };
    const waiting = currentWorker(registration, 200);
    await new Promise((resolve) => setTimeout(resolve, 5));
    next.state = "activated"; registration.active = next; registration.installing = null; listener!();
    expect(await waiting).toBe(next);
    // An update check that never returns, and a new worker that never activates: the old one is used after the limit.
    const stuck = { state: "installing", postMessage: () => undefined, addEventListener: () => undefined };
    expect(await currentWorker({ active, installing: stuck, waiting: null, update: () => new Promise(() => undefined) }, 20)).toBe(active);
    await expect(currentWorker({ active: null, installing: null, waiting: null }, 20)).rejects.toBeInstanceOf(SlowCheck);
  });

  it("never says alerts are off when the worker is quiet and no address was remembered", () => {
    const card = web("components/app/call-alerts.tsx");
    expect(card).toContain('if (!known && !endpoint) throw new SlowCheck("quiet")');
  });

  it("remembers this phone's push address so alerts can be turned off even when the worker is quiet", () => {
    const storage = memory();
    expect(rememberedEndpoint(storage)).toBeNull();
    rememberEndpoint(storage, "https://push.example/3");
    expect(rememberedEndpoint(storage)).toBe("https://push.example/3");
    rememberEndpoint(storage, null);
    expect(rememberedEndpoint(storage)).toBeNull();
    expect(rememberedEndpoint(null)).toBeNull();
  });
});

describe("2. How calls are answered: one save model, and unsaved edits survive a reload", () => {
  it("each call-step switch saves itself with its own Saved mark, never through the page's Save bar", () => {
    const page = web("pages/settings-sections.tsx");
    const stepSwitch = page.slice(page.indexOf("function StepSwitch("), page.indexOf("function FlowStep("));
    expect(stepSwitch).toContain("await saveField(row.field, value)");
    expect(stepSwitch).toContain("useSavedMark()");
    expect(stepSwitch).not.toMatch(/\bset\(/);
    const card = page.slice(page.indexOf("function CallStepsCard()"), page.indexOf("function StepSwitch("));
    expect(card).not.toMatch(/\bset\(node\.row\.field/);
  });

  it("saves one field at a time, in order, so two switches flipped together both stick", () => {
    const area = web("pages/settings.tsx");
    expect(area).toContain("const result = fieldSaves.current.then(run, run)");
    expect(area).toContain("const from = (latestSaved.current ?? saved)[name]");
  });

  it("keeps every hook on the Team invite card above its early return", () => {
    const page = web("pages/team.tsx");
    const invite = page.slice(page.indexOf("function Invite("));
    expect(invite.slice(invite.indexOf("if (!data.emailConfirmed) {"))).not.toMatch(/\buse(State|Effect|Ref|Memo)\(/);
  });

  it("keeps only what changed, and brings it back after a reload unless the saved value moved since", () => {
    const saved = { greeting: "Hi", serviceState: "active", recordingNotice: false };
    expect(draftOf(saved, saved)).toBeNull();
    const draft = draftOf({ ...saved, greeting: "Hello there", recordingNotice: true }, saved, "v1")!;
    expect(draft).toEqual({ changes: { greeting: "Hello there", recordingNotice: true }, from: { greeting: "Hi", recordingNotice: false }, version: "v1" });
    expect(applyDraft(saved, draft, "v1")).toEqual({ ...saved, greeting: "Hello there", recordingNotice: true });
    // Saved from another phone in the meantime (a new version): the newer settings win over the whole old draft.
    expect(applyDraft({ ...saved, greeting: "Howdy" }, draft, "v2")).toEqual({ ...saved, greeting: "Howdy" });
    // A field the server no longer has, or a value of the wrong kind, is dropped.
    expect(applyDraft({ serviceState: "active" }, draft, "v1")).toEqual({ serviceState: "active" });
    expect(applyDraft(saved, { changes: { recordingNotice: "yes" }, from: { recordingNotice: false }, version: "v1" }, "v1")).toEqual(saved);
    const storage = memory();
    writeDraft(storage, draft, "shop_a");
    expect(readDraft(storage, "shop_a")).toEqual(draft);
    // Another account signed in on the same tab never gets this shop's draft.
    expect(readDraft(storage, "shop_b")).toBeNull();
    writeDraft(storage, null, "shop_a");
    expect(readDraft(storage, "shop_a")).toBeNull();
    storage.setItem("otto.settings.draft", "{not json");
    expect(readDraft(storage, "shop_a")).toBeNull();
    storage.setItem("otto.settings.draft", JSON.stringify({ shop: "shop_a", changes: { a: 1 }, from: {} }));
    expect(readDraft(storage, "shop_a")).toBeNull();
  });

  it("the settings area restores the draft on first load and still asks before leaving", () => {
    const area = web("pages/settings.tsx");
    expect(area).toContain("applyDraft(fresh, readDraft(sessionStore(), settings.data.shopId), settings.data.version)");
    expect(area).toContain("writeDraft(sessionStore(), draftOf(values, settings.data.values, settings.data.version), settings.data.shopId)");
    expect(area).toContain('window.addEventListener("beforeunload", hold)');
    expect(area).toContain("useBlocker(({ nextLocation }) => dirty && leavesSettings(nextLocation))");
  });
});

describe("3, 4, 5. setup's forwarding step", () => {
  const line = (over: Record<string, unknown> = {}) => ({ number: "+15555550123", mode: "always", confirmedAt: "2026-11-30T12:00:00.000Z", check: { status: "passed" }, business: { everyCallOn: true, update: null }, ...over });

  it("is finished only by a passed test for today's choice", () => {
    expect(setupProven(line())).toBe(true);
    expect(setupProven(line({ confirmedAt: null }))).toBe(false);
    expect(setupProven(line({ check: { status: "calling" } }))).toBe(false);
    expect(setupProven(line({ business: { everyCallOn: true, update: { clearFirst: null, leavingEveryCall: true } } }))).toBe(false);
    expect(setupProven(undefined)).toBe(false);
  });

  it("an old pass never shows as done once the owner changes how calls are answered", () => {
    expect(testProven({ status: "passed", changing: false })).toBe(true);
    expect(testProven({ status: "passed", changing: true })).toBe(false);
    expect(testProven({ status: "idle", changing: false })).toBe(false);
    const card = web("components/app/forwarding-card.tsx");
    expect(card).toContain("const passed = testProven({ status, changing: Boolean(business.update) })");
    expect(card).toContain('<Step icon={PhoneCall} last done={passed} title="Test it">');
  });

  it("keeps the two choices on setup after a pass, and shows the counter complete next to Forwarding works", () => {
    const card = web("components/app/forwarding-card.tsx");
    const proven = card.slice(card.indexOf("{current && ("), card.indexOf("{error && <p"));
    expect(proven).toContain("<ModeChoice");
    expect(proven).not.toContain("inApp &&");
    const start = web("pages/start.tsx");
    expect(start).toContain('const proven = step === "forward" && setupProven(dashboard.line)');
    // Walk 11-30: a passed test reads "All set" with a full bar, the same words on the forwarding step and after it.
    expect(start).toContain("All set</>");
    expect(start).toContain('complete ? "bg-emerald-600"');
  });

  it("the card has no numbers of its own: the header is the only counter", () => {
    const card = web("components/app/forwarding-card.tsx");
    expect(card).not.toMatch(/<Step n=\{/);
    expect(card).not.toContain("Step {n}");
    // iPhone walk 12-03: the number customers call is the first step, then how calls work, the code and the test,
    // plus walk 13's Live Voicemail step for Ring my phone first on an iPhone (before the code).
    expect(card.match(/<Step icon=\{/g)).toHaveLength(5);
    const order = ["<Step icon={Phone} done={numberDone}", "<Step icon={PhoneIncoming} done={modeDone}", "<Step icon={Smartphone}", "<Step icon={Hash}", "<Step icon={PhoneCall} last"].map((step) => card.indexOf(step));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    expect(card).toContain("{ringFirstIphone && (\n                  <Step icon={Smartphone}");
  });

  it("offers Code didn't work? under every iPhone code and where there is no switch, with fixes that need no phone settings", () => {
    const card = web("components/app/forwarding-card.tsx");
    const help = card.slice(card.indexOf("{(isIphone ? !viaSettings : !hasSwitch) && Boolean(dialCode) && !noCodes && ("), card.indexOf("<Step icon={PhoneCall}"));
    expect(help).toContain("{CODE_FAILED_LINK}");
    expect(help).toContain("{RETRY_CODE_LINE}");
    // iPhone: what to do after "Call Forwarding Link Blocked" (close Phone, open it again, type the code).
    expect(help).toContain("{IPHONE_BLOCKED_TITLE}</strong> {IPHONE_BLOCKED_FIX}");
    expect(help).toContain("Call me now");
    expect(help).not.toMatch(/SETTINGS_ON_STEPS|SettingsSwitch|Live Voicemail/);
  });

  it("reads the Stripe return once and drops it from the address", () => {
    const start = web("pages/start.tsx");
    expect(start).toContain('next.delete("session_id"); next.delete("checkout")');
    expect(start).toContain("cancelled={fromStripe.cancelled}");
  });

  it("puts See my calls above the phone-alerts card on All set, and that card short", () => {
    const start = web("pages/start.tsx");
    const done = start.slice(start.indexOf("function DoneStep("));
    expect(done.indexOf("See my calls<ArrowRight />")).toBeLessThan(done.indexOf("<CallAlertsCard compact />"));
    expect(done.indexOf("See my calls<ArrowRight />")).toBeGreaterThan(0);
    expect(web("components/app/call-alerts.tsx")).toContain("On iPhone, add Call Otto to your Home Screen first");
  });
});

describe("6, 7. a booked call, and one name per state", () => {
  it("the Text draft confirms a booked visit instead of asking for a time", () => {
    const when = visitWords("2026-12-01T19:00:00.000Z", "America/New_York");
    expect(when).toBe("Tue, Dec 1 at 2:00 PM");
    // The server writes the draft now (src/domain/owner-text-draft.ts): a booked call confirms its time.
    const draft = draftFor({ callerName: "Dana Miller", problem: "Kitchen sink is leaking", shop: "Walt's Plumbing", outcome: "booked", requestedStart: "2026-12-01T19:00:00.000Z" });
    expect(draft).toBe("Hi Dana, this is Walt's Plumbing. Confirming Tue 2pm at 12 Elm St. Reply here if anything changes.");
    expect(draft).not.toContain("good time");
    // Not booked: the draft still asks.
    expect(draftFor({ callerName: "Dana", problem: "Kitchen sink is leaking", shop: "Walt's Plumbing" })).toContain("When’s a good time to call you back?");
  });

  it("a booked call shows no Call back line, and gets Change time next to Reopen", () => {
    const page = web("pages/call.tsx");
    expect(page).not.toContain('"Follow-up"');
    expect(page).not.toContain('"Category"');
    expect(page).toContain('task.status !== "completed" && task.status !== "cancelled" && call.outcome !== "booked" && nextStepAdds(task.reason, status.outcome[1]) ? [["Next step", task.reason]');
    const today = web("pages/today.tsx");
    expect(today).toContain('if (!ottoBooked && task?.ownerOutcome !== "booked") return [reopen]');
    expect(today).toContain('label: "Change time"');
    const dialog = web("components/app/outcome-dialog.tsx");
    expect(dialog).toContain("if (request.changeTime) {");
    expect(dialog.match(/\{picker\}/g)).toHaveLength(2);
  });

  it("uses the Jobs board's names everywhere: Needs reply, Waiting, Booked, Done", () => {
    expect(outcomeLabel("callback_later")).toBe("Waiting");
    expect(web("lib/derive.ts")).toContain('if (task.status === "snoozed" && (nowMs === undefined || Date.parse(task.dueAt) > nowMs)) return { tone: "neutral", label: "Waiting" }');
    expect(OUTCOME_CHOICES.find((choice) => choice.id === "callback_later")?.line).toContain("Waiting");
    const call = { id: "c1", startedAt: "2026-11-30T12:00:00.000Z", outcome: "handoff_queued", fields: { requestedStart: null } };
    const task = { callId: "c1", priority: "normal", dueAt: "2026-12-01T12:00:00.000Z", completedAt: null, updatedAt: "2026-11-30T12:05:00.000Z" };
    const columns = jobColumns({ callsById: new Map([["c1", call]]), actionable: [], snoozed: [task], handled: [], nowMs: Date.parse("2026-11-30T13:00:00.000Z"), date: (iso) => iso });
    expect(columns.map((column) => column.title)).toEqual(["Needs reply", "Waiting", "Booked", "Done"]);
    expect(columns[1]!.cards[0]!.label).toBe("Waiting");
    const today = web("pages/today.tsx");
    expect(today).toContain('title="Needs reply"');
    expect(today).not.toContain("Needs your attention\"");
    expect(today).not.toContain(">To call back<");
    for (const file of ["lib/derive.ts", "lib/jobs.ts", "lib/outcome.ts"]) expect(web(file), file).not.toMatch(/label: "Later"|callback_later: "Later"/);
  });
});

describe("8, 12, 13. pricing and plain words", () => {
  const html = renderMarketing(createDemoConfig("demo"), [], { plans: planCatalog(demoEnvironment({})) });

  it("says the cap plainly, with no Fair use or ADD-ON jargon", () => {
    expect(FAIR_USE_LINE).toBe("No extra-call charges up to 3× your plan’s calls.");
    // Not sold to new shops since 2026-12-02: the pricing page shows each plan's own calls and never the add-on.
    expect(html).toContain("<strong>60 answered calls a month</strong><small>About 2 a day</small>");
    expect(html).not.toContain("Busy season boost");
    expect(html).not.toMatch(/fair use/i);
    expect(html).not.toContain(">Add-on<");
    expect(web("components/app/plan-picker.tsx")).not.toContain(">Add-on<");
    expect(web("lib/format.ts")).toContain(`export const FAIR_USE_LINE = "${FAIR_USE_LINE}"`);
  });

  it("signup's plan cards never offer the add-on, and never say \"Unlimited calls, up to\"", async () => {
    const source = readFileSync(new URL("../src/admin/render.ts", import.meta.url), "utf8");
    expect(source).not.toContain("Unlimited calls, up&nbsp;to");
    expect(source).not.toContain('<span class="addonhead">Optional</span>');
    expect(source).not.toContain('id="unlimited"');
  });

  it("says the extra-call price once, in one sentence", () => {
    const pricing = html.slice(html.indexOf('<section class="price-section"'), html.indexOf("</section>", html.indexOf('<section class="price-section"')));
    expect(pricing.match(/each extra call is&nbsp;75¢/g)).toHaveLength(1);
    expect(pricing).not.toContain("unl-note");
  });

  it("counts three steps on the homepage, names the real cancel path, and offers Team to a five-person shop", () => {
    // Walk 11-30: "Why are we saying four steps to go live? Three steps to go live."
    expect(html.match(/3 steps to go live/g)).toHaveLength(3);
    expect(html).not.toContain("4 steps to go live");
    expect(html).toContain("Cancel in Settings, under Plan and billing.");
    expect(html).not.toContain("two taps");
    expect(html).toContain("<strong>Five-person shop?</strong> The Team plan fits");
    expect(html).not.toContain("not included in today’s plan");
    expect(html).not.toContain("—");
  });

  it("sorts the Running low on calls choices and keeps a saved value that isn't one of them", () => {
    expect(alertPercents(75)).toEqual([50, 55, 60, 65, 70, 75, 80, 85, 90, 95]);
    expect(alertPercents(72)).toEqual([50, 55, 60, 65, 70, 72, 75, 80, 85, 90, 95]);
    expect(alertPercents(Number.NaN)).toEqual([50, 55, 60, 65, 70, 75, 80, 85, 90, 95]);
    expect(web("pages/settings-sections.tsx")).not.toContain("<optgroup");
  });

  it("shows the owner's mobile in full to the owner and masked to a teammate", () => {
    expect(ownerMobileShown("+19415550177", true)).toBe("(941) 555-0177");
    expect(ownerMobileShown("+19415550177", false)).toBe(maskedPhone("+19415550177"));
    expect(ownerMobileShown("+447700900123", true)).toBe("+447700900123");
  });

  it("keeps a word that has no pronunciation yet and says what it needs", () => {
    const rows = [{ id: "1", term: "Myakka", soundsLike: "my-AK-ka" }, { id: "2", term: "Osprey", soundsLike: "" }, { id: "3", term: "Nokomis", soundsLike: " " }, { id: "4", term: "osprey", soundsLike: "" }, { id: "5", term: "", soundsLike: "" }];
    expect(pendingWords(rows, ["Nokomis"])).toEqual(["Osprey"]);
    const storage = memory();
    writePendingWords(storage, ["Osprey"], "shop_a");
    expect(readPendingWords(storage, "shop_a")).toEqual(["Osprey"]);
    // Another account signed in on the same tab never sees them.
    expect(readPendingWords(storage, "shop_b")).toEqual([]);
    // Back on the page: the word has its row again, still waiting on how it sounds.
    expect(rowsFrom("Myakka: my-AK-ka", readPendingWords(storage, "shop_a")).map((row) => [row.term, row.soundsLike])).toEqual([["Myakka", "my-AK-ka"], ["Osprey", ""]]);
    writePendingWords(storage, [], "shop_a");
    expect(readPendingWords(storage, "shop_a")).toEqual([]);
    storage.setItem("otto.words.pending", "nope");
    expect(readPendingWords(storage, "shop_a")).toEqual([]);
    expect(WORD_NEEDS_SOUND).toBe("Not saved yet. Type how it sounds, or tap Record.");
    expect(web("components/app/say-it.tsx")).toContain("{WORD_NEEDS_SOUND}");
  });

  it("shows one toast at a time, opens days off on this month, and uses one name for the line and for alerts", () => {
    expect(web("App.tsx")).toContain("visibleToasts={1}");
    expect(web("pages/settings-sections.tsx")).toContain("const [month, setMonth] = useState(thisMonth)");
    expect(web("components/app/forwarding-card.tsx")).not.toContain("Otto’s line");
    expect(web("components/app/call-alerts.tsx")).not.toMatch(/Notifications (on|are)/);
    expect(web("components/app/call-alerts.tsx")).toContain("Alerts on this {device}");
    expect(web("components/app/forwarding-card.tsx")).toContain("Otto answers every call to ${number}");
    const settings = web("pages/settings-sections.tsx");
    expect(settings).not.toContain(".json");
    expect(settings).not.toContain("another system");
    expect(settings).not.toMatch(/[Ff]air.use/);
    // Cancel: the heading and the button no longer say the same thing.
    expect(settings).toContain('"Stop Call Otto"');
  });
});

describe("11. team: cancel an invite, and people show by name or email", () => {
  const clock = { now: () => new Date("2026-01-15T08:00:00.000Z") };
  const owner = (tenantId: string): OwnerAccount => ({ id: randomUUID(), tenantId, email: "owner@synthetic.example", displayName: "Shop owner", passwordHash: "synthetic", role: "owner", status: "active", emailVerifiedAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" } as OwnerAccount);

  it("a cancelled invitation leaves the list and its link stops working; inviting again works", async () => {
    const store = new InMemoryStore();
    const tenantId = `shop_${randomUUID()}`;
    const account = owner(tenantId);
    await store.createOwnerWorkspace({ account, config: createDemoConfig(tenantId), ownerPhone: null });
    const teams = new TeamService(store, clock);
    const first = await teams.invite(account, "member@synthetic.example");
    const other = await teams.invite(account, "other@synthetic.example");
    expect((await teams.pendingInvites(tenantId)).map((row) => row.email).sort()).toEqual(["member@synthetic.example", "other@synthetic.example"]);
    expect(await teams.cancelInvite(tenantId, "member@synthetic.example")).toBe(true);
    expect((await teams.pendingInvites(tenantId)).map((row) => row.email)).toEqual(["other@synthetic.example"]);
    expect(await teams.invitation(tenantId, first)).toBeNull();
    await expect(teams.accept(tenantId, first, "Late Joiner", "long-test-password-123")).rejects.toThrow();
    // Someone else's invitation is untouched, and nothing is there to cancel twice.
    expect(await teams.invitation(tenantId, other)).not.toBeNull();
    expect(await teams.cancelInvite(tenantId, "member@synthetic.example")).toBe(false);
    // Invited again a minute later: the new link works, the cancelled one still doesn't.
    const later = new TeamService(store, { now: () => new Date("2026-01-15T08:01:00.000Z") });
    const second = await later.invite(account, "member@synthetic.example");
    expect(await later.invitation(tenantId, second)).not.toBeNull();
    expect(await later.invitation(tenantId, first)).toBeNull();
    expect((await later.accept(tenantId, second, "Synthetic Member", "long-test-password-123")).role).toBe("member");
  });

  it("Resend is the same send as a new invite, so every sending limit counts it", () => {
    const page = web("pages/team.tsx");
    expect(page).toContain('onClick={() => void sendInvite(invite.email, true)}');
    expect(page.match(/"\/api\/app\/team\/invite"/g)).toHaveLength(1);
    const routes = readFileSync(new URL("../src/http/team-routes.ts", import.meta.url), "utf8");
    expect(routes).toContain('url.pathname === "/api/app/team/invite/cancel"');
    // The cancel route sits after the owner-only gate.
    expect(routes.indexOf('if (member) throw new HttpError(403')).toBeLessThan(routes.indexOf('"/api/app/team/invite/cancel"'));
  });

  it("shows a person by name, or by email when no name is on file, with initials", () => {
    expect(personLabel({ name: "Shop owner", email: "walt@example.test" })).toBe("walt@example.test");
    expect(personLabel({ name: "Walt Ortiz", email: "walt@example.test" })).toBe("Walt Ortiz");
    expect(personLabel({ name: "", email: null })).toBe("Teammate");
    expect(initials("Walt Ortiz")).toBe("WO");
    expect(initials("walt@example.test")).toBe("W");
    expect(initials("dana.miller@example.test")).toBe("DM");
    expect(initials("Cher")).toBe("C");
    expect(initials("")).toBe("?");
  });

  it("asks to confirm the email in a clear notice, with a way to send it again", () => {
    const page = web("pages/team.tsx");
    expect(page).toContain("Send the confirmation email again");
    expect(page).toContain("<strong className=\"font-semibold\">Confirm your email first.</strong>");
  });
});

describe("14. the link to emergency calls shows only where the switch can", () => {
  it("is tied to the same flag as the switch in Alerts, which the server sets from its calling config", () => {
    const settings = web("pages/settings-sections.tsx");
    // Walk 12: the switch itself moved next to the emergency choices; Alerts keeps a pointer. Both only where the
    // server can place the call.
    expect(settings).toContain("{settings.urgentCalls?.available && <EmergencyCallSwitch />}");
    expect(settings).toContain("{urgent?.available && (");
    // The config path: every one of these must be set, and never in demo mode.
    const live = { DEMO_MODE: false, TELNYX_API_KEY: "k", TELNYX_PUBLIC_KEY: "p", TELNYX_CHECK_CONNECTION_ID: "c", TELNYX_FROM_NUMBER: "+15555550100" };
    expect(urgentOwnerCallsConfigured(live as never)).toBe(true);
    for (const key of ["TELNYX_API_KEY", "TELNYX_PUBLIC_KEY", "TELNYX_CHECK_CONNECTION_ID", "TELNYX_FROM_NUMBER"] as const) expect(urgentOwnerCallsConfigured({ ...live, [key]: undefined } as never), key).toBe(false);
    expect(urgentOwnerCallsConfigured({ ...live, DEMO_MODE: true } as never)).toBe(false);
  });
});

describe("re-walk of the walk fixes (11-30)", () => {
  it("Finish setup never says \"3 of 3 done\": a changed answer choice opens Forward and test again", () => {
    const changed = setupCardSteps({ paid: true, confirmed: true, checkStatus: "passed", changing: true });
    expect(changed.map((step) => step.done)).toEqual([true, true, false]);
    expect(setupCardLine(changed)).toEqual({ count: "2 of 3", words: " done. Next: forward and test." });
    const proven = setupCardSteps({ paid: true, confirmed: true, checkStatus: "passed", changing: false });
    expect(setupCardLine(proven)).toEqual({ count: null, words: "Forwarding works. One tap left to finish." });
    // A failed test after dialing: forwarding and its test are one step, still open.
    const dialed = setupCardSteps({ paid: true, confirmed: false, checkStatus: "failed", changing: false });
    expect(setupCardLine(dialed)).toEqual({ count: "2 of 3", words: " done. Next: forward and test." });
    expect(setupCardLine(setupCardSteps({ paid: false, confirmed: false, checkStatus: "idle", changing: false })).count).toBe("1 of 3");
    const today = web("pages/today.tsx");
    expect(today).not.toContain("Just one tap left");
    expect(today).toContain("setupCardLine(setupCardSteps(");
  });

  it("an open call never shows the same words as Outcome and Next step", () => {
    // Walk 12: Outcome says what Otto got ("Took a message"), so "Next step: Call back" adds the to-do.
    expect(nextStepAdds("Call back", outcomeWords("handoff_queued"))).toBe(true);
    expect(nextStepAdds("Took a message", outcomeWords("handoff_queued"))).toBe(false);
    expect(nextStepAdds("call back.", "Call back")).toBe(false);
    expect(nextStepAdds("Send a quote for the water heater", "Call back")).toBe(true);
    expect(nextStepAdds("", "Call back")).toBe(false);
    expect(nextStepAdds(null, "Call back")).toBe(false);
    expect(web("pages/call.tsx")).toContain("nextStepAdds(task.reason, status.outcome[1])");
  });

  it("alerts that won't turn on leave the reason on the card, not only in a toast", () => {
    expect(alertsProblem(new SlowCheck("slow"), "on")).toBe("This phone didn’t answer. Close Call Otto, open it again and try once more.");
    expect(alertsProblem(new Error("Sign in again."), "on")).toBe("Sign in again.");
    expect(alertsProblem(new Error(""), "on")).toBe("Alerts didn’t turn on. Please try again.");
    expect(alertsProblem(new Error("Sign in again."), "off")).toBe("That didn’t work. Please try again.");
    const card = web("components/app/call-alerts.tsx");
    expect(card).toContain('setProblem(words)');
    expect(card).toContain('{problem && (state === "off" || state === "on") && <p role="alert"');
    // Each new tap starts clean.
    expect(card.match(/setProblem\(null\)/g)).toHaveLength(2);
  });
});
