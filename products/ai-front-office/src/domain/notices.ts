/**
 * The owner and team notices that are not about one call: the line going live, billing pausing and coming back, the
 * last week of a lapsed line, and the support inbox's "this shop needs help forwarding" email. Each says what happened
 * first, then the one thing to do, with one link straight to the screen that does it.
 *
 * Texts: "Otto:" first, GSM-7 only, never a phone number (the send-time scrub is a backstop, not the plan), one
 * segment where it can be and two at most with the STOP line. Emails: no raw +1 numbers, carriers by the name people
 * know ("T-Mobile", not "AERIAL COMMUNICATIONS").
 */
import type { CarrierFamily, CarrierInfo, ForwardingMode } from "./forwarding.js";
import { forwardingStopCode } from "./forwarding.js";
import { renderEmailHtml, trimBase, type EmailBlock, type EmailDetailRow } from "./email-layout.js";
import { prettyNumber, textFooter } from "./owner-email.js";
import { OWNER_SMS_PREFIX } from "./owner-sms.js";

// ---------------------------------------------------------------------------------------------
// Carriers

/** A carrier's legal or lookup name, by the brand people know. Order matters: MVNOs before the network they ride. */
const CARRIER_BRANDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/metro ?pcs|metro by/i, "Metro by T-Mobile"],
  [/sprint/i, "T-Mobile"],
  [/cricket/i, "Cricket"],
  [/mint/i, "Mint Mobile"],
  [/visible/i, "Visible"],
  [/google fi|project fi/i, "Google Fi"],
  [/xfinity|comcast/i, "Xfinity Mobile"],
  [/spectrum|charter/i, "Spectrum Mobile"],
  [/boost/i, "Boost Mobile"],
  [/straight ?talk/i, "Straight Talk"],
  [/tracfone/i, "Tracfone"],
  [/consumer cellular/i, "Consumer Cellular"],
  [/us ?cellular|united states cellular/i, "UScellular"],
  [/t-?mobile|aerial comm|omnipoint|voice ?stream|powertel|suncom|sprint|nextel/i, "T-Mobile"],
  [/verizon|cellco/i, "Verizon"],
  [/at ?& ?t|\batt\b|new cingular|cingular/i, "AT&T"],
];

/**
 * "T-Mobile" from "AERIAL COMMUNICATIONS" or "T-MOBILE USA, INC.", "Verizon" from "CELLCO PARTNERSHIP DBA VERIZON
 * WIRELESS", "AT&T" from "NEW CINGULAR WIRELESS PCS, LLC". Anything else in title case without the company suffix and
 * state code ("BANDWIDTH.COM CLEC, LLC - FL" reads "Bandwidth.com Clec"). Null when there is no name.
 */
export function readableCarrier(name: string | null | undefined): string | null {
  const raw = (name ?? "").replace(/\s+/g, " ").trim();
  if (!raw) return null;
  const brand = CARRIER_BRANDS.find(([pattern]) => pattern.test(raw));
  if (brand) return brand[1];
  const stripped = raw
    .replace(/\s*-\s*[A-Z]{2}$/, "")
    .replace(/[,\s]+(?:d\/b\/a|dba)\b.*$/i, "")
    .replace(/[,\s]+(?:llc|l\.l\.c\.|inc\.?|incorporated|corp\.?|corporation|co\.?|company|l\.?p\.?|ltd\.?)$/i, "")
    .replace(/[,\s]+(?:llc|inc\.?|corp\.?|l\.?p\.?)$/i, "")
    .trim();
  const words = (stripped || raw).split(" ").map((word) => word.includes("&") ? word.toUpperCase() : `${word.charAt(0).toUpperCase()}${word.slice(1).toLowerCase()}`);
  return words.join(" ");
}

