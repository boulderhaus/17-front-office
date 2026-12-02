import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { isPaidStatus } from "../domain/billing.js";
import { formatBrandedEmailBody, formatEmailBody } from "../adapters/resend.js";
import { TelnyxProvisioner } from "../adapters/telnyx-provisioning.js";
import { TelnyxVoiceRoutingClient } from "../adapters/telnyx.js";
import type { Environment } from "../config/environment.js";
import { forwardingOffInstruction, type CarrierInfo } from "../domain/forwarding.js";
import type { CallRecord, OutboxNotification } from "../domain/models.js";
import { graceReminderEmail, graceReminderText } from "../domain/notices.js";
import type { Clock, Store } from "../ports.js";
import { redactError } from "./retry.js";
import { readVoiceLabLine } from "./voice-lab.js";

/**
 * Billing grace line. When a shop's subscription lapses we keep its Call Otto number answering
 * with a voicemail (callers forwarded from the business phone never hit a dead line), text the
 * owner each message, remind them on day 23, and release the number on day 30.
 */
export const GRACE_DAYS = 30;
export const GRACE_REMINDER_DAY = 23;
const DAY_MS = 24 * 60 * 60_000;
export const GRACE_PROVIDER = "billing";
export const GRACE_STARTED_KEY = "grace_started_at";
/** How long a "no transcript" voicemail alert waits for the transcript before it goes out anyway. */
export const VOICEMAIL_FALLBACK_DELAY_MS = 3 * 60_000;

export interface GraceContext {
  store: Store;
  env: Environment;
  clock: Clock;
  fetcher?: typeof fetch | undefined;
  log: (entry: Record<string, unknown>) => void;
}

export async function graceStartedAt(store: Store, tenantId: string): Promise<string | null> {
  return store.getIntegrationSecret(tenantId, GRACE_PROVIDER, GRACE_STARTED_KEY);
}

/** End grace and withdraw a day-23 reminder that has not gone out yet. */
export async function clearGrace(store: Store, tenantId: string): Promise<void> {
  const startedAt = await graceStartedAt(store, tenantId);
  if (!startedAt) return;
  const config = await store.getConfig(tenantId).catch(() => null);
  const base = `grace-reminder:${tenantId}:${startedAt}`;
  for (const key of [...(config?.ownerNotificationRefs ?? []).map((reference) => `${base}:${reference}`), `${base}:email`]) {
    await store.cancelPendingNotification(key);
  }
  await store.deleteIntegrationSecret(tenantId, GRACE_PROVIDER, GRACE_STARTED_KEY);
}

export async function offInstruction(store: Store, tenantId: string): Promise<string> {
  return forwardingOffInstruction(await carrierFamilyOf(store, tenantId));
}

/** The shop's carrier family as saved (the forwarding code to stop forwarding depends on it), or null. */
export async function carrierFamilyOf(store: Store, tenantId: string): Promise<CarrierInfo["family"] | null> {
  const carrierJson = await store.getIntegrationSecret(tenantId, "forwarding", "carrier");
  let carrier: CarrierInfo | null = null;
  try { carrier = carrierJson ? JSON.parse(carrierJson) as CarrierInfo : null; } catch { carrier = null; }
  return carrier?.family ?? null;
}

