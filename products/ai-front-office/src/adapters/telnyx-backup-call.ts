import { randomUUID } from "node:crypto";
import { withTimeout } from "../application/retry.js";
import { BACKUP_AGREED_WORDS, BACKUP_CONFIRM_PROMPT, BACKUP_STOPPED_WORDS, backupAlertPrompt } from "../domain/emergency-backup.js";
import { isUsDialable } from "../domain/area-codes.js";
import type { OutboxNotification } from "../domain/models.js";
import { NotificationHeldError, type Clock, type NotificationPort } from "../ports.js";

/**
 * Otto's calls to a shop's backup person: the one confirmation call ("press 1 to agree") and the emergency call
 * ("press 1 if you've got it"). They run on the same outbound path as the owner's urgent alert call (the Call Control
 * connection, our number, our webhook, words carried in client_state), through the outbox like every other alert.
 * Voice only: the backup never gets a text.
 */
const STATE_PREFIX = "backup-call:";
const SPEECH_LIMIT = 300;
/** The outbox destination of every backup call: "emergency-backup:<kind>:<attempt>:<backup's addedAt>". */
export const BACKUP_DESTINATION_PREFIX = "emergency-backup:";

export type BackupCallKind = "confirm" | "alert";

export function isBackupCallNotification(notification: Pick<OutboxNotification, "channel" | "destinationRef">): boolean {
  return notification.channel === "voice" && notification.destinationRef.startsWith(BACKUP_DESTINATION_PREFIX);
}

/** One call to the backup, keyed so a retry or a second replica never rings them twice. */
export function backupCallNotification(input: { tenantId: string; callId: string | null; kind: BackupCallKind; attempt: number; stamp: string; speech: string; now: string; key: string }): OutboxNotification {
  return {
    id: randomUUID(), tenantId: input.tenantId, callId: input.callId, channel: "voice",
    destinationRef: `${BACKUP_DESTINATION_PREFIX}${input.kind}:${input.attempt}:${input.stamp}`,
    body: input.speech.slice(0, SPEECH_LIMIT),
    priority: "high", state: "pending", attempts: 0, nextAttemptAt: input.now,
    idempotencyKey: input.key,
    providerReceipt: null, lastError: null, createdAt: input.now, sentAt: null,
  };
}

function parseDestination(reference: string): { kind: BackupCallKind; attempt: number; stamp: string } | null {
  const match = /^emergency-backup:(confirm|alert):(\d{1,2}):(.+)$/.exec(reference);
  return match ? { kind: match[1] as BackupCallKind, attempt: Number(match[2]), stamp: match[3]! } : null;
}

/** A dial's answer from the provider; never throws. */
export type BackupDialOutcome = { kind: "placed"; callControlId: string } | { kind: "refused"; reason: string } | { kind: "unknown"; reason: string };
export type BackupPlaceResult = { status: "placed"; callControlId: string } | { status: "skipped"; reason: string } | { status: "failed"; reason: string };

/**
 * Decides, right before the provider request and under the locks the owner's changes take, whether this call may
 * still go out, and records it (see EmergencyBackup.placeAlertCall and placeBackupConfirmCall).
 */
export interface BackupDialGuard {
  alert(input: { tenantId: string; callId: string; attempt: number; stamp: string }, dial: (phone: string) => Promise<BackupDialOutcome>): Promise<BackupPlaceResult>;
  confirm(input: { tenantId: string; stamp: string; key: string }, dial: (phone: string) => Promise<BackupDialOutcome>): Promise<BackupPlaceResult>;
}

export interface BackupCallOptions {
  apiKey: string;
  connectionId: string;
  from: string;
  webhookUrl: string;
  clock: Clock;
  guard: BackupDialGuard;
  /** Provider test mode: only these numbers may be called. */
  allowedDestinations?: ReadonlySet<string>;
  fetcher?: typeof fetch;
}

export class TelnyxBackupCallSender implements NotificationPort {
  constructor(private readonly options: BackupCallOptions) {}

