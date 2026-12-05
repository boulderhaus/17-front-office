import { ICON_LINKS } from "./icons.js";
import { renderOwnerApp } from "./owner-app.js";
import { USAGE_EXCLUSION_NOTE, usageClass } from "../domain/usage.js";
import type { BookingRecord, BusinessConfig, CallbackTask, CallRecord, CreatorGrant, OutboxNotification, OwnerAccount, PilotSignup, SubscriptionRecord, ToolEvent, UsageSummary } from "../domain/models.js";
import { creatorUntil, type CreatorGrantState } from "../domain/creator-access.js";
import type { ActivationReport } from "../application/readiness.js";
import { SIMULATION_SCENARIOS, type SimulationResult } from "../application/simulator.js";
import { buildTelnyxAssistantUpdate } from "../voice/system-prompt.js";
import { renderMarketing, SITE_CHROME_STYLES, SITE_FOOTER, siteHeader } from "./marketing.js";
import { COMPANY, companyStatementHtml } from "./footer.js";
import { seoHead } from "./seo.js";
import { OWNER_CALL_CONSENT_SIGNUP_LABEL } from "../domain/owner-call-consent.js";

/** Call Otto support on the Terms and Privacy pages: the company's own email and phone, never a placeholder. */
function supportContactHtml(): string {
  return `Call Otto support at <a href="mailto:${COMPANY.email}">${COMPANY.email}</a> or <a href="tel:${COMPANY.phoneE164}">${COMPANY.phoneDisplay}</a>`;
}
import { ADDON_NAME, FAIR_USE_MULTIPLIER, LEAD_GUARANTEE, money, offerWords, perCall, priceQuote, type Plan, type PriceQuote } from "../domain/plans.js";

type OwnerDashboardView = "today" | "pipeline" | "calendar";

export const renderLanding = renderMarketing;

/** A plan offered on the signup form, with the exact line shown under the button when it's picked. */
export interface SignupPlan { id: string; label: string; priceCents: number; firstMonthCents: number; includedCalls: number; blurb: string; who: string; chargeNote: string; quote?: PriceQuote }

/**
 * Who sign-up's second screen (the shop) is for: an email Google, Microsoft or an email link confirmed, or an email
 * and password typed on the first screen. Its account and workspace are made only when the shop screen is sent.
 */
export interface VerifiedSignupEmail { email: string; provider: "google" | "microsoft" | "apple" | "email" | "password" }

/** Sign-up fields that can carry their own error, in page order. Email and password are on the first screen, the rest on the second. */
export const SIGNUP_FIELDS = ["businessName", "phone", "email", "password"] as const;
export type SignupField = (typeof SIGNUP_FIELDS)[number];
/** Per-field problems, each naming the fix ("Use at least 8 characters."). */
export type SignupFieldErrors = Partial<Record<SignupField, string>>;
const SIGNUP_FIELD_IDS: Record<SignupField, string> = { businessName: "signup-shop", phone: "signup-phone", email: "signup-email", password: "signup-password" };
/** The email error whose fix is signing in: both the field error and the summary link to /login. */
export const SIGNUP_EMAIL_TAKEN = "That email already has an account.";
/** Shortest password anyone may set (sign-up, reset, joining a team). */
export const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_HINT = `At least ${PASSWORD_MIN_LENGTH} characters.`;
/** An envelope, drawn like the provider logos beside it. */
/**
 * Screen 1 of signup: the one reason to keep going (Brock, walk 11-30: "the money shot benefit... in that one little
 * section"). The owner's core fear, said once, then what Otto does about it. Copy only: no claim the product can't keep.
 */
const SIGNUP_PROMISE = `<aside class="whyotto"><p class="whyhead">Every missed call is a job someone else gets.</p><ul><li><svg class="tick" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg><span>Otto answers when you can’t and sends you the job details in seconds.</span></li><li><svg class="tick" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg><span>Win more work without hiring anyone to answer the phone.</span></li><li><svg class="tick" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg><span>One booked job a month can cover Otto.</span></li></ul></aside>`;

const MAIL_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>`;

/**
 * Sign-up, in two screens. First the account: "Continue with Google" (and Microsoft when set up), or "Continue with
 * email", which opens the email box, then the password box, with an email link as the small second choice. Then,
 * once they're in, the shop: its name and the owner's mobile, with the text-message opt-in. No trade question: the
 * shop name sets it.
 */
/** Signup is the one form page search engines should list. */
const SIGNUP_HEAD = seoHead({ path: "/signup", title: "Get started · Call Otto", description: "Set up Call Otto for your shop in 3 steps: your shop, your card, then forward your calls and test them." });

export function renderOwnerSignup(error = "", values: Record<string, string> = {}, options: { supportEmail?: string | null; chargeNote?: string | null; plans?: SignupPlan[]; providers?: SignInProviders; verified?: VerifiedSignupEmail | null; fieldErrors?: SignupFieldErrors; emailLink?: boolean } = {}): string {
  const value = (name: string): string => escapeHtml(values[name] ?? "");
  const plans = options.plans ?? [];
  const picked = plans.find((plan) => plan.id === values.plan)?.id ?? plans[0]?.id;
  const dollars = (cents: number): string => cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;
  // Which charge line shows follows the checked plan, in CSS only (strict CSP, no inline script).
  const pickedBy = (plan: SignupPlan): string => plans.length > 1 ? `:has(#plan-${plan.id}:checked)` : "";
  // The summary's line and the button's price (walk 11-30: "$24.99 today" next to Continue to card) follow the same picks.
  const showKey = (scope: string, key: string): string => `${scope} .quote[data-plan="${key}"]{display:grid}${scope} .btnprice[data-plan="${key}"]{display:inline}`;
  const planCss = plans.map((plan) => showKey(`.publicform${pickedBy(plan)}`, plan.id)).join("");
  const style = `<style>
.onboard-steps{display:grid;gap:8px;margin:0 0 20px;font:800 13px/1.2 ui-sans-serif,system-ui,-apple-system,sans-serif}
.onboard-steps ol{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;list-style:none;margin:0;padding:0}
.onboard-steps li{height:6px;background:rgba(7,89,168,.18);font-size:0}.onboard-steps li.on{background:var(--blue)}
.optin{margin:2px 0 22px}
.publicform .optin label.check{margin:0;font:700 15px/1.35 ui-sans-serif,system-ui,-apple-system,sans-serif;align-items:flex-start}
.publicform .optin input{width:22px;height:22px;min-height:0;flex:none;margin:0}
.optin small{display:block;margin:6px 0 0 32px;font:500 13px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif}
.optin a{color:var(--blue)}
.publicform .plans{margin:0 0 20px;padding:0;border:0}
.plans legend{margin:0 0 8px;padding:0;font:800 15px/1.3 ui-sans-serif,system-ui,-apple-system,sans-serif}
.plancards{display:grid;gap:10px}
.publicform label.plan{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;column-gap:12px;row-gap:2px;margin:0;padding:12px 14px;min-height:44px;background:var(--white);border:2px solid rgba(7,89,168,.45);cursor:pointer;font:500 15px/1.35 ui-sans-serif,system-ui,-apple-system,sans-serif}
.publicform label.plan input{grid-row:1;grid-column:1;width:22px;height:22px;min-height:0;margin:0;accent-color:#0b2545}
.plan strong{grid-row:1;grid-column:2;font:700 17px/1.2 ui-sans-serif,system-ui,-apple-system,sans-serif}
.publicform .plans{min-width:0}
.plan .price{grid-row:1/3;grid-column:3;align-self:start;text-align:right}
.plan .price>span{display:grid;justify-items:end;gap:2px}
.plan .price .now{display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:baseline;gap:0 6px}.plan .price b,.plan .price s,.plan .price small{white-space:nowrap}.plan .price b{font:700 19px/1.1 ui-sans-serif,system-ui,-apple-system,sans-serif;letter-spacing:-.01em}.plan .price s{font:500 14px/1.1 ui-sans-serif,system-ui,-apple-system,sans-serif;color:#5d6676}.plan .price small{font:500 13px/1.25 ui-sans-serif,system-ui,-apple-system,sans-serif;color:#5d6676}
.plan .calls{grid-column:2;text-wrap:balance}.plan .who{grid-column:2/4;text-wrap:balance}.plan .who{color:#5d6676}
.publicform .btnprice{display:none}
.plan .intro{color:var(--red-strong);font-weight:800;font-size:13px}
.whyotto{width:100%;max-width:520px;margin:4px auto 18px;padding:18px 20px;border-radius:14px;background:#fff;border:1px solid rgba(7,63,119,.12);box-shadow:0 1px 2px rgba(7,63,119,.06),0 6px 18px rgba(7,63,119,.06)}.whyotto .whyhead{margin:0 0 12px;font:800 17px/1.3 ui-sans-serif,system-ui,-apple-system,sans-serif;letter-spacing:-.01em;text-wrap:balance}.whyotto ul{list-style:none;margin:0;padding:0;display:grid;gap:10px}.whyotto li{display:grid;grid-template-columns:22px 1fr;column-gap:10px;align-items:start;font:500 15px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif;text-wrap:pretty}.whyotto svg.tick{width:22px;height:22px;padding:4px;border-radius:50%;background:#e7f34b;color:#073f77;margin-top:0}
.countnote{margin:10px 0 0;color:#5d6676;text-align:center;text-wrap:balance;font:500 14px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif}.guarantee{margin:0 0 16px;text-align:center;text-wrap:balance;font:600 14px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif}.guarantee b{font-weight:800}
.quote{display:none;gap:2px;margin:0 0 14px}
.quote .qlabel{font:600 14px/1.3 ui-sans-serif,system-ui,-apple-system,sans-serif;color:#5d6676}
.quote .qbig{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px}.quote .qbig b{font:700 34px/1.1 ui-sans-serif,system-ui,-apple-system,sans-serif;letter-spacing:-.02em}.quote .qbig s{font:500 19px/1.1 ui-sans-serif,system-ui,-apple-system,sans-serif;color:#5d6676}
.quote .qline{font:500 16px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif}
.agree{margin:8px 0 0;text-align:center;text-wrap:balance;font:600 14px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif}
.verified{font-weight:700}
.signedin{margin:0 0 10px;font:600 15px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif;overflow-wrap:anywhere}.signedin b{font-weight:700}.signedin a{display:inline-flex;align-items:center;min-height:44px;color:#0b2545}
.optin label.check span{text-wrap:balance}
.pickedplan{margin:0 0 16px;padding:12px 16px;border-radius:12px;background:#fff;border:2px solid #0b2545;font:600 15px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif;text-wrap:pretty}.pickedplan b{font-weight:800}.pickedplan a{display:inline-flex;align-items:center;min-height:44px;color:#0b2545;font-weight:700;text-underline-offset:3px}
${planCss}
</style>`;
  const verified = options.verified ?? null;
  // Each field's own problem sits under it; focus starts on the first one on this screen.
  const fieldErrors = options.fieldErrors ?? {};
  const screenFields: readonly SignupField[] = verified ? ["businessName", "phone"] : ["email", "password"];
  const firstBad = screenFields.find((name) => fieldErrors[name]);
  const emailTaken = fieldErrors.email === SIGNUP_EMAIL_TAKEN;
  const takenHtml = `${escapeHtml(SIGNUP_EMAIL_TAKEN)} <a href="/login">Sign in instead</a>`;
  const fieldProps = (name: SignupField): { id: string; name: SignupField; error: string | null; errorHtml?: string; autofocus: boolean } => ({ id: SIGNUP_FIELD_IDS[name], name, error: fieldErrors[name] ?? null, ...(name === "email" && emailTaken ? { errorHtml: takenHtml } : {}), autofocus: firstBad === name });
  // Each error shows once, next to its field (walk 11-30: the same sentence sat in a red box, under the field and in
  // the hint). The box at the top stays for what has no field of its own, and when more than one field needs fixing.
  const summaryItems = [
    ...SIGNUP_FIELDS.filter((name) => fieldErrors[name] && (screenFields.includes(name) || (name === "email" && emailTaken))).map((name) => name === "email" && emailTaken ? { message: `${SIGNUP_EMAIL_TAKEN} Sign in instead.`, href: "/login" } : { message: fieldErrors[name]!, field: SIGNUP_FIELD_IDS[name] }),
    ...(error ? [{ message: error }] : []),
  ];
  const summary = summaryItems.length > 1 || summaryItems.some((item) => !("field" in item)) ? errorSummary("signup-error", summaryItems, !firstBad) : "";
  const agree = `<p class="agree">By continuing you agree to the <a href="/terms">Terms</a> and <a href="/privacy">Privacy notice</a>.</p>`;
  const linkPicks = new URLSearchParams();
  if (values.plan) linkPicks.set("plan", values.plan);
  const picksField = linkPicks.toString() ? `<input type="hidden" name="picks" value="${escapeHtml(linkPicks.toString())}">` : "";

  if (!verified) {
    // Screen 1, the account. Two equal choices; email opens its box in place (no script), then the password box once
    // the email looks complete. The email link is the small second choice under the button.
    const providers = providerButtons({ ...options.providers, picks: { plan: values.plan } });
    const typed = Boolean(values.email) || Boolean(fieldErrors.email) || Boolean(fieldErrors.password);
    // Email sent with no password yet (no script to open the box): the password box opens with the cursor in it.
    const askPassword = Boolean(values.email) && !firstBad && !error;
    const planFields = `${values.plan ? `<input type="hidden" name="plan" value="${value("plan")}">` : ""}`;
    const emailForm = `<form method="post" action="/signup" novalidate${typed ? ` class="pwopen"` : ""}><input type="hidden" name="step" value="account">${planFields}${picksField}${field({ ...fieldProps("email"), label: "Email", attrs: `${EMAIL_ATTRS} autocomplete="email" value="${value("email")}" required${providers && !typed ? " autofocus" : ""}` })}<div class="pwstep">${field({ ...fieldProps("password"), label: "Password", attrs: `type="password" autocomplete="new-password" minlength="${PASSWORD_MIN_LENGTH}" maxlength="200" required${askPassword ? " autofocus" : ""}`, hint: PASSWORD_HINT, password: true })}</div><button>Continue</button>${options.emailLink ? `<div class="pwstep"><button class="linkbtn" formaction="/login/email" formnovalidate>Email me a sign-in link instead</button></div>` : ""}</form>`;
    const email = providers
      ? `<details class="emailpath"${typed ? " open" : ""}><summary class="emailbtn">${MAIL_ICON}<span>Continue with email</span></summary>${emailForm}</details>`
      : `<div class="emailpath">${emailForm}</div>`;
    // Walk 12-02: a plan picked on the pricing page (?plan=team) says so here, with its price, and a way back to pick
    // another. The shop screen shows all the plans with this one checked.
    const chosen = values.plan ? plans.find((plan) => plan.id === values.plan) : undefined;
    // The price comes only from the quote checkout charges (priceQuote with the trial and the intro offer, set by the
    // server). A free trial says so ("7 days free, then $49/mo"), never "$0 first month" (review on #187); no quote:
    // the plan's name alone, never a guessed price.
    const chosenQuote = chosen?.quote ?? null;
    const chosenPrice = !chosenQuote ? ""
      : chosenQuote.trialDays ? `, ${chosenQuote.trialDays} ${chosenQuote.trialDays === 1 ? "day" : "days"} free, then ${dollars(chosenQuote.monthlyCents)}/mo`
      : chosenQuote.todayCents > 0 && chosenQuote.todayCents < chosenQuote.monthlyCents ? `, ${dollars(chosenQuote.todayCents)} first month, then ${dollars(chosenQuote.monthlyCents)}/mo`
      : chosenQuote.todayCents === chosenQuote.monthlyCents ? `, ${dollars(chosenQuote.monthlyCents)}/mo` : "";
    const chosenLine = chosen ? `<p class="pickedplan">Your plan: <b>${escapeHtml(chosen.label)}</b>${chosenPrice}. <a href="/#pricing">Change plan</a></p>` : "";
    return publicLayout("Get started", `${style}${authHeader("login")}<main class="publicmain formpage authpage"><section class="formintro"><h1>Get your calls covered.</h1><p>${providers ? `Start with ${options.providers?.apple ? "Apple, Google" : "Google"} or your email.` : "Start with your email."}</p></section>${chosenLine}${summary}${SIGNUP_PROMISE}<div class="publicform signupstart">${providers}${providers ? `<p class="ordivider">or</p>` : ""}${email}</div>${agree}<p class="authnote">Already have an account? <a class="textlink" href="/login">Sign in</a></p></main>`, SIGNUP_HEAD);
  }

  // Screen 2, the shop: they're in. Shop name and mobile, the text opt-in, the plan, then the card.
  // Three steps to go live (walk 11-30): forwarding and its test call are one step, as on the setup screens.
  const steps = `<div class="onboard-steps"><span>Step 1 of 3 · Your shop</span><ol aria-hidden="true"><li class="on">Your shop</li><li>Your card</li><li>Forward and test</li></ol></div>`;
  const buttonWords = options.chargeNote ? "Continue to card" : "Continue";
  const verifiedBy = { google: " Verified with Google.", microsoft: " Verified with Microsoft.", apple: " Verified with Apple.", email: " Verified by your email link.", password: "" }[verified.provider];
  const signedIn = `<p class="signedin">Signing up as <b>${escapeHtml(verified.email)}</b>.${verifiedBy} <a href="/signup?fresh=1">Use a different email</a></p>`;
  const optIn = `<div class="optin"><label class="check"><input name="ownerSmsConsent" type="checkbox" value="yes" ${values.ownerSmsConsent === "yes" ? "checked" : ""}><span>Send me Call Otto account notifications by text (new calls, appointments)—optional</span></label><small>By checking this, you agree to receive SMS account notifications from Call Otto by Dutchworks LLC. Msg frequency varies. Msg &amp; data rates may apply. Reply STOP to opt out, HELP for help. We won’t share mobile info with third parties for marketing. Not required to sign up. <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a></small></div><div class="optin"><label class="check"><input name="ownerCallConsent" type="checkbox" value="yes" ${values.ownerCallConsent === "yes" ? "checked" : ""}><span>${escapeHtml(OWNER_CALL_CONSENT_SIGNUP_LABEL)}</span></label></div>`;
  // Walk 11-26 (SIGNUP-04..07): Solo, Team and Fleet side by side as cards, Solo picked; one price summary above the
  // button follows the pick (CSS only: strict CSP, no inline script).
  const radio = (plan: SignupPlan): string => `<input type="radio" name="plan" id="plan-${escapeHtml(plan.id)}" value="${escapeHtml(plan.id)}" ${plan.id === picked ? "checked" : ""}>`;
  const several = plans.length > 1;
  // Every price on this screen is priceQuote's: what Stripe charges today, the regular price struck, then the monthly.
  const now = new Date();
  const quoteOf = (plan: SignupPlan): PriceQuote => plan.quote ?? priceQuote({ plan: { priceCents: plan.priceCents, firstMonthCents: plan.firstMonthCents, unlimited: null }, unlimited: false, now });
  // Walk 11-30: the card shows the price they pay today, the same number as the summary and the button.
  const cardPrice = (quote: PriceQuote): string => `<span><span class="now"><b>${dollars(quote.todayCents)}</b>${quote.strikeCents ? `<s><span class="vh">Regular price </span>${dollars(quote.strikeCents)}</s>` : ""}</span><small>${quote.todayCents < quote.monthlyCents ? `then ${dollars(quote.monthlyCents)}/mo` : "a month"}</small></span>`;
  const planPicker = several
    ? `<fieldset class="plans"><legend>Your plan</legend><div class="plancards">${plans.map((plan) => `<label class="plan" for="plan-${escapeHtml(plan.id)}">${radio(plan)}<strong>${escapeHtml(plan.label)}</strong><span class="price">${cardPrice(quoteOf(plan))}</span><span class="calls">${plan.includedCalls} answered calls a month</span><span class="who">${escapeHtml(plan.who)}</span></label>`).join("")}</div><p class="countnote">${USAGE_EXCLUSION_NOTE}</p></fieldset>`
    : plans[0] ? `<input type="hidden" name="plan" value="${escapeHtml(plans[0].id)}">` : "";
  // One summary, the same numbers as the card step and Stripe (priceQuote): today's price big, the full price struck.
  const renewal = (iso: string): string => {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone: values.timezone || "America/New_York", month: "short", day: "numeric" }).format(new Date(iso)).replace(" ", "\u00a0");
    } catch {
      return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" }).format(new Date(iso)).replace(" ", "\u00a0");
    }
  };
  const quoteHtml = (key: string, quote: PriceQuote): string => {
    const label = quote.todayCents === 0 ? "Today" : quote.strikeCents ? `Today · First month ${offerWords(quote.strikeCents, quote.todayCents)}` : "Today";
    return `<div class="quote" data-plan="${escapeHtml(key)}"><span class="qlabel">${escapeHtml(label)}</span><span class="qbig"><b>${dollars(quote.todayCents)}</b>${quote.strikeCents ? `<s>${dollars(quote.strikeCents)}</s>` : ""}</span><span class="qline">then ${dollars(quote.monthlyCents)} a month from ${renewal(quote.renewsAt)}</span></div>`;
  };
  const quotes = plans.length
    ? `<div class="quotes" aria-live="polite">${plans.map((plan) => quoteHtml(plan.id, quoteOf(plan))).join("")}</div>`
    : "";
  // The button says today's charge too ("Continue to card · $24.99 today"), one span per plan and switch, shown by CSS.
  const btnPrice = (key: string, quote: PriceQuote): string => quote.todayCents > 0 ? `<span class="btnprice" data-plan="${escapeHtml(key)}"> · ${dollars(quote.todayCents)} today</span>` : "";
  const buttonPrices = options.chargeNote ? plans.map((plan) => btnPrice(plan.id, quoteOf(plan))).join("") : "";
  const shopFields = `${field({ ...fieldProps("businessName"), label: "Shop name", attrs: `autocomplete="organization" maxlength="120" enterkeyhint="next" data-enter-next="${SIGNUP_FIELD_IDS.phone}" value="${value("businessName")}" required` })}${field({ ...fieldProps("phone"), label: "Your mobile number", attrs: `type="tel" autocomplete="tel" inputmode="tel" maxlength="30" data-phone-mask placeholder="e.g. (941) 555-0123" value="${value("phone")}" required`, hint: "Where we reach you about your line." })}`;
  return publicLayout("Get started", `${style}${authHeader("login")}<main class="publicmain formpage authpage"><section class="formintro">${steps}<h1>Set up your shop</h1>${plans.length ? `<p>Name your shop, then add your card.</p>` : ""}</section>${summary}<form class="publicform" method="post" action="/signup" novalidate>${signedIn}<input type="hidden" name="timezone" value="${value("timezone")}">${shopFields}${optIn}<label class="trap" aria-hidden="true">Fax number<input name="faxNumber" tabindex="-1" autocomplete="off"></label>${planPicker}${plans.length ? `<p class="guarantee"><b>Lead guarantee:</b> no real customer lead in your first 30 days, and we refund your first month.</p>` : ""}${quotes}<button>${buttonWords}${buttonPrices}</button>${agree}</form></main>`, SIGNUP_HEAD);
}