export function lowerFirst(text: string): string {
  return `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

/**
 * Numbers and assistants we bought for a shop go back to Telnyx. True only when nothing of ours is
 * left at Telnyx; false (logged) when the release failed or cannot run, so the grace sweep retries.
 */
export async function releaseProvisionedLine(context: GraceContext, tenantId: string): Promise<boolean> {
  const { store, env } = context;
  const [assistantId, inbound, pending] = await Promise.all([
    store.getIntegrationSecret(tenantId, "telnyx", "provisioned_assistant_id"),
    store.getIntegrationSecret(tenantId, "telnyx", "inbound_number"),
    store.getIntegrationSecret(tenantId, "telnyx", "pending_number"),
  ]);
  if (!assistantId) return true; // not a line we provisioned: nothing of ours to give back
  // The voice lab line (src/application/voice-lab.ts) is never released by a shop's cancel, grace or delete.
  const lab = await readVoiceLabLine(store);
  const saved = inbound ?? pending;
  const phoneNumber = lab && saved === lab.phoneNumber ? null : saved;
  if (lab && assistantId === lab.assistantId && !phoneNumber) return true;
  if (!env.TELNYX_API_KEY) {
    context.log({ level: "error", event: "line_release_blocked", tenantId, reason: "TELNYX_API_KEY is not set" });
    return false;
  }
  try {
    await new TelnyxProvisioner({
      apiKey: env.TELNYX_API_KEY,
      templateAssistantId: env.TELNYX_TEMPLATE_ASSISTANT_ID ?? env.TELNYX_ASSISTANT_ID ?? "",
      messagingProfileId: env.TELNYX_MESSAGING_PROFILE_ID ?? "",
      ...(context.fetcher ? { fetcher: context.fetcher } : {}),
      campaignId: env.TELNYX_CAMPAIGN_ID,
    }).release({ phoneNumber, assistantId: lab && assistantId === lab.assistantId ? null : assistantId });
    return true;
  } catch (error) {
    context.log({ level: "error", event: "line_release_failed", tenantId, phoneNumber, assistantId, error: redactError(error) });
    return false;
  }
}

/**
 * Queue one owner message: SMS to every owner number that can receive it, or email to the owner
 * when no SMS can be delivered. Idempotent per `idempotencyBase`.
 */
export async function queueOwnerMessage(context: GraceContext, input: {
  tenantId: string;
  sms: string;
  emailSubject: string;
  emailText?: string;
  /** The email's own HTML part (the voicemail email), else the email text in the Call Otto layout. */
  emailHtml?: string;
  /** The preview line under the subject, for an email in the Call Otto layout (no emailHtml). */
  emailPreheader?: string;
  idempotencyBase: string;
  priority?: OutboxNotification["priority"];
  sendAfter?: Date;
}): Promise<{ channel: "sms" | "email" | null; queued: number; idempotencyKeys: string[] }> {
  const { store, env } = context;
  const now = context.clock.now().toISOString();
  const nextAttemptAt = (input.sendAfter ?? context.clock.now()).toISOString();
  const base = (channel: "sms" | "email", destinationRef: string, body: string, idempotencyKey: string): OutboxNotification => ({
    id: randomUUID(), tenantId: input.tenantId, callId: null, channel, destinationRef, body,
    priority: input.priority ?? "high", state: "pending", attempts: 0, nextAttemptAt,
    idempotencyKey, providerReceipt: null, lastError: null, createdAt: now, sentAt: null,
  });
  const config = await store.getConfig(input.tenantId);
  const smsConfigured = Boolean(env.TELNYX_API_KEY && env.TELNYX_FROM_NUMBER && env.TELNYX_MESSAGING_PROFILE_ID) || env.DEMO_MODE;
  const smsRefs: string[] = [];
  if (smsConfigured) {
    for (const reference of config.ownerNotificationRefs) {
      const phone = await store.getIntegrationSecret(input.tenantId, "notifications", reference);
      if (phone && !await store.isSmsOptedOut(input.tenantId, phone)) smsRefs.push(reference);
    }
  }
  if (smsRefs.length > 0) {
    const keys = smsRefs.map((reference) => `${input.idempotencyBase}:${reference}`);
    let queued = 0;
    for (const [index, reference] of smsRefs.entries()) {
      if (await store.enqueueNotification(base("sms", reference, input.sms, keys[index]!))) queued += 1;
    }
    return { channel: "sms", queued, idempotencyKeys: keys };
  }
  const account = await store.getOwnerAccountByTenant(input.tenantId);
  if (account && env.RESEND_API_KEY && env.RESEND_FROM_EMAIL) {
    const key = `${input.idempotencyBase}:email`;
    const text = input.emailText ?? input.sms;
    const body = input.emailHtml
      ? formatEmailBody(input.emailSubject, text, [], { html: input.emailHtml })
      : formatBrandedEmailBody("owner_notice", input.emailSubject, text, { baseUrl: env.PUBLIC_BASE_URL, shop: config.businessName, preheader: input.emailPreheader ?? null });
    const queued = await store.enqueueNotification(base("email", `email:${account.email}`, body, key));
    return { channel: "email", queued: queued ? 1 : 0, idempotencyKeys: [key] };
  }
  context.log({ level: "error", event: "owner_message_undeliverable", tenantId: input.tenantId, idempotencyBase: input.idempotencyBase });
  return { channel: null, queued: 0, idempotencyKeys: [] };
}

// ---------------------------------------------------------------------------------------------
// Voicemail TeXML

export function escapeXml(value: string): string {
  return value.replace(/[<>&"']/g, (character) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[character]!);
}

export function voicemailToken(secret: string, tenantId: string, callSid: string): string {
  return createHmac("sha256", secret).update(`front-office-voicemail\0${tenantId}\0${callSid}`).digest("base64url");
}

export function voicemailTokenMatches(secret: string, tenantId: string, callSid: string, supplied: string | null): boolean {
  if (!supplied) return false;
  const expected = Buffer.from(voicemailToken(secret, tenantId, callSid));
  const given = Buffer.from(supplied);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function renderVoicemailTexml(input: { businessName: string; publicBaseUrl: string; tenantId: string; callSid: string; token: string; fallback?: boolean }): string {
  const base = input.publicBaseUrl.replace(/\/$/, "");
  const query = `t=${encodeURIComponent(input.tenantId)}&amp;s=${encodeURIComponent(input.token)}${input.fallback ? "&amp;k=fallback" : ""}`;
  const greeting = input.fallback ? PIPELINE_FALLBACK_GREETING : `You've reached ${input.businessName}. We can't get to the phone right now. Please leave your name, number and what you need after the tone, and we'll call you back.`;
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<Response>`,
    `<Say>${escapeXml(greeting)}</Say>`,
    `<Record action="${base}/texml/voicemail/done" method="POST" maxLength="120" playBeep="true" finishOnKey="#" trim="trim-silence"`
      + ` recordingStatusCallback="${base}/texml/voicemail/recording?${query}" recordingStatusCallbackMethod="POST" recordingStatusCallbackEvent="completed"`
      + ` transcription="true" transcriptionCallback="${base}/texml/voicemail/transcription?${query}"/>`,
    `<Hangup/>`,
    `</Response>`,
  ].join("\n");
}

/** The custom voice pipeline's stream dropped (POST /texml/pipeline-fallback): the owner calls back, a message is taken. */
export const PIPELINE_FALLBACK_GREETING = "Sorry, we got cut off. The owner will call you right back. To help, leave your name, number and what you need after the tone.";
/** The follow-up's reason, and the problem until the message's words arrive, for a call whose voice stream dropped. */
export const PIPELINE_FALLBACK_REASON = "Call dropped. Call them back";

export function renderHangupTexml(message: string | null): string {
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<Response>`,
    ...(message ? [`<Say>${escapeXml(message)}</Say>`] : []),
    `<Hangup/>`,
    `</Response>`,
  ].join("\n");
}

