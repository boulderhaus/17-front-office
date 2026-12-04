import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { setupSteps, type SetupCallFacts } from "../src/adapters/telnyx-setup-call.js";
import { renderDialHandoff } from "../src/admin/error-page.js";
import { ringFirstNext } from "../src/domain/forwarding-steps.js";
import { staleCheck } from "../web/src/lib/line-status.js";
import { carrierFamily, voicemailMiss, forwardingPlan, gsmNetwork, parseRingFirstMisses, ringFirstMissesKept, ringFirstTry, type GsmNetwork } from "../src/domain/forwarding.js";

const OTTO = "+13125550100";

describe("which GSM network a carrier name is on", () => {
  it.each([
    "T-Mobile USA, Inc.", "T-Mobile", "TMobile", "MetroPCS", "Metro by T-Mobile", "Mint Mobile", "Ultra Mobile",
    // Legacy names carrier lookups still return for T-Mobile numbers.
    "Aerial Communications", "Omnipoint Communications", "VoiceStream Wireless", "Powertel Memphis Licenses", "Sprint Spectrum L.P.", "Nextel Communications", "SunCom Wireless",
  ])("%s is the T-Mobile family", (name) => {
    expect(gsmNetwork(name)).toBe("tmobile");
    expect(carrierFamily(name, "mobile")).toBe("gsm");
  });

  // US Mobile Warp rides Verizon, GSM rides T-Mobile: the lookup name cannot say which, so the owner picks (CARRIER_CHOICES names Warp, Dark Star and Light Speed under their networks).
  it("US Mobile is ambiguous: unknown, so the owner picks the carrier", () => {
    expect(carrierFamily("US Mobile", "mobile")).toBe("unknown");
    expect(carrierFamily("US Mobile", null)).toBe("unknown");
    expect(carrierFamily("US Mobile", "")).toBe("unknown");
  });

  it.each(["AT&T Mobility", "AT&T Wireless", "New Cingular Wireless PCS", "Cricket Wireless", "Consumer Cellular"])("%s is the AT&T family", (name) => {
    expect(gsmNetwork(name)).toBe("att");
    expect(carrierFamily(name, "mobile")).toBe("gsm");
  });

  // Review 12-03: Google Fi sets forwarding in its own app (support.google.com/fi/answer/6201380), so it is never
  // placed with the T-Mobile codes or the iPhone switch.
  it.each(["Google Fi", "Project Fi"])("%s is placed with app-or-website forwarding, never the T-Mobile path", (name) => {
    expect(gsmNetwork(name)).toBe("gsm");
    expect(carrierFamily(name, "mobile")).toBe("office");
    expect(carrierFamily(name, null)).toBe("office");
  });

  it.each(["Assurance Wireless"])("%s is the T-Mobile family and a GSM phone", (name) => {
    expect(gsmNetwork(name)).toBe("tmobile");
    expect(carrierFamily(name, "mobile")).toBe("gsm");
    expect(carrierFamily(name, null)).toBe("gsm");
  });

  it("Aio Wireless is the AT&T family and a GSM phone", () => {
    expect(gsmNetwork("Aio Wireless")).toBe("att");
    expect(carrierFamily("Aio Wireless", null)).toBe("gsm");
  });

  it.each([null, undefined, "", "Some Regional Wireless", "Tracfone"])("%s stays generic GSM", (name) => {
    expect(gsmNetwork(name)).toBe("gsm");
  });
});