/** "T-Mobile, mobile", "Verizon, picked by the owner": the carrier as our team needs it. */
function carrierLine(carrier: CarrierInfo | null): string {
  const name = readableCarrier(carrier?.name) ?? "Not known";
  const type = carrier?.lineType?.trim().toLowerCase();
  const extra = [type && type !== "unknown" ? type : null, carrier?.chosen ? "picked by the owner" : null].filter(Boolean);
  return extra.length ? `${name} (${extra.join(", ")})` : name;
}

// ---------------------------------------------------------------------------------------------
// The line is live

/** The line-live email's words: the number that now answers, and the one step left, as a button. */
export function lineLiveEmail(input: { businessName: string; number: string; baseUrl: string }): { subject: string; preheader: string; text: string } {
  const base = trimBase(input.baseUrl);
  const shop = oneLine(input.businessName) || "your shop";
  const number = prettyNumber(input.number);
  return {
    subject: `Your Otto line for ${shop} is ready`,
    // "Forward your calls", never "missed calls": the owner may pick every call (walk 12).
    preheader: `One step left: forward your calls to ${number} so Otto can answer them.`,
    text: [
      `Otto now answers calls to ${number} for ${shop}.`,
      "",
      "One step left: forward your calls to that number. It takes a minute, and we show you the code to dial.",
      "",
      `Finish forwarding: ${base}/app/start?step=forward`,
    ].join("\n"),
  };
}

// ---------------------------------------------------------------------------------------------
// Billing

/** Why billing paused the line, in the owner's words. */
function lapseReason(status: string): string {
  if (status === "past_due" || status === "unpaid" || status === "incomplete" || status === "incomplete_expired") return "Your payment didn't go through";
  if (status === "canceled") return "Your plan was cancelled";
  return "Your plan isn't active";
}

/**
 * "dial *73 on your business phone to stop forwarding", or the plain words when we don't know the carrier's code.
 * Always the business phone: the owner's alert mobile may be another phone, and dialing there changes nothing.
 */
function stopForwardingWords(family: CarrierFamily | null): string {
  const code = forwardingStopCode(family);
  return code ? `dial ${code} on your business phone to stop forwarding` : "turn off call forwarding on your business phone";
}

/**
 * Billing paused the line. What happened and what callers get now first, then the one fix with its link, then how to
 * stop forwarding instead. Two segments at most with the STOP line.
 *
 *   Otto: Your payment didn't go through, so Otto is paused
 *   For 30 days callers get your voicemail and we text you each message. Then your Otto line stops working.
 *
 *   Update your card: https://callotto.co/app/settings/plan
 *   Or dial *73 on your business phone to stop forwarding.
 */
export function billingPausedText(input: { status: string; graceDays: number | null; family: CarrierFamily | null; baseUrl: string }): string {
  const what = input.graceDays
    ? `For ${input.graceDays} days callers get your voicemail and we text you each message. Then your Otto line stops working.`
    : "Calls forwarded to your Otto line won't be answered.";
  return [
    `${OWNER_SMS_PREFIX}${lapseReason(input.status)}, so Otto is paused`,
    what,
    "",
    `Update your card: ${trimBase(input.baseUrl)}/app/settings/plan`,
    `Or ${stopForwardingWords(input.family)}.`,
  ].join("\n");
}

/** Billing came back: the line answers again. */
export function billingRestoredText(): string {
  return `${OWNER_SMS_PREFIX}You're back on. Your payment went through and Otto is answering your calls again.`;
}

/**
 * A week before a lapsed line is released: when, what happens then, and the one fix. Two segments at most with the
 * STOP line, whatever the shop's name.
 *
 *   Otto: Your Otto line stops working in 7 days
 *   After that, calls forwarded to it hit a dead line.
 *
 *   Update your card: https://callotto.co/app/settings/plan
 *   Or dial *73 on your business phone to stop forwarding.
 */