/** The page behind "Call back" in an owner text: who called, about what, and one big Call button. */
export function renderCallbackLink(input: { shop: string; callerName: string | null; problem: string; address: string | null; phone: string | null; urgent: boolean; callId: string; portal?: "/app" | "/admin" } | null): string {
  const style = `<style>.cb{max-width:520px;padding-top:28px}.cb h1{font-size:clamp(30px,9vw,46px);line-height:1.05;letter-spacing:-.03em;margin:6px 0 10px}.cb .shop{font:800 13px/1.3 ui-sans-serif,system-ui,-apple-system,sans-serif;text-transform:uppercase;letter-spacing:.08em}.cb .urgent{display:inline-block;background:var(--red-strong);color:#fff;padding:4px 10px;font:800 13px/1.3 ui-sans-serif,system-ui,-apple-system,sans-serif;margin-bottom:6px}.cb p{font-size:18px;margin:0 0 8px}.cb .call{display:flex;align-items:center;justify-content:center;gap:10px;min-height:64px;margin:22px 0 14px;background:var(--blue);color:#fff;text-decoration:none;font:800 22px/1 ui-sans-serif,system-ui,-apple-system,sans-serif;box-shadow:6px 6px 0 var(--ink,#073a6d)}.cb .more{font:700 15px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif}.cb .transcript{display:flex;align-items:center;justify-content:center;min-height:52px;border:2px solid var(--ink,#073a6d);color:var(--ink,#073a6d);text-decoration:none;font:800 17px/1.2 ui-sans-serif,system-ui,-apple-system,sans-serif;text-align:center;padding:0 12px}</style>`;
  if (!input) {
    return publicLayout("Link expired", `${style}<main class="publicmain cb"><h1>This link has expired.</h1><p>Call-back links work for 7 days. Open Call Otto to see the call.</p><p class="more"><a href="/app">Open Call Otto</a></p></main>`);
  }
  const us = input.phone ? /^\+1(\d{3})(\d{3})(\d{4})$/.exec(input.phone) : null;
  const display = us ? `(${us[1]}) ${us[2]}-${us[3]}` : input.phone;
  const name = input.callerName?.trim() || "the caller";
  return publicLayout("Call back", `${style}<main class="publicmain cb"><p class="shop">${escapeHtml(input.shop)}</p>${input.urgent ? `<span class="urgent">Urgent</span>` : ""}<h1>Call back ${escapeHtml(name)}</h1>${input.problem.trim() ? `<p>${escapeHtml(input.problem)}</p>` : ""}${input.address ? `<p>${escapeHtml(input.address)}</p>` : ""}${input.phone ? `<a class="call" href="tel:${escapeHtml(input.phone)}">Call ${escapeHtml(display ?? input.phone)}</a>` : `<p><strong>No callback number was captured.</strong></p>`}<a class="transcript" href="${input.portal ?? "/app"}/calls/${encodeURIComponent(input.callId)}">See the full transcript in Call Otto</a></main>`);
}

/** Which sign-in options this server offers. A provider without an app registration is hidden. */
/** `apple`: the iPhone app only (build 4 on), where the app itself runs Sign in with Apple (http/app-sign-in.ts). */
export interface SignInProviders { google?: boolean; microsoft?: boolean; apple?: boolean }

export interface LoginPageOptions extends SignInProviders {
  /** "Email me a sign-in link" (needs outgoing email). */
  emailLink?: boolean;
  /** Where to land after signing in: a path inside /app, already checked. */
  next?: string | null;
  /**
   * What the error is about: "link" and "password" mark a field on that form; "passwordEmail" is a malformed email
   * on the password form; "linkToken" is an emailed link that expired or broke, so nothing typed is wrong and focus
   * just goes to the email box to send a new one.
   */
  errorField?: "link" | "linkToken" | "password" | "passwordEmail";
  /** Show the password form open. */
  passwordOpen?: boolean;
  email?: string;
  /** One plain line above the form ("Your account was deleted."). */
  notice?: string;
}

/** Google's multicolor "G" (Sign in with Google branding). */
const GOOGLE_G = `<svg viewBox="0 0 48 48" aria-hidden="true" focusable="false"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/><path fill="none" d="M0 0h48v48H0z"/></svg>`;
/** Microsoft's four-square logo. */
const MICROSOFT_LOGO = `<svg viewBox="0 0 21 21" aria-hidden="true" focusable="false"><path fill="#f25022" d="M1 1h9v9H1z"/><path fill="#7fba00" d="M11 1h9v9h-9z"/><path fill="#00a4ef" d="M1 11h9v9H1z"/><path fill="#ffb900" d="M11 11h9v9h-9z"/></svg>`;

/** Apple's logo for "Continue with Apple" (Apple's sign-in button guidelines: white logo on black). */
const APPLE_LOGO = `<svg viewBox="0 0 17 20" aria-hidden="true" focusable="false"><path fill="#fff" d="M14.04 10.63c-.02-2.3 1.88-3.4 1.96-3.46-1.07-1.56-2.73-1.77-3.32-1.8-1.41-.14-2.76.83-3.48.83-.72 0-1.82-.81-3-.79-1.54.02-2.96.9-3.75 2.27-1.6 2.78-.41 6.89 1.15 9.14.76 1.1 1.67 2.34 2.86 2.3 1.15-.05 1.58-.74 2.97-.74 1.39 0 1.78.74 2.99.72 1.24-.02 2.02-1.12 2.77-2.23.87-1.28 1.23-2.52 1.25-2.58-.03-.01-2.39-.92-2.4-3.66zM11.76 3.88c.63-.77 1.06-1.83.94-2.89-.91.04-2.02.61-2.67 1.37-.58.67-1.1 1.76-.96 2.8 1.02.08 2.06-.52 2.69-1.28z"/></svg>`;

/**
 * "Continue with Google" / "Continue with Microsoft", in that order; empty when neither is set up. In the iPhone app
 * (build 4 on) "Continue with Apple" comes first, the same size (App Review 4.8); the app catches both links itself. On sign-up they
 * carry the pricing page's picks (plan, trade), which the sign-in checks and hands back to sign-up.
 */
export function providerButtons(options: SignInProviders & { next?: string | null; picks?: { plan?: string | undefined; trade?: string | undefined } }): string {
  const picks = new URLSearchParams();
  if (options.picks?.plan) picks.set("plan", options.picks.plan);
  if (options.picks?.trade) picks.set("trade", options.picks.trade);
  const query = options.next ? `?next=${encodeURIComponent(options.next)}` : picks.toString() ? escapeHtml(`?${picks.toString()}`) : "";
  const buttons = `${options.apple ? `<a class="apple" href="/auth/apple${query}">${APPLE_LOGO}<span>Continue with Apple</span></a>` : ""}${options.google ? `<a class="google" href="/auth/google${query}">${GOOGLE_G}<span>Continue with Google</span></a>` : ""}${options.microsoft ? `<a class="microsoft" href="/auth/microsoft${query}">${MICROSOFT_LOGO}<span>Continue with Microsoft</span></a>` : ""}`;
  return buttons ? `<div class="idp">${buttons}</div>` : "";
}

const SIGN_IN_STYLE = `<style>
.signinform form{margin:0}
.signinform .hint{margin:12px 0 0;text-align:center;text-wrap:balance}
.pwd{margin-top:22px;padding-top:12px;border-top:2px solid rgba(7,89,168,.35)}
.pwd summary{display:flex;align-items:center;justify-content:center;min-height:44px;cursor:pointer;color:var(--blue);font:800 15px/1.3 ui-sans-serif,system-ui,-apple-system,sans-serif;text-decoration:underline;text-underline-offset:4px}
.pwd[open] summary{margin-bottom:14px}
.publicform .small{margin:10px 0 0;text-align:center;font:700 15px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif}
.authnotice{margin:0 0 18px;padding:12px 14px;border:2px solid var(--blue);background:var(--white);font:700 16px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif}
</style>`;

/** The top-right link: Get started, Sign in, or (already signed in, walk 11-30) the way back into the app. */
export type AuthHeaderLink = "signup" | "login" | { back: string };

function authHeader(link: AuthHeaderLink): string {
  const nav = typeof link === "object" ? `<a href="${escapeHtml(link.back)}">Back to Call Otto</a>` : link === "signup" ? `<a href="/signup">Get started</a>` : `<a href="/login">Sign in</a>`;
  return `${AUTH_APP_STYLE}<header class="publicnav"><a class="brand smallbrand" href="/"><b class="mark" aria-hidden="true"><img src="/assets/otto-head.png" alt="" width="36" height="36"></b><span>Call <em>Otto</em></span></a><nav>${nav}</nav></header>`;
}

/**
 * Sign-up, sign-in and password pages look like the owner app they lead into: its paper and ink, one sans face,
 * 17px weight-500 fields, calm ink buttons (never red, which reads as danger), no hard drop shadows. Layout and
 * words are unchanged, consent paragraphs included.
 */
const AUTH_APP_STYLE = `<style>
body:has(.authpage){background-image:none;background-color:#faf8f1}
body:has(.authpage) .publicnav{padding-top:10px;padding-bottom:10px;border-bottom:1px solid #e6e1d3;align-items:center}
body:has(.authpage) .brand.smallbrand{font:600 22px/44px ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;letter-spacing:-.01em;color:#0b2545;display:inline-block;min-height:44px}
body:has(.authpage) .brand.smallbrand{display:inline-flex;align-items:center;gap:10px}body:has(.authpage) .brand.smallbrand .mark{display:block;width:36px;height:36px;border-radius:10px;overflow:hidden;background:#e9f447}body:has(.authpage) .brand.smallbrand .mark img{display:block;width:100%;height:100%}body:has(.authpage) .brand.smallbrand em{font-family:Georgia,serif;font-style:italic;font-weight:600}
body:has(.authpage) .publicnav nav a{display:inline-flex;align-items:center;min-height:44px;color:#0b2545}
.authpage{color:#0b2545}
.authpage .formintro h1{font:650 clamp(30px,7vw,40px)/1.15 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;letter-spacing:-.02em}
.authpage .formintro>p:last-child,.authpage .formintro p{font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;font-size:17px}
.authpage .eyebrow{text-transform:none;letter-spacing:0;font-weight:600;font-size:15px;color:#5d6676}
.authpage .publicform{background:#fff;border:1px solid #e6e1d3;border-radius:14px;box-shadow:none}
.authpage .publicform label,.authpage .publicform legend,.authpage .plans legend{color:#0b2545}
.authpage .publicform input:not([type=checkbox]):not([type=radio]),.authpage .publicform select,.authpage .publicform textarea{border:1px solid #c9c3b0;border-radius:10px;font:500 17px/1.35 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:#0b2545}
.authpage .publicform input:not([type=checkbox]):not([type=radio]):focus-visible,.authpage .publicform select:focus-visible,.authpage .publicform textarea:focus-visible{outline:2px solid #0b2545;outline-offset:2px;border-color:#0b2545}
.authpage .publicform button:not(.pwtoggle):not(.slotgrid button){background:#0b2545;color:#fff;border:0;border-radius:12px;box-shadow:none;text-transform:none;letter-spacing:0;font:650 17px/1.2 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
.authpage .publicform button:not(.pwtoggle):not(.slotgrid button):hover{transform:none;box-shadow:none;background:#16365e}
.authpage .publicform button:focus-visible{outline:2px solid #0b2545;outline-offset:3px;transform:none}
.authpage .publicform label.plan{border:1px solid #c9c3b0;border-radius:12px;box-shadow:none}
.authpage .publicform label.plan:has(input:checked){border:2px solid #0b2545;padding:11px 13px;box-shadow:none;background:#f4f8c9}
.authpage .ordivider{text-transform:none;letter-spacing:0;font:600 15px/1.2 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:#5d6676}.authpage .ordivider::before,.authpage .ordivider::after{border-top:1px solid #e6e1d3}.authpage .onboard-steps li.on{background:#0b2545}.authpage .onboard-steps{color:#0b2545}
.authpage .textlink,.authpage .optin a,.authpage .agree a,.authpage .pwd summary{color:#0b2545}
.authpage .pwd{border-top:1px solid #e6e1d3}
.authpage .publicform input[aria-invalid="true"],.authpage .publicform select[aria-invalid="true"]{border:2px solid #b42318}
.authpage .selectwrap{position:relative;display:block}
.authpage .selectwrap select{-webkit-appearance:none;appearance:none;height:52px;padding-right:44px;background:#fff}
.authpage .selectwrap::after{content:"";position:absolute;right:18px;top:50%;width:9px;height:9px;margin-top:-1px;border-right:2px solid #0b2545;border-bottom:2px solid #0b2545;transform:translateY(-50%) rotate(45deg);pointer-events:none}
.authpage .emailbtn{display:flex;align-items:center;justify-content:center;gap:12px;min-height:48px;padding:10px 16px;border:1px solid #747775;border-radius:4px;background:#fff;color:#1f1f1f;cursor:pointer;font:600 16px/1.2 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}
.authpage .emailbtn:hover{background:#f6f8fa}.authpage .emailbtn:focus-visible{outline:3px solid var(--field-ink);outline-offset:2px}
.authpage .emailbtn svg{flex:none;width:20px;height:20px}
.authpage .emailpath>summary{list-style:none}.authpage .emailpath>summary::-webkit-details-marker{display:none}
.authpage .emailpath[open]>summary{display:none}
.authpage .emailpath .pwstep{display:none}
.authpage .emailpath form:has(input[type=email]:valid) .pwstep,.authpage .emailpath form.pwopen .pwstep{display:block}
.authpage .publicform .emailpath button.linkbtn.linkbtn{display:flex;align-items:center;justify-content:center;width:auto;min-height:44px;margin:10px auto 0;padding:0 8px;background:none;color:#0b2545;border:0;box-shadow:none;text-decoration:underline;text-underline-offset:4px;font:650 15px/1.3 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
.authpage .publicform .emailpath button.linkbtn.linkbtn:hover{background:none;transform:none;box-shadow:none}
</style>`;

/** The narrow page every sign-in, sign-up, password and booking screen shares: header, eyebrow, h1, then the card. */
export function authPage(title: string, input: { header: AuthHeaderLink; eyebrow: string; heading: string; lede?: string; style?: string; body: string }): string {
  return publicLayout(title, `${input.style ?? ""}${authHeader(input.header)}<main class="publicmain formpage authpage"><section class="formintro"><p class="eyebrow">${escapeHtml(input.eyebrow)}</p><h1>${escapeHtml(input.heading)}</h1>${input.lede ?? ""}</section>${input.body}</main>`);
}

/**
 * One form field: label tied by for/id, hint and error outside the label and tied by aria-describedby,
 * aria-invalid on error. `attrs` goes on the input right after its name (tests read `<input name="…"`).
 */
function field(input: { id: string; name: string; label: string; attrs: string; hint?: string; hintHtml?: string; error?: string | null; errorHtml?: string; autofocus?: boolean; password?: boolean }): string {
  // The error names the fix, so it takes the hint's place: never the same thing said twice under one field.
  const hintId = (input.hint || input.hintHtml) && !input.error ? `${input.id}-hint` : null;
  const errorId = input.error ? `${input.id}-error` : null;
  const describedBy = [errorId, hintId].filter(Boolean).join(" ");
  const control = `<input name="${input.name}" id="${input.id}" ${input.attrs}${describedBy ? ` aria-describedby="${describedBy}"` : ""}${input.error ? ` aria-invalid="true"` : ""}${input.autofocus ? " autofocus" : ""}>`;
  return `<div class="field"><label for="${input.id}">${escapeHtml(input.label)}</label>${input.password ? `<div class="pwfield">${control}</div>` : control}${errorId ? `<span class="fielderror" id="${errorId}">${input.errorHtml ?? escapeHtml(input.error!)}</span>` : ""}${hintId ? `<span class="hint" id="${hintId}">${input.hintHtml ?? escapeHtml(input.hint!)}</span>` : ""}</div>`;
}

/** On a page-level error box that nothing else takes focus from. */
const FOCUS_ON_LOAD = ` tabindex="-1" autofocus`;

const EMAIL_ATTRS = `type="email" inputmode="email" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="254"`;

/**
 * The error box at the top: role=alert, each problem a link to its field (or to its fix, such as /login).
 * `focus` when no field takes focus: screen readers skip an alert that is already there on load, so focus reads it.
 */
function errorSummary(id: string, items: Array<{ message: string; field?: string | null; href?: string }>, focus = false): string {
  if (items.length === 0) return "";
  const line = (item: { message: string; field?: string | null; href?: string }): string => {
    const href = item.href ?? (item.field ? `#${item.field}` : null);
    return href ? `<a href="${escapeHtml(href)}">${escapeHtml(item.message)}</a>` : escapeHtml(item.message);
  };
  return `<div class="formerror" role="alert" id="${id}"${focus ? FOCUS_ON_LOAD : ""}>${items.length === 1 ? `<p>${line(items[0]!)}</p>` : `<ul>${items.map((item) => `<li>${line(item)}</li>`).join("")}</ul>`}</div>`;
}

/**
 * Sign-in, laid out like sign-up's first screen: "Continue with Google" (and Microsoft) above, or "Continue with
 * email", which shows the email and password boxes together, with "Email me a sign-in link instead" as the small
 * second choice. Where no provider is offered (an iPhone app build before 4), the email form is the card; provider
 * buttons (in the app from build 4: Apple, then Google) slot in above it with the "or" divider when they exist.
 */
export function renderOwnerLogin(error = "", options: LoginPageOptions = {}): string {
  const errorField = error ? options.errorField ?? null : null;
  const email = escapeHtml(options.email ?? "");
  // Focus lands on the field to fix: the password when the email was kept, otherwise the email.
  const focus = errorField === "link" || errorField === "linkToken" || errorField === "passwordEmail" ? "login-email"
    : errorField === "password" ? (options.email ? "password" : "login-email")
    // Email sent with no password yet (no script to open the box): the password box opens with the cursor in it.
    : !error && options.passwordOpen && options.email ? "password" : null;
  // The field that shows the error and that the summary links to; none when the emailed link itself failed.
  const fieldId = errorField === "linkToken" ? null : focus;
  // Fields marked wrong: a wrong email-or-password marks both; a malformed email only the email.
  const invalidIds = errorField === "link" || errorField === "passwordEmail" ? ["login-email"] : errorField === "password" ? ["login-email", "password"] : [];
  const invalid = (id: string): string => {
    if (errorField === "linkToken") return focus === id ? ` aria-describedby="login-error" autofocus` : "";
    return `${invalidIds.includes(id) ? ` aria-invalid="true" aria-describedby="${fieldId === id ? "login-field-error" : "login-error"}"` : ""}${focus === id ? " autofocus" : ""}`;
  };
  const inlineError = (id: string): string => fieldId === id ? `<span class="fielderror" id="login-field-error">${escapeHtml(error)}</span>` : "";
  const errorBox = error ? `<div class="formerror" role="alert" id="login-error"${focus ? "" : FOCUS_ON_LOAD}><p>${fieldId ? `<a href="#${fieldId}">${escapeHtml(error)}</a>` : escapeHtml(error)}</p></div>` : "";
  const next = options.next ? `<input type="hidden" name="next" value="${escapeHtml(options.next)}">` : "";
  const providers = providerButtons(options);
  const typed = Boolean(options.email) || errorField !== null || options.passwordOpen === true;
  const emailInput = `<div class="field"><label for="login-email">Email</label><input id="login-email" name="email" type="email" autocomplete="username" inputmode="email" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="254" value="${email}" required${invalid("login-email")}${providers && !typed ? " autofocus" : ""}>${inlineError("login-email")}</div>`;
  const linkButton = options.emailLink ? `<button class="linkbtn" formaction="/login/email" formnovalidate>Email me a sign-in link instead</button>` : "";
  // Email and password show together from the start (iPhone walk 12-03: the app opened on a lone Email box, the
  // password hidden until an email was typed, unlike sign-up). The sign-in link stays the small second choice.
  const form = `<form method="post" action="/login" novalidate class="pwopen">${next}${emailInput}<div class="pwstep"><div class="field"><label for="password">Password</label><div class="pwfield"><input id="password" name="password" type="password" autocomplete="current-password" maxlength="200" required${invalid("password")}></div>${inlineError("password")}</div></div><button>Sign in</button><div class="pwstep">${linkButton}<p class="small"><a href="/forgot">Forgot your password?</a></p></div></form>`;
  const card = providers
    ? `${providers}<p class="ordivider">or</p><details class="emailpath"${typed ? " open" : ""}><summary class="emailbtn">${MAIL_ICON}<span>Continue with email</span></summary>${form}</details>`
    : `<div class="emailpath">${form}</div>`;
  const notice = options.notice && !error ? `<p class="authnotice" role="status">${escapeHtml(options.notice)}</p>` : "";
  return authPage("Owner sign in", { header: "signup", style: SIGN_IN_STYLE, eyebrow: "Your calls. Your rules.", heading: "Sign in", body: `${notice}${errorBox}<div class="publicform signinform">${card}</div><p class="authnote">New to Call Otto? <a class="textlink" href="/signup">Get started</a></p>` });
}

