import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderMarketing } from "../src/admin/marketing.js";
import { renderOwnerSignup } from "../src/admin/render.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig, evaluateServiceArea } from "../src/domain/config.js";
import { ADDON_NAME, planCatalog } from "../src/domain/plans.js";
import { buildBackendInstructions } from "../src/voice/s2s-prompt.js";
import { offerTexts, stillReaches } from "../web/src/lib/alert-reach.js";
import { ANSWERS_NEEDED_HINT, AREA_LINK, AREA_NEEDED_HINT, feeHint, hasSaved, PRICES_LINK, PRICES_NEEDED_HINT, STEP_ROWS, stepState } from "../web/src/lib/call-steps.js";
import { ADDON_NAME as WEB_ADDON_NAME } from "../web/src/lib/format.js";

const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");
const source = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const row = (field: string) => STEP_ROWS.find((item) => item.field === field)!;
const flags = (on: Record<string, boolean>) => (field: string): boolean => on[field] ?? false;

describe("walk 12, D9/P11: the add-on is named for what it is (it has a cap)", () => {
  const plans = planCatalog(demoEnvironment({}));
  const home = renderMarketing(createDemoConfig("demo"), [], { plans });

  it("is Busy season boost on the server and in the app, word for word", () => {
    expect(ADDON_NAME).toBe("Busy season boost");
    expect(WEB_ADDON_NAME).toBe(ADDON_NAME);
  });

  it("never says Unlimited calls where an owner reads it", () => {
    expect(home).not.toMatch(/unlimited calls/i);
    expect(home).toContain('<span class="unl-label">Busy season boost</span>');
    const signup = renderOwnerSignup("", {}, { plans: plans.map((plan) => ({ ...plan, chargeNote: "" })), verified: { email: "owner@synthetic.example", provider: "google" } });
    expect(signup).not.toMatch(/unlimited calls/i);
    expect(signup).toContain('<span class="unlname">Busy season boost</span>');
    for (const file of ["components/app/plan-picker.tsx", "pages/settings-sections.tsx", "pages/start.tsx"]) expect(web(file), file).not.toMatch(/"[^"]*Unlimited calls[^"]*"|`[^`]*Unlimited calls[^`]*`|>\s*Unlimited calls/);
    expect(source("src/http/app.ts")).not.toMatch(/"[^"]*Unlimited calls[^"]*"|`[^`]*Unlimited calls[^`]*`/);
    expect(source("src/admin/owner-app.ts")).not.toContain("Unlimited calls on");
  });

  it("states the cap and what comes past it next to every switch", () => {
    // The add-on's own line on the card step and in Settings: its calls, no extra charges, then the per-call price.
    expect(web("components/app/plan-picker.tsx")).toContain("calls a month with no extra charges. Past that, {perCall(plan.overageCentsPerCall)} each.");
    expect(home).toContain("With Busy season boost, each call past 3× your plan’s calls is&nbsp;75¢.");
  });
});

describe("walk 12, P12: flipping the add-on on a phone shows what changed, right at the switch", () => {
  it("swaps the note under the switch for the new monthly totals", () => {
    const home = renderMarketing(createDemoConfig("demo"), [], { plans: planCatalog(demoEnvironment({})) });
    expect(home).toContain('<span class="unl">New totals: Solo $99.99, Team $224.99, Fleet $474.99 a month.</span>');
    // The two lines share one spot, so the box never changes height (the hidden one keeps its space).
    expect(home).toContain(".price-section:has(#unlimited-toggle:checked) .unl-note>span.unl,.price-section:has(#unlimited-toggle:checked) .extras p>span.unl{visibility:visible}");
  });
});

describe("walk 12, D8 and D25: the homepage matches the app", () => {
  const home = renderMarketing(createDemoConfig("demo"), [], { plans: planCatalog(demoEnvironment({})) });

  it("says each person connects their own calendar (the Team page has it), never that it isn't here yet", () => {
    expect(home).toContain('<span role="cell" class="ours">Each person’s Google Calendar</span>');
    expect(home).toContain("<strong>Five-person shop?</strong> The Team plan fits: one shared number, each person’s own calendar and hours");
    expect(home).not.toContain("isn’t here");
    expect(home).not.toContain("One Google Calendar");
    expect(web("pages/settings-sections.tsx")).toContain("Each teammate connects their own calendar and sets their own hours on the Team page.");
  });

  it("names the list and its button the way the app does: Calls, Needs reply, Call back, Done", () => {
    expect(home).toContain('<div class="inbox-heading"><strong>Calls</strong><span>2 need reply</span></div>');
    expect(home).toContain("Tap Done and move&nbsp;on.");
    expect(home).toContain("<span>Call back</span>");
    expect(home).not.toContain("Mark it handled");
    expect(home).not.toContain("need attention");
    expect(web("pages/today.tsx")).toContain('title="Needs reply"');
  });
});

