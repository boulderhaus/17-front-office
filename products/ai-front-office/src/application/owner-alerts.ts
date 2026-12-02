import { randomUUID } from "node:crypto";
import type { OutboxNotification } from "../domain/models.js";
import { formatBrandedEmailBody, formatEmailBody } from "../adapters/resend.js";
import { ownerCallAlertLines, ownerCallEmailContent, ownerCallEmailSubject, type OwnerEmailCall } from "../domain/owner-email.js";
import { callerFirstName, lineLiveSms, OWNER_SMS_PREFIX } from "../domain/owner-sms.js";
import { lineLiveEmail } from "../domain/notices.js";
import type { CallRecord } from "../domain/models.js";
import { pushBody, type PushMessage } from "../adapters/web-push.js";

/**
 * The owner's new-call email as it read before it had HTML: the same words as the owner text, so an owner without
 * texts (texting not approved yet, or never opted in) still hears about every lead. Subject is the text's first line:
 * "Otto: URGENT - no AC at Maria's" or "Otto: New call - Maria". The email sent now says more (ownerCallEmailContent);
 * this is what it carries as its "alert" words, which the end of the call compares against (emailAlertWords).
 */
export function ownerCallEmail(smsBody: string, settingsUrl: string, extraAnswers: ReadonlyArray<{ question: string; answer: string }> = []): string {
  // The caller's answers to the shop's own questions ("Ask every caller") sit with the other details, before the
  // blank line and the link. Email only: the text stays short.
  return formatEmailBody(ownerCallEmailSubject(smsBody), `${ownerCallAlertLines(smsBody, extraAnswers).join("\n")}\n\nChange your call alerts in Settings: ${settingsUrl}`);
}

/**
 * One owner email for a call, unique per call and kind (keyBase), so a retry never sends it twice. The email is built
 * from the call itself (who, their number, the problem, the place, the time, the shop's own questions, when it came
 * in), with the owner text's first line as its subject.
 */
export function ownerCallEmailNotification(input: {
  tenantId: string; callId: string; email: string; smsBody: string; settingsUrl: string; high: boolean; keyBase: string; now: string;
  call: OwnerEmailCall;
  shop: string; timeZone: string; baseUrl: string; link: string; update: boolean; when: string | null;
}): OutboxNotification {
  const content = ownerCallEmailContent({
    baseUrl: input.baseUrl, shop: input.shop, timeZone: input.timeZone, call: input.call, smsBody: input.smsBody,
    update: input.update, link: input.link, when: input.when, settingsUrl: input.settingsUrl,
  });
  return {
    id: randomUUID(), tenantId: input.tenantId, callId: input.callId, channel: "email",
    destinationRef: `email:${input.email}`,
    body: formatEmailBody(content.subject, content.text, [], { html: content.html, alert: ownerCallEmail(input.smsBody, input.settingsUrl, input.call.fields.extraAnswers ?? []) }),
    priority: input.high ? "high" : "normal", state: "pending", attempts: 0, nextAttemptAt: input.now,
    idempotencyKey: `${input.keyBase}:email`,
    providerReceipt: null, lastError: null, createdAt: input.now, sentAt: null,
  };
}

/** A push title fits a lock screen: 40 characters at most, cut at a word. */
export const PUSH_TITLE_MAX = 40;

/**
 * The owner text as a phone notification: its first line is the title ("URGENT - Claire wants you" or
 * "New call - Maria", 40 characters at most), the detail lines after it the body, and a tap opens the call in the app
 * (the owner is signed in there, so no call-back link). Every line but the labelled link ("Call back: https://...")
 * and the STOP line counts, blank lines or not, so a text that sets its first line apart still reads in full. One tag
 * per call, so a later alert for the call replaces an earlier one; a follow-up after an urgent alert passes its own
 * tag, so it sits beside that alert instead.
 */
export function ownerCallPushMessage(smsBody: string, callId: string, urgent: boolean, tag = `call:${callId}`, emergency = false): PushMessage {
  const lines = smsBody.replace(new RegExp(`^${OWNER_SMS_PREFIX}`), "").split("\n").map((line) => line.trim());
  const content = lines.filter((line) => line && !/^[^:]{1,40}:\s+https?:\/\/\S+$/.test(line) && !/^https?:\/\/\S+$/.test(line) && !/^Reply STOP\b/i.test(line));
  const title = content[0] ?? "New call";
  return {
    title: clipTitle(title),
    body: [...(title.length > PUSH_TITLE_MAX ? [title] : []), ...content.slice(1)].join(" · ") || "Tap to see the call.",
    url: `/app/calls/${encodeURIComponent(callId)}`,
    tag,
    urgent: urgent || emergency,
    ...(emergency ? { level: "emergency" as const } : {}),
  };
}