/** After "Email me a sign-in link": the same answer whether or not the email has an account. */
/** `note`: one line on why a link went out instead (Google or Microsoft couldn't vouch for the address). */
/** After a password sign-up whose email has free creator access: the access starts once the email is confirmed. */
export function renderCreatorConfirmSent(email: string): string {
  return authPage("Confirm your email", { header: "signup", style: SIGN_IN_STYLE, eyebrow: "Free creator access", heading: "Confirm your email", lede: `<p>Your free creator access starts when you confirm your email. No card needed.</p><p>We sent a link to <strong>${escapeHtml(email)}</strong>. Open it on this device within 30 minutes.</p>`, body: `<p class="authnote">Nothing yet? Check spam, or <a class="textlink" href="/login">sign in with Google or Microsoft</a> using this email.</p>` });
}

export function renderSignInLinkSent(email: string, note?: string): string {
  return authPage("Check your email", { header: "signup", style: SIGN_IN_STYLE, eyebrow: "Your calls. Your rules.", heading: "Check your email", lede: `${note ? `<p>${escapeHtml(note)}</p>` : ""}<p>We sent a sign-in link to <strong>${escapeHtml(email)}</strong>. It works once, for 15 minutes.</p>`, body: `<p class="authnote">Nothing yet? Check spam, or <a class="textlink" href="/login">send a new link</a>.</p>` });
}

/** The page behind the emailed link. Signing in takes a tap, so link scanners that open it don't use it up. */
export function renderSignInLinkConfirm(token: string, next: string | null = null, picks = ""): string {
  const nextField = next ? `<input type="hidden" name="next" value="${escapeHtml(next)}">` : "";
  const picksField = picks ? `<input type="hidden" name="picks" value="${escapeHtml(picks)}">` : "";
  return authPage("Sign in", { header: "signup", style: SIGN_IN_STYLE, eyebrow: "Your calls. Your rules.", heading: "One tap and you’re in.", body: `<form class="publicform signinform" method="post" action="/login/link"><input type="hidden" name="token" value="${escapeHtml(token)}">${nextField}${picksField}<button>Sign me in</button></form>` });
}

export function renderForgotPassword(input: { sent?: boolean; emailEnabled: boolean; supportEmail?: string | null; error?: string; email?: string }): string {
  const support = input.supportEmail ? `<a href="mailto:${escapeHtml(input.supportEmail)}">${escapeHtml(input.supportEmail)}</a>` : "Call Otto support";
  // An error about the typed email sits on the form; an expired link is a page-level problem.
  const fieldError = input.error && input.emailEnabled && !input.sent && input.email !== undefined ? input.error : null;
  const body = input.sent
    ? `<p class="lede">If that email has an account, we sent a reset link. It works for 30 minutes.</p>`
    : input.emailEnabled
      ? `${fieldError ? errorSummary("forgot-error", [{ message: fieldError, field: "forgot-email" }]) : ""}<form class="publicform" method="post" action="/forgot">${field({ id: "forgot-email", name: "email", label: "Email", attrs: `${EMAIL_ATTRS} autocomplete="username" value="${escapeHtml(input.email ?? "")}" required`, error: fieldError, autofocus: Boolean(fieldError) })}<button>Send reset link</button></form>`
      : `<p class="lede">Email reset isn’t switched on yet. Email ${support} from your account email and we’ll send a reset link.</p>`;
  const pageError = input.error && !fieldError ? errorSummary("forgot-error", [{ message: input.error }], true) : "";
  const help = input.supportEmail && (input.sent || input.emailEnabled) ? `<p class="authnote">Trouble? Email ${support}.</p>` : "";
  return authPage("Reset password", { header: "login", eyebrow: "Your calls. Your rules.", heading: "Reset your password", body: `${pageError}${body}${help}<p class="authnote"><a class="textlink" href="/login">Back to sign in</a></p>` });
}

export function renderResetPassword(token: string, error = "", supportEmail: string | null = null, errorField: "password" | "confirm" | null = null): string {
  const help = supportEmail ? `<p class="authnote">Link not working? Email <a class="textlink" href="mailto:${escapeHtml(supportEmail)}">${escapeHtml(supportEmail)}</a>.</p>` : "";
  const fieldId = error && errorField ? `reset-${errorField}` : null;
  const summary = error ? errorSummary("reset-error", [{ message: error, field: fieldId }], !fieldId) : "";
  const fieldError = (name: "password" | "confirm"): string | null => error && errorField === name ? error : null;
  return authPage("Choose a new password", { header: "login", eyebrow: "Your calls. Your rules.", heading: "Choose a new password", body: `${summary}<form class="publicform" method="post" action="/reset"><input type="hidden" name="token" value="${escapeHtml(token)}">${field({ id: "reset-password", name: "password", label: "New password", attrs: `type="password" autocomplete="new-password" minlength="${PASSWORD_MIN_LENGTH}" maxlength="200" required`, hint: PASSWORD_HINT, error: fieldError("password"), autofocus: errorField === "password", password: true })}${field({ id: "reset-confirm", name: "confirm", label: "Type it again", attrs: `type="password" autocomplete="new-password" minlength="${PASSWORD_MIN_LENGTH}" maxlength="200" required`, error: fieldError("confirm"), autofocus: errorField === "confirm", password: true })}<button>Save and sign in again</button><p class="hint">This signs you out on every device.</p></form>${help}` });
}

export function renderAdminResetLink(email: string, link: string, chrome?: AdminChrome): string {
  return adminPage({ title: "Reset link", heading: "One-time reset link", sub: "Customer operations", current: "owners", chrome, back: { href: "/admin/owners", label: "Back to owner accounts" }, body: `<section><p>Send this to <strong>${escapeHtml(email)}</strong> only, from the address on file. It works once and expires in 30 minutes.</p><pre>${escapeHtml(link)}</pre></section>` });
}

export function renderOwnerDashboard(input: Parameters<typeof renderOwnerApp>[0]): string {
  return renderOwnerApp(input);
}

export function renderStart(error = "", values: Record<string, string> = {}): string {
  const value = (name: string): string => escapeHtml(values[name] ?? "");
  return publicLayout("Start", `<div class="announcement">Founding pilot for local HVAC shops <span aria-hidden="true">→</span></div><header class="publicnav"><a class="brand smallbrand" href="/"><span>Call</span> Otto</a><nav><a href="/">Back home</a><a href="/privacy">Privacy</a></nav></header><main class="publicmain formpage"><section class="formintro"><p class="eyebrow">Let’s get your phone covered</p><h1>Tell us how your shop handles missed calls.</h1><p>This is an assisted setup for the first local shops. We’ll review your service area and call flow, then confirm a launch slot before any customer traffic is turned on.</p></section>${error ? `<p class="formerror">${escapeHtml(error)}</p>` : ""}<form class="publicform" method="post" action="/start"><div class="grid two"><label>Your name<input name="ownerName" autocomplete="name" maxlength="120" value="${value("ownerName")}" required></label><label>Business name<input name="businessName" autocomplete="organization" maxlength="120" value="${value("businessName")}" required></label></div><div class="grid two"><label>Email<input name="email" type="email" autocomplete="email" maxlength="254" value="${value("email")}" required></label><label>Mobile phone<input name="phone" type="tel" autocomplete="tel" maxlength="30" value="${value("phone")}" required></label></div><div class="grid two"><label>Trade<select name="trade" required>${selectOption("hvac", "HVAC", values.trade)}${selectOption("plumbing", "Plumbing", values.trade)}${selectOption("electrical", "Electrical", values.trade)}${selectOption("other", "Other home service", values.trade)}</select></label><label>Website, if you have one<input name="website" type="url" maxlength="300" placeholder="https://" value="${value("website")}"></label></div><label>Service area<input name="serviceArea" maxlength="500" placeholder="Towns, counties, or ZIP codes" value="${value("serviceArea")}" required></label><div class="grid two"><label>Where should the AI start?<select name="desiredMode" required>${selectOption("overflow", "Only when I miss the call", values.desiredMode)}${selectOption("after_hours", "After hours and weekends", values.desiredMode)}${selectOption("always", "Answer every call", values.desiredMode)}</select></label><label>Calendar<select name="calendarProvider" required>${selectOption("google", "Google Calendar", values.calendarProvider)}${selectOption("none", "No calendar yet", values.calendarProvider)}${selectOption("other", "Another calendar", values.calendarProvider)}</select></label></div><label>About how many calls do you miss in a normal week?<input name="missedCallsPerWeek" type="number" min="0" max="500" step="1" value="${value("missedCallsPerWeek")}"></label><label>Anything we should know?<textarea name="notes" maxlength="1500" placeholder="Current phone setup, hours, dispatch process, or the biggest call problem">${value("notes")}</textarea></label><label class="trap" aria-hidden="true">Fax number<input name="faxNumber" tabindex="-1" autocomplete="off"></label><label class="check"><input name="consent" type="checkbox" value="yes" required> You may contact me about setting up Call Otto. I agree to the <a href="/terms">terms</a> and <a href="/privacy">privacy notice</a>.</label><button>Send my setup details <span aria-hidden="true">→</span></button></form></main>`);
}

export function renderStartReceived(checkoutUrl: string | null): string {
  const checkout = checkoutUrl
    ? `<a class="button" href="${escapeHtml(checkoutUrl)}" rel="noreferrer">Reserve the founding plan</a><p class="small">Use checkout only after we confirm that your shop fits the pilot and your launch slot is available.</p>`
    : `<p>We’ll review the setup and contact you with the exact launch plan and secure payment link.</p>`;
  return publicLayout("Setup received", `<div class="announcement">Setup received <span aria-hidden="true">✓</span></div><main class="publicmain"><section class="received"><p class="eyebrow">You’re on the list</p><h1>Your shop is in the queue.</h1><p>Nothing has been turned on or charged. We’ll confirm the call flow, service area, recording notice, and owner alert path before your line handles customers.</p><div class="actions">${checkout}<a class="textlink" href="/">Back home</a></div></section></main>`);
}

const PILOT_TRADE_WORDS: Record<PilotSignup["trade"], string> = { hvac: "HVAC", plumbing: "Plumbing", electrical: "Electrical", other: "Other" };
const PILOT_STATUS_TONE: Record<PilotSignup["status"], AdminTone> = { new: "warn", contacted: "neutral", approved: "ok", declined: "bad", activated: "ok" };

export function renderPilotSignups(signups: PilotSignup[], chrome?: AdminChrome): string {
  const words = (value: string): string => { const text = value.replace(/_/g, " "); return text.charAt(0).toUpperCase() + text.slice(1); };
  const rows = signups.length === 0
    ? `<tr><td colspan="8">No founding-pilot applications yet.</td></tr>`
    : signups.map((item) => `<tr>${adminCell("Received", escapeHtml(formatDate(item.createdAt, "America/New_York")), "when")}${adminCell("Shop", `<strong>${escapeHtml(item.businessName)}</strong><small>${escapeHtml(item.ownerName)}</small>`)}${adminCell("Trade", escapeHtml(PILOT_TRADE_WORDS[item.trade] ?? item.trade))}${adminCell("Service area", escapeHtml(item.serviceArea))}${adminCell("Contact", `<a href="mailto:${escapeHtml(item.email)}">${escapeHtml(item.email)}</a><br><a href="tel:${escapeHtml(item.phone)}">${escapeHtml(item.phone)}</a>`)}${adminCell("Mode", escapeHtml(words(item.desiredMode)))}${adminCell("Missed a week", item.missedCallsPerWeek === null ? "Unknown" : String(item.missedCallsPerWeek))}${adminCell("Status", adminBadge(words(item.status), PILOT_STATUS_TONE[item.status] ?? "neutral"))}</tr>`).join("");
  return adminPage({ title: "Pilot applications", heading: "Pilot applications", sub: "Founding pilot", current: "signups", chrome, body: `<section aria-label="Applications"><div class="tablewrap flush"><table class="stack"><thead><tr><th scope="col">Received</th><th scope="col">Shop</th><th scope="col">Trade</th><th scope="col">Service area</th><th scope="col">Contact</th><th scope="col">Mode</th><th scope="col">Missed a week</th><th scope="col">Status</th></tr></thead><tbody>${rows}</tbody></table></div></section>` });
}

/** The founder admin's "Creator access" section on /admin/owners (only while CREATOR_ACCESS_ENABLED). */
export interface CreatorAccessSection {
  grants: Array<{ grant: CreatorGrant; state: CreatorGrantState; shop: string | null; billingHistory: boolean }>;
  defaultEnds: string;
  notice: string | null;
}

