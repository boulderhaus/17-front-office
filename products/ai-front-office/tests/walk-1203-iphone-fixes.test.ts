import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { InMemoryStore } from "../src/adapters/in-memory.js";
import { dialsBackToOtto, urgentCallLoops } from "../src/application/forwarding-loop.js";
import { TelnyxOwnerCallSender } from "../src/adapters/telnyx-owner-call.js";
import { createDemoConfig } from "../src/domain/config.js";
import { codeChunks, IPHONE_BLOCKED_LINE, IPHONE_PASTE_LINE, IPHONE_SETTINGS_LINK, IPHONE_TYPE_LINE, IPHONE_TYPE_NOTE, IPHONE_TYPE_TITLE, SETTINGS_ARROW_LINE, SWITCH_CARRIERS_LINE, VERIZON_APP_LINE } from "../src/domain/forwarding-steps.js";
import { forwardingHeaderLog, maskPhones } from "../src/domain/forwarding-headers.js";
import { CARRIER_CHOICES, carrierFamily, combinedCodeMissed, forwardingPlan, gsmNetwork, isGoogleFi, ringFirstTry } from "../src/domain/forwarding.js";
import { handoffReturnWords, renderHandoffReturn } from "../src/http/app-handoff.js";
import { renderOwnerLogin } from "../src/admin/render.js";
import { everyCallNotOnLines, pasteLine, typesCode } from "../web/src/lib/dial.js";
import { CHECKOUT_NOTE, OPENS_BROWSER_NOTE, PAY_IN_BROWSER_LINE, payLabel } from "../web/src/lib/sheet-return.js";

/**
 * The founder's first walk on a real iPhone (2026-12-03, iOS 27). Synthetic numbers only.
 */
const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");

describe("1. iPhone types the forwarding code: iOS 27 blocks codes entered for the owner", () => {
  it("says to type it, that the block is normal, and always how to recover, with no em dashes", () => {
    expect(typesCode("iphone")).toBe(true);
    for (const other of ["android", "phone", "desktop"] as const) expect(typesCode(other)).toBe(false);
    expect(IPHONE_TYPE_TITLE).toBe("Type this code into your Phone keypad");
    expect(pasteLine("iphone")).toBe(IPHONE_TYPE_LINE);
    expect(IPHONE_TYPE_NOTE).toBe("Type the star and # signs too. No spaces. Wait for the tones or the message on screen, then hang up.");
    expect(IPHONE_BLOCKED_LINE).toBe("Got “Call Forwarding Link Blocked”? Tap OK, swipe up to close the Phone app completely, reopen it, and type the code by hand.");
    expect(IPHONE_PASTE_LINE).toBe("Paste and tap the green button right away. Don’t leave the Phone app first.");
    expect(SETTINGS_ARROW_LINE).toBe("You should see a phone-arrow icon at the top of the screen.");
    expect(VERIZON_APP_LINE).toBe("Or open the My Verizon app, pick your line, then Manage call forwarding.");
    for (const line of [IPHONE_TYPE_TITLE, IPHONE_TYPE_LINE, IPHONE_TYPE_NOTE, IPHONE_BLOCKED_LINE, IPHONE_PASTE_LINE, IPHONE_SETTINGS_LINK, SWITCH_CARRIERS_LINE, SETTINGS_ARROW_LINE, VERIZON_APP_LINE]) expect(line).not.toMatch(/[—–]/);
  });

  it("shows the code in keypad groups that never split the Otto line's digits", () => {
    expect(codeChunks("**21*19415550123#")).toEqual(["**21*1", "941", "555", "0123#"]);
    expect(codeChunks("**61*19415550123**10#")).toEqual(["**61*1", "941", "555", "0123", "**10#"]);
    expect(codeChunks("**62*9415550123#")).toEqual(["**62*", "941", "555", "0123#"]);
    expect(codeChunks("*729415550123")).toEqual(["*72", "941", "555", "0123"]);
    expect(codeChunks("##002#")).toEqual(["##002#"]);
  });

  it("the card: one chunk per line, the block's fix always shown, paste only behind a closed link, Settings first where the switch exists", () => {
    const card = web("components/app/forwarding-card.tsx");
    const typed = card.slice(card.indexOf("  if (isIphone) {\n    // iPhone: typed on the Phone keypad"), card.indexOf("  return (\n    <div className=\"grid gap-2.5\">\n      {/* Walk 13: the code and its label"));
    expect(typed).toContain("data-typed-code");
    expect(typed).toContain("select-none");
    expect(typed).toContain('<span aria-hidden className="grid justify-items-center gap-0.5">');
    expect(typed).toContain("{IPHONE_TYPE_NOTE}");
    expect(typed).toContain("{IPHONE_BLOCKED_LINE}</p>");
    // Copy lives only inside the closed "Prefer to paste?".
    expect(typed.indexOf("<Copy />Copy code")).toBeGreaterThan(typed.indexOf("<details>"));
    expect(typed).toContain("{IPHONE_PASTE_LINK}</summary>");
    expect(typed).toContain('{family === "verizon" && code.startsWith("*72") && <p');
    // The switch only where forwardingSteps says it exists (every call, AT&T and T-Mobile families): never Verizon, never ring first.
    expect(card).toContain("const settingsFirst = isIphone && Boolean(steps?.iphoneSwitch.on) && !clearing");
    expect(card).toContain("{hasSwitch && isIphone && (viaSettings");
    expect(card).toContain("{isIphone && <p className=\"text-sm font-medium\">{SETTINGS_ARROW_LINE}</p>}");
    // Leaving the page alone never counts as dialed on an iPhone (review 12-03): the owner says "I typed it".
    expect(card).not.toContain("typedAway");
    expect(card).toContain("I typed it. Next: test</Button>");
    expect(card).toContain("if (!dialed || !markKey) return");
    expect(card).toContain('{isIphone ? "Show again" : "Dial it again"}');
  });
});