describe("the ring-first sequence", () => {
  // 2026-12-03 (iOS 27 research): no carrier publishes **004 as a setter, so ring first is the three published codes,
  // typed one at a time. The first is **61; "instead" writes the number the other way.
  it.each(["tmobile", "att", "gsm"] as GsmNetwork[])("%s: **61, clear ##002#, then Try this code instead (the other form), then help", (network) => {
    expect(ringFirstTry(network, 0)).toEqual({ code: "no_answer", clear: "##002#", retry: null });
    expect(ringFirstTry(network, 1)).toEqual({ code: "no_answer", clear: "##002#", retry: "clear" });
    expect(ringFirstTry(network, 2)).toEqual({ code: "no_answer", alt: true, clear: "##002#", retry: "instead" });
    expect(ringFirstTry(network, 3)).toEqual({ code: "no_answer", alt: true, clear: "##002#", retry: "help" });
    expect(ringFirstTry(network, 9)).toEqual({ code: "no_answer", alt: true, clear: "##002#", retry: "help" });
  });

  it("odd counts are read as no misses", () => {
    expect(ringFirstTry("att", -1).retry).toBeNull();
    expect(ringFirstTry("tmobile", Number.NaN).retry).toBeNull();
    expect(ringFirstTry("att", 1.7).retry).toBe("clear");
  });

  it("never loops: walking every miss reaches help once, and every later step is help", () => {
    for (const network of ["tmobile", "att", "gsm"] as GsmNetwork[]) {
      const retries = [0, 1, 2, 3, 4, 5].map((misses) => ringFirstTry(network, misses).retry);
      const help = retries.indexOf("help");
      expect(help).toBe(3);
      expect(retries.slice(help).every((retry) => retry === "help")).toBe(true);
      // Each step before help is a different step: no code is offered twice in a row after a miss.
      expect(new Set(retries.slice(0, help)).size).toBe(help);
    }
  });

  it("a pass starts over, except a line that only worked with **61 keeps it (T-Mobile too)", () => {
    expect(ringFirstMissesKept("tmobile", 1)).toBe(0);
    expect(ringFirstMissesKept("tmobile", 2)).toBe(2);
    expect(ringFirstMissesKept("tmobile", 3)).toBe(2);
    expect(ringFirstMissesKept("att", 1)).toBe(0);
    expect(ringFirstMissesKept("att", 2)).toBe(2);
    expect(ringFirstMissesKept("gsm", 3)).toBe(2);
    expect(ringFirstMissesKept("att", 0)).toBe(0);
  });

  it("reads the saved count", () => {
    expect(parseRingFirstMisses(null)).toBe(0);
    expect(parseRingFirstMisses("2")).toBe(2);
    expect(parseRingFirstMisses("junk")).toBe(0);
    expect(parseRingFirstMisses("-3")).toBe(0);
    expect(parseRingFirstMisses("50")).toBe(9);
  });
});