function renderCreatorAccess(section: CreatorAccessSection, csrf: string): string {
  const csrfField = `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`;
  const plan = (id: string): string => id.charAt(0).toUpperCase() + id.slice(1);
  type Row = CreatorAccessSection["grants"][number];
  const where = (row: Row): string => `${row.shop ? `<strong>${escapeHtml(row.shop)}</strong> ` : ""}<code>${escapeHtml(row.grant.claimedTenantId ?? "")}</code>`;
  // Where each grant stands, in plain words: a badge, then the shop it is on or why it will not start.
  const status = (row: Row): string => row.state === "active" ? `${adminBadge("Active", "ok")}<small>On ${where(row)}</small>`
    : row.state === "paid" ? `${adminBadge("Paying now", "ok")}<small>Converted to a paid plan on ${where(row)}</small>`
    : row.state === "pending" && row.billingHistory ? `${adminBadge("Won’t start", "bad")}<small>This email already has billing history.</small>`
    : row.state === "pending" ? adminBadge("Waiting for sign-in", "warn")
    : row.state === "ended" ? adminBadge("Ended")
    : adminBadge("Removed");
  const rows = section.grants.length === 0
    ? `<tr><td colspan="5">No creators yet.</td></tr>`
    : section.grants.map((row) => `<tr>${adminCell("Email", `${escapeHtml(row.grant.email)}${row.grant.note ? `<small>${escapeHtml(row.grant.note)}</small>` : ""}`)}${adminCell("Plan", escapeHtml(plan(row.grant.plan)))}${adminCell("Free through", escapeHtml(creatorUntil(row.grant.endsAt)), "when")}${adminCell("Status", status(row))}<td>${row.state === "removed" ? "" : `<form method="post" action="/admin/creators/${encodeURIComponent(row.grant.id)}/remove">${csrfField}<button class="quiet">Remove</button></form>`}</td></tr>`).join("");
  const form = `<form class="creatorform" method="post" action="/admin/creators">${csrfField}<div class="formgrid"><div class="field span"><label for="creator-emails">Emails</label><textarea id="creator-emails" name="emails" rows="4" required autocapitalize="none" autocorrect="off" spellcheck="false" aria-describedby="creator-emails-hint"></textarea><span class="hint" id="creator-emails-hint">Paste one per line, or separate them with commas.</span></div><div class="field"><label for="creator-plan">Plan</label><select id="creator-plan" name="plan"><option value="solo" selected>Solo</option><option value="team">Team</option><option value="fleet">Fleet</option></select></div><div class="field"><label for="creator-ends">Free through</label><input id="creator-ends" type="date" name="ends" value="${escapeHtml(section.defaultEnds)}" required></div><div class="field span"><label for="creator-note">Note (optional)</label><input id="creator-note" name="note" maxlength="200"></div></div><button>Add creators</button></form>`;
  return `<section id="creator-access" aria-labelledby="creator-access-title"><h2 id="creator-access-title">Creator access</h2><p>Free plans for UGC creators: no card and no Stripe. It starts when the creator proves the email by signing up or in with Google, Microsoft or an email link (or our confirmation email). Only for an account with no billing history. Remove cuts it off now; the shop gets the normal paywall.</p>${section.notice ? `<p class="notice" role="status">${escapeHtml(section.notice)}</p>` : ""}${form}<div class="tablewrap spaced"><table class="stack"><thead><tr><th scope="col">Email</th><th scope="col">Plan</th><th scope="col">Free through</th><th scope="col">Status</th><th scope="col"><span class="vh">Remove</span></th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

const OWNER_STATUS_WORDS: Record<OwnerAccount["status"], { label: string; tone: AdminTone }> = {
  pending_activation: { label: "Pending activation", tone: "warn" },
  active: { label: "Active", tone: "ok" },
  suspended: { label: "Suspended", tone: "bad" },
};

export function renderOwnerAccounts(accounts: OwnerAccount[], csrf: string, creators: CreatorAccessSection | null = null, chrome?: AdminChrome): string {
  const csrfField = `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`;
  const rows = accounts.length === 0 ? `<tr><td colspan="5">No owner accounts yet.</td></tr>` : accounts.map((account) => {
    const state = OWNER_STATUS_WORDS[account.status] ?? { label: String(account.status).replace(/_/g, " "), tone: "neutral" as AdminTone };
    const id = encodeURIComponent(account.id);
    const actions = `<form method="post" action="/admin/owners/${id}/reset-link">${csrfField}<button class="quiet">Create reset link</button></form><details class="rowedit"><summary>Change status or line</summary><form method="post" action="/admin/owners/${id}/status">${csrfField}<label>Status<select name="status"><option value="pending_activation" ${account.status === "pending_activation" ? "selected" : ""}>Pending activation</option><option value="active" ${account.status === "active" ? "selected" : ""}>Active</option><option value="suspended" ${account.status === "suspended" ? "selected" : ""}>Suspended</option></select></label><label>Dedicated Telnyx number<input name="inboundNumber" type="tel" placeholder="+15555550100"></label><label>Existing Telnyx assistant ID<input name="assistantId" placeholder="Required to activate"></label><button>Save</button></form></details>`;
    return `<tr>${adminCell("Owner", `<strong>${escapeHtml(account.displayName)}</strong><small>${escapeHtml(account.email)}</small>`)}${adminCell("Tenant", `<code>${escapeHtml(account.tenantId)}</code>`)}${adminCell("Status", adminBadge(state.label, state.tone))}${adminCell("Created", escapeHtml(formatDate(account.createdAt, "America/New_York")), "when")}${adminCell("Activation", actions)}</tr>`;
  }).join("");
  return adminPage({ title: "Owner accounts", heading: "Owner accounts", sub: "Customer operations", current: "owners", chrome: chrome ?? { creatorAccess: creators !== null }, body: `<section aria-labelledby="owners-title"><h2 id="owners-title" class="vh">Accounts</h2><p>Activation is fail-closed. An account cannot be activated until its Telnyx assistant route, Google Calendar, owner alert phone, and service area are configured.</p><div class="tablewrap"><table class="stack"><thead><tr><th scope="col">Owner</th><th scope="col">Tenant</th><th scope="col">Status</th><th scope="col">Created</th><th scope="col">Activation</th></tr></thead><tbody>${rows}</tbody></table></div></section>${creators ? renderCreatorAccess(creators, csrf) : ""}` });
}

/** The admin sign-in card: the token box, and "Email me a sign-in link" when ADMIN_SIGN_IN_EMAIL is set up. */
function adminLoginCard(heading: string, body: string): string {
  return adminDocument(heading, `<main class="loginwrap" id="main"><div class="logincard"><span class="adminbrand">${ADMIN_BRAND}</span><h1>${escapeHtml(heading)}</h1>${body}</div></main>`);
}

/** `about: "link"`: the error is about an emailed link, so the token box is not marked wrong. */
export function renderLogin(error = "", options: { emailLink?: boolean; about?: "token" | "link" } = {}): string {
  const alert = error ? `<p class="alert" role="alert" id="admin-login-error">${escapeHtml(error)}</p>` : "";
  // No input: the link only ever goes to the address in ADMIN_SIGN_IN_EMAIL.
  const emailLink = options.emailLink ? `<p class="or">or</p><form method="post" action="/admin/login/email"><button class="quiet">Email me a sign-in link</button><p class="hint">It goes to the admin email on file. It works once, for 15 minutes.</p></form>` : "";
  return adminLoginCard("Admin sign in", `<p class="pagesub">Enter the admin token configured on the server.</p>${alert}<form method="post" action="/admin/login"><label for="admin-token">Admin token</label><input id="admin-token" name="token" type="password" autocomplete="current-password" required${error && options.about !== "link" ? ` aria-invalid="true" aria-describedby="admin-login-error"` : ""}><button>Sign in</button></form>${emailLink}`);
}

/** After "Email me a sign-in link" on the admin page: the same answer whether or not a link went out. */
export function renderAdminSignInLinkSent(): string {
  return adminLoginCard("Check your email", `<p role="status">If email sign-in is set up, a link is on its way.</p><p class="pagesub">It works once, for 15 minutes.</p><a class="back" href="/admin">Back to sign in</a>`);
}

/** The page behind the emailed admin link. Signing in takes a tap, so link scanners that open it don't use it up. */
export function renderAdminSignInLinkConfirm(token: string): string {
  return adminLoginCard("One tap and you’re in.", `<form method="post" action="/admin/login/link"><input type="hidden" name="token" value="${escapeHtml(token)}"><button>Sign me in</button></form>`);
}

/** GO / NO-GO: the state word, what it means, and (NO-GO) each blocker in plain words with a link to its check. */
function activationGate(activation: ActivationReport, note: string, headings: { go: string; nogo: (count: number) => string }, listBlockers = true): string {
  if (activation.go) return `<div class="gate go" role="region" aria-labelledby="gate-title"><span class="gate-word">${ADMIN_CHECK}GO</span><h2 id="gate-title">${escapeHtml(headings.go)}</h2><p class="gate-meta">${note}</p></div>`;
  const shown = listBlockers ? activation.blocking.slice(0, 4) : [];
  const more = activation.blocking.length - shown.length;
  const blockers = `${shown.map((item) => `<li><a href="/admin/readiness#check-${encodeURIComponent(item.id)}">${escapeHtml(item.label)}</a>: ${escapeHtml(item.detail)}</li>`).join("")}${listBlockers && more > 0 ? `<li><a href="/admin/readiness">And ${more} more on Readiness</a></li>` : ""}`;
  return `<div class="gate nogo" role="region" aria-labelledby="gate-title"><span class="gate-word">${ADMIN_STOP}NO-GO</span><h2 id="gate-title">${escapeHtml(headings.nogo(activation.blocking.length))}</h2>${blockers ? `<ul>${blockers}</ul>` : ""}<p class="gate-meta">${note}</p></div>`;
}

export function renderDashboard(input: {
  config: BusinessConfig;
  calls: CallRecord[];
  csrf: string;
  integrations: Record<string, boolean>;
  activation: ActivationReport;
  chrome?: AdminChrome | undefined;
}): string {
  const completedCalls = input.calls.filter((call) => call.endedAt !== null && call.billingDisposition !== "spam_excluded");
  const verifiedBookings = input.calls.filter((call) => call.outcome === "booked").length;
  const urgentEscalations = input.calls.filter((call) => call.billingDisposition !== "spam_excluded" && call.emergency?.emergency).length;
  const excludedSpam = input.calls.filter((call) => call.billingDisposition === "spam_excluded").length;
  const rows = input.calls.length === 0
    ? `<tr><td colspan="5">No calls yet. Use the simulator or connect Telnyx.</td></tr>`
    : input.calls.map((call) => `<tr>${adminCell("When", `<a href="/admin/calls/${encodeURIComponent(call.id)}">${escapeHtml(formatCallTime(call.startedAt, input.config.timezone))}</a>`, "when")}${adminCell("Caller", escapeHtml(call.fields.callerName ?? "Unknown"))}${adminCell("Problem", escapeHtml(call.fields.problemDescription || "No summary"), "clip")}${adminCell("Priority", callPriorityBadge(call))}${adminCell("Outcome", escapeHtml(callOutcomeWords(call.outcome)))}</tr>`).join("");
  const integrationItems = Object.entries(input.integrations).map(([name, ready]) => ready
    ? `<li class="ready">${ADMIN_CHECK.replace("<svg", `<svg class="ico"`)}<span class="name">${escapeHtml(name)}</span><span class="state good">Ready</span></li>`
    : `<li class="missing">${ADMIN_BANG.replace("<svg", `<svg class="ico"`)}<span class="name">${escapeHtml(name)}</span><span class="state">Missing</span><span class="todo">${integrationFix(name)}</span></li>`).join("");
  const note = `Mode: ${escapeHtml(input.activation.mode.replace(/_/g, " "))}. ${input.config.paused ? "Service is paused." : "Service is accepting eligible provider traffic."} <a href="/admin/readiness">Review gate</a>`;
  const gate = activationGate(input.activation, note, { go: "First-customer activation gate passed", nogo: (count) => count === 1 ? "1 thing blocks the first customer" : `${count} things block the first customer` });
  const stats = `<h2 class="vh">Call totals</h2><dl class="stats"><div><dt>Calls captured</dt><dd>${completedCalls.length}</dd></div><div><dt>Verified bookings</dt><dd>${verifiedBookings}</dd></div><div><dt>Urgent escalations</dt><dd>${urgentEscalations}</dd></div></dl>`;
  const rings = input.config.answerAfterRings;
  const setup = `<div class="duo"><section aria-labelledby="setup-title"><h2 id="setup-title">Coverage and plan</h2><dl class="facts"><dt>Coverage</dt><dd>${escapeHtml(COVERAGE_WORDS[input.config.operationMode] ?? input.config.operationMode.replace(/_/g, " "))}, answers after ${rings} ${rings === 1 ? "ring" : "rings"}</dd><dt>Plan</dt><dd>${money(input.config.flatMonthlyPriceCents)} a month, ${input.config.includedCalls} answered calls</dd><dt>Spam</dt><dd>${excludedSpam} excluded</dd></dl></section><section aria-labelledby="integrations-title"><h2 id="integrations-title">Integrations</h2><ul class="statuslist">${integrationItems}</ul></section></div>`;
  return adminPage({ title: "Dashboard", heading: "Dashboard", sub: input.config.businessName, current: "dashboard", chrome: input.chrome, body: `${gate}${stats}${setup}<section aria-labelledby="calls-title"><h2 id="calls-title">Recent calls</h2><div class="tablewrap"><table class="stack calls"><thead><tr><th scope="col">When</th><th scope="col">Caller</th><th scope="col">Problem</th><th scope="col">Priority</th><th scope="col">Outcome</th></tr></thead><tbody>${rows}</tbody></table></div></section>` });
}

export function renderConfig(
  config: BusinessConfig,
  csrf: string,
  integrations: { googleAvailable: boolean; googleConnected: boolean; ownerPhoneConfigured: boolean; weeklyEmailAvailable?: boolean; directBookingAvailable?: boolean },
  surface: "platform" | "owner" = "platform",
  chrome?: AdminChrome,
): string {
  const base = surface === "owner" ? "/app" : "/admin";
  const googleAction = integrations.googleConnected
    ? `<strong class="good">Connected</strong>`
    : integrations.googleAvailable
      ? `<a href="${base}/integrations/google/start">Connect Google Calendar</a>`
      : `<strong class="error">Google OAuth client not configured</strong>`;
  const platformNav = surface === "platform" ? `<a href="/admin/readiness">Readiness</a><a href="/admin/simulator">Simulator</a>` : "";
  const planField = surface === "platform"
    ? `<label>Flat monthly price ($49–$400)<input name="flatMonthlyPrice" type="number" min="49" max="400" step="1" value="${Math.round(config.flatMonthlyPriceCents / 100)}"></label>`
    : `<label>Plan<input value="${money(config.flatMonthlyPriceCents)}/month · ${config.includedCalls} answered calls included · ${perCall(config.overageCentsPerCall)} per extra call" disabled><input name="flatMonthlyPrice" type="hidden" value="${Math.round(config.flatMonthlyPriceCents / 100)}"></label>`;
  const customerSms = surface === "platform" ? `<label class="check"><input name="customerSmsEnabled" type="checkbox" ${config.customerSmsEnabled ? "checked" : ""}> Customer-facing appointment SMS enabled only after that shop’s carrier registration is approved</label>` : `<p class="small">Owner alerts are included. Customer-facing texts stay off until carrier registration is approved for your shop.</p>`;
  const hourOptions = Array.from({ length: 24 }, (_, hour) => `<option value="${hour}" ${config.ownerDailySmsHour === hour ? "selected" : ""}>${new Intl.DateTimeFormat("en-US", { hour: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(2026, 0, 1, hour)))}</option>`).join("");
  const disabled = (available: boolean | undefined): string => available ? "" : " disabled";
  const notificationSettings = `<section class="notification-options"><p class="eyebrow">Owner updates</p><h2>Choose how Call Otto keeps you on track</h2><label class="notification-option"><input name="ownerWeeklyEmailEnabled" type="checkbox" ${config.ownerWeeklyEmailEnabled ? "checked" : ""}${disabled(integrations.weeklyEmailAvailable)}><span><strong>Sunday week-ahead email <em>Included</em></strong><small>Open callbacks and the next seven days of appointments.</small>${integrations.weeklyEmailAvailable ? "" : "<small class=error>Email delivery is awaiting setup.</small>"}</span></label><label class="notification-option"><input name="ownerDailySmsEnabled" type="checkbox" ${config.ownerDailySmsEnabled ? "checked" : ""}><span><strong>Daily text recap <em>Included</em></strong><small>Follow-ups and appointments, once each morning.</small></span></label><label>Daily recap time<select name="ownerDailySmsHour">${hourOptions}</select></label><label class="notification-option"><input name="ownerRealtimeSmsEnabled" type="checkbox" ${config.ownerRealtimeSmsEnabled ? "checked" : ""}><span><strong>Instant lead texts <em>Included</em></strong><small>Routine new leads as they arrive. Emergency and handoff texts are always on.</small></span></label></section>`;
  const inner = `<section><h2>Calendar</h2><p>${googleAction}</p><p>A booking counts only after a system-of-record write is read back, the recording and transcript exist, and intake is complete.</p></section><form method="post" action="${base}/config"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><div class="status ${config.paused ? "badbox" : "goodbox"}"><h2>${config.paused ? "Service paused" : "Service enabled"}</h2><label>Service state<select name="serviceState"><option value="paused" ${config.paused ? "selected" : ""}>paused—disconnect the AI line</option><option value="active" ${!config.paused ? "selected" : ""}>active—connect the AI line</option></select></label><p class="small">Paused means the AI cannot answer. New accounts stay paused until assisted activation is complete.</p></div><div class="grid two"><label>Business name<input name="businessName" value="${escapeHtml(config.businessName)}" required></label><label>Timezone<input name="timezone" value="${escapeHtml(config.timezone)}" required></label></div><label>Greeting<textarea name="greeting" required>${escapeHtml(config.greeting)}</textarea></label><div class="grid two"><label>Owner alert phone<input name="ownerPhone" type="tel" placeholder="${integrations.ownerPhoneConfigured ? "Configured—enter a replacement only" : "+15555550100"}"></label>${surface === "platform" || integrations.directBookingAvailable ? `<label>Booking mode<select name="bookingMode"><option value="confirm" ${config.bookingMode === "confirm" ? "selected" : ""}>confirm first</option><option value="direct" ${config.bookingMode === "direct" ? "selected" : ""}>direct booking</option></select></label>` : `<input type="hidden" name="bookingMode" value="confirm">`}</div><div class="grid two"><label>Coverage mode<select name="operationMode">${option("always", config.operationMode)}${option("after_hours", config.operationMode)}${option("overflow", config.operationMode)}</select></label><label>Answer after rings<input name="answerAfterRings" type="number" min="2" max="12" step="0.5" value="${config.answerAfterRings}"></label></div><div class="grid two">${planField}<label>Data retention (days)<input name="dataRetentionDays" type="number" min="7" max="365" step="1" value="${config.dataRetentionDays}"></label></div>${notificationSettings}<div class="grid two"><label>Default job duration (minutes)<input name="defaultServiceDurationMinutes" type="number" min="15" max="480" step="15" value="${config.defaultServiceDurationMinutes}"></label><label>Emergency score threshold<input name="emergencyThreshold" type="number" min="0.5" max="0.9" step="0.05" value="${config.emergencyThreshold}"></label></div><div class="grid two"><label>Calls allowed per caller per 24 hours<input name="maxCallsPerCallerPerDay" type="number" min="1" max="20" step="1" value="${config.maxCallsPerCallerPerDay}"></label><label>Support/cancellation email<input name="supportEmail" type="email" value="${escapeHtml(config.supportEmail ?? "")}" placeholder="support@example.com"></label></div>${customerSms}<label class="check"><input name="requireDiagnosticFeeAcceptance" type="checkbox" ${config.requireDiagnosticFeeAcceptance ? "checked" : ""}> Require diagnostic-fee acceptance</label><div class="grid two"><label>Covered city + state pairs and ZIP codes<textarea name="serviceAreaTerms" placeholder="Albany NY, 12207, 12208">${escapeHtml(config.serviceAreaTerms.join(", "))}</textarea><span class="small">Use city and state together. The agent never infers a radius.</span></label><label>Service categories (comma separated)<textarea name="serviceCategories">${escapeHtml(config.serviceCategories.join(", "))}</textarea></label></div><label>Emergency keywords (comma separated)<textarea name="emergencyKeywords">${escapeHtml(config.emergencyKeywords.join(", "))}</textarea></label><div class="grid two"><label>Approved price/script snippets (one Label: Exact wording per line)<textarea name="priceSnippets">${escapeHtml(config.priceSnippets.map((item) => `${item.label}: ${item.text}`).join("\n"))}</textarea></label><label>Owner-approved knowledge (one Topic: Answer per line)<textarea name="approvedKnowledge">${escapeHtml(config.approvedKnowledge.map((item) => `${item.topic}: ${item.text}`).join("\n"))}</textarea></label></div><label>Pronunciations (one Term: Spoken as per line)<textarea name="pronunciations">${escapeHtml(config.pronunciations.map((item) => `${item.term}: ${item.spokenAs}`).join("\n"))}</textarea></label><div class="grid two"><label>Weekday coverage starts<input name="weekdayStart" type="time" value="${escapeHtml(config.afterHours.weekdayStart)}"></label><label>Weekday coverage ends<input name="weekdayEnd" type="time" value="${escapeHtml(config.afterHours.weekdayEnd)}"></label></div><label>Holiday coverage dates (comma separated YYYY-MM-DD)<textarea name="holidayDates">${escapeHtml(config.afterHours.holidayDates.join(", "))}</textarea></label><label class="check"><input name="weekends" type="checkbox" ${config.afterHours.weekends ? "checked" : ""}> Cover weekends</label><h2>Appointments the agent may offer</h2><div class="grid two"><label>Bookable day starts<input name="bookableWeekdayStart" type="time" value="${escapeHtml(config.bookableHours.weekdayStart)}"></label><label>Bookable day ends<input name="bookableWeekdayEnd" type="time" value="${escapeHtml(config.bookableHours.weekdayEnd)}"></label></div><div class="grid two"><label>Minimum notice (minutes)<input name="minimumLeadTimeMinutes" type="number" min="0" max="10080" step="30" value="${config.minimumLeadTimeMinutes}"></label><label class="check"><input name="bookableWeekends" type="checkbox" ${config.bookableHours.weekends ? "checked" : ""}> Offer weekend appointments</label></div><label>Recording/AI disclosure<textarea name="recordingDisclosure" required>${escapeHtml(config.recordingDisclosure)}</textarea></label><button>Save configuration</button></form>${surface === "owner" ? `<section><h2>Your data</h2><p><a href="/app/account/export">Download all your call records and settings</a> (JSON).</p><form method="post" action="/app/account/sign-out-everywhere"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button>Sign out on every device</button></form><form method="post" action="/app/account/delete"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><h3>Delete your account</h3><p class="small">Cancel your subscription in Billing first. This disconnects your Call Otto line and permanently deletes every call record, transcript, recording, task and setting. Appointments already on your calendar stay there.</p><label>Type DELETE to confirm<input name="confirm" autocomplete="off" required></label><label>Your password<input name="password" type="password" autocomplete="current-password" required></label><button class="dangerbutton">Delete my account</button></form></section>` : ""}`;
  if (surface === "owner") return layout("Configuration", `<header><div><p class="eyebrow">Owner setup</p><h1>Configuration</h1></div><nav><a href="${base}">Calls</a>${platformNav}</nav></header><main>${inner}</main>`);
  return adminPage({ title: "Configuration", heading: "Configuration", sub: "Owner setup", current: "config", chrome, body: inner });
}

export function renderCallDetail(input: {
  config: BusinessConfig;
  call: CallRecord;
  booking: BookingRecord | null;
  callbackTask: CallbackTask | null;
  events: ToolEvent[];
  notifications: OutboxNotification[];
  csrf: string;
  surface?: "platform" | "owner";
  canDelete?: boolean;
  chrome?: AdminChrome | undefined;
}): string {
  const call = input.call;
  const eventRows = input.events.map((event) => `<tr><td>${escapeHtml(event.tool)}</td><td>${escapeHtml(event.result)}</td><td>${event.latencyMs} ms</td><td>${escapeHtml(event.redactedError ?? "")}</td></tr>`).join("") || `<tr><td colspan="4">No tool events.</td></tr>`;
  const notificationRows = input.notifications.map((item) => `<tr><td>${escapeHtml(item.channel)}</td><td>${escapeHtml(item.priority)}</td><td>${escapeHtml(item.state)}</td><td>${escapeHtml(item.sentAt ? formatDate(item.sentAt, input.config.timezone) : item.lastError ?? "queued")}</td></tr>`).join("") || `<tr><td colspan="4">No notifications.</td></tr>`;
  const storedRecording = safeHttpsUrl(call.recordingUrl);
  const recording = input.surface === "owner" ? storedRecording?.replace("/admin/provider/", "/app/provider/") ?? null : storedRecording;
  const base = input.surface === "owner" ? "/app" : "/admin";
  if (input.surface !== "owner") {
    const words = (value: string): string => { const text = value.replace(/_/g, " "); return text.charAt(0).toUpperCase() + text.slice(1); };
    const eventTable = input.events.length === 0 ? `<p class="small">No tool events.</p>` : `<div class="tablewrap"><table class="stack"><thead><tr><th scope="col">Tool</th><th scope="col">Result</th><th scope="col">Time taken</th><th scope="col">Error</th></tr></thead><tbody>${input.events.map((event) => `<tr>${adminCell("Tool", escapeHtml(event.tool))}${adminCell("Result", escapeHtml(event.result))}${adminCell("Time taken", `${event.latencyMs} ms`)}${adminCell("Error", escapeHtml(event.redactedError ?? ""))}</tr>`).join("")}</tbody></table></div>`;
    const alertTable = input.notifications.length === 0 ? `<p class="small">No notifications.</p>` : `<div class="tablewrap"><table class="stack"><thead><tr><th scope="col">Channel</th><th scope="col">Priority</th><th scope="col">State</th><th scope="col">Sent</th></tr></thead><tbody>${input.notifications.map((item) => `<tr>${adminCell("Channel", escapeHtml(words(item.channel)))}${adminCell("Priority", escapeHtml(words(item.priority)))}${adminCell("State", escapeHtml(words(item.state)))}${adminCell("Sent", escapeHtml(item.sentAt ? formatDate(item.sentAt, input.config.timezone) : item.lastError ?? "Queued"))}</tr>`).join("")}</tbody></table></div>`;
    const body = `<div class="grid"><article><h2>Outcome</h2><p>${escapeHtml(callOutcomeWords(call.outcome))}</p></article><article><h2>Priority</h2><p>${callPriorityBadge(call)}</p></article><article><h2>Booking</h2><p>${escapeHtml(input.booking ? words(input.booking.status) : "None")}</p></article></div>${input.callbackTask ? `<section><h2>Owned callback</h2><p>${escapeHtml(input.callbackTask.ownerRef)}, due ${escapeHtml(formatDate(input.callbackTask.dueAt, input.config.timezone))}. ${escapeHtml(input.callbackTask.reason)}</p></section>` : ""}<div class="grid two"><article><h2>Caller</h2><dl class="detail"><dt>Phone</dt><dd>${escapeHtml(call.fields.callbackNumber ?? call.fromNumber)}</dd><dt>Address</dt><dd>${escapeHtml(call.fields.address ?? "Not confirmed")}</dd><dt>Category</dt><dd>${escapeHtml(call.fields.serviceCategory ?? "Not classified")}</dd><dt>Problem</dt><dd>${escapeHtml(call.fields.problemDescription || "Not captured")}</dd></dl></article><article><h2>Evidence</h2><dl class="detail"><dt>Verification gaps</dt><dd>${escapeHtml(call.qualityFlags.join(", ") || "None")}</dd><dt>Emergency evidence</dt><dd>${escapeHtml(call.emergency?.evidence.join(", ") || "None")}</dd><dt>Consent</dt><dd>${escapeHtml(words(call.consentState))}</dd><dt>Billing</dt><dd>${escapeHtml(words(call.billingDisposition))}${usageClass(call) === "short" ? " (under 15 seconds, not counted)" : ""}</dd><dt>Recording</dt><dd>${recording ? `<a href="${escapeHtml(recording)}" rel="noreferrer">Open recording</a>` : "Unavailable"}</dd></dl></article></div><section><h2>Transcript</h2><pre class="plain">${escapeHtml(call.transcript ?? "Transcript unavailable")}</pre></section><section><h2>Tool events</h2>${eventTable}</section><section><h2>Owner alerts</h2>${alertTable}</section>${input.canDelete === false ? "" : `<form method="post" action="${base}/calls/${encodeURIComponent(call.id)}/delete"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><h2>Delete call data</h2><p>This permanently removes the call record, transcript, recording, callback, tool events, notifications, and any customer record whose latest call is this one. Appointments already on your calendar stay on your calendar.</p><label class="check"><input name="confirm" type="checkbox" value="delete" required> I understand this cannot be undone.</label><button class="dangerbutton">Delete permanently</button></form>`}`;
    return adminPage({ title: "Call", heading: call.fields.callerName ?? "Unknown caller", sub: formatDate(call.startedAt, input.config.timezone), current: "dashboard", chrome: input.chrome, back: { href: "/admin", label: "Back to the dashboard" }, body });
  }
  return layout("Call", `<header><div><p class="eyebrow">${escapeHtml(formatDate(call.startedAt, input.config.timezone))}</p><h1>${escapeHtml(call.fields.callerName ?? "Unknown caller")}</h1></div><nav><a href="${base}">Calls</a></nav></header><main><section class="grid"><article><h2>Outcome</h2><p>${escapeHtml(call.outcome)}</p></article><article><h2>Priority</h2><p>${escapeHtml(call.emergency?.severity ?? "not classified")}</p></article><article><h2>Booking</h2><p>${escapeHtml(input.booking?.status ?? "none")}</p></article></section>${input.callbackTask ? `<section><h2>Owned callback</h2><p>${escapeHtml(input.callbackTask.ownerRef)} · due ${escapeHtml(formatDate(input.callbackTask.dueAt, input.config.timezone))} · ${escapeHtml(input.callbackTask.reason)}</p></section>` : ""}<section class="grid two"><article><h2>Caller</h2><dl><dt>Phone</dt><dd>${escapeHtml(call.fields.callbackNumber ?? call.fromNumber)}</dd><dt>Address</dt><dd>${escapeHtml(call.fields.address ?? "Not confirmed")}</dd><dt>Category</dt><dd>${escapeHtml(call.fields.serviceCategory ?? "Not classified")}</dd><dt>Problem</dt><dd>${escapeHtml(call.fields.problemDescription || "Not captured")}</dd></dl></article><article><h2>Evidence</h2><dl><dt>Verification gaps</dt><dd>${escapeHtml(call.qualityFlags.join(", ") || "None")}</dd><dt>Emergency evidence</dt><dd>${escapeHtml(call.emergency?.evidence.join(", ") || "None")}</dd><dt>Consent</dt><dd>${escapeHtml(call.consentState)}</dd><dt>Billing</dt><dd>${escapeHtml(call.billingDisposition)}${usageClass(call) === "short" ? " (under 15 seconds, not counted)" : ""}</dd><dt>Recording</dt><dd>${recording ? `<a href="${escapeHtml(recording)}" rel="noreferrer">Open recording</a>` : "Unavailable"}</dd></dl></article></section><section><h2>Transcript</h2><pre>${escapeHtml(call.transcript ?? "Transcript unavailable")}</pre></section><section><h2>Tool events</h2><div class="table"><table><tbody>${eventRows}</tbody></table></div></section><section><h2>Owner alerts</h2><div class="table"><table><tbody>${notificationRows}</tbody></table></div></section>${input.canDelete === false ? "" : `<form method="post" action="${base}/calls/${encodeURIComponent(call.id)}/delete"><input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}"><h2>Delete call data</h2><p>This permanently removes the call record, transcript, recording, callback, tool events, notifications, and any customer record whose latest call is this one. Appointments already on your calendar stay on your calendar.</p><label class="check"><input name="confirm" type="checkbox" value="delete" required> I understand this cannot be undone.</label><button class="dangerbutton">Delete permanently</button></form>`}</main>`);
}

const READINESS_WORDS: Record<ActivationReport["checks"][number]["status"], { label: string; tone: AdminTone }> = {
  pass: { label: "Pass", tone: "ok" },
  warn: { label: "Warning", tone: "warn" },
  block: { label: "Blocked", tone: "bad" },
};

export function renderReadiness(report: ActivationReport, config: BusinessConfig, chrome?: AdminChrome): string {
  const rows = report.checks.map((item) => `<tr id="check-${escapeHtml(item.id)}">${adminCell("Status", adminBadge(READINESS_WORDS[item.status].label, READINESS_WORDS[item.status].tone))}${adminCell("Check", `<strong>${escapeHtml(item.label)}</strong>`)}${adminCell("Evidence", escapeHtml(item.detail))}</tr>`).join("");
  const note = `Runtime mode: ${escapeHtml(report.mode.replace(/_/g, " "))}. Service state: ${config.paused ? "paused" : "enabled"}. Warnings remain visible but do not turn a proven live system into NO-GO.`;
  const gate = activationGate(report, note, { go: "First-customer gate passed", nogo: (count) => count === 1 ? "1 blocking requirement" : `${count} blocking requirements` }, false);
  return adminPage({ title: "Readiness", heading: "Readiness", sub: "Commercial activation", current: "readiness", chrome, body: `${gate}<section aria-labelledby="checks-title"><h2 id="checks-title">Activation checks</h2><div class="tablewrap"><table class="stack bare"><thead><tr><th scope="col">Status</th><th scope="col">Check</th><th scope="col">Evidence</th></tr></thead><tbody>${rows}</tbody></table></div></section>` });
}

export function renderSimulator(results: SimulationResult[] | null, csrf: string, chrome?: AdminChrome): string {
  const options = SIMULATION_SCENARIOS.map(([id, label]) => `<option value="${id}">${escapeHtml(label)}</option>`).join("");
  const output = results === null ? "" : `<section aria-labelledby="results-title"><h2 id="results-title">${results.every((item) => item.passed) ? "All selected scenarios passed" : "One or more scenarios failed"}</h2><div class="tablewrap"><table class="stack"><thead><tr><th scope="col">Result</th><th scope="col">Scenario</th><th scope="col">Expected</th><th scope="col">Observed</th></tr></thead><tbody>${results.map((item) => `<tr>${adminCell("Result", adminBadge(item.passed ? "PASS" : "FAIL", item.passed ? "ok" : "bad"))}${adminCell("Scenario", `<strong>${escapeHtml(item.label)}</strong>`)}${adminCell("Expected", escapeHtml(item.expected))}${adminCell("Observed", escapeHtml(item.observed))}</tr>`).join("")}</tbody></table></div></section>`;
  return adminPage({ title: "Simulator", heading: "Launch simulator", sub: "Credential-free test bench", current: "simulator", chrome, body: `<section><p>Runs synthetic data in an isolated in-memory store. It never calls Telnyx, Google, or the production database.</p><form method="post" action="/admin/simulator"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><div class="field narrowfield"><label for="sim-scenario">Scenario</label><select id="sim-scenario" name="scenario"><option value="all">Run all 15 launch scenarios</option>${options}</select></div><button>Run simulator</button></form></section>${output}` });
}

/** Google's policy that the Limited Use statement on the Privacy page points to. */
export const GOOGLE_USER_DATA_POLICY_URL = "https://developers.google.com/terms/api-services-user-data-policy";
const GOOGLE_PERMISSIONS_URL = "https://myaccount.google.com/permissions";

/** Every outside company that handles Call Otto data (src/adapters, src/http/posthog-proxy.ts). Keep in step with the code. */
const SERVICE_PROVIDERS: ReadonlyArray<readonly [name: string, role: string]> = [
  ["Telnyx", "phone numbers, answering calls with the AI voice assistant, transcripts and recordings, text messages, and automated owner calls"],
  ["Google", "Google Calendar, only for people who connect it (see Google Calendar data)"],
  ["Google Maps Platform (Places)", "turning what a caller says about a location into a street address"],
  ["Stripe", "subscription payments. Card details go straight to Stripe; Call Otto never sees or stores full card numbers"],
  ["Resend", "account email"],
  ["Railway", "hosting for the app and its database"],
  ["PostHog", "product analytics and error tracking (see Analytics)"],
  ["Meta", "the Meta Pixel and Conversions API, to measure which ads lead to sign-ups (see Ad measurement)"],
  ["Browser push services (Apple, Google, Mozilla or Microsoft, depending on the device)", "delivering encrypted app notifications to phones where the owner turns them on"],
];

/** What Google's OAuth verification asks a privacy policy to say about Google user data, for the two Calendar scopes we request. */
function googleCalendarPrivacyHtml(support: string): string {
  return `<h2 id="google-calendar">Google Calendar data</h2><p>Connecting Google Calendar is optional. An owner or team member connects it in Settings and approves access on Google's own consent screen. Call Otto asks for two Google permissions and no others, and it connects only when both are allowed:</p><ul><li><strong>Free/busy times</strong> (calendar.freebusy). Call Otto checks when the connected calendar is busy, so the assistant offers callers only open times. This shows busy periods, not event titles, details or guests.</li><li><strong>Events on calendars you own</strong> (calendar.events.owned). When a caller books a job, Call Otto adds it to your own calendar with the caller's name, callback number, address and problem. It reads back only the events it created, to confirm each booking. It does not read, change or delete any other events.</li></ul><p><strong>How it is used.</strong> Call Otto uses Google user data only to check availability and to add booked jobs. It does not sell Google user data, use it for advertising, or use it to develop, improve or train AI or machine learning models. The only part that leaves Call Otto is the open times the assistant offers on a call, which pass through our voice provider, Telnyx, so the caller can hear them. Call Otto staff do not read Google user data unless the owner asks us to for support, it is needed for security, or the law requires it.</p><p><strong>Storage and protection.</strong> Call Otto keeps Google's access grant (a refresh token) encrypted with AES-256 in its database. It never stores the calendar's busy times. Call Otto connects to Google over HTTPS. The open times offered on a call and the id of each event Call Otto created are saved with that call's record.</p><p><strong>Retention and deletion.</strong> Those call details follow the retention period below and are deleted with the call. Jobs added to the calendar stay there until the owner removes them. The access grant is deleted when the account is deleted, when a teammate is removed, and the next time Call Otto tries to use it after access was removed.</p><p><strong>Disconnecting.</strong> Remove Call Otto's access anytime at <a href="${GOOGLE_PERMISSIONS_URL}">myaccount.google.com/permissions</a>. Call Otto then stops checking and adding to that calendar. You can also ask ${support} to disconnect it, or delete your account in Settings.</p><p>Call Otto's use and transfer of information received from Google APIs to any other app will adhere to the <a href="${GOOGLE_USER_DATA_POLICY_URL}">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>`;
}