describe("2. a test the phone answered while every call is picked says what happened and what to do", () => {
  it("forwarding isn't on, what answered, the one next step; never blames the owner", () => {
    expect(everyCallNotOnLines({ device: "iphone" })).toEqual(["Forwarding isn’t on yet.", "Our test call reached your iPhone, and it answered by itself (call screening or Live Voicemail).", "Type the code above in the Phone app, wait for the gray Succeeded box, then test again."]);
    expect(everyCallNotOnLines({ device: "iphone", viaSettings: true })[2]).toBe("Check Call Forwarding is on and Forward To is your Otto line, then test again.");
    expect(everyCallNotOnLines({ device: "android" })[1]).toBe("Our test call reached your phone, and it answered by itself (call screening or voicemail).");
    expect(everyCallNotOnLines({ device: "other", personHungUp: true })[1]).toBe("Our test call rang your phone and was answered there.");
    expect(everyCallNotOnLines({ device: "other", hasCode: false })[2]).toBe("Turn on forward all calls with your phone company, then test again.");
    for (const device of ["iphone", "android", "other"] as const) expect(everyCallNotOnLines({ device, personHungUp: true }).join(" ")).not.toMatch(/you answered|your fault|someone answered|[—–]/i);
    const card = web("components/app/forwarding-card.tsx");
    expect(card).not.toContain("Now dial the new code above,");
    expect(card).toContain("everyCallNotOnLines({ device: isIphone ? \"iphone\" : isAndroid ? \"android\" : \"other\", personHungUp, viaSettings, hasCode: Boolean(plan.on) })");
  });
});

