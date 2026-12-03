import type { CallRecord } from "./models.js";
import { BLIND_CLOSURE_FLAG, callerSpeech } from "./call-transcript.js";
import { callerFirstWord, OUTSIDE_AREA_FLAG, OUTSIDE_AREA_LINE, OWNER_ALERT_RANK, ownerAlertKind, OWNER_SMS_PREFIX, ownerTextParts, wholeWords } from "./owner-sms.js";
import {
  EMAIL_AI_NOTE, EMAIL_COMPANY_LINE, EMAIL_HELP_ADDRESS, escapeHtml, renderEmailHtml, safeHref, trimBase,
  type EmailBadge, type EmailBlock, type EmailDetailRow, type EmailFooter,
} from "./email-layout.js";

// ---------------------------------------------------------------------------------------------
// The new-call email

/** What the call email reads from the call: who, when, what they said and how long they stayed on the line. */
export type OwnerEmailCall = Pick<CallRecord, "fromNumber" | "startedAt" | "fields" | "emergency" | "outcome" | "durationSeconds" | "transcript" | "qualityFlags">;

export interface OwnerCallEmailInput {
  baseUrl: string;
  /** The shop's name (config.businessName). */
  shop: string;
  /** The shop's timezone: when the call came in and the booked time read in it. */
  timeZone: string;
  call: OwnerEmailCall;
  /** The owner text this email goes with (ownerCallSms or ownerCallUpdateSms): its first line is the subject. */
  smsBody: string;
  /** The follow-up after an urgent alert (only what's new), not the first alert. */
  update: boolean;
  /** The call-back page (the link in the owner text). */
  link: string;
  /** The booked time when the call booked a visit, else the time the caller asked for (ISO), if any. */
  when: string | null;
  settingsUrl: string;
}

export interface OwnerCallEmailContent {
  subject: string;
  text: string;
  html: string;
  /**
   * The text the email sent before it had HTML: the owner text's lines, the shop's answers, the link and the Settings
   * line. The end of the call compares what's new against every alert already sent (ownerCallNews), and these are
   * the words it has always compared, so the texts it sends do not change because the email says more.
   */
  alertText: string;
}

/** The AI note on a missed call, which has no details to check: the call itself is the thing to look at. */
export const MISSED_CALL_AI_NOTE = "Otto is an AI assistant. See the call before you call back.";

/**
 * The owner text's lines as the email has always carried them: the headline and details, the caller's answers to the
 * shop's own questions before the blank line above the link, then the labelled link.
 */
export function ownerCallAlertLines(smsBody: string, extraAnswers: ReadonlyArray<{ question: string; answer: string }> = []): string[] {
  const lines = withoutPrefix(smsBody).split("\n");
  const blank = lines.lastIndexOf("");
  const answers = extraAnswers.map((item) => `${oneLine(item.question)}${/[?.!:]$/.test(oneLine(item.question)) ? "" : ":"} ${oneLine(item.answer)}`);
  return blank === -1 ? [...lines, ...answers] : [...lines.slice(0, blank), ...answers, ...lines.slice(blank)];
}

export function ownerCallEmailSubject(smsBody: string): string {
  return `${OWNER_SMS_PREFIX}${withoutPrefix(smsBody).split("\n")[0] ?? "New call"}`;
}

type CallEmailKind = "emergency" | "urgent" | "owner" | "booked" | "missed" | "new" | "update";

/**
 * The owner's email about a call: what happened and who in the headline, a badge when it's urgent, the call's summary
 * as the lead line when it has one ("Kitchen sink is backing up. Wants someone tomorrow morning."), every detail Otto
 * took (the caller, their number, the problem, the place and whether it is outside the shop's area, the time, the
 * shop's own questions), when the call came in, then "See the call" and the number to call back. The problem as Otto
 * saved it shows only when there is no summary: the summary already says it (walk 12: an emergency said it three
 * times). A call that left nothing ("Call ended - no details left") says how long they stayed on the line and what
 * they said, never a reason Otto doesn't know. The plain-text part keeps the owner text's lines first, exactly as before,
 * then the same facts as plain lines.
 */