describe("walk 12, D6: the plan is picked once", () => {
  it("shows the shop screen's pick on the card step as one line with Change, and the cards only after Change", () => {
    const start = web("pages/start.tsx");
    const card = start.slice(start.indexOf("function CardStep"), start.indexOf("function ActivationNote"));
    expect(card).toContain("<PlanChoice plans={plans} picked={picked} onPick={setPicked} unlimited={unlimited} onUnlimited={setUnlimited} />");
    expect(card).not.toContain("<PlanCards");
    expect(card).not.toContain("<UnlimitedAddOn");
    const picker = web("components/app/plan-picker.tsx");
    const choice = picker.slice(picker.indexOf("export function PlanChoice"), picker.indexOf("export function PriceSummary"));
    expect(choice).toContain("Your plan");
    expect(choice).toContain(">Change</button>");
    expect(choice).toContain("<PlanCards plans={plans} picked={picked} onPick={onPick} today={{ unlimited }} />");
  });

  it("says on the homepage that step 1 includes the plan, as the shop screen does", () => {
    const home = renderMarketing(createDemoConfig("demo"), [], { plans: planCatalog(demoEnvironment({})) });
    expect(home).toContain("<li><strong>Step 1 · Your shop</strong><p>Shop name, your mobile and your plan. About a&nbsp;minute.</p></li>");
  });
});

describe("walk 12, D10: a call step that is on with nothing saved says what Otto really does", () => {
  const on = flags({ stepAskAddress: true, stepCheckServiceArea: true, stepQuotePrices: true, stepAnswerQuestions: true, stepOfferTimes: true });
  const empty = { area: false, prices: false, answers: false };
  const full = { area: true, prices: true, answers: true };

  it("area on, no cities: no times and you confirm each address, with the link that adds cities", () => {
    expect(stepState(row("stepCheckServiceArea"), on, empty)).toEqual({ checked: true, disabled: false, hint: AREA_NEEDED_HINT, needs: { label: "Add your cities", to: AREA_LINK, badge: "Needs cities" } });
    expect(AREA_NEEDED_HINT).toBe("No cities saved yet, so Otto offers no times and you confirm each address.");
    expect(stepState(row("stepCheckServiceArea"), on, full)).toEqual({ checked: true, disabled: false, hint: row("stepCheckServiceArea").on });
    // Off because the address is off: unchanged, and it never asks for cities.
    expect(stepState(row("stepCheckServiceArea"), flags({ stepCheckServiceArea: true }), empty).needs).toBeUndefined();
    // Switched off: nothing to add.
    expect(stepState(row("stepCheckServiceArea"), flags({ stepAskAddress: true }), empty)).toEqual({ checked: false, disabled: false, hint: row("stepCheckServiceArea").off });
  });

  it("prices and answers on with none saved: Otto gives none and takes a message, with the link that adds them", () => {
    expect(stepState(row("stepQuotePrices"), on, empty)).toMatchObject({ checked: true, hint: PRICES_NEEDED_HINT, needs: { to: PRICES_LINK, badge: "Needs prices" } });
    expect(stepState(row("stepAnswerQuestions"), on, empty)).toMatchObject({ checked: true, hint: ANSWERS_NEEDED_HINT, needs: { badge: "Needs answers" } });
    expect(stepState(row("stepQuotePrices"), on, full).needs).toBeUndefined();
    // Without the saved lists (older callers), the rows read as before.
    expect(stepState(row("stepQuotePrices"), on)).toEqual({ checked: true, disabled: false, hint: row("stepQuotePrices").on });
  });

  it("reads a saved list as empty only when it has nothing in it", () => {
    expect(hasSaved("")).toBe(false);
    expect(hasSaved(" , \n ")).toBe(false);
    expect(hasSaved(undefined)).toBe(false);
    expect(hasSaved("Springfield IL")).toBe(true);
    expect(hasSaved("Service call: $89")).toBe(true);
  });

  it("matches what the server does with no area: unconfigured, never promise coverage or book, the owner confirms", () => {
    const config = { ...createDemoConfig("demo"), serviceAreaTerms: [] };
    expect(evaluateServiceArea("12 Main St, Springfield IL", config).status).toBe("unconfigured");
    expect(buildBackendInstructions(config)).toContain("No service area is configured: never promise coverage or book; the owner confirms.");
  });

  it("shows the needs line and link on the step, and the same line on Where you work", () => {
    const sections = web("pages/settings-sections.tsx");
    const step = sections.slice(sections.indexOf("function StepSwitch"), sections.indexOf("function FlowStep"));
    expect(step).toContain("const content = { area: hasSaved(saved.serviceAreaTerms), prices: hasSaved(saved.priceSnippets), answers: hasSaved(saved.approvedKnowledge) }");
    expect(step).toContain("{state.needs && <NeedsLink needs={state.needs} />}");
    const business = sections.slice(sections.indexOf("export function BusinessSection"), sections.indexOf("function NamesAndWordsField"));
    expect(business).toContain('<SettingsCard id="where-you-work" title="Where you work"');
    expect(business).toContain("{areaEmpty && <p role=\"status\"");
    expect(business).toContain('if (hash !== "#where-you-work") return');
  });
});

