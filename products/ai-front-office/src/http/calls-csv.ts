import { CALL_PATH_LIVE_WINDOW_MS, reachableNumber } from "../domain/call-path.js";
import { zonedTimeToUtc } from "../domain/founder-booking.js";
import type { CallbackTask, CallRecord, OwnerOutcome } from "../domain/models.js";
import { callLength } from "../domain/owner-email.js";

/**
 * Which calls the spreadsheet holds (Settings > Your data, walk 12): today, the last 7 or 30 days (today counts as
 * one), or every call. Days are the shop's days, in its time zone.
 */
export const CALLS_CSV_RANGES = ["today", "7d", "30d", "all"] as const;
export type CallsCsvRange = (typeof CALLS_CSV_RANGES)[number];
const RANGE_DAYS: Record<Exclude<CallsCsvRange, "all">, number> = { today: 1, "7d": 7, "30d": 30 };
const RANGE_WORDS: Record<CallsCsvRange, string> = { today: "today", "7d": "last-7-days", "30d": "last-30-days", all: "" };

/** A range from the query string. Nothing given is every call (the link the app always had); anything else is refused. */
export function callsCsvRange(value: string | null): CallsCsvRange | null {
  if (value === null || value === "") return "all";
  return (CALLS_CSV_RANGES as readonly string[]).includes(value) ? value as CallsCsvRange : null;
}

/** The shop's calendar day at `at`, as year, month and day. */
function shopDay(at: Date, timeZone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(at);
  const read = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return { year: read("year"), month: read("month"), day: read("day") };
}

/** The first instant the range holds: midnight in the shop's time zone, the range's first day. Null: every call. */
export function callsCsvSince(range: CallsCsvRange, now: Date, timeZone: string): Date | null {
  if (range === "all") return null;
  const today = shopDay(now, timeZone);
  // Date.UTC rolls a day before the 1st back into the month before.
  const first = new Date(Date.UTC(today.year, today.month - 1, today.day - (RANGE_DAYS[range] - 1)));
  return new Date(zonedTimeToUtc(first.getUTCFullYear(), first.getUTCMonth() + 1, first.getUTCDate(), 0, timeZone));
}

/** The calls in the range (every call for "all"). */
export function callsInRange(calls: CallRecord[], range: CallsCsvRange, now: Date, timeZone: string): CallRecord[] {
  const since = callsCsvSince(range, now, timeZone);
  return since ? calls.filter((call) => Date.parse(call.startedAt) >= since.getTime()) : calls;
}