export function ownerCallEmailContent(input: OwnerCallEmailInput): OwnerCallEmailContent {
  const { call } = input;
  const answers = (call.fields.extraAnswers ?? []).filter((item) => oneLine(item.question) && oneLine(item.answer));
  const parts = ownerTextParts(input.smsBody);
  const headline = parts.headline || "New call";
  const smsDetails = parts.details;
  const subject = ownerCallEmailSubject(input.smsBody);
  const alertLines = ownerCallAlertLines(input.smsBody, call.fields.extraAnswers ?? []);
  const settingsLine = `Change your call alerts in Settings: ${input.settingsUrl}`;
  const alertText = `${alertLines.join("\n")}\n\n${settingsLine}`;

  const kind = callEmailKind(input, headline);
  // An email has the room for the whole name; a long one is cut at a word, never mid-word (Codex on #183).
  const first = callerFirstWord(call.fields.callerName);
  const fullName = first ? wholeWords(oneLine(call.fields.callerName ?? ""), 80) || first : null;
  const phone = callPhone(call);
  const shop = oneLine(input.shop) || "your shop";
  const came = whenParts(call.startedAt, input.timeZone);
  const when = input.when && !Number.isNaN(Date.parse(input.when)) ? formatWhen(input.when, input.timeZone) : null;
  const problem = oneLine(call.fields.problemDescription ?? "");
  const address = oneLine(call.fields.address ?? "");
  const heading = callHeading(kind, headline, first, fullName, phone);
  // The call's summary (what the caller wanted, in a sentence or two) leads, when the call ended with one.
  const summary = kind === "missed" ? "" : oneLine(call.fields.summary ?? "");
  const lead = summary ? sentences([summary]) : leadLine(kind, headline, smsDetails);
  // Outside the shop's area: a row of its own, unless the lead already says so.
  const outsideArea = call.qualityFlags.includes(OUTSIDE_AREA_FLAG) && !(lead && /\boutside\b[^.!?]*\barea\b/i.test(lead));
  const instruction = call.emergency?.emergency && call.emergency.severity === "life_safety" ? oneLine(call.emergency.immediateInstruction ?? "") : "";
  // What Otto told the caller to do, never an order to the owner.
  const safetyLine = instruction ? `Otto told the caller: ${instruction}` : null;

  // A call that left nothing: who called when, then only what we know. The call may have dropped (closed blind), the
  // caller may have said nothing, or said something Otto couldn't use; it never claims they hung up.
  const missed = kind === "missed";
  const speech = missed ? clip(oneLine(callerSpeech(call.transcript)), 200) : "";
  const said = speech ? `“${speech}”` : null;
  const onTheLine = missed ? callLength(call.durationSeconds) : null;
  const missedSentence = missed
    ? `${first ?? "Someone"} called ${shop}${came ? ` at ${came.time} on ${came.day}` : ""}. ${call.qualityFlags.includes(BLIND_CLOSURE_FLAG)
      ? "The call may have dropped before Otto got their details."
      : !speech && /^(Otto|AI assistant):/m.test(call.transcript ?? "") ? "They didn't say anything." : "Otto didn't get a reason for the call."}`
    : null;

  // What the call learned, each only when known.
  const rows: EmailDetailRow[] = [];
  if (fullName) rows.push({ label: "Caller", value: fullName });
  if (call.fields.companyName?.trim()) rows.push({ label: "Company", value: oneLine(call.fields.companyName) });
  // A missed call's number is in its headline or its Call back line already.
  if (phone && !missed) rows.push({ label: "Callback number", value: prettyNumber(phone), href: `tel:${phone}` });
  if (problem) rows.push({ label: "Problem", value: problem });
  if (address) rows.push({ label: "Address", value: address });
  if (outsideArea) rows.push({ label: "Service area", value: OUTSIDE_AREA_LINE });
  if (call.fields.equipmentDetails?.trim()) rows.push({ label: "Equipment", value: oneLine(call.fields.equipmentDetails) });
  if (call.fields.accessNotes?.trim()) rows.push({ label: "Access notes", value: oneLine(call.fields.accessNotes) });
  if (when) rows.push({ label: call.outcome === "booked" ? "Booked for" : "Wants", value: when });
  for (const item of answers) rows.push({ label: oneLine(item.question), value: oneLine(item.answer) });
  if (came && !missed) rows.push({ label: "Called", value: `${came.day}, ${came.time}` });
  if (onTheLine) rows.push({ label: "On the line", value: onTheLine });

  // The HTML skips a row the heading or the line above already says: the caller's name or number in the heading,
  // an update's problem in its lead line.
  const htmlRows = rows.filter((row) => {
    if ((row.label === "Caller" || row.label === "Callback number") && heading.toLowerCase().includes(row.value.toLowerCase())) return false;
    if (row.label === "Problem" && kind === "update" && lead && sameWords(lead) === sameWords(row.value)) return false;
    // The summary leads and already says what's wrong (walk 12: headline, summary and Problem row said it three times).
    if (row.label === "Problem" && summary) return false;
    return true;
  });

  const blocks: EmailBlock[] = [];
  if (safetyLine) blocks.push({ type: "callout", tone: "danger", text: safetyLine });
  if (missedSentence) blocks.push({ type: "paragraph", text: missedSentence });
  if (said) blocks.push({ type: "quote", label: "What they said", text: said });
  if (lead) blocks.push({ type: "paragraph", text: lead });
  blocks.push({ type: "details", rows: htmlRows });
  blocks.push({ type: "button", label: "See the call", href: input.link });
  if (phone) blocks.push({ type: "phone", label: kind === "emergency" ? "Call now" : "Call back", display: prettyNumber(phone), e164: phone });

  const aiNote = missed ? MISSED_CALL_AI_NOTE : EMAIL_AI_NOTE;
  const footer: EmailFooter = {
    reason: `You're getting this because you own ${shop} on Call Otto.`,
    settings: { label: "Change your call alerts in Settings", href: input.settingsUrl },
    aiNote,
  };
  // The preview line inbox lists show: the missed-call sentence, else the lead and the text's details, each once (the
  // caller's quote is in the lead when they asked for the owner), as sentences.
  const previewDetails = smsDetails.filter((line) => !(kind === "owner" && lead && /^".+"$/.test(line)) && !(summary && sameWords(summary).startsWith(sameWords(line.replace(/\.\.\.$/, "")))));
  const html = renderEmailHtml({
    baseUrl: input.baseUrl,
    title: subject,
    preheader: missedSentence ?? (sentences([lead, ...previewDetails]) || headline),
    eyebrow: shop,
    badge: callBadge(kind),
    heading,
    blocks,
    footer,
  });

  // The plain part: the owner text's lines first (as before), then what Otto told the caller, the facts the text had no
  // room for, the AI note, the Settings line and the footer.
  const told = new Set([...smsDetails, ...alertLines].map((line) => line.trim().toLowerCase()));
  // The text may cut a long summary to fit; the problem stays in the plain part unless the whole summary is there.
  const wholeSummary = Boolean(summary) && alertLines.some((line) => sameWords(line) === sameWords(summary));
  const extra = rows
    .filter((row) => (row.label === "Caller" && row.value !== first) || row.label === "Company" || row.label === "Callback number" || row.label === "Called"
      || row.label === "Equipment" || row.label === "Access notes" || row.label === "Booked for" || row.label === "Wants" || row.label === "On the line"
      || (row.label === "Problem" && !wholeSummary && !told.has(row.value.toLowerCase()))
      || (row.label === "Address" && !told.has(row.value.toLowerCase())))
    .map((row) => `${row.label}: ${row.value}`);
  const facts = [
    ...(safetyLine ? [safetyLine] : []),
    ...(missedSentence ? [missedSentence, ...(phone ? [`Their number: ${prettyNumber(phone)}`] : [])] : []),
    ...(said ? [`What they said: ${said}`] : []),
    ...extra,
  ];
  const text = [
    ...alertLines,
    ...(facts.length ? ["", ...facts] : []),
    "",
    aiNote,
    "",
    settingsLine,
    "",
    ...textFooter(input.baseUrl, footer.reason),
  ].join("\n");
  return { subject, text, html, alertText };
}