/**
 * Privacy and Terms as documents: the site's own top bar and footer, a short contents list, and lines a readable
 * length (a 37rem column is about 70 characters of 17px text). Layout and type only: every word of the page comes
 * from its renderer, unchanged.
 */
const LEGAL_STYLES = `.legal{display:grid;grid-template-columns:200px minmax(0,37rem);gap:0 72px;justify-content:center;align-items:start;padding-block:64px 96px}.legal-head{grid-column:2;display:flex;align-items:flex-end;justify-content:space-between;gap:24px;padding-bottom:28px;border-bottom:1px solid var(--line)}.legal-head .eyebrow{margin:0 0 12px;font-size:12px;font-weight:800;letter-spacing:.12em;text-transform:uppercase}.legal-head h1{margin:0;font-size:42px;font-weight:800;letter-spacing:-.045em;line-height:1.05}.legal-head a{display:inline-flex;align-items:center;min-height:44px;font-size:15px;font-weight:650}.legal-toc{grid-column:1;grid-row:1/span 2;position:sticky;top:24px;max-height:calc(100vh - 48px);overflow-y:auto;font-size:15px;line-height:1.35}.legal-toc p{margin:6px 0 12px;font-size:12px;font-weight:800;letter-spacing:.12em;text-transform:uppercase}.legal-toc ul{list-style:none;margin:0;padding:0;border-left:1px solid var(--line)}.legal-toc a{display:flex;align-items:center;min-height:44px;padding:4px 0 4px 16px;text-decoration:none}.legal-toc a:hover{text-decoration:underline}.legal-body{grid-column:2;font-size:17px;line-height:1.65}.legal-body h2{margin:44px 0 10px;font-size:21px;font-weight:750;letter-spacing:-.02em;line-height:1.3;scroll-margin-top:24px}.legal-body h2:first-child{margin-top:36px}.legal-body p{margin:0 0 16px}.legal-body ul{margin:0 0 16px;padding-left:22px}.legal-body li{margin-bottom:8px;padding-left:4px}.legal-body strong{font-weight:700}.legal-body a{color:var(--blue);text-decoration-thickness:1px}.legal-body a:hover{text-decoration-thickness:2px}.legal+footer{border-top:1px solid var(--line)}@media(max-width:900px){.legal{grid-template-columns:minmax(0,37rem);padding-block:44px 72px}.legal-head,.legal-body,.legal-toc{grid-column:1}.legal-toc{grid-row:auto;position:static;max-height:none;overflow:visible;margin-top:28px;padding-bottom:20px;border-bottom:1px solid var(--line)}.legal-toc ul{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 20px;border-left:0}.legal-toc a{padding:4px 0}.legal-body h2:first-child{margin-top:32px}}@media(max-width:640px){.legal{padding-block:32px 56px}.legal-head h1{font-size:34px}.legal-body{font-size:16px}.legal-body h2{margin-top:36px;font-size:20px}}`;

/** Every section heading gets an id (kept where it already has one) so the contents list can link to it. */
function legalSections(body: string): { html: string; contents: Array<{ id: string; title: string }> } {
  const contents: Array<{ id: string; title: string }> = [];
  const html = body.replace(/<h2(?: id="([^"]+)")?>(.*?)<\/h2>/g, (_match, existing: string | undefined, title: string) => {
    const base = existing ?? title.replace(/<[^>]+>|&[a-z0-9#]+;/gi, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    let id = base;
    for (let copy = 2; contents.some((item) => item.id === id); copy += 1) id = `${base}-${copy}`;
    contents.push({ id, title });
    return `<h2 id="${id}">${title}</h2>`;
  });
  return { html, contents };
}