function clipTitle(title: string): string {
  if (title.length <= PUSH_TITLE_MAX) return title;
  const cut = title.slice(0, PUSH_TITLE_MAX - 3);
  // A cut that lands at the end of a word keeps the word.
  const space = title.charAt(cut.length) === " " ? cut.length : cut.lastIndexOf(" ");
  return `${(space > PUSH_TITLE_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.'-]+$/, "")}...`;
}

/** A push to every phone with call alerts on; a no-op send when the shop has none. */
export function ownerPushNotification(input: { tenantId: string; callId: string | null; message: PushMessage; keyBase: string; now: string; destinationRef?: string }): OutboxNotification {
  return {
    id: randomUUID(), tenantId: input.tenantId, callId: input.callId, channel: "push",
    destinationRef: input.destinationRef ?? "devices",
    body: pushBody(input.message),
    priority: input.message.urgent ? "high" : "normal", state: "pending", attempts: 0, nextAttemptAt: input.now,
    idempotencyKey: `${input.keyBase}:push`,
    providerReceipt: null, lastError: null, createdAt: input.now, sentAt: null,
  };
}

/**
 * What the urgent owner call says, in plain spoken words: who and how urgent first, what's wrong, what they want, then
 * the one thing to do. Read twice on the call (see the owner-call adapter).
 * "Otto here: urgent call from Maria. No AC. Wants someone today. Call them back from your Call Otto app."
 * A life-safety call says "emergency call" and "Call them back now".
 */
export function urgentCallSpeech(call: Pick<CallRecord, "fields" | "emergency">, wants: string | null): string {
  const who = callerFirstName(call.fields.callerName) ?? "a caller";
  const evidence = call.emergency?.evidence.find((item) => item.trim());
  const what = (call.fields.problemDescription || evidence || "").replace(/\s+/g, " ").trim().slice(0, 90).replace(/[.,;:\s]+$/, "");
  const sentence = (text: string | null | undefined) => text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}.` : null;
  const emergency = call.emergency?.severity === "life_safety";
  const parts = [
    `Otto here: ${emergency ? "emergency" : "urgent"} call from ${who}.`,
    sentence(what),
    sentence(wants),
    `Call them back${emergency ? " now" : ""} from your Call Otto app.`,
  ].filter(Boolean);
  return parts.join(" ");
}

/** One urgent owner call per call record, to the owner's mobile. */
export function urgentOwnerCallNotification(input: { tenantId: string; callId: string; speech: string; now: string }): OutboxNotification {
  return {
    id: randomUUID(), tenantId: input.tenantId, callId: input.callId, channel: "voice",
    destinationRef: "owner-primary",
    body: input.speech,
    priority: "high", state: "pending", attempts: 0, nextAttemptAt: input.now,
    idempotencyKey: `urgent-owner-call:${input.callId}`,
    providerReceipt: null, lastError: null, createdAt: input.now, sentAt: null,
  };
}

/** "(941) 555-0123" from "+19415550123". */
function spokenNumber(e164: string): string {
  const digits = e164.replace(/^\+1/, "");
  return /^\d{10}$/.test(digits) ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : e164;
}

/**
 * "Your line is live": by push, email and (once texting is approved, for opted-in owners) text. One of each per
 * number, so a retry or a second replica never repeats it.
 */
export function lineLiveNotifications(input: { tenantId: string; businessName: string; inboundNumber: string; baseUrl: string; email: string | null; pushOn: boolean; smsRefs: string[]; now: string }): OutboxNotification[] {
  const number = spokenNumber(input.inboundNumber);
  const keyBase = `line-live:${input.tenantId}:${input.inboundNumber}`;
  const base = input.baseUrl.replace(/\/$/, "");
  const common = { tenantId: input.tenantId, callId: null, priority: "normal" as const, state: "pending" as const, attempts: 0, nextAttemptAt: input.now, providerReceipt: null, lastError: null, createdAt: input.now, sentAt: null };
  const out: OutboxNotification[] = [];
  // Every channel points at the one step left: the forwarding step of setup.
  if (input.pushOn) out.push(ownerPushNotification({ tenantId: input.tenantId, callId: null, keyBase, now: input.now, message: { title: "Your Otto line is ready", body: `Finish forwarding so calls reach Otto at ${number}.`, url: "/app/start?step=forward", tag: "line-live" } }));
  if (input.email) {
    const email = lineLiveEmail({ businessName: input.businessName, number: input.inboundNumber, baseUrl: base });
    out.push({ ...common, id: randomUUID(), channel: "email", destinationRef: `email:${input.email}`, idempotencyKey: `${keyBase}:email`,
      body: formatBrandedEmailBody("line_live", email.subject, email.text, { baseUrl: base, shop: input.businessName, preheader: email.preheader }) });
  }
  for (const destinationRef of input.smsRefs) {
    out.push({ ...common, id: randomUUID(), channel: "sms", destinationRef, idempotencyKey: `${keyBase}:sms:${destinationRef}`,
      // No phone number in a text (carrier registration): the page shows the line and how to forward to it.
      body: lineLiveSms(input.businessName, `${base}/app/start?step=forward`) });
  }
  return out;
}