describe("the forwarding plan per network", () => {
  it("T-Mobile family ring first: three published codes, typed one at a time (no answer with the ring time, unreachable, busy)", () => {
    const plan = forwardingPlan("gsm", OTTO, "overflow", 2, { carrierName: "Aerial Communications" });
    expect(plan).toMatchObject({ on: "**61*13125550100**10#", off: "##002#", network: "tmobile", retry: null, ringSeconds: 10, forwardsAll: false });
    expect(plan.extras).toEqual(["**62*13125550100#", "**67*13125550100#"]);
    expect(plan.offEach).toEqual(["##61#", "##62#", "##67#"]);
    expect(plan.dialLink).toBe("tel:%2A%2A61%2A13125550100%2A%2A10%23");
    expect(plan.offDialLink).toBe("tel:%23%23002%23");
    // Seconds are promised only where the carrier publishes a ring time.
    expect(plan.what).toBe("Your phone rings about 10 seconds first. Calls you miss or decline go to Call Otto.");
    expect(forwardingPlan("gsm", OTTO, "overflow", 4, { carrierName: "T-Mobile USA" }).on).toBe("**61*13125550100**25#");
    expect(JSON.stringify(plan)).not.toContain("**004");
  });

  it("T-Mobile family after misses: clear ##002#, then the same codes without the leading 1, then help", () => {
    const at = (misses: number) => forwardingPlan("gsm", OTTO, "overflow", 2, { carrierName: "T-Mobile USA", misses });
    expect(at(1)).toMatchObject({ on: "**61*13125550100**10#", off: "##002#", retry: "clear" });
    expect(at(2)).toMatchObject({ on: "**61*3125550100**10#", off: "##002#", retry: "instead", extras: ["**62*3125550100#", "**67*3125550100#"] });
    expect(at(3)).toMatchObject({ on: "**61*3125550100**10#", off: "##002#", retry: "help" });
  });

  it("a ring-first test that ends in voicemail is a miss like any other: counted, never a skip ahead", () => {
    expect(voicemailMiss({ choice: "ring-first", status: "voicemail" })).toBe(true);
    for (const status of ["passed", "forwards_all", "phone_answers", "you_answered", "declined", "not_reached", "calling", "idle"]) expect(voicemailMiss({ choice: "ring-first", status })).toBe(false);
    expect(voicemailMiss({ choice: "every-call", status: "voicemail" })).toBe(false);
    expect(voicemailMiss({ choice: null, status: "voicemail" })).toBe(false);
  });

  it("every call is unchanged on every network: **21, clear ##002#, no retry, no extras", () => {
    for (const carrierName of ["T-Mobile USA", "AT&T Mobility", null]) {
      const plan = forwardingPlan("gsm", OTTO, "always", 2, { carrierName, misses: 3 });
      expect(plan).toMatchObject({ on: "**21*13125550100#", off: "##002#", retry: null, extras: [], forwardsAll: true });
    }
  });

  it("AT&T family and unknown GSM: **61 with the 1 and the ring time first; the other form after the clear step failed", () => {
    for (const carrierName of ["AT&T Mobility", "Some Regional Wireless", null]) {
      const att = carrierName === "AT&T Mobility";
      const first = forwardingPlan("gsm", OTTO, "overflow", 2, { carrierName });
      expect(first).toMatchObject({ on: "**61*13125550100**10#", off: "##002#", retry: null, extras: ["**62*13125550100#", "**67*13125550100#"], offEach: ["##61#", "##62#", "##67#"] });
      // No seconds promised off T-Mobile: "a few times".
      expect(first.what).toBe("Your phone rings a few times first. Calls you miss or decline go to Call Otto.");
      expect(forwardingPlan("gsm", OTTO, "overflow", 2, { carrierName, misses: 1 })).toMatchObject({ on: "**61*13125550100**10#", retry: "clear" });
      const instead = forwardingPlan("gsm", OTTO, "overflow", 2, { carrierName, misses: 2 });
      // AT&T's other form has no 1 and no ring time; other networks keep the ring time.
      expect(instead).toMatchObject({ on: att ? "**61*3125550100#" : "**61*3125550100**10#", off: "##002#", retry: "instead", extras: ["**62*3125550100#", "**67*3125550100#"] });
      expect(forwardingPlan("gsm", OTTO, "overflow", 2, { carrierName, misses: 3 })).toMatchObject({ retry: "help" });
    }
  });

  it("without options it's the same first code (callers that don't know the carrier), and every call names its own off code", () => {
    expect(forwardingPlan("gsm", OTTO, "overflow", 2)).toMatchObject({ on: "**61*13125550100**10#", off: "##002#" });
    expect(forwardingPlan("gsm", OTTO, "always", 2)).toMatchObject({ on: "**21*13125550100#", off: "##002#", offEach: ["##21#"], extras: [] });
    expect(forwardingPlan("verizon", OTTO, "always", 2)).toMatchObject({ on: "*723125550100", off: "*73" });
    expect(forwardingPlan("verizon", OTTO, "overflow", 2)).toMatchObject({ on: "*713125550100", off: "*73" });
    expect(forwardingPlan("verizon", OTTO, "overflow", 2).what).toContain("about 3 to 6 times first (Verizon sets that)");
  });

  it("Verizon family and office lines ignore the carrier name and misses", () => {
    expect(forwardingPlan("verizon", OTTO, "overflow", 2, { carrierName: "T-Mobile USA", misses: 3 })).toMatchObject({ on: "*713125550100", off: "*73" });
    expect(forwardingPlan("verizon", OTTO, "overflow", 2, { misses: 3 }).retry).toBeUndefined();
    expect(forwardingPlan("office", OTTO, "overflow", 2, { misses: 3 })).toMatchObject({ on: null, off: null });
  });
});

