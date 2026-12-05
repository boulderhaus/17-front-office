import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderMarketing } from "../src/admin/marketing.js";
import { renderOwnerSignup } from "../src/admin/render.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { OWNER_CALL_CONSENT_SETTINGS_DETAIL, OWNER_CALL_CONSENT_SETTINGS_VERSION } from "../src/domain/owner-call-consent.js";
import { ADDON_LINE, ADDON_NAME, planCatalog } from "../src/domain/plans.js";
import { ADDON_LINE as WEB_ADDON_LINE, ADDON_NAME as WEB_ADDON_NAME } from "../web/src/lib/format.js";
import { doneLine } from "../web/src/lib/line-status.js";

const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");
const source = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const between = (text: string, from: string, to: string): string => text.slice(text.indexOf(from), text.indexOf(to, text.indexOf(from)));

describe("walk 13: the forwarding card's code pill is centered", () => {
  const dial = between(web("components/app/forwarding-card.tsx"), "function DialCode", "const HANDOFF_REFRESH_MS");

  it("centers the code and its label on the whole pill, never the label under the number part alone", () => {
    expect(dial).toContain('className="grid scroll-mt-24 justify-items-center gap-1 rounded-xl border-2 border-brand-ink bg-brand-yellow');
    expect(dial).toContain('<span aria-hidden className="flex flex-wrap justify-center gap-x-[0.5ch]">');
    // The Otto line's digits are underlined in the code; the label names them, centered under the whole code.
    expect(dial).toContain('<span className="underline decoration-2 underline-offset-[5px]">{parts.number.join(" ")}</span>');
    expect(dial).toContain("select-none\">Underlined: your Otto line</span>");
    // The old column that put the label under the number part (right of center) is gone.
    expect(dial).not.toContain('<span className="inline-grid justify-items-center">');
  });
});

describe("walk 13: the forwarding page is shorter", () => {
  const card = web("components/app/forwarding-card.tsx");

  it("says the line's one point in one short sentence", () => {
    expect(card).toContain("Customers keep calling your number, not this one.");
    expect(card).not.toContain("You never need to save or share this one.");
  });

  it("shows the 'both choices' line only after a choice was picked on this visit, and keeps every step", () => {
    expect(card).toContain("ottoNumber={picked && line.number ? formatPhone(line.number) : null}");
    for (const step of [': "How should calls work?"}>', "<Step icon={Hash}", '<Step icon={PhoneCall} last done={passed} title="Test it">']) expect(card).toContain(step);
    // The iPhone line before a ring-first test and the gray-box line stay (docs/DESIGN.md).
    expect(card).toContain("<p className=\"text-sm text-pretty\">{IPHONE_RING_FIRST_STEP}</p>");
    expect(card).toContain("{afterDialLine(family, platform)}");
  });
});