export function graceReminderText(input: { daysLeft: number; family: CarrierFamily | null; baseUrl: string }): string {
  return [
    `${OWNER_SMS_PREFIX}Your Otto line stops working in ${dayCount(input.daysLeft)}`,
    "After that, calls forwarded to it hit a dead line.",
    "",
    `Update your card: ${trimBase(input.baseUrl)}/app/settings/plan`,
    `Or ${stopForwardingWords(input.family)}.`,
  ].join("\n");
}

/** The same reminder by email (an owner without texts): subject, preview line and words. */
export function graceReminderEmail(input: { daysLeft: number; shop: string; family: CarrierFamily | null; baseUrl: string }): { subject: string; preheader: string; text: string } {
  const shop = oneLine(input.shop) || "your shop";
  return {
    subject: `Your Otto line stops working in ${dayCount(input.daysLeft)}`,
    preheader: "Update your card to keep it. Until then, callers get your voicemail.",
    text: [
      `Your plan for ${shop} is paused. Until it's paid, callers get your voicemail and we send you each message.`,
      "",
      `In ${dayCount(input.daysLeft)} your Otto line stops working, and calls forwarded to it hit a dead line.`,
      "",
      `Update your card: ${trimBase(input.baseUrl)}/app/settings/plan`,
      "",
      `Not coming back? Please ${stopForwardingWords(input.family)}, so your customers reach you.`,
    ].join("\n"),
  };
}

function dayCount(days: number): string {
  const whole = Math.max(1, Math.round(days));
  return `${whole} day${whole === 1 ? "" : "s"}`;
}

// ---------------------------------------------------------------------------------------------
// The support inbox: a shop needs help forwarding

/** The forwarding test's last result, as the owner app reports it (ForwardingCheckStatus). */
export type ForwardingTestResult = "idle" | "calling" | "passed" | "phone_answers" | "you_answered" | "voicemail" | "declined" | "not_reached" | "forwards_all" | "rings_first";

const TEST_WORDS: Record<ForwardingTestResult, string> = {
  idle: "No test yet",
  calling: "A test is running now",
  passed: "Passed",
  phone_answers: "Failed: their phone or its call screener picked up",
  you_answered: "Failed: someone answered our test call",
  voicemail: "Failed: our test call went to their voicemail",
  declined: "Failed: our test call was declined",
  not_reached: "Failed: our test call never reached Otto",
  forwards_all: "Works, but every call goes to Otto (they picked ring first)",
  rings_first: "Works, but their phone rings first (they picked every call)",
};

const MODE_WORDS: Record<ForwardingMode, string> = {
  overflow: "Missed calls only (their phone rings first)",
  after_hours: "After hours",
  always: "Every call",
};

/** What Otto's setup helper did about the request: calling them now, or why it didn't. */
export type SetupCallResult = "calling" | "looped" | "no_mobile" | "unavailable";

const SETUP_CALL_WORDS: Record<SetupCallResult, string> = {
  calling: "Otto's setup helper is calling them now.",
  looped: "Otto didn't call: their mobile forwards to Otto.",
  no_mobile: "Otto couldn't call: no mobile number on file.",
  unavailable: "Otto couldn't call them.",
};

export interface ForwardingHelpInput {
  baseUrl: string;
  shop: string;
  /** The owner's name and sign-in email. */
  ownerName: string | null;
  ownerEmail: string;
  /** The owner's saved mobile (E.164), the number to call back. */
  mobile: string | null;
  /** The shop's business number (E.164), the one that forwards. */
  businessNumber: string | null;
  /** The shop's Otto line (E.164), what they forward to. */
  ottoNumber: string | null;
  carrier: CarrierInfo | null;
  device: "iphone" | "android" | "other";
  mode: ForwardingMode;
  lastTest: { result: ForwardingTestResult; at: string | null } | null;
  setupCall: SetupCallResult;
  /** The shop's timezone, for when the last test ran. */
  timeZone: string;
}