/** The export's file name: the product's name, the range (none for every call) and the day it was made. */
export function callsCsvFileName(now: Date, range: CallsCsvRange = "all", timeZone?: string): string {
  const day = timeZone ? (() => { const parts = shopDay(now, timeZone); return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`; })() : now.toISOString().slice(0, 10);
  return `call-otto-calls-${RANGE_WORDS[range] ? `${RANGE_WORDS[range]}-` : ""}${day}.csv`;
}

/** What Otto got on the call, never a to-do (the same words as the call page: web/src/lib/format.ts outcomeWords). */
const OUTCOME_WORDS: Record<string, string> = {
  in_progress: "On the call",
  booked: "Booked",
  pending_confirmation: "Took a message",
  handoff_queued: "Took a message",
  ignored_spam: "Spam",
  failed: "Call dropped",
};

/** What the owner marked a call they closed (web/src/lib/outcome.ts OUTCOME_LABEL); a plain Done is "Done". */
const OWNER_WORDS: Record<OwnerOutcome, string> = { booked: "Booked", callback_later: "Waiting", handled: "Handled", declined: "Not a fit", spam: "Spam" };

/** The follow-up the Outcome column reads, when there is one. */
export type CsvTask = Pick<CallbackTask, "callId" | "status" | "dueAt" | "completionSource" | "ownerOutcome">;

/**
 * One cell, quoted for CSV. A value a spreadsheet would run as a formula (=, +, -, @, tab, return)
 * gets a leading apostrophe, so a caller can't plant a formula in the owner's spreadsheet.
 */
function cell(value: string | null | undefined): string {
  let text = (value ?? "").replace(/\r\n?/g, "\n");
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

/** "+19415550142" → "(941) 555-0142", the way an owner dials it back. */
function phone(value: string | null): string | null {
  const us = value ? /^\+1(\d{3})(\d{3})(\d{4})$/.exec(value) : null;
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : value;
}

/**
 * A call still marked in progress after it hung up (its record not back yet) or long past any real call's
 * length is not "On the call" in a spreadsheet read later.
 */
function outcome(call: CallRecord, now: Date | undefined, task: CsvTask | undefined): string {
  // Walk 12: one status, the same as the app. A call the owner closed reads what they marked, never Otto's
  // "Needs your OK" beside it; one put off with Later reads Waiting.
  if (task?.status === "completed" && task.completionSource !== "verified_booking") return task.ownerOutcome ? OWNER_WORDS[task.ownerOutcome] : "Done";
  if (task?.status === "snoozed" && (!now || Date.parse(task.dueAt) > now.getTime())) return "Waiting";
  if (call.outcome === "in_progress" && (call.endedAt !== null || (now && now.getTime() - Date.parse(call.startedAt) >= CALL_PATH_LIVE_WINDOW_MS))) return "Call ended";
  // "Needs your OK" only while a time the caller asked for waits on the owner.
  if (call.outcome === "pending_confirmation" && call.fields.requestedStart && (task?.status === "open" || task?.status === "snoozed")) return "Needs your OK";
  return OUTCOME_WORDS[call.outcome] ?? "Took a message";
}

/** The column for the callers' answers to the shop's own questions (Settings > "Ask every caller"). */
export const ANSWERS_COLUMN = "Your questions";

/**
 * A call's answers in one cell: "question: answer" pairs joined with " | ". Each part is kept to one line, and a
 * " | " inside one becomes " / " so the pairs stay apart. The cell is quoted and guarded like every other (cell).
 */
function answers(call: CallRecord): string | null {
  const part = (text: string): string => text.replace(/\s+/g, " ").trim().replace(/ \| /g, " / ");
  const pairs = (call.fields.extraAnswers ?? []).map((item) => `${part(item.question)}: ${part(item.answer)}`);
  return pairs.length > 0 ? pairs.join(" | ") : null;
}

/**
 * The shop's calls as a spreadsheet: date and time, caller name, callback number, address, problem, outcome, the
 * booked time (a booked call only) and how long the call was. Times in the shop's time zone. Newest first. One more
 * column, the answers to the shop's own questions, only when a call in the export has any (a shop that never asked
 * one gets no empty column). Pass the calls with the owner's own bookings applied (withOwnerBookings), and their
 * follow-ups (`tasks`), so the Outcome column says what the owner marked.
 */
export function callsCsv(calls: CallRecord[], timeZone: string, now?: Date, tasks: CsvTask[] = []): string {
  const taskFor = new Map(tasks.map((task) => [task.callId, task]));
  const date = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", minute: "2-digit" });
  const when = (iso: string | null): string | null => (iso && !Number.isNaN(Date.parse(iso)) ? date.format(new Date(iso)) : null);
  const withAnswers = calls.some((call) => (call.fields.extraAnswers ?? []).length > 0);
  const rows = [...calls]
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
    .map((call) => [
      date.format(new Date(call.startedAt)),
      call.fields.callerName,
      phone(reachableNumber(call)),
      call.fields.address?.trim() || null,
      call.fields.problemDescription.trim() || null,
      outcome(call, now, taskFor.get(call.id)),
      call.outcome === "booked" ? when(call.fields.requestedStart) : null,
      callLength(call.durationSeconds),
      ...(withAnswers ? [answers(call)] : []),
    ].map(cell).join(","));
  // A byte-order mark so Excel opens the accents and dashes in callers' words correctly.
  return `﻿${["Date", "Caller name", "Callback number", "Address", "Problem", "Outcome", "Booked time", "Duration", ...(withAnswers ? [ANSWERS_COLUMN] : [])].map(cell).join(",")}\r\n${rows.map((row) => `${row}\r\n`).join("")}`;
}