describe("3. the urgent owner call has its own rule: held while every call may be on, unless a later test reached the phone", () => {
  const clock = { now: () => new Date("2026-12-03T18:10:00.000Z") };
  const shop = async (mode: "always" | "overflow") => {
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig("shop"), operationMode: mode });
    await store.saveIntegrationSecret("shop", "forwarding", "business_number", "+19415550177");
    const set = (key: string, value: unknown) => store.saveIntegrationSecret("shop", "forwarding", key, typeof value === "string" ? value : JSON.stringify(value));
    return { store, set };
  };
  const PASS = { mode: "every-call", code: "**21*19415550123#", at: "2026-12-03T18:00:00.000Z", timed: true };
  const PHONE_ANSWERED = { startedAt: "2026-12-03T18:05:00.000Z", method: "auto", screenedAt: "2026-12-03T18:05:04.000Z", endedAt: "2026-12-03T18:05:10.000Z", choice: "every-call" };

  it("review 12-03: every call picked and never tested (the iPhone switch flipped, Skip for now) is held, and only for the business number", async () => {
    const { store } = await shop("always");
    expect(await urgentCallLoops(store, clock, "shop", "+19415550177")).toBe(true);
    expect(await urgentCallLoops(store, clock, "shop", "+19415550199")).toBe(false);
    expect(await urgentCallLoops(store, clock, "shop", null)).toBe(false);
    // Ring first picked and nothing ever tested or dialed: the phone rings.
    expect(await urgentCallLoops((await shop("overflow")).store, clock, "shop", "+19415550177")).toBe(false);
  });

  it("the walk: every call picked, but the test reached the phone (iOS had blocked the code): the call goes out", async () => {
    const { store, set } = await shop("always");
    await set("check", PHONE_ANSWERED);
    expect(await urgentCallLoops(store, clock, "shop", "+19415550177")).toBe(false);
    // Warm transfers keep their own, older rule.
    expect(await dialsBackToOtto(store, "shop", "+19415550177")).toBe(true);
  });

  it("left every call with its code maybe still on (assumed): held until a test reaches the phone", async () => {
    const { store, set } = await shop("overflow");
    await set("tested_for", { mode: "every-call", code: "**21*19415550123#", at: "2026-12-03T18:06:00.000Z", assumed: true });
    expect(await urgentCallLoops(store, clock, "shop", "+19415550177")).toBe(true);
    await set("check", { ...PHONE_ANSWERED, startedAt: "2026-12-03T18:08:00.000Z", screenedAt: "2026-12-03T18:08:04.000Z", endedAt: "2026-12-03T18:08:10.000Z", choice: "ring-first" });
    expect(await urgentCallLoops(store, clock, "shop", "+19415550177")).toBe(false);
  });

  it("confirmed on by a test: held; a later test that reached the phone lifts it; one that reached Otto with no ring holds again", async () => {
    const { store, set } = await shop("always");
    await set("confirmed_at", PASS.at);
    await set("tested_for", PASS);
    expect(await urgentCallLoops(store, clock, "shop", "+19415550177")).toBe(true);
    await set("check", PHONE_ANSWERED);
    expect(await urgentCallLoops(store, clock, "shop", "+19415550177")).toBe(false);
    await set("check", { startedAt: "2026-12-03T18:07:00.000Z", method: "auto", endedAt: "2026-12-03T18:07:05.000Z", choice: "ring-first", atOnce: true, forwardedAfterMs: 3000 });
    expect(await urgentCallLoops(store, clock, "shop", "+19415550177")).toBe(true);
  });

  it("the sender and Settings both ask this rule; Call me now keeps the test-only rule", () => {
    const app = readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8");
    expect(readFileSync(new URL("../src/runtime.ts", import.meta.url), "utf8")).toContain("forwardsToOtto: (tenantId, phone) => urgentCallLoops(store, systemClock, tenantId, phone),");
    expect(app).toContain("held: await urgentCallLoops(dependencies.store, dependencies.clock, tenantId, phone),");
    expect(app).toContain("callTo === state.businessNumber && everyCallLikelyOn({ mode: config.operationMode, testedFor: currentTestedFor(state, now), latest: latestCheck, dialed })");
  });

  it("our own urgent call is noted when it dials, and one of ours looping back is never a test leg and never stamps confirmed_at", async () => {
    const dialed: string[] = [];
    const sender = new TelnyxOwnerCallSender({
      apiKey: "KEY_synthetic", connectionId: "conn", from: "+15555550199", clock: { now: () => new Date("2026-12-03T18:10:00.000Z") }, webhookUrl: "https://front-office.example/webhooks/telnyx",
      resolveDestination: async () => "+19415550177", claimDial: async () => true, hasConsent: async () => true, forwardsToOtto: async () => false,
      onDial: async (tenantId) => { dialed.push(tenantId); },
      fetcher: (async () => new Response(JSON.stringify({ data: { call_control_id: "v3:x" } }))) as unknown as typeof fetch,
    });
    await sender.send({ id: "n1", tenantId: "shop", callId: null, channel: "voice", destinationRef: "owner-primary", body: "Emergency call waiting.", priority: "high", state: "pending", attempts: 0, nextAttemptAt: "2026-12-03T18:10:00.000Z", idempotencyKey: "k1", providerReceipt: null, lastError: null, createdAt: "2026-12-03T18:10:00.000Z", sentAt: null });
    expect(dialed).toEqual(["shop"]);
    const app = readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8");
    const guard = app.slice(app.indexOf("if (ours) await endLoopedSetupCall("), app.indexOf('await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "confirmed_at", now.toISOString());'));
    // The early return sits before confirmed_at is stamped and before the test-leg code.
    expect(guard).toContain("if (!open || urgentLive) {");
    expect(guard).toContain('return "check";');
    expect(readFileSync(new URL("../src/runtime.ts", import.meta.url), "utf8")).toContain('onDial: (tenantId) => store.saveIntegrationSecret(tenantId, "forwarding", "urgent_call_at", systemClock.now().toISOString()),');
  });
});