  async send(notification: OutboxNotification): Promise<{ providerReceipt: string }> {
    if (!isBackupCallNotification(notification)) throw new Error("Backup calls only send backup voice notifications");
    const target = parseDestination(notification.destinationRef);
    if (!target) throw new NotificationHeldError("Unreadable backup call");
    const dial = (phone: string) => this.dial(notification, target, phone);
    const result = target.kind === "alert" && notification.callId
      ? await this.options.guard.alert({ tenantId: notification.tenantId, callId: notification.callId, attempt: target.attempt, stamp: target.stamp }, dial)
      : target.kind === "confirm"
        ? await this.options.guard.confirm({ tenantId: notification.tenantId, stamp: target.stamp, key: notification.idempotencyKey }, dial)
        : { status: "skipped" as const, reason: "Backup call without its emergency" };
    // Skipped or failed: held, never retried by the outbox (the follow-up decides what happens next).
    if (result.status !== "placed") throw new NotificationHeldError(result.reason);
    return { providerReceipt: `backup-call:${result.callControlId}` };
  }

  /** One provider request, never retried here: a timeout may still have created the call. */
  private async dial(notification: OutboxNotification, target: { kind: BackupCallKind; attempt: number; stamp: string }, phone: string): Promise<BackupDialOutcome> {
    if (!/^\+1[2-9]\d{9}$/.test(phone) || !isUsDialable(phone)) return { kind: "refused", reason: "No backup mobile number to call" };
    if (this.options.allowedDestinations && !this.options.allowedDestinations.has(phone)) return { kind: "refused", reason: "Provider test mode: backup number is not allowlisted" };
    let response: Response;
    try {
      response = await withTimeout((this.options.fetcher ?? fetch)("https://api.telnyx.com/v2/calls", {
        method: "POST",
        headers: { authorization: `Bearer ${this.options.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          connection_id: this.options.connectionId,
          to: phone,
          from: this.options.from,
          timeout_secs: 30,
          time_limit_secs: 120,
          webhook_url: this.options.webhookUrl,
          client_state: backupCallClientState({ tenantId: notification.tenantId, callId: notification.callId, kind: target.kind, attempt: target.attempt, stamp: target.stamp, speech: notification.body, phase: "dial" }),
        }),
      }), 8_000);
    } catch (error) {
      return { kind: "unknown", reason: `Backup call not confirmed, not retried: ${error instanceof Error ? error.message.slice(0, 120) : "request failed"}` };
    }
    const payload = await response.json().catch(() => ({})) as { data?: { call_control_id?: unknown } };
    const callControlId = typeof payload.data?.call_control_id === "string" ? payload.data.call_control_id : null;
    if (response.ok && callControlId) return { kind: "placed", callControlId };
    // A 5xx may or may not have created the call; a 4xx did not.
    return response.status >= 500 || response.ok ? { kind: "unknown", reason: `Backup call unconfirmed (HTTP ${response.status}), not retried` } : { kind: "refused", reason: `Backup call refused with HTTP ${response.status}` };
  }
}

/** What a backup call carries in client_state: which shop, call and backup, the words, and where the call is. */
export interface BackupCallState {
  tenantId: string;
  callId: string | null;
  kind: BackupCallKind;
  attempt: number;
  /** The backup's addedAt when the call was queued: an answer only counts for that same backup. */
  stamp: string;
  speech: string;
  /** dial: ringing or just answered. gather: reading, listening for a key. bye: saying the last words. */
  phase: "dial" | "gather" | "bye";
}

export function backupCallClientState(state: BackupCallState): string {
  return Buffer.from(`${STATE_PREFIX}${JSON.stringify({ t: state.tenantId, c: state.callId, k: state.kind, a: state.attempt, m: state.stamp, s: state.speech.slice(0, SPEECH_LIMIT), p: state.phase })}`).toString("base64");
}

/** A backup call's state from a (signed) webhook's client_state; null for any other call. */
export function backupCallState(clientState: unknown): BackupCallState | null {
  if (typeof clientState !== "string" || !clientState) return null;
  const decoded = Buffer.from(clientState, "base64").toString("utf8");
  if (!decoded.startsWith(STATE_PREFIX)) return null;
  try {
    const value = JSON.parse(decoded.slice(STATE_PREFIX.length)) as Record<string, unknown>;
    if (typeof value.t !== "string" || (value.c !== null && typeof value.c !== "string") || (value.k !== "confirm" && value.k !== "alert")
      || typeof value.a !== "number" || typeof value.m !== "string" || typeof value.s !== "string" || (value.p !== "dial" && value.p !== "gather" && value.p !== "bye")) return null;
    return { tenantId: value.t, callId: value.c as string | null, kind: value.k, attempt: value.a, stamp: value.m, speech: value.s, phase: value.p };
  } catch {
    return null;
  }
}

const VOICE = { voice: "AWS.Polly.Joanna", language: "en-US" };

export interface BackupCallHandlers {
  /** Confirmation call: they pressed 1. */
  agreed: () => Promise<void>;
  /** Emergency call: picked up. */
  answered: () => Promise<void>;
  /** Emergency call: the call hung up, in any phase (the follow-up knows whether it was answered). */
  hungUp: () => Promise<void>;
  /** Emergency call: picked up but pressed nothing. */
  noPress: () => Promise<void>;
  /** Emergency call: the provider has the call (any webhook), with its id. */
  seen: () => Promise<void>;
  /** Emergency call: pressed 1. Returns the words to say back. */
  gotIt: () => Promise<string>;
  /** Emergency call: pressed 9. */
  stop: () => Promise<void>;
  /** The owner's first name, for the keypad prompt. */
  ownerFirstName: string | null;
}

/**
 * Confirmation call: answered → the words, "Press 1 to agree, or just hang up." → 1 records the yes and thanks them.
 * Emergency call: answered → the words twice, "press 1 if you've got it, press 9 to stop" → 1 hands it to them, 9
 * stops these calls, nothing means nobody has it. A call that rings out never reaches "gather".
 */
export async function continueBackupCall(input: { apiKey: string; eventType: string; eventId: string; callControlId: string; state: BackupCallState; digits: string | null; handlers: BackupCallHandlers; fetcher?: typeof fetch }): Promise<void> {
  const { state, handlers } = input;
  let action: string | null = null;
  let body: Record<string, unknown> = { command_id: input.eventId };
  const next = (phase: BackupCallState["phase"]) => backupCallClientState({ ...state, phase });
  if (state.kind === "alert" && input.eventType === "call.initiated") {
    await handlers.seen();
    return;
  }
  if (input.eventType === "call.hangup") {
    // Any phase: client_state on a hang-up can't be trusted to say whether they picked up; the follow-up can.
    if (state.kind === "alert") await handlers.hungUp();
    return;
  }
  if (input.eventType === "call.answered" && state.phase === "dial") {
    if (state.kind === "alert") await handlers.answered();
    action = "gather_using_speak";
    const payload = state.kind === "confirm"
      ? `${state.speech} ${BACKUP_CONFIRM_PROMPT} Again, ${BACKUP_CONFIRM_PROMPT.charAt(0).toLowerCase()}${BACKUP_CONFIRM_PROMPT.slice(1)}`
      : `${state.speech} I'll say that again. ${state.speech} ${backupAlertPrompt(handlers.ownerFirstName)}`;
    body = { ...body, ...VOICE, payload, valid_digits: state.kind === "confirm" ? "1" : "19", minimum_digits: 1, maximum_digits: 1, timeout_millis: 10_000, client_state: next("gather") };
  } else if (input.eventType === "call.gather.ended" && state.phase === "gather") {
    const digits = input.digits ?? "";
    if (state.kind === "confirm" && digits.includes("1")) {
      await handlers.agreed();
      action = "speak";
      body = { ...body, ...VOICE, payload: BACKUP_AGREED_WORDS, client_state: next("bye") };
    } else if (state.kind === "alert" && digits.includes("1")) {
      action = "speak";
      body = { ...body, ...VOICE, payload: await handlers.gotIt(), client_state: next("bye") };
    } else if (state.kind === "alert" && digits.includes("9")) {
      await handlers.stop();
      action = "speak";
      body = { ...body, ...VOICE, payload: BACKUP_STOPPED_WORDS, client_state: next("bye") };
    } else {
      if (state.kind === "alert") await handlers.noPress();
      action = "hangup";
    }
  } else if (input.eventType === "call.speak.ended" && state.phase === "bye") {
    action = "hangup";
  }
  if (!action) return;
  const response = await withTimeout((input.fetcher ?? fetch)(`https://api.telnyx.com/v2/calls/${encodeURIComponent(input.callControlId)}/actions/${action}`, {
    method: "POST",
    headers: { authorization: `Bearer ${input.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }), 8_000);
  // The call already ended (404/422) is fine for a hangup or the last words; a refused prompt is not.
  if (!response.ok && !(action !== "gather_using_speak" && (response.status === 404 || response.status === 422))) throw new Error(`Backup call ${action} failed with HTTP ${response.status}`);
}