function callEmailKind(input: OwnerCallEmailInput, headline: string): CallEmailKind {
  if (input.update) return "update";
  const alert = ownerAlertKind(input.call);
  if (OWNER_ALERT_RANK[alert] > OWNER_ALERT_RANK.routine) {
    if (alert === "emergency" && /^EMERGENCY - /.test(headline)) return "emergency";
    if (alert === "urgent" && /^URGENT - /.test(headline)) return "urgent";
    if (alert === "owner" && /^URGENT - /.test(headline)) return "owner";
  }
  if (/^Booked\b/.test(headline)) return "booked";
  // "Missed call" is how the text read before walk 12.
  if (/^(?:Call ended|Missed call)\b/.test(headline)) return "missed";
  if (/^EMERGENCY - /.test(headline)) return "emergency";
  if (/^URGENT - /.test(headline)) return "urgent";
  return "new";
}

function callBadge(kind: CallEmailKind): EmailBadge {
  switch (kind) {
    case "emergency": return { label: "Emergency", tone: "danger" };
    case "urgent": return { label: "Urgent", tone: "alert" };
    case "owner": return { label: "Urgent", tone: "alert" };
    case "booked": return { label: "Booked", tone: "info" };
    case "missed": return { label: "No details", tone: "quiet" };
    case "update": return { label: "Update", tone: "info" };
    case "new": return { label: "New call", tone: "brand" };
  }
}

