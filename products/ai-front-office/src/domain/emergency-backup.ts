import type { CallRecord } from "./models.js";
import { callerFirstName, withoutPhoneNumbers } from "./owner-sms.js";

/**
 * Backup for emergencies: "If you don't answer an emergency, Otto goes to your backup."
 *
 * The owner names one backup person (first name, mobile, and how long Otto waits). That person agrees first, on one
 * short confirmation call (press 1); until then they are never called about an emergency. When a caller reports an
 * emergency and the owner hasn't shown they've got it within the wait (or the owner's alert call fails outright), Otto
 * calls the backup. Voice calls only: the backup never gets a text (the shop's texting campaign covers opted-in owners
 * only). Nobody acknowledging leaves the call flagged at the top of Calls, and the owner gets the alert email again.
 */

/** The waits the owner can pick, in minutes. */
export const BACKUP_WAIT_CHOICES = [2, 3, 5, 10] as const;
export const DEFAULT_BACKUP_WAIT_MINUTES = 3;
/**
 * A dial claimed but never confirmed by the provider (the process died between the claim and the request): after
 * this long with no provider call id (no webhook either), it is tried once more. Never more than two claims.
 */
export const DIAL_STALE_MS = 30_000;
/** How long the sweep waits on a claimed dial before checking it was placed. */
export const DIAL_CHECK_MS = 45_000;
/** One backup call per emergency, plus one retry this long after a call that didn't connect. */
export const BACKUP_RETRY_MS = 60_000;
export const BACKUP_MAX_ATTEMPTS = 2;
/** After a backup call is placed: how long before an unreported call counts as not picked up. */
export const BACKUP_CALL_WINDOW_MS = 3 * 60_000;
/** After the backup answers: how long they have to press 1. */
export const BACKUP_ANSWERED_WINDOW_MS = 2 * 60_000;
/** Confirmation calls one shop may place in any 24 hours (saving, or "Call again"). */
export const BACKUP_CONFIRM_CALLS_PER_DAY = 4;

/** Integration secret (provider "notifications") holding the backup person; absent means no backup. */
export const BACKUP_KEY = "emergency_backup";
/** Every backup ever saved and how it ended, kept as proof of the agreement behind earlier calls. */
export const BACKUP_LOG_KEY = "emergency_backup_log";

export interface BackupPerson {
  name: string;
  /** E.164 US mobile. */
  phone: string;
  waitMinutes: number;
  /** When this person (this phone) was saved: the stamp every call to them carries, so a changed backup is never rung. */
  addedAt: string;
  /** When they pressed 1 on the confirmation call; null until then (never contacted about an emergency). */
  agreedAt: string | null;
  /** How they agreed: the keypad on Otto's confirmation call, with that call's id. */
  agreedHow: { method: "keypad"; callControlId: string | null } | null;
}

export function parseBackupPerson(raw: string | null): BackupPerson | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<BackupPerson>;
    if (typeof value.name !== "string" || typeof value.phone !== "string" || typeof value.addedAt !== "string") return null;
    return {
      name: value.name, phone: value.phone, addedAt: value.addedAt,
      waitMinutes: backupWait(value.waitMinutes),
      agreedAt: typeof value.agreedAt === "string" ? value.agreedAt : null,
      agreedHow: value.agreedHow && typeof value.agreedHow === "object" ? value.agreedHow : null,
    };
  } catch {
    return null;
  }
}

export function backupWait(value: unknown): number {
  const minutes = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return (BACKUP_WAIT_CHOICES as readonly number[]).includes(minutes) ? minutes : DEFAULT_BACKUP_WAIT_MINUTES;
}