describe("walk 13: a confirmed change says Done with a green check", () => {
  it("names the choice in plain words", () => {
    expect(doneLine("always")).toBe("Done. Otto now answers every call.");
    expect(doneLine("overflow")).toBe("Done. Your phone rings first, then Otto answers.");
    expect(doneLine("after_hours")).toBe("Done. Your phone rings first, then Otto answers.");
    for (const mode of ["always", "overflow"]) expect(doneLine(mode)).not.toMatch(/—/);
  });

  it("shows on the card only once the server's test proved today's choice (current), from the saved mode", () => {
    const card = web("components/app/forwarding-card.tsx");
    const block = between(card, "{current && (", "<span>{changeButton(\"Change number\")}</span>");
    expect(block).toContain('<div role="status" className="flex items-start gap-3 rounded-lg border border-emerald-200 bg-emerald-50');
    expect(block).toContain("<CheckCircle2 aria-hidden");
    expect(block).toContain("{doneLine(line.mode)}");
    expect(block).toContain("{proofLine(business, dashboard.shop.timezone)}");
    // current is the server's confirmed, unchanged, unsuperseded test: never a tap on a choice.
    expect(card).toContain("const current = confirmed && !business.update && !business.superseded");
    expect(card).not.toMatch(/doneLine\((choice|picking)/);
  });

  it("shows on the Settings row only when forwarding works and no change is waiting on its code", () => {
    const sections = web("pages/settings-sections.tsx");
    expect(sections).toContain("const forwardingDone = Boolean(dashboard?.line.number) && forwardingOn(dashboard?.line) && !update");
    expect(sections).toContain("(update ? `${newCode}, then test it.` : doneLine(dashboard.line.mode))");
    expect(sections).toContain('{forwardingDone\n                ? <span className="flex items-start gap-1.5 text-sm font-medium text-emerald-800"><CheckCircle2');
  });
});

describe("walk 13: the emergency call switch", () => {
  const sections = web("pages/settings-sections.tsx");

  it("never says 'waiting'; when the mobile forwards every call it says what happens and the one fix", () => {
    const sw = between(sections, "function EmergencyCallSwitch", "function RingFirstField");
    expect(sw).not.toMatch(/waiting/i);
    expect(sw).toContain("Your mobile sends every call to Otto, so Otto can’t ring it. You get an alert and an email instead. To get the call, pick Ring my phone first.");
  });

  it("shows one plain line, recorded under a new wording version", () => {
    expect(OWNER_CALL_CONSENT_SETTINGS_DETAIL).toBe("Otto calls your mobile with a short automated alert when a caller has an emergency.");
    expect(OWNER_CALL_CONSENT_SETTINGS_VERSION).toBe("owner-urgent-calls-settings-2026-12-01");
    // The server sends that line as the switch's text and records that version on a Settings grant.
    const app = source("src/http/app.ts");
    expect(app).toContain("disclosure: OWNER_CALL_CONSENT_SETTINGS_DETAIL,");
    expect(app).toContain('source: "settings", ip: requestIp(request), phone: mobile, wording: OWNER_CALL_CONSENT_SETTINGS_VERSION');
  });
});

describe("walk 13: alerts on this phone read as sentences", () => {
  it("says what you get, and that texts and emails work without it", () => {
    const card = web("components/app/call-alerts.tsx");
    expect(card).toContain('"Get a notification on this phone the moment Otto takes a call." : "Get a pop-up on this computer the moment Otto takes a call."} Texts and emails work without it.');
    expect(card).not.toContain("buzzes");
    expect(card).not.toContain("Optional. Texts");
    expect(card).not.toContain("Only for these alerts:");
  });
});

describe("walk 13: the add-on is Busy season boost (it has a cap, so never Unlimited)", () => {
  it("is the same name and line on the server and in the app", () => {
    expect(ADDON_NAME).toBe("Busy season boost");
    expect(WEB_ADDON_NAME).toBe(ADDON_NAME);
    expect(ADDON_LINE).toBe("3× your monthly calls");
    expect(WEB_ADDON_LINE).toBe(ADDON_LINE);
  });

  it("shows the line under the name in the app (shops that already have it), and never on the pricing page or signup", () => {
    expect(web("components/app/plan-picker.tsx")).toContain("{ADDON_NAME}<span className=\"text-[14px] font-medium text-muted-foreground\">{ADDON_LINE}</span>");
    const plans = planCatalog(demoEnvironment({}));
    expect(renderMarketing(createDemoConfig("demo"), [], { plans })).not.toContain("Busy season boost");
    expect(renderOwnerSignup("", {}, { plans: plans.map((plan) => ({ ...plan, chargeNote: "" })), verified: { email: "owner@synthetic.example", provider: "google" } })).not.toContain("Busy season boost");
  });

  it("leaves no 'Triple calls' or 'Unlimited' name where owners read it", () => {
    for (const path of ["web/src/lib/format.ts", "web/src/components/app/plan-picker.tsx", "web/src/pages/settings-sections.tsx", "src/admin/marketing.ts"]) {
      expect(source(path)).not.toContain("Triple calls");
    }
    expect(ADDON_NAME.toLowerCase()).not.toContain("unlimited");
  });
});

describe("walk 13: Plan and billing", () => {
  const sections = web("pages/settings-sections.tsx");

  it("reads plan name, price, calls used against the plan, then when it renews", () => {
    const top = between(sections, '<section className="grid gap-4 rounded-xl border-2 border-brand-ink bg-card p-4 md:p-5">', "</section>");
    const order = ["Your plan</span>", "{plan.label}</strong>", "<Price cents={monthly} size=\"md\" />", "calls used</span>", "{renewLine && <span", "{facts.map("];
    let at = -1;
    for (const piece of order) {
      const next = top.indexOf(piece);
      expect(next, piece).toBeGreaterThan(at);
      at = next;
    }
  });

  it("takes the renewal date from Stripe's dates, never the usage window's", () => {
    expect(sections).toContain("const renewLine = summary?.endsAt ? `Ends ${shortDay(summary.endsAt, tz)}` : summary?.next ? `Renews ${shortDay(summary.next.at, tz)}` : periodEnd ? `Period ends ${periodEnd}` : null");
  });

  it("lists the plans as compact rows", () => {
    expect(sections).toContain("<PlanCards compact plans={plan.plans}");
    const picker = web("components/app/plan-picker.tsx");
    expect(picker).toContain('className={cn("flex min-h-14 items-center gap-3 rounded-xl border-2 bg-card px-3.5 py-2.5 text-left');
    expect(picker).toContain('role="radio" aria-checked={on}');
  });
});

describe("walk 13: a waiting invite on an iPhone", () => {
  it("puts the email alone on one line, the status and expiry on the next, and full-size buttons under them", () => {
    const team = web("pages/team.tsx");
    const row = between(team, "<li key={invite.email}", "</li>");
    expect(row).toContain('<span className="ph-no-capture truncate text-[15px] font-medium" title={invite.email}>{invite.email}</span>');
    expect(row).toContain('{invite.emailedAt ? "Emailed" : "Link only"} · Expires {new Intl.DateTimeFormat');
    expect(row).not.toContain("justify-between");
    expect(row.match(/size="tap" className="w-full/g)).toHaveLength(2);
    // The "Invite sent" note never wraps the email under its title either.
    expect(team).toContain('<span className="text-[15px] font-semibold">Invite sent</span><span className="ph-no-capture truncate text-[15px]" title={sentTo.email}>{sentTo.email}</span>');
    expect(team).not.toContain("Invite sent to {sentTo.email}");
  });
});

describe("walk 13 (orchestrator): setup help and the easiest choice", () => {
  const card = web("components/app/forwarding-card.tsx");

  it("says Call me now until a call was really placed (a looped record that never dialed doesn't count)", () => {
    expect(card).toContain('const helpPlaced = Boolean(line.helpCall) && !(line.helpCall!.outcome === "looped" && line.helpCall!.endedAt === line.helpCall!.startedAt)');
    expect(card).toContain('const callMeLabel = helpPlaced ? "Call me again" : "Call me now"');
    // Both help buttons use it; no button hard-codes "Call me again".
    expect(card.match(/\{busy === "help" \? "Calling…" : callMeLabel\}/g)).toHaveLength(2);
    expect(card).not.toContain('"Calling…" : "Call me again"');
    expect(card).not.toContain('line.helpCall ? "Call me again" : "Call me now"');
  });

  it("says in plain words, right under the button, when our call came back to Otto unanswered", () => {
    expect(card).toContain('const missedBack = helpCallState === "ended" && helpPlaced && line.helpCall?.outcome === "missed"');
    const stuck = between(card, ": callMeLabel}\n                </Button>", "</div>");
    expect(stuck).toContain("{missedBack && <p className=\"text-sm text-pretty\" role=\"status\">{missedBackLine(maskPhone(line.helpCall!.to), callMeLabel)}</p>}");
    expect(card).toContain("We called ${masked}, but it didn’t reach you. Your phone likely sent our call to Otto before you picked up: ${fix}, then tap ${label}. Or pick Otto answers every call above: it needs no ${isAndroid ? \"phone\" : \"iPhone\"} settings.");
    expect(card).toContain('"turn off Live Voicemail (Settings, Apps, Phone, Live Voicemail)"');
    // A looped call (every call on) says what happened under its button too, "We called" only when one was placed.
    const looped = between(card, "{looped && (", "{bookLink\n");
    expect(looped.indexOf("role=\"status\"><PhoneCall")).toBeGreaterThan(looped.indexOf("</Button>"));
    expect(looped).toContain("{helpPlaced ? `We called ${maskPhone(line.helpCall!.to)}, but your phone sent our call to Otto. ` : \"\"}");
  });

  it("recommends Otto answers every call, the choice with no iPhone settings", () => {
    const choice = between(card, "function ModeChoice", "function TestTimer");
    // 2026-12-03: on an iPhone every call may now use the Settings switch, so the note no longer says "No iPhone settings".
    expect(choice).toContain('note: family === "office" || !isAndroid ? "Easiest." : "Easiest. No phone settings."');
    expect(choice).toContain(">Recommended</span>");
    expect(choice.indexOf('id: "always"')).toBeLessThan(choice.indexOf('id: "ring"'));
  });

  it("starts Ring my phone first on an iPhone with the Live Voicemail switch, before the code", async () => {
    const { IPHONE_RING_FIRST_STEP } = await import("../web/src/lib/dial.js");
    expect(IPHONE_RING_FIRST_STEP.replace(/ /g, " ")).toBe("Ring my phone first needs one iPhone switch: Settings › Apps › Phone › Live Voicemail, Off. If Screen Unknown Callers is on, set it to Never.");
    expect(IPHONE_RING_FIRST_STEP).not.toMatch(/—/);
  });
});

describe("settings list: Help and privacy", () => {
  it("Settings lists Help and privacy linking /support and /privacy", () => {
    const index = between(web("pages/settings.tsx"), "function SettingsIndex", "function UnsavedBar");
    expect(index).toContain('href="/support"');
    expect(index).toContain('href="/privacy"');
    expect(index).toContain("Help and privacy");
    // Same row styling as the settings rows above it.
    // The side menu (computer and phone drawer) has them too, above Sign out.
    const menu = web("components/app/shell.tsx");
    expect(menu.indexOf('href="/support"')).toBeGreaterThan(-1);
    expect(menu.indexOf('href="/privacy"')).toBeGreaterThan(menu.indexOf('href="/support"'));
    expect(menu.indexOf('href="/privacy"')).toBeLessThan(menu.indexOf('href="/logout"'));
    expect(index.match(/flex min-h-15 items-center gap-3 px-4 py-2\.5 hover:bg-muted\/50/g)?.length).toBeGreaterThanOrEqual(3);
  });
});