describe("walk 12, D23: the service-fee switch says where the fee comes from", () => {
  it("names Your offerings and prices, and says when there is no fee to read", () => {
    expect(feeHint({ on: false, quotePrices: true, pricesSaved: false })).toEqual({ hint: "Otto reads your fee from Your offerings and prices. No yes, no booking." });
    expect(feeHint({ on: true, quotePrices: true, pricesSaved: true })).toEqual({ hint: "Otto reads your fee from Your offerings and prices. No yes, no booking." });
    expect(feeHint({ on: true, quotePrices: true, pricesSaved: false })).toEqual({ hint: "No fee saved yet, so each booking waits for your OK.", needs: { label: "Add your fee", to: PRICES_LINK } });
    expect(feeHint({ on: true, quotePrices: false, pricesSaved: true }).hint).toBe("“Give your prices” is off, so Otto can’t read your fee. Each booking waits for your OK.");
    expect(web("pages/settings-sections.tsx")).toContain("{fee.needs && <NeedsLink needs={fee.needs} />}");
  });
});

describe("walk 12, P1 and P2: Alerts say which alerts really reach the owner", () => {
  it("says texts still work only when they do, and offers to turn them on", () => {
    expect(stillReaches({ texts: true, email: true, textsAvailable: true })).toBe("Texts and emails still work.");
    expect(stillReaches({ texts: false, email: true, textsAvailable: true })).toBe("You still get an email for each call.");
    expect(stillReaches({ texts: true, email: false, textsAvailable: true })).toBe("Texts still work.");
    expect(stillReaches({ texts: false, email: false, textsAvailable: false })).toBeNull();
    expect(offerTexts({ texts: false, email: true, textsAvailable: true })).toBe(true);
    expect(offerTexts({ texts: false, email: true, textsAvailable: false })).toBe(false);
    expect(offerTexts({ texts: true, email: true, textsAvailable: true })).toBe(false);
    const card = web("components/app/call-alerts.tsx");
    expect(card).not.toContain("then come back here. Texts and emails still work.");
    expect(card).not.toContain("This browser can’t show alerts. Texts and emails still work.");
    expect(card).not.toContain("{problem} Texts and emails still work.");
  });

  it("tells the owner each new call is emailed, and passes the page's own switches to the phone-alerts card", () => {
    const sections = web("pages/settings-sections.tsx");
    const alerts = sections.slice(sections.indexOf("export function AlertsSection"), sections.indexOf("function HourOptions"));
    expect(alerts).toContain("Each new call is emailed to you right away.");
    expect(alerts).toContain("Only urgent calls are emailed to you right away.");
    expect(alerts).toContain('const eachCall = flag("ownerRealtimeSmsEnabled")');
    expect(alerts).toContain("reach={{ texts: texts.live && texts.on && eachCall, email: i.weeklyEmailAvailable && eachCall, textsAvailable: texts.live }}");
    // The server: routine calls are emailed while the each-call switch is on; urgent ones always.
    expect(source("src/application/call-service.ts")).toContain("const routineAllowed = safetyAlert || config.ownerRealtimeSmsEnabled;");
  });
});