describe("the phone page follows the same steps", () => {
  const base = { businessNumber: "(941) 555-0100", what: "", dialLink: null, device: "android" as const, family: "gsm" };

  it("Try this code instead: the other code, nothing to clear", () => {
    const page = renderDialHandoff({ ...base, code: "**61*13125550100**10#", retry: "instead" });
    expect(page).toContain("Try this code on (941) 555-0100");
    expect(page).toContain("That code didn’t work on this phone. Try this code instead.");
    expect(page).toContain('<div class="code">**61*13125550100**10#</div>');
  });

  it("clearing again names all forwarding", () => {
    const page = renderDialHandoff({ ...base, code: "**61*13125550100**10#", retry: "clear_again", clearFirst: { code: "##002#", dialLink: null }, nextHref: "/d/abc?step=code" });
    expect(page).toContain("Your phone still never rang. Dial this first to clear all forwarding.");
    expect(page).toContain('<div class="code">##002#</div>');
  });

  it("help: no code at all, the way to our team", () => {
    const page = renderDialHandoff({ ...base, code: "**61*13125550100**10#", retry: "help" });
    expect(page).toContain("Ring first didn’t work on this phone.");
    expect(page).toContain("Call me now");
    expect(page).not.toContain('<div class="code">');
    // Even if a caller passed the switch: help shows no code, so there is no "Code didn't work?" either.
    expect(renderDialHandoff({ ...base, device: "iphone", code: "**61*13125550100**10#", retry: "help", settings: { ottoNumber: "(312) 555-0100", digits: "3125550100" } })).not.toContain("<details");
  });

  it("iPhone, every call, a carrier with the switch: Settings first, the typed code under it; elsewhere the typed code is the page", () => {
    const main = (page: string) => page.slice(page.indexOf("<main>"));
    const settings = { ottoNumber: "(312) 555-0100", digits: "3125550100" };
    const page = main(renderDialHandoff({ ...base, device: "iphone", code: "**21*13125550100#", settings }));
    expect(page).toContain("<h1>Forward calls on (941) 555-0100</h1>");
    const [first, typed] = page.split('<details class="other"><summary>No Call Forwarding row? Type a code instead</summary>');
    // No code for iOS to block: Otto's plain number (it can be pasted into Forward To), the steps, the arrow to look for.
    expect(first).toContain('<div class="num">(312) 555-0100</div><button type="button" class="back" data-copy="3125550100" hidden>Copy number</button>');
    expect(first).toContain("<li>Open Settings › Apps › Phone.</li>");
    expect(first).toContain("You should see a phone-arrow icon at the top of the screen.");
    expect(first).not.toMatch(/class="code|\*\*21/);
    // The fallback: typed, one chunk per line, never copied; the block's fix is always shown.
    expect(typed).toContain('<div class="code typed" role="text" aria-label="star star 2 1 star 1 3 1 2 5 5 5 0 1 0 0 pound"><span>**21*1</span> <span>312</span> <span>555</span> <span>0100#</span></div>');
    expect(typed).toContain("Your iPhone blocks apps from entering this for you. That’s normal. Open the Phone app, tap Keypad, type this exactly, then tap the green call button.");
    expect(typed).toContain('<p class="next">Type the star and # signs too. No spaces. Wait for the tones or the message on screen, then hang up.</p>');
    expect(typed).toContain("Your carrier shows a gray box that says Succeeded. Tap Dismiss and come back here.");
    expect(typed).toContain('<p class="blocked">Got “Call Forwarding Link Blocked”? Tap OK, swipe up to close the Phone app completely, reopen it, and type the code by hand.</p>');
    expect(page).not.toMatch(/tap Paste|<details open/);
    // A carrier we couldn't place: both ways show, and one line says which is which.
    expect(main(renderDialHandoff({ ...base, device: "iphone", family: "unknown", code: "**21*13125550100#", settings }))).toContain("The switch is there on AT&amp;T, T-Mobile and most other carriers. On Verizon, type the code.");
    expect(page).not.toContain("On Verizon, type the code.");
    // Verizon every call: the typed code, or its own app. No Settings switch.
    const verizon = main(renderDialHandoff({ ...base, device: "iphone", family: "verizon", code: "*723125550100" }));
    expect(verizon).toContain("<h1>Dial this on (941) 555-0100</h1>");
    expect(verizon).toContain("<span>*72</span> <span>312</span> <span>555</span> <span>0100</span>");
    expect(verizon).toContain("Or open the My Verizon app, pick your line, then Manage call forwarding.");
    expect(verizon).not.toMatch(/Settings|Forward To|class="other"/);
    // Ring first: no switch does it. Code 1 typed, then the other two, one at a time.
    const plain = main(renderDialHandoff({ ...base, device: "iphone", code: "**61*13125550100**10#", moreCodes: ["**62*13125550100#", "**67*13125550100#"] }));
    expect(plain).toContain("<span>**61*1</span> <span>312</span> <span>555</span> <span>0100</span> <span>**10#</span>");
    expect(plain).toContain("Then type these two the same way, one at a time. Code 2 of 3 (phone off or no signal):");
    expect(plain).toContain('<div class="code typed"><span>**62*1</span> <span>312</span> <span>555</span> <span>0100#</span></div><p class="next">Code 3 of 3 (declined or on a call):</p><div class="code typed"><span>**67*1</span>');
    expect(plain).not.toContain('class="other"');
    expect(plain).toContain("Got “Call Forwarding Link Blocked”?");
    expect(plain).not.toMatch(/Settings|Forward To|Live Voicemail|Screen Unknown/);
    // Android and other phones are as they were: the dialer link, or the plain code.
    const android = main(renderDialHandoff({ ...base, device: "android", code: "**21*13125550100#", dialLink: "tel:**21*13125550100%23" }));
    expect(android).toContain('<div class="code">**21*13125550100#</div><a class="back" href="tel:**21*13125550100%23">Tap to dial</a>');
    expect(android).not.toContain("Call Forwarding Link Blocked");
  });

  it("clearing after a voicemail miss says why, in its own words", () => {
    const page = renderDialHandoff({ ...base, device: "iphone", code: "**61*13125550100**10#", clearFirst: { code: "##002#", dialLink: null }, nextHref: "/d/abc?step=code", retry: "clear", voicemail: true });
    expect(page).toContain("Your voicemail answered the test, so the code didn’t take. Dial this first to clear it.");
    expect(page).not.toContain("Every call is still being forwarded.");
    expect(page).toContain("<span>##002#</span></div>");
    expect(page).not.toContain('class="other"');
  });

  it("clearing: the clear code and Next stay the page; turning the switch off is the other way under it", () => {
    const page = renderDialHandoff({ ...base, device: "iphone", code: "**61*13125550100**10#", clearFirst: { code: "##002#", dialLink: null }, nextHref: "/d/abc?step=code", settings: { ottoNumber: "(312) 555-0100", digits: "3125550100" } });
    const [code, other] = page.slice(page.indexOf("<main>")).split('<details class="other"><summary>Use iPhone Settings instead</summary>');
    expect(code).toContain("<h1>Clear the old forwarding on (941) 555-0100</h1>");
    expect(code).toContain('<span>##002#</span></div>');
    expect(code).toContain('<a class="back alt" href="/d/abc?step=code">Next: your code</a>');
    expect(code).not.toMatch(/Settings|Forward To/);
    expect(other).toContain("<p>Open Settings › Apps › Phone. Tap Call Forwarding and turn it off.</p>");
    expect(other).not.toContain("copy-number.js");
    expect(page.match(/class="code[ "]/g)).toHaveLength(1);
  });
});