/** A first name as Otto says it and the app shows it: letters, spaces, apostrophes and hyphens, 30 characters at most. */
export function backupFirstName(value: string): string | null {
  const name = value.normalize("NFKC").replace(/[^\p{L}' -]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 30).trim();
  return /\p{L}{2,}/u.test(name) ? name : null;
}

export type FollowupStatus = "waiting" | "calling_backup" | "handled" | "nobody";
export type BackupCallState = "none" | "dialing" | "answered" | "failed";

export type TimelineKind =
  | "alerted" | "owner_call_failed" | "backup_called" | "backup_no_answer" | "backup_got_it"
  | "owner_got_it" | "backup_stopped" | "no_backup" | "nobody" | "backup_call_failed";

export interface TimelineEntry {
  at: string;
  kind: TimelineKind;
  /** owner_got_it: how they showed it (opened the call, the button, the alert call, marked it done) and who. */
  how?: "opened" | "button" | "alert_call" | "done";
  by?: string | null;
  /** backup_called: why now ("wait" passed, the owner's call "failed", or a "retry"). */
  reason?: "wait" | "failed" | "retry";
}

/** The backup call for one attempt: claimed before the provider request, and its provider call id once accepted. */
export interface DialRecord {
  attempt: number;
  claimedAt: string;
  /** The provider's call id; "unknown" when the request timed out (a call may exist, so it is never placed again). */
  callControlId: string | null;
  /** How many times this attempt was claimed (at most two: the claim, and one retry of a claim that never reached the provider). */
  claims: number;
}

/** One emergency's follow-up. Only for shops with an agreed backup when the emergency came in. */
export interface EmergencyFollowup {
  callId: string;
  tenantId: string;
  status: FollowupStatus;
  /** When the sweep next looks at it; null once handled or flagged. */
  dueAt: string | null;
  waitMinutes: number;
  backupName: string;
  /** The backup's addedAt when this started: a different backup since is never called with this one's name. */
  backupStamp: string;
  backupAttempts: number;
  backupCall: BackupCallState;
  handledBy: "owner" | "backup" | null;
  timeline: TimelineEntry[];
  /** The current backup call's dial claim (see DialRecord). */
  dial: DialRecord | null;
  /** The owner picked up Otto's alert call: its hang-up is never a failure (they may have listened, or voicemail took it). */
  ownerCallAnswered: boolean;
  /** "Nobody picked this up": the owner's email is queued. Until then the row stays due, so a crash never loses it. */
  nobodyEmailed: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Open: nobody has said they've got it yet (the top of Calls shows it, with "I've got it"). */
export function followupOpen(followup: Pick<EmergencyFollowup, "status">): boolean {
  return followup.status !== "handled";
}

/** The call card's timeline, one short line per step: "Otto alerted you", "No answer, Otto called Dana", "Dana's got it". */
export function timelineLine(entry: TimelineEntry, backupName: string): string {
  switch (entry.kind) {
    case "alerted": return "Otto alerted you";
    case "owner_call_failed": return "Your alert call didn’t go through";
    case "backup_called": return entry.reason === "retry" ? `Otto called ${backupName} again` : entry.reason === "failed" ? `Otto called ${backupName}` : `No answer, Otto called ${backupName}`;
    case "backup_no_answer": return `${backupName} didn’t pick up`;
    case "backup_call_failed": return `Otto couldn’t reach ${backupName}`;
    case "backup_got_it": return `${backupName}’s got it`;
    case "owner_got_it":
      if (entry.by) return entry.how === "opened" ? `${entry.by} opened it` : `${entry.by}’s got it`;
      return entry.how === "opened" ? "You opened it" : "You’ve got it";
    case "backup_stopped": return `${backupName} asked Otto to stop calling`;
    case "no_backup": return "Your backup wasn’t available";
    case "nobody": return "Nobody picked this up";
  }
}

const STATES = /^(?:[A-Z]{2}|Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming)$/i;

/** The town in an address ("41 Palm Ave, Sarasota, FL 34236" → "Sarasota"), or null when it can't tell. */
export function townOf(address: string | null | undefined): string | null {
  const parts = (address ?? "").split(",").map((part) => part.replace(/\b\d{5}(?:-\d{4})?\b/g, "").replace(/\s+/g, " ").trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const towns = parts.slice(1).filter((part) => !STATES.test(part) && !/\d/.test(part) && !/^(usa|us|united states)$/i.test(part));
  const town = towns[towns.length - 1];
  return town && town.length <= 30 ? town : null;
}

const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`.replace(/[.,;:\s]+$/, "");

/** Spoken names and words stay plain: no digits, links or symbols read out on a call. */
function spoken(text: string, max: number): string {
  // A phone number is never read out: the scrubbed "(number)" is dropped, not spoken.
  return withoutPhoneNumbers(text.normalize("NFKC")).replace(/\(number\)/g, " ").replace(/https?:\/\/\S+/gi, " ").replace(/[^\p{L}\p{N}' ,.-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
}

/** Free text from a call (the problem, a name) as a push, an email line or a subject may carry it: never a phone number. */
export function plainCallText(text: string | null | undefined, max: number): string {
  return withoutPhoneNumbers((text ?? "").normalize("NFKC")).replace(/\s+/g, " ").trim().slice(0, max).trim();
}

/** "This is Otto, the virtual assistant for Palm Plumbing. Sam listed you as the backup for emergency calls." */
export function backupConfirmSpeech(input: { shop: string; ownerFirstName: string | null }): string {
  const shop = spoken(input.shop, 50) || "a local shop";
  const owner = spoken(input.ownerFirstName ?? "", 20) || "The owner";
  return `This is Otto, the virtual assistant for ${shop}. ${owner} listed you as the backup for emergency calls.`;
}

export const BACKUP_CONFIRM_PROMPT = "Press 1 to agree, or just hang up.";

/**
 * What the backup hears about an emergency: which shop, that the owner hasn't picked it up, one line of the problem
 * and the town. "This is Otto, the virtual assistant for Palm Plumbing. An emergency call came in and Sam hasn't
 * picked it up. No heat, in Sarasota."
 */
export function backupAlertSpeech(input: { shop: string; ownerFirstName: string | null; call: Pick<CallRecord, "fields" | "emergency"> }): string {
  const shop = spoken(input.shop, 50) || "a local shop";
  const owner = spoken(input.ownerFirstName ?? "", 20) || "the owner";
  const evidence = input.call.emergency?.evidence.find((item) => item.trim());
  const problem = spoken(input.call.fields.problemDescription || evidence || "", 80);
  const town = spoken(townOf(input.call.fields.address) ?? "", 30);
  const who = callerFirstName(input.call.fields.callerName);
  const what = problem ? `${sentence(problem)}${town ? `, in ${town}` : ""}.` : town ? `The caller is in ${town}.` : "";
  return [
    `This is Otto, the virtual assistant for ${shop}.`,
    `An emergency call came in${who ? ` from ${spoken(who, 20)}` : ""} and ${owner} hasn't picked it up.`,
    what,
  ].filter(Boolean).join(" ");
}

/** The keys the backup can press on an emergency call. */
export function backupAlertPrompt(ownerFirstName: string | null): string {
  const owner = spoken(ownerFirstName ?? "", 20) || "the owner";
  return `If you've got it, press 1 and I'll let ${owner} know. To stop these calls, press 9.`;
}

export function backupGotItWords(ownerFirstName: string | null, alreadyHandled: boolean): string {
  const owner = spoken(ownerFirstName ?? "", 20) || "the owner";
  return alreadyHandled ? `Thanks. ${sentence(owner)} already has it. Goodbye.` : `Thanks. I'll let ${owner} know you've got it. Goodbye.`;
}

export const BACKUP_AGREED_WORDS = "Thanks, you're set. Otto only calls you if an emergency call isn't picked up. You can press 9 on any of those calls to stop. Goodbye.";
export const BACKUP_STOPPED_WORDS = "Done. Otto won't call you about emergencies anymore. Goodbye.";