function callHeading(kind: CallEmailKind, headline: string, first: string | null, fullName: string | null, phone: string | null): string {
  const after = (prefix: RegExp) => capitalize(headline.replace(prefix, "").trim());
  // Who called: their name, else their number, else "a caller".
  const who = fullName ?? (phone ? prettyNumber(phone) : null);
  switch (kind) {
    case "emergency": return after(/^EMERGENCY - /) || "Emergency call";
    case "urgent": return after(/^URGENT - /) || "Urgent call";
    case "owner": return `${first ?? "A caller"} asked to talk to you`;
    case "booked": return first ? `Otto booked a visit with ${first}` : "Otto booked a visit";
    // Otto answered: "Missed call" read as Otto not picking up (walk 12).
    case "missed": return `${who ?? "A caller"} left no details`;
    case "update": return capitalize(headline.split(" - ")[0]!.trim()) || "Call update";
    case "new": return `New call from ${who ?? "a caller"}`;
  }
}

/** One line under the headline: the caller's own words when they asked for the owner, the news in an update. */
function leadLine(kind: CallEmailKind, headline: string, smsDetails: string[]): string | null {
  if (kind === "owner") {
    const quote = smsDetails.map((line) => /^"(.+)"$/.exec(line)?.[1]).find(Boolean);
    return quote ? `They said: “${quote}”` : null;
  }
  if (kind === "update") {
    const news = headline.split(" - ").slice(1).join(" - ").trim();
    return news ? `${capitalize(news)}.`.replace(/([.!?])\.$/, "$1") : null;
  }
  return null;
}

/** "42 seconds", "1 min 35 sec": how long the caller stayed on the line; null when unknown. */
export function callLength(seconds: number | null | undefined): string | null {
  if (!seconds || !Number.isFinite(seconds) || seconds < 1) return null;
  const total = Math.round(seconds);
  if (total < 60) return `${total} second${total === 1 ? "" : "s"}`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return rest ? `${minutes} min ${rest} sec` : `${minutes} min`;
}