describe("the setup helper says the same steps", () => {
  const facts: SetupCallFacts = { businessName: "Test Shop", businessNumber: "+19415550100", carrierName: "T-Mobile USA", family: "gsm", code: "**61*13125550100**10#", offCode: "##004#", confirm: null, ottoNumber: OTTO, device: "iphone", forwardsAll: false, ringFirstCode: "**61*13125550100**10#", everyCallCode: "**21*13125550100#", ringFirstSeconds: 10 };

  it("never asks for a Decline during a timed test; they let it ring", () => {
    const text = setupSteps(facts).join("\n");
    expect(text).not.toContain("tap Decline");
    expect(text).toContain("they let it ring (about 10 seconds)");
  });

  it("on an iPhone with ring first, says the Live Voicemail line before the test, like the screen", () => {
    const text = setupSteps(facts).join("\n");
    expect(text).toContain("Turn off Live Voicemail first: Settings, then Apps, then Phone, then Live Voicemail. Set Screen Unknown Callers to Never.");
    expect(setupSteps({ ...facts, device: "android" }).join("\n")).not.toContain("Live Voicemail first");
    expect(setupSteps({ ...facts, forwardsAll: true, code: "**21*13125550100#" }).join("\n")).not.toContain("Live Voicemail first");
  });

  it("clear, instead and help follow the screen", () => {
    expect(setupSteps({ ...facts, ringFirstRetry: "clear" }).join("\n")).toContain("First they dial ##004#");
    expect(setupSteps({ ...facts, offCode: "##002#", ringFirstRetry: "clear_again" }).join("\n")).toContain("First they dial ##002#");
    expect(setupSteps({ ...facts, ringFirstRetry: "instead" }).join("\n")).toContain("Try this code instead: **61*13125550100**10#");
    const help = setupSteps({ ...facts, ringFirstRetry: "help" }).join("\n");
    expect(help).toContain("Don't give them another code.");
    // Help never gives the ring-first code again, even with every call still on.
    expect(help).not.toContain("**61*13125550100**10#");
    expect(setupSteps({ ...facts, everyCallOn: true, ringFirstRetry: "help" }).join("\n")).not.toContain("**61*13125550100**10#");
    // Instead clears nothing first, even though a miss records every call.
    const instead = setupSteps({ ...facts, offCode: "##002#", everyCallOn: true, ringFirstRetry: "instead" }).join("\n");
    expect(instead).not.toContain("they first turn forwarding off");
    expect(instead).toContain("For Ring my phone first, the code is **61*13125550100**10#");
    expect(setupSteps(facts).join("\n")).not.toContain("Don't give them another code.");
  });

  it("leaving a proven every call clears with the code that turns every call off, the one the screen shows", () => {
    // T-Mobile family: ring first's own clear code is ##004#, but forward-all needs ##002#.
    const leaving = setupSteps({ ...facts, everyCallOn: true, everyCallProven: true, everyCallOffCode: "##002#" }).join("\n");
    expect(leaving).toContain("every call may still be on, so they first turn forwarding off: dial ##002# (say it as: pound pound 0 0 2 pound) and press Call. Then they dial the ring-first code, **61*13125550100**10#");
    expect(leaving).not.toContain("turn forwarding off: dial ##004#");
    // Never the Settings switch in that step, even on this iPhone.
    expect(leaving.split("\n").find((step) => step.startsWith("2. "))).not.toMatch(/Settings|switch/);
    // Without that fact (older callers): the off code as before.
    expect(setupSteps({ ...facts, everyCallOn: true, everyCallProven: true }).join("\n")).toContain("turn forwarding off: dial ##004#");
  });

  it("leaving an unproven every call: one code, like the screen, and the clear code only if a test then says so", () => {
    // A new T-Mobile iPhone owner taps Ring my phone first: the screen shows **61 alone, so the voice does too.
    const step = setupSteps({ ...facts, everyCallOn: true, everyCallOffCode: "##002#" }).find((line) => line.startsWith("2. "))!;
    expect(step).toContain("For Ring my phone first, the code is **61*13125550100**10# (say it as:");
    expect(step).toContain("Only if a test then says every call is still forwarded, they dial ##002# (say it as: pound pound 0 0 2 pound) first and press Call, then the ring-first code again.");
    expect(step).not.toContain("so they first turn forwarding off");
    expect(step).not.toContain("##004#");
    expect(step).not.toMatch(/Settings|switch/);
  });

  it("after a test found every call still forwarded, the voice names the clear code the screen shows", () => {
    // Leaving every call on the T-Mobile family: ##002# (forward-all is what's on), not ring first's ##004#.
    const clear = setupSteps({ ...facts, everyCallOn: true, everyCallOffCode: "##002#", ringFirstRetry: "clear" }).join("\n");
    expect(clear).toContain("First they dial ##002# (say it as: pound pound 0 0 2 pound) and press Call, then the ring-first code again, **61*13125550100**10#");
    expect(clear).not.toContain("First they dial ##004#");
    // And no second clear sentence in the codes step.
    expect(clear).not.toContain("so they first turn forwarding off");
    expect(clear).not.toContain("Only if a test then says");
    // Clearing again: the all-forwarding code.
    expect(setupSteps({ ...facts, offCode: "##002#", everyCallOn: true, everyCallOffCode: "##002#", ringFirstRetry: "clear_again" }).join("\n")).toContain("First they dial ##002#");
  });

  it("says ring first is three codes, typed one at a time, and never that one is enough", () => {
    const text = setupSteps({ ...facts, ringFirstExtras: ["**62*13125550100#", "**67*13125550100#"] }).join("\n");
    expect(text).toContain("Ring my phone first is three codes, typed one at a time, each followed by Call");
    expect(text).toContain("Then **62*13125550100# (say it as:");
    expect(text).toContain("(phone off or no signal), then **67*13125550100# (say it as:");
    expect(text).not.toContain("The test only needs the first one");
    expect(setupSteps({ ...facts, forwardsAll: true, ringFirstExtras: ["**62*13125550100#"] }).join("\n")).not.toContain("three codes");
  });
});

