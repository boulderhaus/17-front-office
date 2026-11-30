import { randomUUID } from "node:crypto";
import type { OutboxNotification } from "../domain/models.js";
import { formatEmailBody } from "../adapters/resend.js";
import { callerFirstName, lineLiveSms, OWNER_SMS_PREFIX } from "../domain/owner-sms.js";
import type { CallRecord } from "../domain/models.js";
import { pushBody, type PushMessage } from "../adapters/web-push.js";

/**
 * The owner's new-call email: the same words as the owner text, so an owner without texts (texting not approved
 * yet, or never opted in) still hears about every lead. Subject is the text's first line:
 * "Otto: URGENT - no AC at Maria's" or "Otto: New call - Maria".
 */
export function ownerCallEmail(smsBody: string, settingsUrl: string, extraAnswers: ReadonlyArray<{ question: string; answer: string }> = []): string {
  const lines = smsBody.replace(new RegExp(`^${OWNER_SMS_PREFIX}`), "").split("\n");
  // The caller's answers to the shop's own questions ("Ask every caller") sit with the other details, before the
  // blank line and the link. Email only: the text stays short.
  const blank = lines.indexOf("");
  const answers = extraAnswers.map((item) => `${oneLine(item.question)}${/[?.!:]$/.test(oneLine(item.question)) ? "" : ":"} ${oneLine(item.answer)}`);
  const body = blank === -1 ? [...lines, ...answers] : [...lines.slice(0, blank), ...answers, ...lines.slice(blank)];
  return formatEmailBody(`${OWNER_SMS_PREFIX}${lines[0] ?? "New call"}`, `${body.join("\n")}\n\nChange your call alerts in Settings: ${settingsUrl}`);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** One owner email for a call, unique per call and kind (keyBase), so a retry never sends it twice. */
export function ownerCallEmailNotification(input: { tenantId: string; callId: string; email: string; smsBody: string; settingsUrl: string; high: boolean; keyBase: string; now: string; extraAnswers?: ReadonlyArray<{ question: string; answer: string }> | undefined }): OutboxNotification {
  return {
    id: randomUUID(), tenantId: input.tenantId, callId: input.callId, channel: "email",
    destinationRef: `email:${input.email}`,
    body: ownerCallEmail(input.smsBody, input.settingsUrl, input.extraAnswers ?? []),
    priority: input.high ? "high" : "normal", state: "pending", attempts: 0, nextAttemptAt: input.now,
    idempotencyKey: `${input.keyBase}:email`,
    providerReceipt: null, lastError: null, createdAt: input.now, sentAt: null,
  };
}

/**
 * The owner text as a phone notification: its first line is the title ("URGENT - Claire wants you" or
 * "New call - Maria"), the detail lines after it the body, and a tap opens the call in the app (the owner is signed
 * in there, so no call-back link). One tag per call, so a later alert for the call replaces an earlier one; a
 * follow-up after an urgent alert passes its own tag, so it sits beside that alert instead.
 */
export function ownerCallPushMessage(smsBody: string, callId: string, urgent: boolean, tag = `call:${callId}`): PushMessage {
  const lines = smsBody.replace(new RegExp(`^${OWNER_SMS_PREFIX}`), "").split("\n");
  const blank = lines.indexOf("");
  const content = (blank === -1 ? lines : lines.slice(0, blank)).map((line) => line.trim()).filter(Boolean);
  return {
    title: content[0] ?? "New call",
    body: content.slice(1).join(" · ") || "Open Call Otto to see the call.",
    url: `/app/calls/${encodeURIComponent(callId)}`,
    tag,
    urgent,
  };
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
 * What the urgent owner call says, in plain spoken words:
 * "Otto here: urgent call from Maria, no AC, wants someone today. Check your Call Otto app."
 */
export function urgentCallSpeech(call: Pick<CallRecord, "fields" | "emergency">, wants: string | null): string {
  const who = callerFirstName(call.fields.callerName) ?? "a caller";
  const evidence = call.emergency?.evidence.find((item) => item.trim());
  const what = (call.fields.problemDescription || evidence || "").replace(/\s+/g, " ").trim().slice(0, 90).replace(/[.,;:\s]+$/, "");
  const parts = [`Otto here: urgent call from ${who}`, what, wants ? wants.replace(/^Wants/, "wants") : null].filter(Boolean);
  return `${parts.join(", ")}. Check your Call Otto app.`;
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
  if (input.pushOn) out.push(ownerPushNotification({ tenantId: input.tenantId, callId: null, keyBase, now: input.now, message: { title: "Your line is live", body: `${number} now answers for ${input.businessName}.`, url: "/app", tag: "line-live" } }));
  if (input.email) {
    out.push({ ...common, id: randomUUID(), channel: "email", destinationRef: `email:${input.email}`, idempotencyKey: `${keyBase}:email`,
      body: formatEmailBody("Your Call Otto line is live", `Your Call Otto number ${number} now answers for ${input.businessName}.\n\nIf you haven't yet, send your missed calls to it: ${base}/app/start?step=forward\n\nSee your calls: ${base}/app`) });
  }
  for (const destinationRef of input.smsRefs) {
    out.push({ ...common, id: randomUUID(), channel: "sms", destinationRef, idempotencyKey: `${keyBase}:sms:${destinationRef}`,
      // No phone number in a text (carrier registration): the app shows the line and how to forward to it.
      body: lineLiveSms(input.businessName, `${base}/app`) });
  }
  return out;
}