/**
 * The support inbox's email when an owner taps "Get help" on forwarding. Subject and preview say who needs what;
 * the top says who to call and how (a tel: button), then what we know: carrier, phone, what they tried and the last
 * test, the numbers involved (formatted, never +1...), then one link to the admin page.
 *
 *   Subject: Help needed: Gulf Air can't forward calls
 *   Preview: Dana asked for help. Call (941) 555-0177. T-Mobile. Last test: Failed: our test call went to their voicemail.
 */
export function forwardingHelpEmail(input: ForwardingHelpInput): { subject: string; preheader: string; text: string; html: string } {
  const base = trimBase(input.baseUrl);
  const shop = oneLine(input.shop) || "A shop";
  const who = oneLine(input.ownerName ?? "") || "The owner";
  const callNumber = input.mobile ?? input.businessNumber;
  const carrier = readableCarrier(input.carrier?.name);
  const test = input.lastTest ? TEST_WORDS[input.lastTest.result] : TEST_WORDS.idle;
  const testWhen = input.lastTest?.at && input.lastTest.result !== "idle" ? stamp(input.lastTest.at, input.timeZone) : null;
  const subject = `Help needed: ${shop} can't forward calls`;
  const preheader = [
    `${who} asked for help.`,
    callNumber ? `Call ${prettyNumber(callNumber)}.` : "No number on file.",
    carrier ? `${carrier}.` : null,
    `Last test: ${test}.`,
  ].filter(Boolean).join(" ");
  const lead = `${who} at ${shop} asked for help setting up call forwarding. ${SETUP_CALL_WORDS[input.setupCall]}`;
  const rows: EmailDetailRow[] = [
    { label: "Call", value: callNumber ? prettyNumber(callNumber) : "No number on file", href: callNumber ? `tel:${callNumber}` : null },
    { label: "Carrier", value: carrierLine(input.carrier) },
    { label: "Phone", value: input.device === "iphone" ? "iPhone" : input.device === "android" ? "Android" : "Not sure" },
    { label: "Set up for", value: MODE_WORDS[input.mode] },
    { label: "Last test", value: testWhen ? `${test}\n${testWhen}` : test },
    { label: "Business number", value: input.businessNumber ? prettyNumber(input.businessNumber) : "Not entered yet" },
    { label: "Forwards to", value: input.ottoNumber ? `${prettyNumber(input.ottoNumber)} (Otto line)` : "Otto line not on yet" },
    { label: "Account", value: input.ownerEmail },
  ];
  const admin = `${base}/admin/owners`;
  const blocks: EmailBlock[] = [
    { type: "paragraph", text: lead },
    ...(callNumber ? [{ type: "button", label: `Call ${prettyNumber(callNumber)}`, href: `tel:${callNumber}` } as const] : []),
    // The Call button already carries the number: the table starts at the carrier.
    { type: "details", rows: callNumber ? rows.filter((row) => row.label !== "Call") : rows },
    { type: "rich", html: `<a href="${admin}" style="color:#0759a8;text-decoration:underline">Open the shop in admin</a>` },
  ];
  const reason = "You're getting this because a shop asked for help setting up call forwarding in Call Otto.";
  const html = renderEmailHtml({
    baseUrl: input.baseUrl,
    title: subject,
    preheader,
    eyebrow: shop,
    badge: { label: "Needs help", tone: "alert" },
    heading: `${shop} can't forward calls`,
    blocks,
    footer: { reason },
  });
  const text = [
    lead,
    "",
    ...rows.map((row) => `${row.label}: ${row.value.replace(/\n/g, ", ")}`),
    "",
    `Open the shop in admin: ${admin}`,
    "",
    ...textFooter(input.baseUrl, reason),
  ].join("\n");
  return { subject, preheader, text, html };
}

/** "Mon, Nov 30, 9:12 PM EST" in the shop's timezone. */
function stamp(iso: string, timeZone: string): string | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const format = (zone: string) => new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(at);
  try { return format(timeZone); } catch { return format("UTC"); }
}

// ---------------------------------------------------------------------------------------------
// Shared bits

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