/** Parts as sentences: each ends in one stop (a clipped "..." or a closing quote's own stop is kept), no doubled dots. */
function sentences(parts: ReadonlyArray<string | null>): string {
  return parts
    .map((part) => (part ?? "").trim())
    .filter(Boolean)
    .map((part) => /(?:[.!?…]|\.\.\.)["”')]?$/.test(part) ? part : `${part}.`)
    .join(" ");
}

/** Lower case, letters and digits only: "Wants a quote." and "wants a quote" read the same. */
function sameWords(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** At most `max` characters, cut at a word, with "..." when cut. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 3);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "")}...`;
}

// ---------------------------------------------------------------------------------------------
// The voicemail email (left while the plan is paused for billing)

export interface VoicemailEmailInput {
  baseUrl: string;
  shop: string;
  timeZone: string;
  call: Pick<CallRecord, "fromNumber" | "startedAt" | "fields">;
  /** The whole message as transcribed (null before a transcript arrives). */
  transcript: string | null;
  /** False when the transcript never came (the fallback a few minutes after the recording). */
  transcribed: boolean;
  /** The "Plan paused" line (pausedVoicemailNote), when there is one. */
  note: string;
  /** The call-back page. */
  link: string;
}

export const VOICEMAIL_TRANSCRIPT_NOTE = "Voicemails are transcribed automatically, so a few words may be wrong.";

/**
 * The owner's email about a voicemail: who left it and when, everything they said (the text has room for only a short
 * piece, and no phone number; an email has neither limit), the plan-paused line, See the call, and their number to tap.
 */
export function voicemailEmailContent(input: VoicemailEmailInput): { subject: string; text: string; html: string } {
  const { call } = input;
  // An email has the room for the whole name; a long one is cut at a word, never mid-word (Codex on #183).
  const first = callerFirstWord(call.fields.callerName);
  const fullName = first ? wholeWords(oneLine(call.fields.callerName ?? ""), 80) || first : null;
  const phone = callPhone(call);
  const shop = oneLine(input.shop) || "your shop";
  const came = whenParts(call.startedAt, input.timeZone);
  const words = input.transcribed ? clip(oneLine(input.transcript ?? ""), 600) : "";
  const said = !input.transcribed ? "We couldn't transcribe it." : words ? `“${words}”` : "No words we could make out.";
  const note = oneLine(input.note);
  const sentence = `${first ?? "Someone"} left a voicemail for ${shop}${came ? ` at ${came.time} on ${came.day}` : ""}.`;
  const heading = fullName ? `New voicemail from ${fullName}` : phone ? `New voicemail from ${prettyNumber(phone)}` : "New voicemail";
  const rows: EmailDetailRow[] = [];
  if (fullName && fullName !== first) rows.push({ label: "Caller", value: fullName });
  const blocks: EmailBlock[] = [
    { type: "paragraph", text: sentence },
    { type: "quote", label: "What they said", text: said },
    ...(note ? [{ type: "callout", tone: "info", text: note } as const] : []),
    { type: "details", rows: rows.filter((row) => !heading.includes(row.value)) },
    { type: "button", label: "See the call", href: input.link },
    ...(phone ? [{ type: "phone", label: "Call back", display: prettyNumber(phone), e164: phone } as const] : []),
  ];
  const reason = `You're getting this because you own ${shop} on Call Otto.`;
  const aiNote = words ? VOICEMAIL_TRANSCRIPT_NOTE : "";
  const html = renderEmailHtml({
    baseUrl: input.baseUrl,
    title: heading,
    preheader: sentences([sentence, words ? said : null]),
    eyebrow: shop,
    badge: { label: "Voicemail", tone: "info" },
    heading,
    blocks,
    footer: { reason, aiNote },
  });
  const text = [
    sentence,
    "",
    `What they said: ${said}`,
    ...(phone ? [`Their number: ${prettyNumber(phone)}`] : []),
    ...(note ? ["", note] : []),
    "",
    `See the call: ${input.link}`,
    ...(aiNote ? ["", aiNote] : []),
    "",
    ...textFooter(input.baseUrl, reason),
  ].join("\n");
  // The subject says who, like the heading: the shop's name is in the eyebrow.
  return { subject: heading, text, html };
}