function legalDocument(page: { title: string; path: string; description: string; heading: string; eyebrow: string; other: { href: string; label: string }; body: string }): string {
  const { html, contents } = legalSections(page.body);
  const list = contents.map((item) => `<li><a href="#${item.id}">${item.title}</a></li>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${ICON_LINKS}<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="${escapeHtml(page.description)}"><title>${escapeHtml(page.title)} · Call Otto</title>${seoHead({ path: page.path, title: `${page.title} · Call Otto`, description: page.description })}<style>${SITE_CHROME_STYLES}${LEGAL_STYLES}</style></head><body><a class="skip" href="#main">Skip to content</a>${siteHeader("/")}<div class="legal wrap"><header class="legal-head"><div><p class="eyebrow">${escapeHtml(page.eyebrow)}</p><h1>${page.heading}</h1></div><a href="${page.other.href}">${page.other.label}</a></header><nav class="legal-toc" aria-label="Contents"><p>Contents</p><ul>${list}</ul></nav><main id="main" class="legal-body">${html}</main></div>${SITE_FOOTER}</body></html>`;
}

export function renderPrivacy(config: BusinessConfig): string {
  const support = supportContactHtml();
  const providers = SERVICE_PROVIDERS.map(([name, role]) => `<li><strong>${escapeHtml(name)}</strong>: ${escapeHtml(role)}.</li>`).join("");
  return legalDocument({ title: "Privacy", path: "/privacy", description: `How Call Otto, made by ${COMPANY.legalName}, handles owner and caller data.`, heading: "Privacy notice", eyebrow: config.businessName, other: { href: "/terms", label: "Terms" }, body: `<h2>Who we are</h2><p>${companyStatementHtml()}</p><h2>What is collected</h2><p>Owner accounts store encrypted contact and business settings plus a one-way password hash. The call service may store caller phone number, name, service address, problem description, transcript, recording link, call outcome, booking evidence, and notification status.</p><h2>Who processes it</h2><p>The configured voice, telephony/SMS, calendar, hosting, database, and payment providers process only the data needed for their role. The service does not sell caller or owner data. It shares limited sign-up details with Meta to measure its own ads (see <a href="#ad-measurement">Ad measurement</a>).</p><p>These are the service providers Call Otto uses:</p><ul>${providers}</ul>${googleCalendarPrivacyHtml(support)}<h2>Email</h2><p>Call Otto sends account email (password resets, call and booking notifications, an optional weekly summary, and usage, billing and service messages) through Resend, from a callotto.co address. It goes to the account email and may include the caller details the owner needs to follow up. Call Otto does not email callers. Ask ${support} to stop emails.</p><h2>Analytics</h2><p>Call Otto uses PostHog to count visits, see how the app is used, and catch errors. On the public site, analytics store nothing in your browser and record no sessions. In the owner app, PostHog may record sessions with all text and typed input masked and call screens hidden. Call Otto removes emails and phone numbers from analytics events. Analytics use an account id, never an email or phone number. Caller details and Google user data are never sent to PostHog.</p><h2 id="ad-measurement">Ad measurement</h2><p>Call Otto uses the Meta Pixel and Meta's Conversions API to measure which of its ads lead to sign-ups. The Pixel runs on the public home and sign-up pages and on the page shown after a plan is bought on the website, and Meta may set its own cookie there. When a shop that signed up on the website buys a plan, Call Otto tells Meta once, with the account email sent hashed (as a scrambled code, not the address itself), which Meta uses to match it to its own accounts, the shop's plan price, the ad click and browser ids Meta set, and the IP address and browser type used to sign up. Sign-ups made in the Call Otto phone app are never shared with Meta. Caller details and Google user data are never sent to Meta. If your browser sends a Global Privacy Control signal, the Pixel does not load and nothing about your sign-up is shared with Meta.</p><h2>SMS consent data</h2><p>Phone numbers and SMS opt-in or consent records are not sold, rented, or shared with third parties or affiliates for marketing or promotional purposes. They are shared only with service providers that must process them to operate the requested messaging service.</p><h2>Retention and deletion</h2><p>Call records are kept until the shop deletes them or closes its account, and a shop can ask us to delete them at any time. When a subscription is cancelled, its call records are deleted ${config.dataRetentionDays} days after it ends. The owner can delete a call immediately from its protected detail page. Appointments written to the owner's Google Calendar are kept in that calendar and managed by the owner; deleting a call record does not remove them. Contact ${support} for access, correction, export, or deletion requests.</p><h2>Recordings</h2><p>Calls answered for the business are transcribed so the owner can follow up. A call is recorded only if the business has turned on call recordings, a paid add-on; the greeting then tells the caller that calls are recorded, and the recording is deleted after 90 days, or sooner with the call or the account. If a call is transferred to the business, the caller may hear a short recording notice first. If a caller objects to being recorded, that call's recording is deleted after the call.</p><h2>Changes</h2><p>Updated December 5, 2026. If Call Otto changes how it uses Google user data, this page will be updated and owners will be told by email before the change applies.</p>` });
}

export function renderSupport(config: BusinessConfig): string {
  const support = supportContactHtml();
  return legalDocument({ title: "Support", path: "/support", description: `How to reach Call Otto support, made by ${COMPANY.legalName}, and how to delete your account.`, heading: "Support", eyebrow: config.businessName, other: { href: "/privacy", label: "Privacy" }, body: `<h2>Contact us</h2><p>${support}. Tell us your shop name and what you need help with.</p><h2>Delete your account</h2><p>In the Call Otto app, go to Settings &gt; Your data &gt; Delete your account. This cancels your plan and deletes your calls, transcripts, recordings and settings. Jobs on your calendar stay there. If you signed in with Apple, you can also remove Call Otto from your Apple sign-ins on your iPhone under Settings &gt; your name &gt; Sign in with Apple.</p><p>If you can't get into the app, email or call us (details above) and we will delete it for you.</p>` });
}

export function renderTerms(config: BusinessConfig, plans: Plan[] = []): string {
  const support = supportContactHtml();
  const overage = perCall(plans[0]?.overageCentsPerCall ?? config.overageCentsPerCall);
  const planList = plans.length
    ? plans.map((plan) => `${escapeHtml(plan.label)} is ${money(plan.priceCents)} per month and includes ${plan.includedCalls} answered calls`).join("; ")
    : `The plan is ${money(config.flatMonthlyPriceCents)} per month and includes ${config.includedCalls} answered calls`;
  const intro = plans.some((plan) => plan.firstMonthCents < plan.priceCents) ? ` Limited time: the first month of every plan is half price (a one-time discount on the whole first invoice).` : "";
  const addOns = plans.filter((plan) => plan.unlimited);
  const unlimited = addOns.length
    ? `<h2>${ADDON_NAME} add-on</h2><p>This section applies only to shops that already have ${ADDON_NAME}; it is not available to new shops and cannot be added. Its monthly price stays what it is: ${addOns.map((plan) => `${escapeHtml(plan.label)} plus ${money(plan.unlimited!.addOnCents)} per month (${money(plan.unlimited!.priceCents)} in total)`).join("; ")}. The owner can turn it off in Settings at any time; turning it off is prorated by Stripe, and once off it cannot be turned back on. While it is on, no extra-call charge applies to counted calls up to ${FAIR_USE_MULTIPLIER} times the plan’s included calls in a billing period. Each counted call beyond that is ${overage}. Calls answered while the add-on was off count against the plan’s included calls as usual.</p>`
    : "";
  const pricing = `<h2>Pricing and usage</h2><p>${planList}.${intro} There is no free trial: the first month is charged at checkout. A call counts toward the plan only when Call Otto answers it, it is not spam, and it lasts at least 15 seconds. Each counted call beyond the plan’s included calls is ${overage}; extra calls are shown in the owner dashboard as they happen and billed on a separate invoice after the billing period ends. A plan’s monthly answered calls are shared by everyone on the team; adding teammates does not add calls. Plans can be changed in Settings; Stripe prorates the difference. Customer-facing SMS is disabled unless the shop’s carrier registration is approved.</p>${unlimited}<h2>Lead guarantee</h2><p>${escapeHtml(LEAD_GUARANTEE)} A real lead is an answered, non-spam call of at least 15 seconds in which Call Otto captured the caller’s name and a description of the problem, or that created a booking or callback task. The refund covers the first month’s charge, can be requested from day 30 to day 37 after the first payment (in the app, or by replying to the receipt), and applies once per shop. The subscription continues unless the owner cancels it.</p>`;
  return legalDocument({ title: "Terms", path: "/terms", description: `Service terms for Call Otto, an AI answering service made by ${COMPANY.legalName}.`, heading: "Service terms", eyebrow: config.businessName, other: { href: "/privacy", label: "Privacy" }, body: `<h2>Who we are</h2><p>${companyStatementHtml()}</p><h2>Scope</h2><p>This service is an AI-assisted receptionist. It is not emergency dispatch, a licensed trade professional, or a guarantee that an appointment is booked. Only a verified system write and explicit confirmation count as booked.</p><h2>Owner authorization</h2><p>By creating an account, activating service, or paying for a subscription, the owner authorizes Call Otto and its service providers to answer eligible calls with an automated assistant and to record and transcribe those calls. Call recording, monitoring and caller-notice rules vary by state. Call Otto offers an optional recording notice; the owner decides whether to use it, is solely responsible for giving any notice and obtaining any consent their callers' jurisdictions require, and agrees to indemnify and hold Call Otto harmless from claims arising from that choice.</p><h2>Caller recordings</h2><p>If a caller objects to being recorded, the recording of that call is deleted after the call; the transcript of the request is kept so the owner can follow up.</p>${pricing}<h2>Account text notifications</h2><p>Call Otto, a product of Dutchworks LLC, sends account notifications (new-call, urgent-call and booking notifications, an optional daily recap, and service messages) by text to the owner number that opted in. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help. Contact ${support} for help.</p><h2>Other account notifications</h2><p>Call Otto also sends account notifications by app notification to phones where the owner turns them on, by email to the account email, and, for emergency calls, by an automated call to the owner mobile number (see Automated emergency calls). Turn app notifications off in Settings on each phone; ask ${support} to stop emails.</p><h2>Automated emergency calls</h2><p>Only if the owner agrees (an unchecked box at signup, or a switch in Settings), Call Otto by Dutchworks LLC calls the owner mobile number with an automated, artificial-voice message when a caller has an emergency or life-safety problem. Each call reads a short summary and is limited to emergencies, at most three an hour. Agreeing is not a condition of purchase. To stop, press 9 during any of these calls, turn the switch off in Settings, or contact ${support}. We record when and how the owner agreed.</p><h2>Google Calendar</h2><p>Connecting Google Calendar is optional. By connecting it, the owner or team member authorizes Call Otto to check when that calendar is busy and to add booked jobs to it, as described in the <a href="/privacy">Privacy notice</a>. Remove access anytime at <a href="${GOOGLE_PERMISSIONS_URL}">myaccount.google.com/permissions</a> or through ${support}. Jobs already added stay on the calendar.</p><h2>Cancellation and support</h2><p>Cancel anytime in the app: Settings → Plan and billing, then Cancel plan. Pause anytime in Settings. You can also cancel or pause through ${support}. Pausing rejects new provider traffic; data follows the published retention/deletion process.</p><h2>Availability</h2><p>Voice, carrier, SMS, calendar, and hosting providers can fail. The product records failures and creates follow-up work, but it cannot guarantee uninterrupted delivery.</p>` });
}

export function renderPrompt(config: BusinessConfig, publicBaseUrl: string, voice?: string, chrome?: AdminChrome): string {
  return adminPage({ title: "Telnyx setup", heading: "Telnyx assistant configuration", sub: "Provider setup", current: "prompt", chrome, body: `<section><p>This is the exact idempotent assistant update generated from the owner configuration. Apply it with <code>npm run configure:telnyx -- --apply</code>; never paste secrets into this page.</p><pre>${escapeHtml(JSON.stringify(buildTelnyxAssistantUpdate(config, publicBaseUrl, { voice }), null, 2))}</pre></section>` });
}

/** `head` adds tags for a page search engines should list (see seo.ts); call-back and form-result pages pass none. */
export function publicLayout(title: string, body: string, head = ""): string {
  body = `<style>
    .mascot-stage{position:relative;display:grid;place-items:center;min-height:430px}
    .mascot-stage img{display:block;width:min(100%,390px);height:auto;filter:drop-shadow(10px 10px 0 rgba(7,89,168,.14))}
    .mascot-bubble{position:absolute;top:4%;right:-4%;margin:0;background:var(--white);border:3px solid var(--blue);padding:11px 14px;box-shadow:4px 4px 0 var(--blue);font:900 14px/1.2 ui-sans-serif,system-ui,-apple-system,sans-serif;transform:rotate(2deg)}
    .mini-receipt{position:absolute;left:-3%;bottom:2%;display:grid;gap:4px;width:min(280px,78%);background:var(--yellow);border:3px solid var(--blue);padding:14px;box-shadow:6px 6px 0 var(--blue);transform:rotate(-2deg);font:800 14px/1.25 ui-sans-serif,system-ui,-apple-system,sans-serif}
    .mini-receipt span{font-weight:600}
    .ticker .ticker-track{display:flex;min-width:max-content;width:max-content;padding:0;animation:marquee 56s linear infinite;will-change:transform}
    .ticker-track span{display:block;flex:none;min-width:max-content;padding:14px 0;font:900 15px/1 ui-sans-serif,system-ui,-apple-system,sans-serif;letter-spacing:.08em}
    .publicform fieldset{margin:0 0 28px;padding:0 0 8px;border:0;border-bottom:2px solid rgba(7,89,168,.28)}
    .publicform fieldset:last-child{margin-bottom:0;padding-bottom:0;border-bottom:0}
    .publicform legend{display:flex;align-items:center;gap:10px;width:100%;margin:0 0 22px;padding:0;color:var(--blue);font:900 20px/1.2 ui-sans-serif,system-ui,-apple-system,sans-serif}
    .publicform legend span{display:grid;place-items:center;width:30px;height:30px;border-radius:50%;background:var(--blue);color:white;font-size:13px}
    .form-reassurance{margin:0 0 22px;padding:13px 14px;border:2px solid var(--blue);background:var(--white);font:700 14px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif}
    .publicform.is-enhanced fieldset{display:none;margin:0;padding:0;border:0}
    .publicform.is-enhanced fieldset.active{display:block}
    .wizard-progress{display:grid;gap:8px;max-width:920px;margin:0 auto 14px;font:800 13px/1.2 ui-sans-serif,system-ui,-apple-system,sans-serif}
    .wizard-progress i{display:block;height:6px;background:rgba(7,89,168,.16);overflow:hidden}
    .wizard-progress i b{display:block;width:var(--progress);height:100%;background:var(--blue);transition:width .2s ease}
    .wizard-actions{display:flex;justify-content:space-between;gap:14px;margin-top:8px}
    .wizard-actions .wizard-back{background:var(--white);color:var(--blue);box-shadow:none}
    .faq details{border-top:2px solid var(--blue);padding:20px 0}
    .faq details:last-child{border-bottom:2px solid var(--blue)}
    .faq summary{cursor:pointer;font:900 20px/1.2 ui-sans-serif,system-ui,-apple-system,sans-serif}
    .faq details p{max-width:760px}
    @media(max-width:800px){.mascot-stage{min-height:380px}.mascot-bubble{right:0}.mini-receipt{left:0}}
    @media(prefers-reduced-motion:reduce){.ticker .ticker-track{animation:none}}
  </style>${body}<script src="/assets/signup-wizard.js" defer></script>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${ICON_LINKS}<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#f1efe7"><meta name="description" content="An AI receptionist for local trade and home-service shops that handles missed and after-hours calls."><title>${escapeHtml(title)} · Call Otto</title>${head}<style>:root{color-scheme:light;--blue:#0759a8;--yellow:#e7f34b;--red:#e53221;--red-strong:#b42318;--error-ink:#a41d12;--paper:#f1efe7;--ink:#073f77;--white:#fffef8;--field-ink:#0a2540;--line:#0759a8;--shadow:6px 6px 0 var(--blue)}*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;color:var(--ink);background-color:var(--paper);background-image:radial-gradient(rgba(7,89,168,.07) .7px,transparent .8px),linear-gradient(90deg,rgba(255,255,255,.24),rgba(7,89,168,.025));background-size:5px 5px,100% 100%;font:17px/1.42 Georgia,"Times New Roman",serif}.announcement{background:var(--red-strong);color:white;text-align:center;text-transform:uppercase;letter-spacing:.05em;font:800 13px/1.2 ui-sans-serif,system-ui,-apple-system,sans-serif;padding:11px 16px}.announcement span{display:inline-block;margin-left:10px}.publicnav,.publicmain{max-width:1240px;margin:auto;padding-left:28px;padding-right:28px}.publicnav{display:flex;align-items:center;justify-content:space-between;gap:24px;padding-top:24px;padding-bottom:18px;border-bottom:2px solid var(--blue)}.publicnav nav{display:flex;gap:24px;align-items:center;font:700 15px/1.2 ui-sans-serif,system-ui,-apple-system,sans-serif}.publicnav a,.publicfooter a,.textlink{color:var(--blue);text-underline-offset:4px}.brand{font:italic 900 clamp(42px,7vw,82px)/.8 Georgia,"Times New Roman",serif;text-decoration:none;letter-spacing:-.07em;white-space:nowrap}.brand span{font-style:normal}.smallbrand{font-size:clamp(36px,5vw,58px)}.navbutton{background:var(--yellow);border:2px solid var(--blue);padding:11px 15px;text-decoration:none;box-shadow:3px 3px 0 var(--blue);text-transform:uppercase}.publichero{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(300px,.75fr);gap:clamp(36px,8vw,100px);align-items:center;padding:clamp(64px,10vw,130px) 0 80px}.eyebrow{font:900 13px/1.2 ui-sans-serif,system-ui,-apple-system,sans-serif;text-transform:uppercase;letter-spacing:.11em;margin:0 0 14px}.publichero h1,.formintro h1,.received h1{text-wrap:balance;font:900 clamp(52px,8.6vw,112px)/.88 ui-sans-serif,system-ui,-apple-system,sans-serif;letter-spacing:-.065em;margin:0;max-width:980px}.publichero h1 em{display:block;color:var(--red);font:italic 900 1.02em/.92 Georgia,"Times New Roman",serif;letter-spacing:-.055em}.lede{font-size:clamp(20px,2.2vw,29px);max-width:760px;margin:28px 0}.actions{display:flex;gap:20px;align-items:center;flex-wrap:wrap;margin:28px 0 18px}.button,.publicform button{display:inline-block;background:var(--yellow);color:var(--blue);border:2px solid var(--blue);box-shadow:var(--shadow);padding:15px 20px;text-decoration:none;text-transform:uppercase;font:900 14px/1 ui-sans-serif,system-ui,-apple-system,sans-serif;letter-spacing:.03em;cursor:pointer;transition:transform .16s,box-shadow .16s}.button:hover,.button:focus-visible,.publicform button:hover,.publicform button:focus-visible{transform:translate(3px,3px);box-shadow:3px 3px 0 var(--blue)}.button:focus-visible,.publicform button:focus-visible{outline:3px solid var(--field-ink);outline-offset:3px}.publicnav a:focus-visible,.publicmain a:focus-visible,.publicmain summary:focus-visible{outline:3px solid var(--field-ink);outline-offset:2px}.textlink{font-weight:700}.small{font-size:14px}.call-card{position:relative;background:var(--yellow);border:3px solid var(--blue);box-shadow:12px 12px 0 var(--blue);padding:24px;transform:rotate(2deg)}.call-top{font:900 12px/1.2 ui-sans-serif,system-ui,-apple-system,sans-serif;text-transform:uppercase;letter-spacing:.08em}.live-dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:var(--red);margin-right:7px}.caller{font:900 clamp(28px,4vw,48px)/1 ui-sans-serif,system-ui,-apple-system,sans-serif;letter-spacing:-.04em;margin:30px 0}.call-card dl{margin:0;border-top:2px solid var(--blue)}.call-card dl div{display:flex;justify-content:space-between;gap:20px;border-bottom:2px solid var(--blue);padding:10px 0}.call-card dt{font-weight:700}.call-card dd{margin:0;text-align:right}.call-stamp{display:inline-block;margin:28px 0 0;border:3px solid var(--red);color:var(--red);font:900 16px/1 ui-sans-serif,system-ui,-apple-system,sans-serif;padding:8px 10px;transform:rotate(-5deg)}.ticker{overflow:hidden;border-block:3px solid var(--blue);background:var(--blue);color:var(--yellow);margin-inline:calc(50% - 50vw);white-space:nowrap}.ticker div{display:inline-block;min-width:200%;padding:14px 0;font:900 15px/1 ui-sans-serif,system-ui,-apple-system,sans-serif;letter-spacing:.08em;animation:marquee 26s linear infinite}@keyframes marquee{to{transform:translateX(-50%)}}.publicsection{padding:clamp(70px,10vw,130px) 0;border-bottom:2px solid var(--blue)}.publicsection>h2,.rules h2,.steps h2{font:900 clamp(40px,6vw,76px)/.95 ui-sans-serif,system-ui,-apple-system,sans-serif;letter-spacing:-.055em;max-width:940px;margin:0 0 46px}.feature-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:22px}.feature-grid article{min-height:310px;background:var(--white);border:3px solid var(--blue);padding:24px;box-shadow:8px 8px 0 var(--blue)}.feature-grid article.yellow{background:var(--yellow);transform:rotate(-1deg)}.feature-grid article.red{background:var(--red);color:white;transform:rotate(1.2deg)}.number{display:block;font:900 15px/1 ui-sans-serif,system-ui,-apple-system,sans-serif;margin-bottom:80px}.feature-grid h3{font:900 clamp(30px,4vw,48px)/1 ui-sans-serif,system-ui,-apple-system,sans-serif;letter-spacing:-.045em;margin:0 0 14px}.feature-grid p{margin:0}.rules{display:grid;grid-template-columns:1fr 1fr;gap:clamp(40px,10vw,130px);align-items:center}.rules h2{margin:0}.rules div:last-child{font-size:clamp(20px,2.2vw,27px)}.steps ol{list-style:none;padding:0;margin:0;border-top:2px solid var(--blue)}.steps li{display:grid;grid-template-columns:1fr 1.3fr;gap:40px;padding:24px 0;border-bottom:2px solid var(--blue)}.steps strong{font:900 clamp(22px,3vw,34px)/1.1 ui-sans-serif,system-ui,-apple-system,sans-serif}.pricing{display:grid;grid-template-columns:1fr 1fr;gap:clamp(40px,10vw,130px);align-items:center;background:var(--yellow);margin-inline:calc(50% - 50vw);padding-left:max(28px,calc((100vw - 1184px)/2));padding-right:max(28px,calc((100vw - 1184px)/2))}.pricing h2{font:900 clamp(70px,10vw,132px)/.8 ui-sans-serif,system-ui,-apple-system,sans-serif;letter-spacing:-.075em;margin:0}.pricing h2 span{font-size:.18em;letter-spacing:0}.publicfooter{display:flex;justify-content:space-between;gap:24px;padding:32px 0 48px;font:700 14px/1.3 ui-sans-serif,system-ui,-apple-system,sans-serif}.publicfooter div{display:flex;gap:20px}.formpage{max-width:980px}.formintro,.received{padding:clamp(60px,9vw,120px) 0 45px}.formintro h1,.received h1{font-size:clamp(48px,8vw,96px)}.formintro>p:last-child,.received>p{font-size:21px;max-width:740px}.publicform{background:var(--yellow);border:3px solid var(--blue);box-shadow:12px 12px 0 var(--blue);padding:clamp(22px,5vw,48px);margin:0 0 80px}.grid{display:grid;gap:18px}.grid.two{grid-template-columns:repeat(2,1fr)}.publicform label{display:block;font:800 14px/1.3 ui-sans-serif,system-ui,-apple-system,sans-serif;margin-bottom:20px}.publicform input,.publicform textarea,.publicform select{display:block;width:100%;min-height:48px;margin-top:8px;padding:12px 14px;border:2px solid var(--blue);border-radius:0;background:#fff;color:var(--field-ink);caret-color:var(--field-ink);font:500 18px/1.35 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Inter,Arial,sans-serif;font-variant-numeric:lining-nums}.publicform input:-webkit-autofill{-webkit-text-fill-color:var(--field-ink);box-shadow:0 0 0 100px #fff inset}.publicform input::placeholder,.publicform textarea::placeholder{color:#5b6779;opacity:1}.publicform input:focus-visible,.publicform textarea:focus-visible,.publicform select:focus-visible{outline:3px solid var(--field-ink);outline-offset:2px}.publicform input[readonly]{background:#eef3f8}.publicform input[aria-invalid="true"],.publicform select[aria-invalid="true"]{border:3px solid var(--error-ink)}.publicform .hint{display:block;margin:6px 0 0;font:600 13px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif}.publicform .fielderror{display:block;margin:6px 0 0;color:var(--error-ink);font:800 14px/1.35 ui-sans-serif,system-ui,-apple-system,sans-serif}.publicform a{color:var(--blue)}.publicform .fielderror a{display:inline-flex;align-items:center;min-height:44px;white-space:nowrap}.publicform .small a{display:inline-flex;align-items:center;min-height:44px}.publicform textarea{min-height:110px}.publicform .check{display:flex;gap:10px;align-items:flex-start;font-weight:600}.publicform .check input{width:auto;min-height:0;margin:4px 0 0}.publicform button{background:var(--red-strong);color:white}.idp{display:grid;gap:12px}.idp a{display:flex;align-items:center;justify-content:center;gap:12px;min-height:48px;padding:10px 16px;border-radius:4px;background:#fff;text-decoration:none;font:600 16px/1.2 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}.idp a:hover{background:#f6f8fa}.idp a:focus-visible{outline:3px solid var(--field-ink);outline-offset:2px}.idp svg{flex:none;width:20px;height:20px}.idp .google{border:1px solid #747775;color:#1f1f1f}.idp .apple{border:1px solid #000;background:#000;color:#fff}.idp .apple:hover{background:#1f1f1f}.idp .microsoft{border:1px solid #747775;color:#1f1f1f}.ordivider{display:flex;align-items:center;gap:12px;margin:22px 0;font:800 13px/1 ui-sans-serif,system-ui,-apple-system,sans-serif;text-transform:uppercase;letter-spacing:.08em}.ordivider::before,.ordivider::after{content:"";flex:1;border-top:2px solid rgba(7,89,168,.35)}.verified{color:#0b6b3a}.verified a{color:var(--blue)}.formerror a{color:var(--error-ink)}.formerror p{margin:0}.formerror ul{margin:0;padding:0 0 0 20px}.formerror li+li{margin-top:6px}.trap{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}.formerror{background:#fff;border:3px solid var(--red);color:var(--error-ink);padding:16px;margin:0 0 22px;font:700 16px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif}.formerror:focus-visible{outline:3px solid var(--field-ink);outline-offset:2px}.received{max-width:900px;min-height:80vh}.received .button{margin-right:14px}.received .small{max-width:620px}.received .actions{align-items:flex-start;flex-direction:column}.formpage.authpage{max-width:560px}.authpage .formintro{padding:30px 0 22px}.authpage .formintro h1{font-size:clamp(36px,9.6vw,60px);line-height:.95;letter-spacing:-.05em}.authpage .formintro>p:last-child{font-size:18px;margin:14px 0 0;max-width:none;text-wrap:pretty}.authpage .formintro strong{overflow-wrap:anywhere}.authpage .lede{font-size:18px;margin:0 0 22px}.authpage .lede a{color:var(--blue);font-weight:700}.authpage .publicform{padding:24px;margin-bottom:24px}.publicform>p.hint{margin:12px 0 0;text-align:center}.authpage .publicform label{font-size:15px}.authpage .publicform input:not([type=checkbox]):not([type=radio]),.authpage .publicform select{min-height:52px}.authpage .publicform button{width:100%;min-height:56px;font-size:16px}.publicform .field{margin-bottom:18px}.publicform .field>label{margin:0}.pwfield{position:relative;margin-top:8px}.publicform .pwfield input{margin-top:0;padding-right:88px}.publicform .pwfield button.pwtoggle{position:absolute;top:4px;right:4px;bottom:4px;width:auto;min-width:72px;min-height:44px;padding:0 12px;background:#fff;color:var(--blue);border:0;box-shadow:none;transform:none;text-transform:none;letter-spacing:0;font:800 15px/1 ui-sans-serif,system-ui,-apple-system,sans-serif;text-decoration:underline;text-underline-offset:4px}.publicform .pwfield button.pwtoggle:hover{transform:none;box-shadow:none}.publicform .pwfield button.pwtoggle:focus-visible{outline-offset:-3px;transform:none}.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}.formpage.authpage{padding-bottom:24px}.authnote{margin:0 0 8px;padding-block:4px;text-align:center;text-wrap:balance;font:700 15px/1.4 ui-sans-serif,system-ui,-apple-system,sans-serif}.authnote a{display:inline-flex;align-items:center;min-height:44px;color:var(--blue)}.publicnav nav a{display:inline-flex;align-items:center;min-height:44px}.publicform button[aria-busy="true"]{cursor:progress}@media(max-width:800px){.publicnav{align-items:flex-start}.publicnav nav a:not(.navbutton){display:none}.publichero,.rules,.pricing{grid-template-columns:1fr}.publichero{padding-top:55px}.call-card{transform:none}.feature-grid{grid-template-columns:1fr}.feature-grid article.yellow,.feature-grid article.red{transform:none}.steps li{grid-template-columns:1fr;gap:10px}.grid.two{grid-template-columns:1fr}.publicfooter{flex-direction:column}.pricing{padding-top:70px;padding-bottom:70px}}@media(max-width:480px){.publicnav,.publicmain{padding-left:18px;padding-right:18px}.authpage .publicform{padding:20px 16px;box-shadow:8px 8px 0 var(--blue)}.brand{font-size:38px}.navbutton{padding:9px 10px;font-size:12px}.publichero h1{font-size:50px}.publicfooter div{flex-wrap:wrap}}@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}.ticker div{animation:none}.button,.publicform button{transition:none}}</style></head><body>${body}</body></html>`;
}

export function layout(title: string, body: string): string {
  body = `<style>
    .owner-app{--ink:#18181b;--muted:#71717a;--line:#e4e4e7;--paper:#fafafa;--accent:#2563eb;--danger:#b42318;display:grid;grid-template-columns:256px minmax(0,1fr);min-height:100dvh;background:var(--paper)}
    .app-content{min-width:0;background:var(--paper)}
    .app-sidebar{position:sticky;top:0;display:flex;flex-direction:column;height:100dvh;padding:12px 10px;border-right:1px solid var(--line);background:#fff}
    .app-mark{display:flex;align-items:center;gap:10px;padding:8px 8px 18px;color:var(--ink);text-decoration:none}
    .app-mark>span{display:grid;place-items:center;width:32px;height:32px;border-radius:8px;background:var(--ink);color:#fff;font-size:11px;font-weight:800;letter-spacing:.03em}
    .app-mark>strong{font-size:15px;font-weight:650}
    .app-sidebar nav{display:grid;gap:2px}
    .app-sidebar nav a,.sidebar-bottom a{display:flex;align-items:center;gap:10px;min-height:38px;padding:8px 10px;border-radius:7px;color:#52525b;font-size:14px;font-weight:500;text-decoration:none}
    .app-sidebar nav a:hover,.app-sidebar nav a:focus-visible,.sidebar-bottom a:hover,.sidebar-bottom a:focus-visible{background:#f4f4f5;color:var(--ink)}
    .app-sidebar nav a.active{background:#f4f4f5;color:var(--ink);font-weight:600}
    .app-sidebar nav a b{display:grid;place-items:center;min-width:20px;height:20px;margin-left:auto;border-radius:999px;background:var(--ink);color:white;font-size:10px}
    .app-sidebar svg,.mobile-app-nav svg{width:18px;height:18px;flex:none}
    .sidebar-bottom{display:grid;gap:2px;margin-top:auto;padding-top:10px;border-top:1px solid var(--line)}
    .app-header{position:sticky;top:0;z-index:40;width:100%;max-width:none;height:56px;margin:0;padding:0 24px;align-items:center;border-bottom:1px solid var(--line);background:rgba(255,255,255,.94);backdrop-filter:blur(12px)}
    .app-header>div:first-child{display:flex;align-items:center;gap:10px}
    .app-header .eyebrow{margin:0;padding-right:10px;border-right:1px solid var(--line);font-size:12px;font-weight:500;letter-spacing:0;text-transform:none}
    .app-header h1{font-size:15px;font-weight:600;line-height:1}
    .header-status{display:flex;align-items:center;padding:6px 10px;border:1px solid var(--line);border-radius:7px;background:#fff;font-size:12px;box-shadow:0 1px 2px rgba(0,0,0,.03)}
    .dashboard-main{width:100%;max-width:1540px;margin:0 auto;padding:24px 24px 48px}
    .demo-notice,.toast,.coach-tip{display:flex;align-items:center;gap:12px;border:1px solid var(--line);border-radius:9px;background:#fff;padding:10px 12px;margin-bottom:16px;box-shadow:0 1px 2px rgba(0,0,0,.02)}
    .demo-notice{background:#eff6ff;border-color:#bfdbfe;color:#1e3a8a}
    .demo-notice span,.coach-tip span{color:var(--muted)}
    .coverage-state{font-weight:650}
    .coverage-state i{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--danger);margin-right:7px}
    .coverage-state.on i{background:#16a34a}
    .overview-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;margin:0 0 20px!important;padding:0!important;border:0!important;border-radius:0!important;background:transparent!important}
    .overview-grid article{display:grid;grid-template-rows:auto 1fr auto;gap:8px;min-height:132px;margin:0;padding:20px;border:1px solid var(--line);border-radius:12px;background:linear-gradient(180deg,#fff 55%,#fafafa);box-shadow:0 1px 2px rgba(0,0,0,.03)}
    .overview-grid article>span,.overview-grid small{color:var(--muted);font-size:13px}
    .overview-grid article>strong{align-self:center;font-size:30px;font-weight:650;line-height:1.05;letter-spacing:-.025em;font-variant-numeric:tabular-nums}
    .overview-grid .coverage-state{font-size:24px}
    .setup-guide{background:#fff;border:1px solid var(--line);border-radius:9px;margin-bottom:16px;box-shadow:0 1px 2px rgba(0,0,0,.02)}
    .setup-guide summary{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:10px 12px;cursor:pointer;list-style:none;font-size:13px}
    .setup-guide summary::-webkit-details-marker{display:none}
    .setup-guide summary span:first-child{display:grid;gap:1px}
    .setup-guide summary small{color:var(--muted);font-weight:400}
    .setup-steps{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:11px 12px;border-top:1px solid var(--line);font-size:13px}
    .setup-steps>span{color:var(--muted)}
    .setup-steps .done{color:var(--accent);font-weight:650}
    .coach-tip{display:block;padding:0}
    .coach-tip summary{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;cursor:pointer;list-style:none;font-size:13px}
    .coach-tip summary::-webkit-details-marker{display:none}.coach-tip p{margin:0;padding:0 12px 11px;color:var(--muted);font-size:13px}
    .dashboard-shell{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(320px,.8fr);grid-template-areas:"inbox call" "recent activity" "recent usage";gap:20px;align-items:start}
    .dashboard-primary,.dashboard-side{display:contents}
    .inbox-panel{grid-area:inbox}.recent-panel{grid-area:recent}.call-preview{grid-area:call}.activity-panel{grid-area:activity}.usage-panel{grid-area:usage}
    .dashboard-main section{margin:0}
    .inbox-panel,.recent-panel,.call-preview,.activity-panel,.usage-panel,.workspace-panel{padding:0;overflow:visible;border:1px solid var(--line);border-radius:12px;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.03)}
    .section-heading{display:flex;align-items:center;justify-content:space-between;gap:20px;padding:16px 18px;margin:0;border-bottom:1px solid var(--line)}
    .section-heading .eyebrow{margin-bottom:2px;font-size:11px;font-weight:500;letter-spacing:0;text-transform:none}
    .section-heading h2{margin:0;font-size:16px;font-weight:600;letter-spacing:-.01em}
    .section-heading p{margin:4px 0 0;font-size:13px}
    .inbox-list,.recent-list{display:grid}
    .inbox-row{display:grid;grid-template-columns:38px minmax(0,1fr) auto;gap:12px;align-items:center;padding:12px 16px;border:0;border-bottom:1px solid var(--line);border-radius:0;margin:0;background:#fff}
    .inbox-row:last-child{border-bottom:0}
    .inbox-row:hover,.recent-row:hover{background:#fafafa}
    .inbox-row.urgent{box-shadow:inset 4px 0 0 var(--danger);background:#fff9f8}
    .inbox-copy{display:grid;gap:2px;min-width:0;color:var(--ink);text-decoration:none}
    .inbox-copy>span:not(.small){white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .inbox-title{display:flex;align-items:center;gap:8px}
    .task-check{width:30px;height:30px;border:1px solid #a1a1aa;border-radius:7px;padding:0;background:#fff;color:transparent;cursor:pointer}
    .task-check:hover,.task-check:focus-visible{border-color:var(--accent);color:var(--accent);background:#eff6ff}
    .task-check:disabled{cursor:not-allowed;opacity:.55}
    .row-actions{display:flex;align-items:center;justify-content:flex-end;gap:12px;font-size:12px}
    .row-actions>a,.action-menu>summary{white-space:nowrap}
    .inline-form{display:inline;margin:0;padding:0;border:0;background:transparent}
    .inline-form button{padding:8px 11px}
    .action-menu{position:relative}
    .action-menu summary{color:var(--accent);cursor:pointer;list-style:none}
    .action-menu summary::-webkit-details-marker{display:none}
    .action-menu form{position:absolute;z-index:20;right:0;top:28px;display:grid;min-width:140px;margin:0;padding:6px;border:1px solid var(--line);border-radius:8px;background:white;box-shadow:0 10px 24px rgba(0,0,0,.12)}
    .action-menu form button{background:white;color:var(--ink);text-align:left;padding:9px 10px}
    .action-menu form button:hover{background:var(--paper)}
    .queue-empty{display:grid;gap:4px;padding:28px;color:var(--muted)}
    .recent-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:11px 16px;border-bottom:1px solid var(--line);color:var(--ink);text-decoration:none}
    .recent-row:last-child{border-bottom:0}
    .recent-row.selected{background:#eff6ff;box-shadow:inset 3px 0 0 var(--accent)}
    .recent-row>span{display:grid;min-width:0}
    .recent-row small{color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:58ch}
    .recent-row time,.activity-panel time{color:var(--muted);font-size:12px;white-space:nowrap}
    .call-preview>.section-heading,.activity-panel>.section-heading{padding-bottom:12px}
    .call-preview>p,.call-preview>dl,.call-preview>.quick-actions,.call-preview>.transcript{margin-inline:18px}
    .call-problem{font-size:15px;font-weight:600;margin-top:16px}
    .compact-details{display:grid;grid-template-columns:72px 1fr;gap:6px 10px;padding-block:12px;border-block:1px solid var(--line)}
    .compact-details dt{color:var(--muted);font-weight:500}
    .compact-details dd{margin:0;overflow-wrap:anywhere}
    .quick-actions{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding-block:13px}
    .quick-actions .button{padding:9px 12px}
    .transcript{padding:10px 0 15px}
    .transcript summary{cursor:pointer;color:var(--accent);font-weight:650}
    .transcript p{max-height:180px;overflow:auto;color:var(--muted)}
    .activity-panel ul{list-style:none;margin:0;padding:0}
    .activity-panel li{display:flex;justify-content:space-between;gap:12px;padding:11px 16px;border-bottom:1px solid var(--line)}
    .activity-panel li:last-child{border-bottom:0}
    .usage-panel{display:grid;grid-template-columns:repeat(3,1fr)}
    .usage-panel>div{display:grid;gap:2px;padding:16px;border-right:1px solid var(--line)}
    .usage-panel>div:last-child{border-right:0}
    .usage-panel strong{font-size:20px}
    .usage-panel span{font-size:12px;color:var(--muted)}
    .info-tip{position:relative;display:inline}
    .info-tip summary{display:inline-grid;place-items:center;width:17px;height:17px;margin-left:3px;border:1px solid #9aaba0;border-radius:50%;cursor:pointer;list-style:none;font-size:11px;font-style:normal}
    .info-tip p{position:absolute;z-index:10;right:0;top:20px;width:220px;margin:0;padding:10px;border:1px solid var(--line);border-radius:8px;background:white;color:var(--ink);box-shadow:0 8px 22px rgba(20,34,27,.12)}
    .workspace-shell{display:grid;grid-template-columns:minmax(0,1fr) minmax(300px,360px);gap:20px;align-items:start}
    .workspace-panel{overflow:hidden}
    .workspace-side{display:grid;gap:20px}
    .pipeline-board{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;padding:16px;background:#fff}
    .pipeline-column{min-width:0;padding:0;border:1px solid var(--line);border-radius:10px;background:#f4f4f5}
    .pipeline-column>header,.calendar-day>header{display:flex;align-items:center;justify-content:space-between;gap:8px;max-width:none;margin:0;padding:10px 11px;border-bottom:1px solid var(--line);font-size:13px;font-weight:750}
    .pipeline-column>header strong{display:grid;place-items:center;min-width:22px;height:22px;border-radius:99px;background:white;font-size:11px}
    .pipeline-column>div{display:grid;gap:8px;padding:8px}
    .pipeline-card{display:grid;gap:6px;padding:11px;border:1px solid var(--line);border-radius:8px;background:#fff;color:var(--ink);text-decoration:none;box-shadow:0 1px 2px rgba(0,0,0,.04)}
    .pipeline-card:hover,.pipeline-card:focus-visible{border-color:#a1a1aa;box-shadow:0 4px 12px rgba(0,0,0,.07)}
    .pipeline-card.urgent{border-left:3px solid var(--danger)}
    .pipeline-card-top{display:flex;align-items:center;justify-content:space-between;gap:6px}
    .pipeline-card>span:not(.pipeline-card-top){display:-webkit-box;overflow:hidden;-webkit-box-orient:vertical;-webkit-line-clamp:2}
    .pipeline-card small,.pipeline-empty{color:var(--muted);font-size:12px}
    .pipeline-empty{margin:4px;padding:8px}
    .calendar-board{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:1px;background:var(--line);border-top:1px solid var(--line)}
    .calendar-day{min-width:0;min-height:220px;padding:0;border:0;border-radius:0;background:#fff}
    .calendar-day.today>header{box-shadow:inset 0 3px 0 var(--accent)}
    .calendar-day>header{display:grid;gap:0;justify-items:start;background:#fafafa}
    .calendar-day>header span{color:var(--muted);font-size:11px;text-transform:uppercase}
    .calendar-day>div{display:grid;gap:7px;padding:8px}
    .calendar-event{display:grid;gap:1px;padding:8px;border-left:3px solid var(--accent);border-radius:5px;background:#eff6ff;color:var(--ink);font-size:12px;text-decoration:none}
    .calendar-event span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .calendar-event small,.calendar-empty{color:var(--muted);font-size:11px}
    .calendar-empty{padding:4px}
    .toast{position:sticky;top:64px;z-index:30;justify-content:space-between;border-color:#bbf7d0;background:#f0fdf4}
    .mobile-app-nav{display:none}
    @media(max-width:1100px){.dashboard-shell,.workspace-shell{grid-template-columns:1fr}.dashboard-shell{grid-template-areas:"inbox" "call" "recent" "activity" "usage"}.pipeline-board{grid-template-columns:repeat(2,minmax(0,1fr))}.calendar-board{grid-template-columns:repeat(4,minmax(0,1fr))}}
    @media(max-width:900px){body{padding-bottom:76px}.owner-app{grid-template-columns:1fr}.app-sidebar{display:none}.mobile-app-nav{position:fixed;z-index:60;display:grid;grid-template-columns:repeat(4,1fr);left:0;right:0;bottom:0;padding:5px max(8px,env(safe-area-inset-right)) calc(5px + env(safe-area-inset-bottom)) max(8px,env(safe-area-inset-left));background:rgba(255,255,255,.97);border-top:1px solid var(--line);backdrop-filter:blur(12px)}.mobile-app-nav a{display:grid;place-items:center;gap:2px;min-height:54px;color:var(--muted);font-size:11px;font-weight:650;text-decoration:none}.mobile-app-nav a.active{color:var(--accent)}.mobile-app-nav span{line-height:1}}
    @media(max-width:720px){.app-header{height:52px;align-items:center;flex-direction:row;padding:0 14px}.app-header .eyebrow{display:none}.app-header h1{font-size:15px}.header-status{padding:5px 7px;font-size:11px}.dashboard-main{padding:12px 10px 28px}.demo-notice{align-items:flex-start}.overview-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-bottom:12px!important}.overview-grid article{min-height:102px;padding:13px}.overview-grid article>strong{font-size:23px}.overview-grid article>span,.overview-grid small{font-size:11px}.setup-guide summary{padding:10px}.setup-steps{display:grid;gap:8px}.section-heading{align-items:flex-start;padding:13px 14px}.section-heading p{font-size:12px}.dashboard-shell{gap:12px}.inbox-row{grid-template-columns:40px minmax(0,1fr);padding:12px}.task-check{width:36px;height:36px}.row-actions{grid-column:2;justify-content:flex-start;flex-wrap:wrap;min-height:42px;gap:14px}.row-actions a,.row-actions summary{display:inline-flex;align-items:center;min-height:42px}.action-menu form{position:fixed;left:12px;right:12px;top:auto;bottom:78px;min-width:0}.action-menu form button{min-height:48px}.call-preview>p,.call-preview>dl,.call-preview>.quick-actions,.call-preview>.transcript{margin-inline:14px}.quick-actions a{display:inline-flex;align-items:center;min-height:42px}.recent-row{min-height:58px;padding:10px 14px}.recent-row small{max-width:24ch}.activity-panel li{padding:10px 14px}.usage-panel{grid-template-columns:repeat(3,1fr)}.usage-panel>div{padding:12px 8px;border-right:1px solid var(--line);border-bottom:0}.usage-panel strong{font-size:18px}.pipeline-board,.calendar-board{grid-template-columns:1fr}.pipeline-column,.calendar-day{min-height:auto}.pipeline-column>div{padding:7px}.calendar-day>div:has(.calendar-empty){display:none}}
  </style>${body}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${ICON_LINKS}<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · Call Otto</title><style>:root{color-scheme:light;--ink:#14221b;--muted:#627067;--line:#dfe7e1;--paper:#f6f8f5;--accent:#176b45;--danger:#a42b2b}*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif}header,main,.narrow{max-width:1120px;margin:auto;padding:28px}header{display:flex;align-items:end;justify-content:space-between;gap:20px}footer{display:flex;gap:18px;padding:12px 4px 40px}nav{display:flex;gap:16px;flex-wrap:wrap}a{color:var(--accent)}h1{font-size:clamp(28px,5vw,48px);line-height:1.05;margin:0}h2{font-size:clamp(18px,2.3vw,28px);line-height:1.2;margin:0 0 10px}.eyebrow{color:var(--muted);margin:0 0 4px;text-transform:uppercase;letter-spacing:.08em}.hero{padding:clamp(24px,6vw,64px)}.lede{font-size:clamp(18px,3vw,25px);max-width:820px}.actions{display:flex;gap:12px;flex-wrap:wrap;margin:24px 0}.button{display:inline-block;background:var(--accent);color:white;text-decoration:none;font-weight:750;padding:12px 18px;border-radius:10px}.button.secondary{background:var(--ink)}.small{color:var(--muted)}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin-bottom:24px}.grid.two{grid-template-columns:repeat(2,1fr)}article,form,section{background:white;border:1px solid var(--line);border-radius:14px;padding:20px;margin-bottom:18px}.status{border-width:2px}.goodbox{border-color:#74b58f;background:#f1fbf5}.badbox{border-color:#d99b9b;background:#fff6f6}.narrow{max-width:560px;padding-top:12vh}label{display:block;font-weight:650;margin-bottom:16px}input,textarea,select{display:block;width:100%;margin-top:7px;padding:11px;border:1px solid #aebbb2;border-radius:8px;font:inherit}input:disabled{opacity:.58}textarea{min-height:92px}button{background:var(--ink);color:white;border:0;border-radius:9px;padding:12px 18px;font-weight:700}.dangerbutton{background:var(--danger)}.check{display:flex;gap:8px;align-items:flex-start}.check input{width:auto;margin:5px 0 0}.notification-options{background:#f8fbf9;border:1px solid var(--line);padding:18px;margin:4px 0 22px}.notification-option{display:grid;grid-template-columns:24px 1fr;gap:10px;padding:12px 0;border-bottom:1px solid var(--line)}.notification-option input{width:20px;height:20px;margin:2px 0}.notification-option span{display:grid;gap:2px}.notification-option em{float:right;color:var(--accent);font-style:normal}.notification-option small{color:var(--muted);font-weight:400}.table{overflow:auto}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:10px;border-bottom:1px solid var(--line);vertical-align:top}.pill{display:inline-block;background:#e7eee9;border-radius:99px;padding:2px 8px}.danger,.error,.formerror{color:var(--danger)}.formerror{max-width:1120px;margin:0 auto 18px;padding:14px 20px;background:#fff6f6;border:1px solid #d99b9b;border-radius:10px}.good{color:var(--accent)}.trap{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#102019;color:#e9f4ed;border-radius:10px;padding:16px}dt{font-weight:700}dd{margin:0 0 10px}@media(max-width:720px){header{align-items:start;flex-direction:column}.grid,.grid.two{grid-template-columns:1fr}header,main{padding:14px}.notification-options{padding:14px}}</style></head><body>${body}</body></html>`;
}

/**
 * The founder admin pages (/admin): one compact ink header with the nav, the brand's paper, ink and yellow, and
 * plain-word states. Server-rendered HTML and CSS only (strict CSP: no inline script). Customer pages never use this.
 */
export interface AdminChrome {
  /** Free creator access is switched on, so the nav links to its section on Owner accounts. */
  creatorAccess?: boolean | undefined;
}

export type AdminNavKey = "dashboard" | "owners" | "config" | "readiness" | "founder" | "signups" | "simulator" | "prompt";

const ADMIN_NAV: ReadonlyArray<{ key: AdminNavKey | "creators" | "signout"; href: string; label: string }> = [
  { key: "dashboard", href: "/admin", label: "Dashboard" },
  { key: "owners", href: "/admin/owners", label: "Owner accounts" },
  { key: "creators", href: "/admin/owners#creator-access", label: "Creator access" },
  { key: "config", href: "/admin/config", label: "Configuration" },
  { key: "readiness", href: "/admin/readiness", label: "Readiness" },
  { key: "founder", href: "/admin/founder-calendars", label: "Founder calendars" },
  { key: "signups", href: "/admin/signups", label: "Pilot applications" },
  { key: "simulator", href: "/admin/simulator", label: "Simulator" },
  { key: "prompt", href: "/admin/prompt", label: "Telnyx setup" },
  { key: "signout", href: "/admin/logout", label: "Sign out" },
];

const ADMIN_FONT = `ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif`;

const ADMIN_CSS = `
:root{color-scheme:light;--ink:#0b2545;--ink-2:#16365e;--paper:#faf8f1;--card:#fff;--line:#e4e0d4;--field:#857f6a;--muted:#5d6676;--yellow:#e9f447;--tint:#f4f1e6;--green:#1f7a4d;--green-bg:#e9f5ee;--amber:#8a4a06;--amber-bg:#fdf3e1;--red:#b42318;--red-bg:#fdeeec}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--paper);color:var(--ink);font:500 16px/1.5 ${ADMIN_FONT}}
a{color:var(--ink);text-underline-offset:3px}
h1,h2,h3{text-wrap:balance}
h2{margin:0 0 10px;font:650 19px/1.25 ${ADMIN_FONT};letter-spacing:-.01em}
h3{margin:18px 0 8px;font:650 16px/1.3 ${ADMIN_FONT}}
p{margin:0 0 12px}
code{font:500 13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}
pre{margin:0;padding:16px;border-radius:10px;background:var(--ink);color:#f3f5fa;font:500 14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
pre.plain{border:1px solid var(--line);background:var(--paper);color:var(--ink);font:500 16px/1.55 ${ADMIN_FONT}}
a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,summary:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
.skip{position:absolute;left:-9999px;top:8px;z-index:100;padding:10px 14px;border-radius:8px;background:#fff;color:var(--ink);font-weight:650}
.skip:focus{left:8px}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}

.adminbar{position:relative;background:var(--ink);color:#fff}
.adminbar-in{display:flex;align-items:center;gap:12px;max-width:1280px;margin:0 auto;padding:0 20px;min-height:56px}
.adminbrand{display:inline-flex;align-items:center;gap:9px;min-height:44px;flex:none;color:inherit;text-decoration:none;white-space:nowrap;font:600 18px/1 ${ADMIN_FONT};letter-spacing:-.01em}
.adminbrand .mark{display:block;width:30px;height:30px;border-radius:8px;overflow:hidden;background:var(--yellow)}
.adminbrand .mark img{display:block;width:100%;height:100%}
.adminbrand em{font-family:Georgia,serif;font-style:italic}
.admintag{padding:4px 8px;border-radius:6px;background:var(--yellow);color:var(--ink);font:700 12px/1.1 ${ADMIN_FONT}}
.adminnav{display:flex;align-items:stretch;margin-left:auto;min-width:0}
.adminnav a{display:inline-flex;align-items:center;min-height:56px;padding:0 7px;border-block:3px solid transparent;color:#d7deeb;text-decoration:none;white-space:nowrap;font:550 14px/1.2 ${ADMIN_FONT}}
.adminnav a:hover{color:#fff;border-bottom-color:rgba(255,255,255,.4)}
.adminnav a[aria-current=page]{color:#fff;font-weight:700;border-bottom-color:var(--yellow)}
.adminnav a.signout{margin-left:6px;padding-left:13px;border-left:1px solid rgba(255,255,255,.22)}
.adminbar a:focus-visible,.adminbar summary:focus-visible{outline:3px solid var(--yellow);outline-offset:-3px}
.adminmenu{display:none;margin-left:auto}
.adminmenu summary{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:0 14px;border:1px solid rgba(255,255,255,.5);border-radius:10px;cursor:pointer;list-style:none;color:#fff;font:650 15px/1 ${ADMIN_FONT}}
.adminmenu summary::-webkit-details-marker{display:none}
.adminmenu summary svg{width:18px;height:18px}
.adminmenu nav{position:absolute;z-index:50;left:0;right:0;top:100%;display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:4px;padding:10px 12px 16px;background:var(--ink);border-top:1px solid rgba(255,255,255,.18);box-shadow:0 14px 24px rgba(11,37,69,.25)}
.adminmenu nav a{display:flex;align-items:center;min-height:44px;padding:0 12px;border-radius:8px;border-left:3px solid transparent;color:#e3e8f2;text-decoration:none;font:550 15px/1.2 ${ADMIN_FONT}}
.adminmenu nav a[aria-current=page]{background:rgba(255,255,255,.1);border-left-color:var(--yellow);color:#fff;font-weight:700}
@media(max-width:1259px){.adminnav{display:none}.adminmenu{display:block}}

.adminmain{max-width:1280px;margin:0 auto;padding:26px 20px 40px}
.pagehead{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:4px 20px;margin:0 0 18px}
.pagetitle{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 14px;min-width:0}
.pagehead h1{margin:0;font:650 clamp(26px,4vw,32px)/1.15 ${ADMIN_FONT};letter-spacing:-.02em}
.pagesub{margin:0;color:var(--muted);font-size:15px}
.backlink{display:inline-flex;align-items:center;min-height:44px;font-weight:650}
.adminfoot{display:flex;gap:18px;max-width:1280px;margin:0 auto;padding:0 20px 40px;font-size:14px}
.adminfoot a{display:inline-flex;align-items:center;min-height:44px;color:var(--muted)}

.adminmain>section,.adminmain>form,.adminmain>.grid>article,.panel{margin:0 0 18px;padding:20px;border:1px solid var(--line);border-radius:14px;background:var(--card)}
.adminmain>section>:last-child:not(.tablewrap),.duo>section>:last-child,.adminmain>form>:last-child,.grid>article>:last-child{margin-bottom:0}
.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}
.grid.two{grid-template-columns:repeat(2,minmax(0,1fr))}
.adminmain>.grid{margin:0 0 4px}
.adminmain>.grid>article>p{font-size:17px;font-weight:650}
.small,.hint{color:var(--muted);font-size:14px;font-weight:500}
.eyebrow{margin:0 0 2px;color:var(--muted);font-size:14px;font-weight:650}
.good{color:var(--green)}.error,.danger{color:var(--red)}

label{display:block;margin:0 0 16px;font:650 15px/1.35 ${ADMIN_FONT}}
input,select,textarea{display:block;width:100%;min-height:44px;margin:6px 0 0;padding:9px 12px;border:1px solid var(--field);border-radius:10px;background:#fff;color:var(--ink);font:500 17px/1.35 ${ADMIN_FONT}}
textarea{min-height:96px;resize:vertical}
input[type=checkbox],input[type=radio]{display:inline-block;flex:none;width:20px;height:20px;min-height:0;margin:1px 0 0;padding:0;accent-color:var(--ink)}
input:disabled{background:var(--tint);color:var(--muted)}
::placeholder{color:#6a7181;opacity:1}
button,.button{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 18px;border:1px solid var(--ink);border-radius:10px;background:var(--ink);color:#fff;cursor:pointer;text-decoration:none;font:650 16px/1.2 ${ADMIN_FONT}}
button:hover,.button:hover{background:var(--ink-2)}
button.quiet,.button.quiet{background:#fff;color:var(--ink);border-color:var(--field)}
button.quiet:hover,.button.quiet:hover{background:var(--tint)}
button.dangerbutton{background:var(--red);border-color:var(--red)}
button.dangerbutton:hover{background:#8f1c13}
label.check{display:flex;gap:10px;align-items:flex-start;font-weight:550}
.field{margin:0 0 16px}.field label{margin:0}.field .hint{display:block;margin:6px 0 0}

.notice,.alert{margin:0 0 16px;padding:12px 14px;border-radius:10px;border:1px solid;font-weight:600}
.notice{border-color:var(--green);background:var(--green-bg)}
.alert{border-color:var(--red);background:var(--red-bg);color:#7a1a10}
.status{border-width:2px;border-style:solid;border-radius:14px;padding:18px 20px;margin:0 0 18px}
.status>:last-child{margin-bottom:0}
.adminmain>section.status{border-width:2px}
.goodbox,.adminmain>section.goodbox{border-color:var(--green);background:var(--green-bg)}
.badbox,.adminmain>section.badbox{border-color:var(--red);background:var(--red-bg)}

.badge,.pill{display:inline-flex;align-items:center;gap:5px;padding:3px 10px;border-radius:999px;background:var(--tint);color:var(--ink);white-space:nowrap;font:650 13px/1.35 ${ADMIN_FONT}}
.badge svg{width:13px;height:13px;flex:none}
.badge.ok{background:var(--green-bg);color:var(--green)}
.badge.warn{background:var(--amber-bg);color:var(--amber)}
.badge.bad{background:var(--red-bg);color:var(--red)}
.badge.alarm{background:var(--red);color:#fff}

.gate{display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 20px;align-items:start;margin:0 0 18px;padding:20px 22px;border:2px solid;border-radius:14px}
.gate.go{border-color:var(--green);background:var(--green-bg)}
.gate.nogo{border-color:var(--red);background:var(--red-bg)}
.gate-word{grid-row:1/4;display:inline-flex;align-items:center;gap:9px;padding:12px 16px;border-radius:12px;color:#fff;white-space:nowrap;font:800 24px/1 ${ADMIN_FONT};letter-spacing:.01em}
.gate-word svg{width:22px;height:22px}
.go .gate-word{background:var(--green)}.nogo .gate-word{background:var(--red)}
.gate h2{margin:2px 0 0;font-size:21px}
.gate ul{display:grid;gap:6px;margin:8px 0 0;padding:0;list-style:none}
.gate li a{font-weight:700}
.gate-meta{margin:10px 0 0;font-size:15px}
@media(max-width:600px){.gate{grid-template-columns:1fr;gap:10px;padding:16px}.gate-word{grid-row:auto;justify-self:start;font-size:20px;padding:10px 14px}}

.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));margin:0 0 18px;border:1px solid var(--line);border-radius:14px;background:var(--card)}
.stats>div{display:grid;gap:2px;align-content:start;padding:16px 20px;border-left:1px solid var(--line)}
.stats>div:first-child{border-left:0}
.stats dt{color:var(--muted);font:600 14px/1.3 ${ADMIN_FONT}}
.stats dd{margin:0;font:650 36px/1.1 ${ADMIN_FONT};letter-spacing:-.02em;font-variant-numeric:tabular-nums}
@media(max-width:600px){.stats>div{padding:12px}.stats dt{font-size:13px}.stats dd{font-size:28px}}

.duo{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.5fr);gap:18px;align-items:start}
.duo>section{margin:0 0 18px;padding:20px;border:1px solid var(--line);border-radius:14px;background:var(--card)}
.facts{display:grid;grid-template-columns:auto minmax(0,1fr);gap:10px 18px;margin:0}
.facts dt{color:var(--muted);font-weight:600}.facts dd{margin:0;font-weight:600}
.statuslist{display:grid;margin:0;padding:0;list-style:none}
.statuslist li{display:grid;grid-template-columns:22px minmax(0,1fr) auto;gap:2px 10px;align-items:center;padding:10px 0;border-top:1px solid var(--line)}
.statuslist li:first-child{border-top:0;padding-top:2px}
.statuslist li:last-child{padding-bottom:0}
.statuslist svg.ico{width:22px;height:22px;padding:4px;border-radius:50%}
.statuslist .ready svg.ico{background:var(--green-bg);color:var(--green)}
.statuslist .missing svg.ico{background:var(--amber-bg);color:var(--amber)}
.statuslist .name{font-weight:650}
.statuslist .state{font:650 14px/1.3 ${ADMIN_FONT};color:var(--amber)}
.statuslist .state.good{color:var(--green)}
.statuslist .todo{grid-column:2/4;color:var(--muted);font-size:14px}
@media(max-width:860px){.duo{grid-template-columns:1fr;gap:0}}

.tablewrap,.table{margin:14px -20px -20px;border-top:1px solid var(--line);border-radius:0 0 13px 13px;overflow-x:auto}
.tablewrap.flush{margin-top:-20px;border-top:0;border-radius:13px}
.tablewrap.spaced{margin-top:20px}
.tablewrap.mid{margin-bottom:16px;border-bottom:1px solid var(--line);border-radius:0}
.narrowfield{max-width:520px}
table{width:100%;border-collapse:collapse;font-size:15px}
th{padding:10px 14px;border-bottom:1px solid var(--line);background:var(--tint);color:var(--muted);text-align:left;white-space:nowrap;font:650 13px/1.3 ${ADMIN_FONT}}
td{padding:12px 14px;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:break-word}
th:first-child,td:first-child{padding-left:20px}th:last-child,td:last-child{padding-right:20px}
tbody tr:last-child td{border-bottom:0}
td.when{white-space:nowrap}td.clip{max-width:48ch}
td small{display:block;color:var(--muted);font-size:14px}
td.when a,.gate li a,.gate-meta a,.statuslist .todo a{padding-block:8px}
td form{margin:0}td form+form,td form+details,td details+form{margin-top:10px}
.rowedit summary{display:inline-flex;align-items:center;min-height:44px;cursor:pointer;font-weight:650;text-decoration:underline;text-underline-offset:3px}
.rowedit form{min-width:240px;margin:6px 0 4px;padding:14px;border:1px solid var(--line);border-radius:10px;background:var(--paper)}
.rowedit form>:last-child{margin-bottom:0}
@media(max-width:760px){
table.stack thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
table.stack,table.stack tbody,table.stack tr,table.stack td{display:block;width:100%}
table.stack tr{padding:12px 16px;border-bottom:1px solid var(--line)}
table.stack tbody tr:last-child{border-bottom:0}
table.stack td,table.stack td:first-child,table.stack td:last-child{padding:3px 0;border:0;max-width:none;white-space:normal}
table.stack td[data-label]::before{content:attr(data-label);display:block;margin-top:6px;color:var(--muted);font:650 12px/1.4 ${ADMIN_FONT}}
table.stack td:empty{display:none}
table.bare td[data-label]::before{display:none}
table.bare td{padding:4px 0}
table.calls tr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 12px;align-items:baseline}
table.calls td[data-label]::before{display:none}
table.calls td[data-label=Caller]{order:1;font-weight:650}
table.calls td.when{order:2;width:auto;text-align:right;font-size:14px}
table.calls td.clip{order:3;grid-column:1/-1}
table.calls td[data-label=Priority]{order:4;width:auto;padding-top:5px}
table.calls td[data-label=Outcome]{order:5;width:auto;text-align:right;color:var(--muted);font-size:14px;font-weight:600}
table.calls td[colspan]{grid-column:1/-1}
}

.formgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 16px}
.formgrid .span{grid-column:1/-1}
.notification-options{margin:4px 0 20px;padding:16px;border:1px solid var(--line);border-radius:12px;background:var(--paper)}
.notification-option{display:grid;grid-template-columns:24px minmax(0,1fr);gap:10px;margin:0;padding:12px 0;border-bottom:1px solid var(--line)}
.notification-option span{display:grid;gap:2px}
.notification-option em{float:right;color:var(--green);font-style:normal;font-size:14px}
.notification-option small{color:var(--muted);font-weight:500;font-size:14px}
dl.detail{margin:0}dl.detail dt{color:var(--muted);font-weight:600;font-size:14px}dl.detail dd{margin:0 0 10px;overflow-wrap:anywhere}

.loginwrap{display:grid;place-items:center;min-height:100dvh;padding:24px 16px}
.logincard{width:100%;max-width:420px;padding:28px 24px;border:1px solid var(--line);border-radius:16px;background:var(--card)}
.logincard .adminbrand{color:var(--ink);margin:0 0 14px}
.logincard h1{margin:0 0 6px;font:650 28px/1.15 ${ADMIN_FONT};letter-spacing:-.02em}
.logincard form{margin:18px 0 0}
.logincard .alert{margin:14px 0 0}
.logincard label{margin:0}
.logincard input{margin:6px 0 16px}
.logincard button{width:100%;min-height:48px}
.logincard .or{display:flex;align-items:center;gap:12px;margin:18px 0 0;color:var(--muted);font-size:15px;font-weight:600}
.logincard .or::before,.logincard .or::after{content:"";flex:1;border-top:1px solid var(--line)}
.logincard .hint{margin:8px 0 0;text-align:center}
.logincard .back{display:inline-flex;align-items:center;min-height:44px;margin-top:8px;font-weight:650}

@media(max-width:720px){.tablewrap.flush{margin-top:-16px}.adminbar-in{padding:0 16px}.adminmain{padding:18px 16px 28px}.adminfoot{padding:0 16px 28px}.grid,.grid.two,.formgrid{grid-template-columns:1fr}.adminmain>section,.adminmain>form,.adminmain>.grid>article,.duo>section{padding:16px}.tablewrap,.table{margin:14px -16px -16px}th:first-child,td:first-child{padding-left:16px}th:last-child,td:last-child{padding-right:16px}.creatorform button{width:100%}}
@media(prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
`;

const ADMIN_BRAND = `<b class="mark" aria-hidden="true"><img src="/assets/otto-head.png" alt="" width="30" height="30"></b><span>Call <em>Otto</em></span><span class="admintag">Admin</span>`;
const ADMIN_CHECK = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;
const ADMIN_BANG = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v9"/><path d="M12 19h.01"/></svg>`;
const ADMIN_STOP = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`;
const ADMIN_MENU_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>`;

function adminDocument(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${ICON_LINKS}<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · Call Otto</title><style>${ADMIN_CSS}</style></head><body>${body}</body></html>`;
}

/**
 * One admin page: the header (brand, "Admin", the nav with the current page marked), one h1, then the page's own
 * sections. `nav: false` is a page opened by a signed link with no admin session (founder calendars): no links into
 * pages that would only ask for the token.
 */
export function adminPage(input: { title: string; heading: string; sub?: string; current?: AdminNavKey | null; body: string; chrome?: AdminChrome | undefined; nav?: boolean; back?: { href: string; label: string } }): string {
  const links = ADMIN_NAV
    .filter((item) => item.key !== "creators" || input.chrome?.creatorAccess === true)
    .map((item) => `<a href="${item.href}"${item.key === input.current ? ` aria-current="page"` : ""}${item.key === "signout" ? ` class="signout"` : ""}>${item.label}</a>`).join("");
  const header = input.nav === false
    ? `<header class="adminbar"><div class="adminbar-in"><span class="adminbrand">${ADMIN_BRAND}</span></div></header>`
    : `<a class="skip" href="#main">Skip to content</a><header class="adminbar"><div class="adminbar-in"><a class="adminbrand" href="/admin" aria-label="Call Otto admin, dashboard">${ADMIN_BRAND}</a><nav class="adminnav" aria-label="Admin">${links}</nav><details class="adminmenu"><summary>${ADMIN_MENU_ICON}Menu</summary><nav aria-label="Admin">${links}</nav></details></div></header>`;
  const back = input.back ? `<a class="backlink" href="${escapeHtml(input.back.href)}">${escapeHtml(input.back.label)}</a>` : "";
  const footer = input.nav === false ? "" : `<footer class="adminfoot"><a href="/privacy">Privacy</a><a href="/terms">Terms</a></footer>`;
  return adminDocument(input.title, `${header}<main class="adminmain" id="main"><div class="pagehead"><div class="pagetitle"><h1>${escapeHtml(input.heading)}</h1>${input.sub ? `<p class="pagesub">${escapeHtml(input.sub)}</p>` : ""}</div>${back}</div>${input.body}</main>${footer}`);
}

type AdminTone = "ok" | "warn" | "bad" | "alarm" | "neutral";

function adminBadge(label: string, tone: AdminTone = "neutral", withIcon = true): string {
  const icon = !withIcon ? "" : tone === "ok" ? ADMIN_CHECK : tone === "warn" ? ADMIN_BANG : tone === "bad" ? ADMIN_STOP : "";
  return `<span class="badge${tone === "neutral" ? "" : ` ${tone}`}">${icon}${escapeHtml(label)}</span>`;
}

/** A table cell that carries its column name, shown above the value when the table stacks on a phone. */
function adminCell(label: string, html: string, className = ""): string {
  return `<td data-label="${escapeHtml(label)}"${className ? ` class="${className}"` : ""}>${html}</td>`;
}

/** A call's outcome in plain words ("Waiting on confirmation", never pending_confirmation). */
const CALL_OUTCOME_WORDS: Record<CallRecord["outcome"], string> = {
  in_progress: "In progress",
  booked: "Booked",
  pending_confirmation: "Waiting on confirmation",
  handoff_queued: "Callback queued for the owner",
  ignored_spam: "Spam, ignored",
  failed: "Failed",
};

function callOutcomeWords(outcome: CallRecord["outcome"]): string {
  return CALL_OUTCOME_WORDS[outcome] ?? String(outcome).replace(/_/g, " ");
}

/** The priority badge: red when the call was an emergency, with the severity in words. */
function callPriorityBadge(call: CallRecord): string {
  const severity = call.emergency?.severity;
  if (!severity) return adminBadge("Not rated yet");
  const label = severity === "life_safety" ? "Life safety" : severity === "urgent" ? "Urgent" : "Routine";
  return adminBadge(label, call.emergency?.emergency ? (severity === "life_safety" ? "alarm" : "bad") : "neutral", false);
}

const COVERAGE_WORDS: Record<BusinessConfig["operationMode"], string> = { always: "Every call", after_hours: "After hours", overflow: "Overflow" };

/** What to do about an integration that isn't set up, by the name the server reports it under. */
function integrationFix(name: string): string {
  if (name === "Google Calendar") return `<a href="/admin/config">Connect it in Configuration</a>`;
  if (name === "Telnyx Voice" || name === "Telnyx SMS") return `Add the Telnyx settings on the server. <a href="/admin/readiness">See Readiness</a>`;
  if (name === "Weekly Email") return "Set RESEND_API_KEY and RESEND_FROM_EMAIL on the server.";
  if (name === "Web Push") return "Set the VAPID keys on the server.";
  if (name === "App Push") return "Set the app push keys on the server.";
  if (name === "Urgent owner calls") return "Set TELNYX_CHECK_CONNECTION_ID on the server.";
  return `Not set up on this server. <a href="/admin/readiness">See Readiness</a>`;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character] ?? character);
}

function safeHttpsUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function dashboardIcon(name: "today" | "pipeline" | "calendar" | "calls" | "settings"): string {
  const paths = {
    today: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
    pipeline: '<rect x="3" y="4" width="6" height="16" rx="2"/><rect x="15" y="4" width="6" height="10" rx="2"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18"/>',
    calls: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.69 2.8a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.9.33 1.84.56 2.8.69A2 2 0 0 1 22 16.92z"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21h-4v-.09A1.7 1.7 0 0 0 8.97 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1.03H3v-4h.09A1.7 1.7 0 0 0 4.6 8.94a1.7 1.7 0 0 0-.34-1.88L4.2 7l2.83-2.83.06.06A1.7 1.7 0 0 0 8.97 4.6 1.7 1.7 0 0 0 10 3.04V3h4v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06L19.8 7l-.06.06a1.7 1.7 0 0 0-.34 1.88 1.7 1.7 0 0 0 1.56 1.03H21v4h-.09A1.7 1.7 0 0 0 19.4 15z"/>',
  } as const;
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths[name]}</svg>`;
}

function formatDate(value: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: timezone, dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

/** A call's time the way a person reads it: "Wed, Dec 3, 2:14 PM" (with the year once it isn't this year's). */
function formatCallTime(value: string, timezone: string): string {
  const date = new Date(value);
  const sameYear = new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric" }).format(date) === new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric" }).format(new Date());
  return new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", ...(sameYear ? {} : { year: "numeric" }) }).format(date);
}

function formatCompactDate(value: string, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value));
}

function option(value: BusinessConfig["operationMode"], current: BusinessConfig["operationMode"]): string {
  return `<option value="${value}" ${value === current ? "selected" : ""}>${escapeHtml(value.replace("_", " "))}</option>`;
}

function selectOption(value: string, label: string, current: string | undefined): string {
  return `<option value="${escapeHtml(value)}" ${current === value ? "selected" : ""}>${escapeHtml(label)}</option>`;
}