describe("5 and 6. the card step is one page, and paying in the browser is said plainly", () => {
  it("the total and the Pay button sit together in the page's own flow, never a pinned bar", () => {
    const start = web("pages/start.tsx");
    const step = start.slice(start.indexOf("function CardStep"), start.indexOf("function CheckoutButton"));
    expect(step).toContain("<PriceSummary\n          pinned={false}");
    expect(step.match(/<PlanChoice /g)).toHaveLength(1);
    expect(step).not.toContain("<PlanCards");
    expect(start).toContain("useLayoutEffect(() => { window.scrollTo(0, 0) }, [stepParam, loaded])");
    const summary = web("components/app/plan-picker.tsx");
    expect(summary.slice(summary.indexOf("export function PriceSummary"))).toContain(': "rounded-xl border-2 border-brand-ink/15 bg-card px-4 py-4 md:px-5")');
  });

  it("says your browser (it may not be Safari), and that they come straight back", () => {
    expect(payLabel("$24.50", true)).toBe("Pay $24.50 on callotto.co");
    expect(payLabel("$24.50", false)).toBe("Pay $24.50");
    expect(OPENS_BROWSER_NOTE).toBe("Opens your browser.");
    expect(PAY_IN_BROWSER_LINE).toBe("You pay on callotto.co in your browser, then come straight back to the app.");
    expect(CHECKOUT_NOTE).toBe("Secure checkout by Stripe. We never see your card number.");
    for (const file of ["pages/start.tsx", "pages/settings-sections.tsx", "lib/sheet-return.ts"]) expect(web(file)).not.toMatch(/"[^"\n]*Opens Safari[^"\n]*"|>Opens Safari/);
  });

  it("the browser's Payment received page keeps the return attempt and makes Open Call Otto the next thing", () => {
    const words = handoffReturnWords("checkout", "success");
    expect(words).toEqual({ title: "Payment received.", message: "One more tap: open Call Otto to turn on your line." });
    const page = renderHandoffReturn(words, "callotto://checkout/done?status=success&state=abc");
    expect(page).toContain('<a class="open" id="open-app" href="callotto://checkout/done?status=success&amp;state=abc">Open Call Otto</a>');
    expect(page).toContain('<script src="/assets/handoff-return.js" defer></script>');
    expect(page.match(/<a /g)).toHaveLength(1);
  });
});

describe("7. sign-in shows email and password together", () => {
  it("both boxes from the start, the sign-in link second, and provider buttons still slot in above", () => {
    const page = renderOwnerLogin("", { emailLink: true });
    expect(page).toContain('<form method="post" action="/login" novalidate class="pwopen">');
    expect(page.indexOf('id="login-email"')).toBeLessThan(page.indexOf('id="password"'));
    expect(page.indexOf('id="password"')).toBeLessThan(page.indexOf("<button>Sign in</button>"));
    expect(page.indexOf("<button>Sign in</button>")).toBeLessThan(page.indexOf("Email me a sign-in link instead"));
    expect(page).not.toContain("Continue with Google");
    const withGoogle = renderOwnerLogin("", { emailLink: true, google: true });
    expect(withGoogle.indexOf("Continue with Google")).toBeGreaterThan(0);
    expect(withGoogle.indexOf("Continue with Google")).toBeLessThan(withGoogle.indexOf('id="login-email"'));
  });
});