// ---------------------------------------------------------------------------------------------
// Every other owner and system email: the existing words in the same layout

export type EmailKind =
  | "sign_in" | "password_reset" | "confirm_email" | "team_invite" | "line_live" | "forwarding_code"
  | "forwarding_help" | "owner_notice" | "usage_alert" | "weekly_summary";

interface KindCopy {
  heading?: (shop: string | null) => string;
  /** The preview line under the subject, when the email's own words don't pass one (see BrandedEmailInput). */
  preheader?: (shop: string | null) => string;
  /** The main button's label; the link's own label ("Call back: ...") when there is none. */
  button?: string;
  /** A link that carries a one-time token gets "Button not working? Paste this link" under the button. */
  fallback?: boolean;
  reason: (shop: string | null) => string;
  settings?: { label: string; path: string };
  badge?: EmailBadge;
  /** "See your calls or change plans: link": the label is the button's (shortened), not a sentence above it too. */
  labelIsButton?: boolean;
}

const ownerReason = (shop: string | null) => shop ? `You're getting this because you own ${shop} on Call Otto.` : "You're getting this because you have a Call Otto account.";

const KINDS: Record<EmailKind, KindCopy> = {
  sign_in: { heading: () => "Sign in to Call Otto", preheader: () => "Tap Sign in. The link works once, for 15 minutes.", button: "Sign in", fallback: true, reason: () => "You're getting this because someone asked to sign in to Call Otto with this email address." },
  password_reset: { heading: () => "Reset your password", preheader: () => "Choose a new password. The link works for 30 minutes.", button: "Choose a new password", fallback: true, reason: () => "You're getting this because someone asked to reset the password for the Call Otto account with this email address." },
  confirm_email: { heading: () => "Confirm your email", preheader: () => "Tap Confirm to finish. The link works for 30 minutes.", button: "Confirm my email", fallback: true, reason: () => "You're getting this because someone asked to confirm this email address for a Call Otto account." },
  team_invite: { heading: (shop) => shop ? `Join ${shop} on Call Otto` : "Join your team on Call Otto", preheader: () => INVITE_PREHEADER, button: "Join the shop", fallback: true, reason: (shop) => `You're getting this because someone at ${shop ?? "a shop"} invited this email address to their team on Call Otto.` },
  line_live: { heading: () => "Your Otto line is ready", preheader: () => "One step left: forward your calls so Otto can answer them.", button: "Finish forwarding", reason: ownerReason, badge: { label: "Live", tone: "brand" } },
  forwarding_code: { heading: () => "Your forwarding code", preheader: () => "Open it on the phone your customers call. The link works for 24 hours.", button: "Open my forwarding code", fallback: true, reason: (shop) => `You're getting this because you asked Call Otto to email the forwarding steps${shop ? ` for ${shop}` : ""}.` },
  forwarding_help: { reason: () => "You're getting this because a shop asked for help setting up call forwarding in Call Otto." },
  owner_notice: { reason: ownerReason },
  usage_alert: { heading: () => "Your calls this month", button: "See your plan", labelIsButton: true, reason: ownerReason, settings: { label: "Change usage alerts in Settings", path: "/app/settings/alerts" } },
  weekly_summary: { heading: () => "Your week ahead", button: "Open Call Otto", reason: ownerReason, settings: { label: "Turn off the Sunday email in Settings", path: "/app/settings/alerts" } },
};