/** The provider call id a grace-period voicemail is kept under (one record per voicemail call). */
export const voicemailCallId = (callSid: string): string => `voicemail:${callSid}`.slice(0, 200);
/** Marks a call record that is a voicemail left while the plan was paused, not a call Otto answered. */
export const GRACE_VOICEMAIL_FLAG = "grace_voicemail";

/**
 * Keep a grace-period voicemail as a call the owner can open: who called (their number stays on the record, never
 * in a text), what they said, and an open follow-up. Owner texts about it link to this call's call-back page.
 * Safe to call from both provider callbacks (recording, then transcript): the second fills in the words.
 */
export async function recordGraceVoicemail(store: Store, clock: Clock, input: { tenantId: string; callSid: string; from: string | null; transcript: string | null; fallback?: boolean; followUp?: boolean }): Promise<CallRecord> {
  const providerCallId = voicemailCallId(input.callSid);
  return store.withLock(`call:${providerCallId}`, async () => {
    const now = clock.now().toISOString();
    const existing = await store.getCallByProviderId(providerCallId);
    // The whole message is kept on the call (texts carry only a short piece of it).
    const words = input.transcript?.replace(/\s+/g, " ").trim().slice(0, 4_000) || null;
    // The follow-up is made (or made again, if an earlier try saved the call and then failed) on every pass.
    const ensureTask = async (callId: string): Promise<void> => {
      // A dropped pipeline call whose own record already holds the follow-up: this one keeps only the message.
      if (input.followUp === false) return;
      if (await store.getCallbackTaskForCall(callId)) return;
      const config = await store.getConfig(input.tenantId);
      await store.saveCallbackTask({
        id: randomUUID(), tenantId: input.tenantId, callId, ownerRef: config.ownerNotificationRefs[0] ?? "shop-owner",
        reason: input.fallback ? PIPELINE_FALLBACK_REASON : "Voicemail left while the plan was paused", priority: "normal", status: "open", dueAt: now,
        completedAt: null, completionSource: null, createdAt: now, updatedAt: now,
      });
    };
    const from = input.from && /^\+[1-9]\d{7,14}$/.test(input.from) ? input.from : null;
    // A caller the shop already knows keeps their name (their latest call from this number that has one).
    const knownName = async (): Promise<string | null> => (from ? (await store.listCalls(input.tenantId, 250)).find((call) => call.fromNumber === from && call.fields.callerName?.trim())?.fields.callerName ?? null : null);
    if (existing) {
      if (existing.tenantId !== input.tenantId) throw new Error("Voicemail belongs to another shop");
      // The second callback fills in what the first did not have: the words, or the caller's number.
      const addWords = Boolean(words) && !existing.transcript;
      const addFrom = Boolean(from) && !existing.fromNumber;
      await ensureTask(existing.id);
      if (!addWords && !addFrom) return existing;
      const updated: CallRecord = {
        ...existing,
        ...(addFrom ? { fromNumber: from!, fromNumberVerified: true } : {}),
        ...(addWords ? { transcript: `Caller: ${words}` } : {}),
        fields: {
          ...existing.fields,
          ...(addFrom ? { callbackNumber: from, callerName: existing.fields.callerName ?? await knownName() } : {}),
          ...(addWords ? { problemDescription: `Voicemail: ${transcriptSnippet(words!, 160)}` } : {}),
        },
        updatedAt: now,
      };
      await store.saveCall(updated);
      return updated;
    }
    const callerName = await knownName();
    const call: CallRecord = {
      id: randomUUID(), tenantId: input.tenantId, providerCallId, fromNumber: from ?? "", fromNumberVerified: Boolean(from),
      startedAt: now, endedAt: now, durationSeconds: null,
      fields: {
        callerName, companyName: null, callbackNumber: from, address: null, serviceCategory: null,
        serviceCategoryConfidence: 0, problemDescription: words ? `Voicemail: ${transcriptSnippet(words, 160)}` : input.fallback ? PIPELINE_FALLBACK_REASON : "Left a voicemail", equipmentDetails: null,
        accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: true, confidence: 0,
      },
      emergency: null, outcome: "handoff_queued", transcript: words ? `Caller: ${words}` : null, recordingUrl: null,
      consentState: "unknown", billingDisposition: "not_billable", qualityFlags: [GRACE_VOICEMAIL_FLAG], createdAt: now, updatedAt: now,
    };
    await store.saveCall(call);
    await ensureTask(call.id);
    return call;
  });
}