describe("8. the forwarding step reads top to bottom, and finished parts fold to one line", () => {
  it("number, how calls work, forwarding on, test; Call me now and Skip for now stay", () => {
    const card = web("components/app/forwarding-card.tsx");
    expect(card).toContain("<>Customers call <span className=\"whitespace-nowrap\">");
    expect(card).toContain("const modeFolded = modeDone && !modeOpen && busy !== \"mode\"");
    expect(card).toContain('aria-label="Change how calls work"');
    expect(card).toContain("{children != null && children !== false && <div className=\"grid min-w-0 gap-2.5\">{children}</div>}");
    // Call me now sits under the steps whenever setup isn't proven yet, whatever step the owner is on.
    expect(card).toContain("{!current && line.number && (\n          <div className=\"grid gap-1.5 border-t pt-3\">");
    expect(web("pages/start.tsx")).toContain(">Skip for now</button>");
  });
});

describe("carrier picker, per-carrier codes and off codes (from the iOS 27 research)", () => {
  const OTTO = "+19415550123";

  it("an unknown carrier picks Verizon, AT&T, T-Mobile or another, with resellers named under their network", () => {
    expect(CARRIER_CHOICES.map((choice) => [choice.family, choice.network ?? null])).toEqual([["verizon", null], ["gsm", "att"], ["gsm", "tmobile"], ["office", "fi"], ["gsm", null], ["office", null]]);
    expect(CARRIER_CHOICES[0]!.label).toContain("Visible");
    expect(CARRIER_CHOICES[1]!.label).toContain("Cricket");
    for (const name of ["Mint", "Metro"]) expect(CARRIER_CHOICES[2]!.label).toContain(name);
    expect(CARRIER_CHOICES[2]!.label).not.toContain("Fi");
    // A hand pick is kept as the carrier's name, which is what places the network.
    expect(gsmNetwork("AT&T")).toBe("att");
    expect(gsmNetwork("T-Mobile")).toBe("tmobile");
    for (const name of ["Cricket Wireless", "Mint Mobile", "Metro by T-Mobile"]) expect(gsmNetwork(name)).not.toBe("gsm");
    const app = readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8");
    expect(app).toContain('const picked = chosen === "gsm" && body.network === "att" ? "AT&T" : chosen === "gsm" && body.network === "tmobile" ? "T-Mobile" : chosen === "office" && body.network === "fi" ? "Google Fi" : null;');
  });

  it("every call: **21 on cell carriers, *72 on Verizon; ring first: three typed codes, or *71 on Verizon", () => {
    expect(forwardingPlan("gsm", OTTO, "always", 2, { carrierName: "T-Mobile" })).toMatchObject({ on: "**21*19415550123#", extras: [] });
    expect(forwardingPlan("verizon", OTTO, "always", 2).on).toBe("*729415550123");
    expect(forwardingPlan("verizon", OTTO, "overflow", 2)).toMatchObject({ on: "*719415550123" });
    expect(forwardingPlan("verizon", OTTO, "overflow", 2).extras).toBeUndefined();
    for (const carrierName of ["T-Mobile", "AT&T", "Mint Mobile", null]) {
      const plan = forwardingPlan("gsm", OTTO, "overflow", 2, { carrierName });
      expect([plan.on, ...plan.extras!]).toEqual(["**61*19415550123**10#", "**62*19415550123#", "**67*19415550123#"]);
    }
    // After a failed test and a clear: the other way to write the number. AT&T's has no 1 and no ring time.
    expect(forwardingPlan("gsm", OTTO, "overflow", 2, { carrierName: "AT&T", misses: 2 })).toMatchObject({ on: "**61*9415550123#", extras: ["**62*9415550123#", "**67*9415550123#"] });
    expect(forwardingPlan("gsm", OTTO, "overflow", 2, { carrierName: "T-Mobile", misses: 2 })).toMatchObject({ on: "**61*9415550123**10#" });
  });

  it("off codes: *73 on Verizon; ##002# for everything on cell carriers, and each rule's own code", () => {
    expect(forwardingPlan("verizon", OTTO, "always", 2).off).toBe("*73");
    expect(forwardingPlan("verizon", OTTO, "overflow", 2).off).toBe("*73");
    expect(forwardingPlan("gsm", OTTO, "always", 2)).toMatchObject({ off: "##002#", offEach: ["##21#"] });
    expect(forwardingPlan("gsm", OTTO, "overflow", 2)).toMatchObject({ off: "##002#", offEach: ["##61#", "##62#", "##67#"] });
  });
});

