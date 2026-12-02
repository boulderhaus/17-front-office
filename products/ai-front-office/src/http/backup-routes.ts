import type { IncomingMessage, ServerResponse } from "node:http";
import { backupCallNotification } from "../adapters/telnyx-backup-call.js";
import { claimDailyAllowance } from "../application/daily-allowance.js";
import { EmergencyBackup, readBackup, removeBackup, saveBackup, type OwnerAck } from "../application/emergency-backup.js";
import {
  BACKUP_CONFIRM_CALLS_PER_DAY, BACKUP_WAIT_CHOICES, DEFAULT_BACKUP_WAIT_MINUTES, backupConfirmSpeech, backupFirstName, followupOpen, timelineLine,
  type BackupPerson, type EmergencyFollowup,
} from "../domain/emergency-backup.js";
import { ownerFirstName } from "../domain/founder-booking.js";
import type { OwnerAccount } from "../domain/models.js";
import type { Clock, Store } from "../ports.js";
import { ownerMobileShown } from "./owner-api-model.js";
import { HttpError, sendJson } from "./security.js";

/** Settings > Alerts, "Backup for emergencies". */
export interface ApiBackup {
  /** Calls can be placed on this deployment (the same as the owner's emergency calls). */
  available: boolean;
  waitChoices: number[];
  defaultWait: number;
  person: { name: string; phone: string; waitMinutes: number; agreed: boolean; agreedAt: string | null } | null;
}

/** An emergency's follow-up on the call card and at the top of Calls. */
export interface ApiEmergencyFollowup {
  callId: string;
  state: "waiting" | "calling" | "got_it" | "nobody";
  /** Open: nobody has said they've got it, so "I've got it" shows. */
  open: boolean;
  backupName: string;
  timeline: Array<{ at: string; text: string }>;
}

export function apiFollowup(followup: EmergencyFollowup): ApiEmergencyFollowup {
  return {
    callId: followup.callId,
    state: followup.status === "handled" ? "got_it" : followup.status === "calling_backup" ? "calling" : followup.status,
    open: followupOpen(followup),
    backupName: followup.backupName,
    timeline: followup.timeline.map((entry) => ({ at: entry.at, text: timelineLine(entry, followup.backupName) })),
  };
}

export async function backupSettings(store: Store, tenantId: string, available: boolean, owner: boolean): Promise<ApiBackup> {
  const person = await readBackup(store, tenantId);
  return {
    available, waitChoices: [...BACKUP_WAIT_CHOICES], defaultWait: DEFAULT_BACKUP_WAIT_MINUTES,
    person: person ? { name: person.name, phone: ownerMobileShown(person.phone, owner), waitMinutes: person.waitMinutes, agreed: Boolean(person.agreedAt), agreedAt: person.agreedAt } : null,
  };
}

/** Who acknowledged, as the timeline says it: null for the owner ("You"), else the teammate's first name. */
export function ackBy(account: Pick<OwnerAccount, "role" | "displayName">): string | null {
  return account.role === "member" ? ownerFirstName(account.displayName) ?? "A teammate" : null;
}

interface Context {
  store: Store;
  clock: Clock;
  publicBaseUrl: string;
  /** Owner calls are configured here (Telnyx Call Control): otherwise there is no backup to offer. */
  callsAvailable: boolean;
  normalizePhone: (value: string) => string | null;
  /** The shop may reach someone (a plan is active): checked before a confirmation call. */
  maySend: () => Promise<boolean>;
  planNeeded: string;
  log: (entry: Record<string, unknown>) => void;
}

/**
 * /api/app/alerts/backup (POST save, DELETE remove), /api/app/alerts/backup/call-again (POST) and
 * /api/app/calls/:id/got-it (POST). True when the request was one of these.
 */