export function transcriptSnippet(text: string, limit = 200): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1).trimEnd()}…`;
}

// ---------------------------------------------------------------------------------------------
// Grace sweep: day-23 reminder, day-30 release. Safe to run on every replica.

export class GraceLineService {
  constructor(private readonly context: GraceContext) {}

  async runOnce(): Promise<{ reminded: number; released: number }> {
    let reminded = 0;
    let released = 0;
    for (const tenantId of await this.context.store.listTenantIds()) {
      const seen = await graceStartedAt(this.context.store, tenantId);
      if (!seen) continue;
      try {
        const outcome = await this.context.store.withLock(`billing:${tenantId}`, () => this.advance(tenantId, seen));
        if (outcome === "reminded") reminded += 1;
        if (outcome === "released") released += 1;
      } catch (error) {
        this.context.log({ level: "error", event: "grace_sweep_failed", tenantId, error: redactError(error) });
      }
    }
    return { reminded, released };
  }

  private async advance(tenantId: string, seen: string): Promise<"reminded" | "released" | null> {
    const { store, clock, log } = this.context;
    const startedAt = await graceStartedAt(store, tenantId);
    if (startedAt !== seen) return null; // finished by another replica, ended by payment, or restarted
    const [subscription, account] = await Promise.all([store.getSubscription(tenantId), store.getOwnerAccountByTenant(tenantId)]);
    if (isPaidStatus(subscription?.status) || !account) {
      await clearGrace(store, tenantId);
      return null;
    }
    const elapsed = clock.now().getTime() - Date.parse(startedAt);
    if (!Number.isFinite(elapsed)) {
      await clearGrace(store, tenantId);
      return null;
    }
    if (elapsed >= GRACE_DAYS * DAY_MS) {
      // Last look before anything irreversible: payment may have landed while this sweep waited for the lock.
      const [stillStarted, latest] = await Promise.all([graceStartedAt(store, tenantId), store.getSubscription(tenantId)]);
      if (stillStarted !== startedAt || isPaidStatus(latest?.status)) return null;
      if (!await this.disconnectUnownedNumber(tenantId)) return null; // retried next sweep
      if (!await releaseProvisionedLine(this.context, tenantId)) return null; // retried next sweep
      await Promise.all(["inbound_number", "pending_number", "provisioned_assistant_id"].map((key) => store.deleteIntegrationSecret(tenantId, "telnyx", key)));
      await store.withLock(`config:${tenantId}`, async () => {
        const current = await store.getConfig(tenantId);
        await store.saveConfig({ ...current, paused: true, pausedForBilling: false });
      });
      // The number is gone: paying again means going live again with a new number.
      await store.updateOwnerAccountStatus(account.id, "pending_activation", clock.now().toISOString());
      await clearGrace(store, tenantId);
      log({ level: "warn", event: "grace_line_released", tenantId });
      return "released";
    }
    if (elapsed >= GRACE_REMINDER_DAY * DAY_MS) {
      const config = await store.getConfig(tenantId);
      const family = await carrierFamilyOf(store, tenantId);
      const daysLeft = Math.max(1, Math.ceil((GRACE_DAYS * DAY_MS - elapsed) / DAY_MS));
      const baseUrl = this.context.env.PUBLIC_BASE_URL;
      const email = graceReminderEmail({ daysLeft, shop: config.businessName, family, baseUrl });
      const result = await queueOwnerMessage(this.context, {
        tenantId,
        sms: graceReminderText({ daysLeft, family, baseUrl }),
        emailSubject: email.subject,
        // The email's button opens the plan, where the card is.
        emailText: email.text,
        emailPreheader: email.preheader,
        idempotencyBase: `grace-reminder:${tenantId}:${startedAt}`,
      });
      if (result.queued > 0) {
        log({ level: "info", event: "grace_reminder_queued", tenantId, channel: result.channel });
        return "reminded";
      }
    }
    return null;
  }

  /** A number we did not buy is never deleted, but it must stop answering with this shop's voicemail. */
  private async disconnectUnownedNumber(tenantId: string): Promise<boolean> {
    const { store, env, log } = this.context;
    const [assistantId, inbound] = await Promise.all([
      store.getIntegrationSecret(tenantId, "telnyx", "provisioned_assistant_id"),
      store.getIntegrationSecret(tenantId, "telnyx", "inbound_number"),
    ]);
    if (assistantId || !inbound) return true; // ours (deleted by the release) or nothing to move
    if ((await readVoiceLabLine(store))?.phoneNumber === inbound) return true; // the voice lab line is never moved
    const route = await store.getProviderRouteForTenant("telnyx", tenantId);
    if (!env.TELNYX_API_KEY || !route) {
      log({ level: "error", event: "grace_disconnect_blocked", tenantId, reason: env.TELNYX_API_KEY ? "no assistant route" : "TELNYX_API_KEY is not set" });
      return false;
    }
    try {
      await new TelnyxVoiceRoutingClient({
        apiKey: env.TELNYX_API_KEY, phoneNumber: inbound, assistantId: route.externalId,
        voicemailConnectionId: env.TELNYX_VOICEMAIL_APP_ID,
        ...(this.context.fetcher ? { fetcher: this.context.fetcher } : {}),
      }).setPaused(true);
      return true;
    } catch (error) {
      log({ level: "error", event: "grace_disconnect_failed", tenantId, error: redactError(error) });
      return false;
    }
  }
}