describe("review round 1", () => {
  const OTTO = "+19415550123";

  it("Google Fi is never the T-Mobile path: its forwarding is set in the Google Fi app, and it has no ring first", () => {
    for (const name of ["Google Fi", "Google Fi Wireless", "Project Fi"]) {
      expect(isGoogleFi(name)).toBe(true);
      expect(carrierFamily(name, "mobile")).toBe("office");
      expect(gsmNetwork(name)).toBe("gsm");
    }
    for (const name of ["T-Mobile USA", "Mint Mobile", "Metro by T-Mobile", "AT&T Mobility", "Cricket Wireless", "Visible"]) expect(isGoogleFi(name)).toBe(false);
    expect(carrierFamily("Mint Mobile", "mobile")).toBe("gsm");
    expect(carrierFamily("Visible", "mobile")).toBe("verizon");
    const every = forwardingPlan("office", OTTO, "always", 2, { carrierName: "Google Fi" });
    expect(every).toMatchObject({ on: null, off: null, forwardsAll: true });
    expect(every.what).toBe("Google Fi sets this in its own app, not with a code. Open the Google Fi app or fi.google.com: Home, Phone settings, Call forwarding. Choose Always forward, add (941) 555-0123 and save. Fi asks to verify that number with a code: tap Call me now below and we help you with it.");
    const ring = forwardingPlan("office", OTTO, "overflow", 2, { carrierName: "Google Fi" });
    expect(ring.what).toBe("Google Fi can’t ring your phone first and then send a missed call on. Its only choices are Always forward and Ring all numbers. Pick Otto answers every call above.");
    for (const plan of [every, ring]) expect(JSON.stringify(plan)).not.toMatch(/\*\*21|\*\*61|##002|Settings|[—–]/);
    // An ordinary office line keeps its own words.
    expect(forwardingPlan("office", OTTO, "always", 2, { carrierName: "Comcast Business" }).what).toContain("In your phone company’s website or app, forward all calls to");
    // A hand pick of Google Fi is kept by name.
    expect(readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8")).toContain('chosen === "office" && body.network === "fi" ? "Google Fi" : null;');
  });

  it("a clear wipes every rule, so the three ring-first codes start again at code 1", () => {
    const card = web("components/app/forwarding-card.tsx");
    expect(card).toContain("const clearDone = () => { setCleared(clearStep); if (ringCodes) goSeq(0) }");
    expect(card).toContain("onClick={clearDone}>{viaSettings ? \"I turned it off. Next: your code\" : \"I dialed it. Next: your code\"}</Button>");
    expect(card).not.toContain("onClick={() => setCleared(clearStep)}");
    // Which code shows comes from that one saved index, and a different first code starts over too.
    expect(card).toContain("const seqIndex = ringCodes && seq?.key === ringCodes[0] ? Math.min(seq.index, ringCodes.length - 1) : 0");
  });
});

describe("review 12-03 (second reviewer): ring-first codes 2 and 3, and the failed-test ladder", () => {
  it("the test waits until all three codes are marked typed, and a pass with codes left offers to finish them", () => {
    const card = web("components/app/forwarding-card.tsx");
    expect(card).toContain('disabled={busy === "check" || seqMore} onClick={startTest}>');
    expect(card).toContain("Type all {ringCodes!.length} codes first, then test.");
    const passed = card.slice(card.indexOf("{current && ("), card.indexOf("{error && <p role=\"alert\""));
    expect(passed).toContain("{ringCodes && plan && !plan.forwardsAll && seqIndex < ringCodes.length - 1 && (");
    expect(passed).toContain("Finish ring first: code {seqIndex + 2} of {ringCodes.length}, {RING_FIRST_CODE_LABELS[seqIndex + 1]}");
    expect(passed).toContain("goSeq(seqIndex + 1) }}>I typed it</Button>");
    // The setup helper no longer says one code is enough.
    expect(readFileSync(new URL("../src/adapters/telnyx-setup-call.ts", import.meta.url), "utf8")).not.toContain("The test only needs the first one");
  });

  it("the ladder: no drop-the-1 rung on Verizon, the right timing for everyone else, and a last rung", () => {
    const card = web("components/app/forwarding-card.tsx");
    const ladder = card.slice(card.indexOf("function FailLadder"), card.indexOf("const SEQ_KEY"));
    expect(ladder).toContain("{hasCode && !everyCall && !verizon && <li>");
    expect(ladder).toContain("After a second failed test the screen shows that code for you.");
    expect(ladder).not.toContain("After a failed test the screen shows");
    expect(card).toContain('<FailLadder verizon={family === "verizon"}');
    expect(ladder.indexOf("Still stuck? We can move your number to Call Otto or give you a new one:")).toBeGreaterThan(ladder.indexOf("and we walk you through it."));
    // The timing it states is the sequence the server follows: the other form only at the second miss.
    expect(ringFirstTry("tmobile", 1)).toMatchObject({ retry: "clear" });
    expect(ringFirstTry("tmobile", 1).alt).toBeUndefined();
    expect(ringFirstTry("tmobile", 2)).toMatchObject({ retry: "instead", alt: true });
    // Verizon has one form whatever the misses.
    expect(forwardingPlan("verizon", "+19415550123", "overflow", 2, { misses: 2 }).on).toBe("*719415550123");
  });

  it("nits: display names masked in header logs, a T-Mobile voicemail miss clears and retries first, Fi in the helper, Verizon resellers", () => {
    expect(forwardingHeaderLog({ sip_headers: { From: '"SMITH JOHN" <sip:+19415550142@carrier.example>' } })).toEqual({ "sip_headers.From": '"***" <sip:***0142@carrier.example>' });
    expect(combinedCodeMissed({ network: "tmobile", code: "**61*19415550123**10#", status: "voicemail" })).toBe(false);
    const helper = readFileSync(new URL("../src/adapters/telnyx-setup-call.ts", import.meta.url), "utf8");
    expect(helper).toContain("Google Fi has no Ring my phone first");
    expect(helper).toContain("Never tell them to look for a calls-not-answered option; Fi doesn't have one.");
    for (const name of ["Total Wireless", "Straight Talk", "US Mobile Warp", "Visible"]) expect(CARRIER_CHOICES[0]!.label).toContain(name);
  });
});

describe("review round 2: Google Fi's ring first stays refused wherever it can show", () => {
  const OTTO = "+19415550123";

  it("the plan marks it, in ring-first mode only, whatever the misses", () => {
    for (const misses of [0, 1, 2, 3]) {
      const ring = forwardingPlan("office", OTTO, "overflow", 2, { carrierName: "Google Fi", misses });
      expect(ring).toMatchObject({ on: null, off: null, ringFirstUnsupported: true });
      expect(ring.what).toContain("Google Fi can’t ring your phone first");
    }
    expect(forwardingPlan("office", OTTO, "after_hours", 2, { carrierName: "Google Fi" }).ringFirstUnsupported).toBe(true);
    expect(forwardingPlan("office", OTTO, "always", 2, { carrierName: "Google Fi" }).ringFirstUnsupported).toBeUndefined();
    expect(forwardingPlan("office", OTTO, "overflow", 2, { carrierName: "Comcast Business" }).ringFirstUnsupported).toBeUndefined();
  });

  it("the card: leaving every call or a 'never rang' test never swaps the refusal for office ring-first steps, and there is nothing to test", () => {
    const card = web("components/app/forwarding-card.tsx");
    expect(card).toContain('const officeLeaving = Boolean((business.update?.leavingEveryCall || forwardsAll) && plan && !plan.on && plan.family === "office" && !noRingFirst)');
    expect(card).toContain("{forwardsAll && !noRingFirst && (");
    expect(card).toContain('{!noRingFirst && <Step icon={PhoneCall} last done={passed} title="Test it">');
    expect(card).toContain('noRingFirst ? "Google Fi has no ring first" : "Turn forwarding on"');
    // The choice itself says so on a Fi line, whichever choice is picked now.
    expect(card).toContain('const ringLine = noRingFirst ? "Google Fi doesn’t offer this. Pick Otto answers every call." : ringFirstLine(');
    expect(card.match(/noRingFirst=\{fiLine\}/g)).toHaveLength(2);
  });

  it("the steps page (QR and emailed link): the same guard on the same swap", () => {
    const app = readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8");
    expect(app).toContain('const what = (forwardsAll || update?.leavingEveryCall) && !plan.on && plan.family === "office" && !plan.ringFirstUnsupported');
  });
});

describe("4. the test call: a contact card first, and a ladder after a failed test", () => {
  it("serves only our test-call number as a Call Otto contact, and the card offers it on an iPhone", () => {
    const app = readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8");
    expect(app).toContain('if (method === "GET" && url.pathname === "/api/app/line/call-otto.vcf") {');
    expect(app).toContain('"FN:Call Otto", "ORG:Call Otto", `TEL;TYPE=WORK,VOICE:${from}`');
    const card = web("components/app/forwarding-card.tsx");
    expect(card).toContain('href="/api/app/line/call-otto.vcf">Save Call Otto as a contact</a> so your iPhone lets our test call through. You don’t need to answer it.');
  });

  it("after a failed test: the code again, the other form, Settings where it exists, a carrier script, Call me now", () => {
    const card = web("components/app/forwarding-card.tsx");
    const ladder = card.slice(card.indexOf("function FailLadder"), card.indexOf("const SEQ_KEY"));
    const order = ["Type the code again and check every key.", "without the 1 before the area code.", "Use iPhone Settings instead:", "Call your phone company and read this:", "Call me now"].map((text) => ladder.indexOf(text));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    expect(ladder).toContain('{everyCall ? "forward all calls" : "conditional forwarding for no answer, busy and unreachable"} on my line to');
    expect(card).toContain("{failedTest && <FailLadder");
  });
});

describe("5. inbound calls log anything that looks like a forwarding header, numbers masked", () => {
  it("masks every phone number to its last four", () => {
    expect(maskPhones("<sip:+19415550123@carrier.example>;reason=unconditional")).toBe("<sip:***0123@carrier.example>;reason=unconditional");
    expect(maskPhones("(941) 555-0177 then 9415550199")).toBe("(***0177 then ***0199");
    expect(maskPhones("counter=3;privacy=off")).toBe("counter=3;privacy=off");
  });

  it("keeps only SIP headers and forwarding fields, flattened, and nothing when there are none", () => {
    expect(forwardingHeaderLog({ call_control_id: "v3:abc", from: "+19415550177", to: "+19415550123" })).toBeNull();
    const logged = forwardingHeaderLog({ from: "+19415550177", sip_headers: [{ name: "Diversion", value: "<sip:+19415550142@carrier.example>;reason=no-answer" }], custom_headers: { "History-Info": "<sip:9415550142@carrier.example>;index=1" }, forwarded_from: "+19415550142" });
    expect(logged).toEqual({ "sip_headers[0].name": "Diversion", "sip_headers[0].value": "<sip:***0142@carrier.example>;reason=no-answer", "custom_headers.History-Info": "<sip:***0142@carrier.example>;index=1", forwarded_from: "***0142" });
    expect(JSON.stringify(logged)).not.toMatch(/\d{7,}/);
    const app = readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8");
    expect(app).toContain('log({ level: "info", event: "inbound_call_headers", tenantId, caller: maskPhones(callerPhone), headers });');
  });
});