export async function backupApi(request: IncomingMessage, response: ServerResponse, url: URL, account: OwnerAccount, readJson: (limit: number) => Promise<unknown>, context: Context): Promise<boolean> {
  const method = request.method ?? "GET";
  const owner = account.role !== "member";
  const gotIt = /^\/api\/app\/calls\/([0-9a-f-]{36})\/got-it$/i.exec(url.pathname);
  if (gotIt?.[1] && method === "POST") {
    await readJson(1_000);
    const call = await context.store.getCall(gotIt[1]);
    if (!call || call.tenantId !== account.tenantId) throw new HttpError(404, "Call not found");
    const followup = await new EmergencyBackup(context.store, context.clock).acknowledge(account.tenantId, call.id, { how: "button", by: ackBy(account) });
    return sendJson(response, 200, { emergency: followup ? apiFollowup(followup) : null }), true;
  }
  if (url.pathname !== "/api/app/alerts/backup" && url.pathname !== "/api/app/alerts/backup/call-again") return false;
  if (!owner) throw new HttpError(403, "Only the owner can change the backup");
  if (!context.callsAvailable) throw new HttpError(409, "Backup calls aren’t available yet.");
  const now = context.clock.now().toISOString();
  if (url.pathname === "/api/app/alerts/backup" && method === "DELETE") {
    await readJson(1_000);
    const removed = await removeBackup(context.store, account.tenantId, { at: now, source: "owner" });
    if (removed) context.log({ level: "info", event: "emergency_backup_removed", tenantId: account.tenantId, source: "owner" });
    return sendJson(response, 200, { backup: await backupSettings(context.store, account.tenantId, true, owner) }), true;
  }
  if (method !== "POST") throw new HttpError(405, "Method not allowed");
  if (url.pathname === "/api/app/alerts/backup/call-again") {
    await readJson(1_000);
    const person = await readBackup(context.store, account.tenantId);
    if (!person) throw new HttpError(404, "Add a backup first.");
    if (person.agreedAt) return sendJson(response, 200, { backup: await backupSettings(context.store, account.tenantId, true, owner) }), true;
    await confirmCall(account, person, context);
    return sendJson(response, 200, { backup: await backupSettings(context.store, account.tenantId, true, owner) }), true;
  }
  const body = await readJson(2_000) as { name?: unknown; phone?: unknown; waitMinutes?: unknown };
  const name = typeof body.name === "string" ? backupFirstName(body.name) : null;
  if (!name) throw new HttpError(400, "Enter your backup’s first name.");
  const phone = typeof body.phone === "string" ? context.normalizePhone(body.phone) : null;
  if (!phone) throw new HttpError(400, "Enter a valid US mobile number, like (941) 555-0123");
  const waitMinutes = Number(body.waitMinutes ?? DEFAULT_BACKUP_WAIT_MINUTES);
  if (!(BACKUP_WAIT_CHOICES as readonly number[]).includes(waitMinutes)) throw new HttpError(400, "Pick 2, 3, 5 or 10 minutes.");
  const [ownerMobile, line] = await Promise.all([
    context.store.getIntegrationSecret(account.tenantId, "notifications", "owner-primary"),
    context.store.getIntegrationSecret(account.tenantId, "telnyx", "inbound_number"),
  ]);
  if (phone === ownerMobile) throw new HttpError(400, "That’s your own mobile. Enter someone else’s number.");
  if (phone === line) throw new HttpError(400, "That’s your Otto number. Enter your backup’s mobile.");
  const previous = await readBackup(context.store, account.tenantId);
  // A new number gets a confirmation call: check the plan and today's allowance before anything is saved.
  if (previous?.phone !== phone) await allowConfirmCall(account, context);
  const { person, confirm } = await saveBackup(context.store, account.tenantId, { name, phone, waitMinutes, at: now });
  if (confirm && previous?.phone !== phone) await queueConfirmCall(account, person, context);
  context.log({ level: "info", event: "emergency_backup_saved", tenantId: account.tenantId, agreed: Boolean(person.agreedAt), waitMinutes });
  return sendJson(response, 200, { backup: await backupSettings(context.store, account.tenantId, true, owner) }), true;
}

async function allowConfirmCall(account: OwnerAccount, context: Context): Promise<void> {
  if (!await context.maySend()) throw new HttpError(402, context.planNeeded);
  // Settings can't be used to robocall a list of numbers: a few confirmation calls a day per shop.
  if (!await claimDailyAllowance(context.store, context.clock, account.tenantId, "backup-confirm-call", BACKUP_CONFIRM_CALLS_PER_DAY)) {
    throw new HttpError(429, "That’s a lot of calls for one day. Try again tomorrow.");
  }
}

async function confirmCall(account: OwnerAccount, person: BackupPerson, context: Context): Promise<void> {
  await allowConfirmCall(account, context);
  await queueConfirmCall(account, person, context);
}

async function queueConfirmCall(account: OwnerAccount, person: BackupPerson, context: Context): Promise<void> {
  const config = await context.store.getConfig(account.tenantId);
  const now = context.clock.now().toISOString();
  const ownerAccount = account.role === "owner" ? account : await context.store.getOwnerAccountByTenant(account.tenantId);
  await context.store.enqueueNotification(backupCallNotification({
    tenantId: account.tenantId, callId: null, kind: "confirm", attempt: 1, stamp: person.addedAt, now,
    // Each request is its own call (a "Call again" is a new one); the stamp keeps it to this backup.
    key: `backup-confirm:${account.tenantId}:${person.addedAt}:${now}`,
    speech: backupConfirmSpeech({ shop: config.businessName, ownerFirstName: ownerFirstName(ownerAccount?.displayName) }),
  }));
}

/** The call page opening counts as the owner (or a teammate) having seen the emergency. */
export async function acknowledgeOpened(store: Store, clock: Clock, account: OwnerAccount, callId: string): Promise<EmergencyFollowup | null> {
  const ack: OwnerAck = { how: "opened", by: ackBy(account) };
  return new EmergencyBackup(store, clock).acknowledge(account.tenantId, callId, ack);
}
