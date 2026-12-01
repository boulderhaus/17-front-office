import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (file: string): string => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");

describe("owner app words that must match what the screen shows (walk 11-26 re-walk)", () => {
  it("says two iPhone settings and lists exactly two (ONB-02), as the way to keep ring first after a test", () => {
    const card = source("components/app/forwarding-card.tsx");
    const box = card.slice(card.indexOf("function IphoneSettings"), card.indexOf("function KeepRingFirst"));
    expect(box).toContain("To keep Ring my phone first, open");
    expect(box).toContain("change two settings:");
    expect(box.match(/<li>/g)).toHaveLength(2);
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
    expect(viaCode).toContain("{plan.off}</code> and press Call.");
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