/** The invite's preview line: what the teammate gets and how long the link lasts. */
export const INVITE_PREHEADER = "See the shop's calls and jobs. The link works for 2 days.";

export interface BrandedEmailInput {
  kind: EmailKind;
  subject: string;
  text: string;
  baseUrl: string;
  /** The shop the email is about, for the footer's reason (and the eyebrow). */
  shop?: string | null;
  /**
   * The preview line under the subject (the one line the reader needs). Else the kind's own, else the text's first
   * paragraph. Never the logo's alt text or the shop's name: see renderEmailHtml.
   */
  preheader?: string | null;
  /** The big heading, when it should say more than the kind's own ("Ana added you to Gulf Air"). */
  heading?: string | null;
}

/**
 * Any owner or system email's words (subject and plain text) in the Call Otto layout. Paragraphs stay paragraphs,
 * lines starting "- " become a list, and the first of our own links becomes the big button (labelled for the email);
 * any other of our links stays a link. Only links to this site are ever made clickable: a URL inside someone's words
 * (a shop name, a voicemail) stays plain text.
 */
export function brandedEmailHtml(input: BrandedEmailInput): string {
  const copy = KINDS[input.kind];
  const shop = input.shop ? oneLine(input.shop) || null : null;
  const base = trimBase(input.baseUrl);
  const ours = (url: string) => sameOrigin(url, base);
  // A text written for a phone ("Otto: New voicemail - Maria") reads as a sentence here: no "Otto: ", a capital first
  // letter, and its headline's " - " as ": ".
  const raw = input.text.replace(/\r\n?/g, "\n").trim();
  const sms = raw.startsWith(OWNER_SMS_PREFIX);
  const text = sms ? capitalize(withoutPrefix(raw)).replace(/^([^\n]*?) - /, "$1: ") : raw;
  const paragraphs = text.split(/\n{2,}/).map((part) => part.split("\n").map((line) => line.trimEnd())).filter((lines) => lines.some(Boolean));
  const blocks: EmailBlock[] = [];
  let primaryDone = false;
  let preheader = "";
  for (const [index, lines] of paragraphs.entries()) {
    if (lines.every((line) => /^- /.test(line))) {
      blocks.push({ type: "list", items: lines.map((line) => line.slice(2).trim()) });
      continue;
    }
    // A title line over a list ("Appointments", then "- Tue..."): the title, then the list.
    if (lines.length > 1 && !/^- /.test(lines[0]!) && lines.slice(1).every((line) => /^- /.test(line))) {
      blocks.push({ type: "rich", html: `<strong>${escapeHtml(lines[0]!)}</strong>` });
      blocks.push({ type: "list", items: lines.slice(1).map((line) => line.slice(2).trim()) });
      continue;
    }
    let buffer: string[] = [];
    const flush = () => {
      if (buffer.length) blocks.push(paragraphBlock(buffer, ours, index === paragraphs.length - 1 && /^Prepared /.test(buffer[0] ?? "")));
      buffer = [];
    };
    for (const line of lines) {
      // The first of our links is the button: a link on its own line ("Tap this link to sign in:" above it reads
      // "...sign in." over the button), or "Label: link", whose short label becomes the button's.
      const bare = /^https?:\/\/\S+$/.test(line) ? line : null;
      const labelled = bare ? null : /^(.+?):\s+(https?:\/\/\S+)$/.exec(line);
      const url = bare ?? labelled?.[2] ?? null;
      if (url && ours(url) && !primaryDone) {
        primaryDone = true;
        let label = copy.button ?? "Open Call Otto";
        if (bare) {
          if (buffer.length) buffer[buffer.length - 1] = buffer.at(-1)!.replace(/:$/, ".");
          else {
            const previous = blocks.at(-1);
            if (previous?.type === "rich") previous.html = previous.html.replace(/:$/, ".");
          }
        } else {
          const said = labelled![1]!.trim();
          if (said.split(/\s+/).length <= 4) label = said;
          else if (!copy.labelIsButton) buffer.push(`${said}.`);
        }
        flush();
        blocks.push({ type: "button", label, href: url });
        if (copy.fallback) blocks.push({ type: "fallback", href: url });
        continue;
      }
      buffer.push(line);
    }
    flush();
    if (!preheader) preheader = lines.filter((line) => !/https?:\/\//.test(line)).join(" ");
  }
  const settingsHref = copy.settings ? `${base}${copy.settings.path}` : null;
  return renderEmailHtml({
    baseUrl: input.baseUrl,
    title: input.subject,
    preheader: input.preheader?.trim() || copy.preheader?.(shop) || preheader || input.subject,
    eyebrow: shop && input.kind !== "sign_in" && input.kind !== "password_reset" && input.kind !== "confirm_email" ? shop : null,
    badge: copy.badge ?? null,
    heading: input.heading?.trim() || copy.heading?.(shop) || withoutPrefix(input.subject),
    blocks,
    footer: { reason: copy.reason(shop), settings: copy.settings && settingsHref ? { label: copy.settings.label, href: settingsHref } : null },
  });
}

/** Lines of one paragraph; "See your calls: https://..." (ours) becomes a "See your calls" link. */
function paragraphBlock(lines: string[], ours: (url: string) => boolean, muted: boolean): EmailBlock {
  const html = lines.map((line) => {
    const labelled = /^(.+?):\s+(https?:\/\/\S+)$/.exec(line);
    if (labelled && ours(labelled[2]!)) return linkHtml(labelled[1]!.trim(), labelled[2]!);
    const bare = /^https?:\/\/\S+$/.exec(line);
    if (bare && ours(bare[0])) return linkHtml(bare[0], bare[0]);
    return escapeHtml(line);
  }).join("<br>");
  return { type: "rich", html, muted };
}

function linkHtml(label: string, url: string): string {
  const href = safeHref(url);
  return href ? `<a href="${href}" style="color:#0759a8;text-decoration:underline">${escapeHtml(label)}</a>` : escapeHtml(label);
}

function sameOrigin(url: string, base: string): boolean {
  try { return new URL(url).origin === new URL(base).origin; } catch { return false; }
}

// ---------------------------------------------------------------------------------------------
// Shared bits

/** The plain-text footer: why, help, who, and the site's links. */
export function textFooter(baseUrl: string, reason: string): string[] {
  const base = trimBase(baseUrl);
  return ["--", reason, `Questions? Email ${EMAIL_HELP_ADDRESS}`, `${EMAIL_COMPANY_LINE}: ${base}`, `Privacy: ${base}/privacy`, `Terms: ${base}/terms`];
}

function withoutPrefix(text: string): string {
  return text.startsWith(OWNER_SMS_PREFIX) ? text.slice(OWNER_SMS_PREFIX.length) : text;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function capitalize(text: string): string {
  return text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : text;
}

/** The number the caller gave, else the number that called: only a real E.164 number. */
function callPhone(call: Pick<CallRecord, "fields" | "fromNumber">): string | null {
  return [call.fields.callbackNumber, call.fromNumber].find((value): value is string => Boolean(value) && /^\+[1-9]\d{7,14}$/.test(value!)) ?? null;
}

/** "(941) 555-0142" for a US number; anything else as it is. */
export function prettyNumber(e164: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : e164;
}

/** "Mon, Nov 30, 2:14 PM" in the shop's timezone. */
export function formatWhen(iso: string, timeZone: string): string {
  const parts = whenParts(iso, timeZone);
  return parts ? `${parts.day}, ${parts.time}` : iso;
}

function whenParts(iso: string, timeZone: string): { day: string; time: string } | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const format = (zone: string) => ({
    day: new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", month: "short", day: "numeric" }).format(at),
    time: new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" }).format(at),
  });
  try { return format(timeZone); } catch { return format("UTC"); }
}
