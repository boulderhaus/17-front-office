import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (file: string): string => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");

describe("owner app words that must match what the screen shows (walk 11-26 re-walk)", () => {
  it("names the iPhone's two answering settings in one line, before a ring-first test and after one the iPhone answered (ONB-02, walk 11-30)", () => {
    const dial = readFileSync(new URL("../web/src/lib/dial.ts", import.meta.url), "utf8");
    expect(dial).toContain("On iPhone, turn off Live Voicemail first: ${IPHONE_PHONE_SETTINGS}\\u00a0›\\u00a0Live\\u00a0Voicemail. Set Screen Unknown Callers to Never.");
    const card = source("components/app/forwarding-card.tsx");
    // Walk 13: before a ring-first test it is its own step before the code (IPHONE_RING_FIRST_STEP); after a test the
    // iPhone answered, the result names both settings again.
    expect(card).toContain("<p className=\"text-sm text-pretty\">{IPHONE_RING_FIRST_STEP}</p>");
    expect(card).toContain("...(isIphone ? [IPHONE_RING_FIRST_LINE] : [])");
    // One line, never a list of settings steps.
    expect(card).not.toContain("change two settings:");
  });

  it("starts the clear step over on every new choice, so a second switch-away still clears every call (FWD-01)", () => {
    const card = source("components/app/forwarding-card.tsx");
    expect(card).toContain("useEffect(() => { setCleared(null) }, [planForwardsAll])");
  });

  it("turning forwarding off is the code; the iPhone switch behind the link still names the code for old ring-first rules (FWD-01)", () => {
    const card = source("components/app/forwarding-card.tsx");
    const off = card.slice(card.indexOf("{offViaSettings ? ("), card.indexOf("{steps?.iphoneSwitch.off && ("));
    const [viaSwitch, viaCode] = off.split(") : (");
    // Behind "Code didn't work?": the code again first, then the switch.
    expect(viaSwitch!.indexOf("{RETRY_CODE_LINE}")).toBeGreaterThan(0);
    expect(viaSwitch!.indexOf("{SETTINGS_OFF_LINE}")).toBeGreaterThan(viaSwitch!.indexOf("{RETRY_CODE_LINE}"));
    expect(viaSwitch).toContain("Used Ring my phone first before? Also dial");
    // The default: the off code, no Settings.
    expect(viaCode).toContain("{plan.off}</code> on the Phone keypad and press Call. That turns off all forwarding.");
    // One rule at a time too: ##21# for every call; ##61#, ##62#, ##67# for ring first.
    expect(viaCode).toContain("{plan.offEach.map((code, index)");
    expect(viaCode).not.toContain("SETTINGS");
    expect(card).toContain("const offViaSettings = Boolean(steps?.iphoneSwitch.off) && switchWay");
  });

  it("points to Alerts for emergency calls only in words that work without a saved mobile (SET-01)", () => {
    const sections = source("pages/settings-sections.tsx");
    // Walk 12: the switch is next to the emergency choices now; without a mobile it waits, and says where to add one.
    const card = sections.slice(sections.indexOf("function EmergencyCallSwitch()"), sections.indexOf("function RingFirstField("));
    expect(card).toContain("disabled={urgentBusy || (!mobile && !urgent.on)}");
    expect(card).toContain('{!mobile && <Link to="/app/settings/alerts"');
    expect(card).toContain("Add your mobile in Alerts first");
  });

  it("never claims unticked emergencies are always flagged (SET-07)", () => {
    expect(source("pages/settings-sections.tsx")).not.toContain("Otto also flags burst pipes");
  });
});

describe("owner app controls (walk 11-26 re-walk)", () => {
  it("turns Unlimited on as a proposal: only the price bar's button asks to confirm", () => {
    const sections = source("pages/settings-sections.tsx");
    const flip = sections.slice(sections.indexOf("const flipUnlimited"), sections.indexOf("const apply = async"));
    expect(flip).not.toContain("setConfirmOpen(true)");
  });

  it("fits the four Jobs tabs on one phone line instead of scrolling them off the edge (APP-08)", () => {
    const jobs = source("pages/jobs.tsx");
    expect(jobs).toContain('role="tablist" aria-label="Jobs" className="grid grid-cols-4');
    expect(jobs).not.toContain("overflow-x-auto");
  });

  it("gives Call, Text and Map equal widths in one row, with a plain Call when all three share it", () => {
    const parts = source("components/app/call-parts.tsx");
    expect(parts).toContain('<div className="grid auto-cols-fr grid-flow-col gap-2">{top.map(render)}</div>');
    expect(parts).toContain('label: address ? "Call" : callLabel(call)');
  });

  it("keeps a two-up row of fields level when only one has a hint", () => {
    expect(source("pages/settings-sections.tsx")).toContain('<label className={cn("grid min-w-0 content-start gap-1.5", className)}>');
  });
});