describe("the screen's next step after a ring-first test (owner app and phone page)", () => {
  it("acts on the plan's retry only while ring first is picked and the latest test never rang", () => {
    expect(ringFirstNext({ retry: "instead", neverRang: false, everyCall: false })).toEqual({ retry: null, mayClear: true, clearByCode: false, noCodes: false });
    expect(ringFirstNext({ retry: "help", neverRang: true, everyCall: true }).retry).toBeNull();
    expect(ringFirstNext({ retry: null, neverRang: true, everyCall: false })).toEqual({ retry: null, mayClear: true, clearByCode: false, noCodes: false });
  });

  it("a test that went to voicemail acts on the plan's retry like one that never rang: clear, the other form, help", () => {
    expect(ringFirstNext({ retry: "clear", neverRang: false, everyCall: false, wentToVoicemail: true })).toEqual({ retry: "clear", mayClear: true, clearByCode: false, noCodes: false });
    expect(ringFirstNext({ retry: "instead", neverRang: false, everyCall: false, wentToVoicemail: true })).toEqual({ retry: "instead", mayClear: false, clearByCode: false, noCodes: false });
    expect(ringFirstNext({ retry: "help", neverRang: false, everyCall: false, wentToVoicemail: true })).toEqual({ retry: "help", mayClear: false, clearByCode: false, noCodes: true });
    // Never while every call is picked, and nothing to act on before the first miss is counted.
    expect(ringFirstNext({ retry: "instead", neverRang: false, everyCall: true, wentToVoicemail: true }).retry).toBeNull();
    expect(ringFirstNext({ retry: null, neverRang: false, everyCall: false, wentToVoicemail: true }).retry).toBeNull();
  });

  it("clear and clear again clear; clear again by code; instead and help clear nothing; help has no codes", () => {
    expect(ringFirstNext({ retry: "clear", neverRang: true, everyCall: false })).toEqual({ retry: "clear", mayClear: true, clearByCode: false, noCodes: false });
    expect(ringFirstNext({ retry: "clear_again", neverRang: true, everyCall: false })).toEqual({ retry: "clear_again", mayClear: true, clearByCode: true, noCodes: false });
    expect(ringFirstNext({ retry: "instead", neverRang: true, everyCall: false })).toEqual({ retry: "instead", mayClear: false, clearByCode: false, noCodes: false });
    expect(ringFirstNext({ retry: "help", neverRang: true, everyCall: false })).toEqual({ retry: "help", mayClear: false, clearByCode: false, noCodes: true });
  });

  it("the card uses this decision and shows the help that exists, never another code", () => {
    const card = readFileSync(new URL("../web/src/components/app/forwarding-card.tsx", import.meta.url), "utf8");
    expect(card).toContain('ringFirstNext({ retry: plan?.retry, neverRang: forwardsAll, everyCall: Boolean(plan?.forwardsAll), wentToVoicemail: status === "voicemail" })');
    const help = card.slice(card.indexOf("function NoMoreCodes"), card.indexOf("function FailLadder") - 250);
    expect(help).toContain("Call me now");
    expect(help).toContain("Book a time with our team");
    expect(help).not.toContain("DialCode");
    // Walk 11-30: a failed ring first is never steered to every call; it stays a normal choice at the top.
    expect(help).not.toContain("every call");
    expect(card).toContain('"Try this code instead"');
    // The three ring-first codes show one at a time, with which one this is and what it covers.
    expect(card).toContain("Code {seqIndex + 1} of {ringCodes.length}: {RING_FIRST_CODE_LABELS[seqIndex]}");
    expect(card).not.toContain("function ExtraCodes");
  });
});

describe("a ring-first miss that moved the code on is still today's result", () => {
  it("is not stale while the plan carries the next step", () => {
    const line = (retry: string | null) => ({ number: "+15555550123", mode: "overflow", confirmedAt: null, check: { status: "forwards_all", choice: "ring-first", code: "**004*15555550123**10#" }, business: { everyCallOn: false, update: null, plan: { on: "**61*15555550123**10#", retry } } });
    expect(staleCheck(line("instead"))).toBe(false);
    expect(staleCheck(line("help"))).toBe(false);
    // **004 that went to voicemail on a T-Mobile-family line moved to **61: that voicemail result is still today's.
    const voicemail = (retry: string | null) => ({ ...line(retry), check: { status: "voicemail", choice: "ring-first", code: "**004*15555550123**10#" } });
    expect(staleCheck(voicemail("instead"))).toBe(false);
    expect(staleCheck(voicemail(null))).toBe(true);
    // Without a next step, a result for another code is still stale.
    expect(staleCheck(line(null))).toBe(true);
    // Clear steps keep the same code: a result for another ring time is still stale.
    expect(staleCheck(line("clear"))).toBe(true);
    expect(staleCheck(line("clear_again"))).toBe(true);
  });
});
