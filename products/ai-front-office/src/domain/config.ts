import type { BusinessConfig } from "./models.js";
import { DEFAULT_USAGE_ALERT_PERCENT, isValidUsageAlertPercent } from "./usage.js";
import { stateCode } from "./area-codes.js";
import { DEFAULT_ANSWER_AFTER_RINGS } from "./forwarding.js";
import { DEFAULT_OVERAGE_CENTS_PER_CALL, DEFAULT_PLANS, normalizePlanId } from "./plans.js";
import { isCivilDate } from "./days-off.js";
import { DEFAULT_CALL_STEPS, normalizeCallSteps, normalizeCustomQuestions } from "./call-steps.js";

export function createDemoConfig(tenantId = "demo"): BusinessConfig {
  return {
    tenantId,
    paused: true,
    businessName: "North Star Heating",
    greeting: "Thanks for calling North Star Heating. How can I help?",
    timezone: "America/Chicago",
    serviceAreaTerms: ["Springfield IL", "62701"],
    emergencyKeywords: ["frozen pipes", "no heat", "gas"],
    emergencyThreshold: 0.7,
    defaultServiceDurationMinutes: 90,
    ownerNotificationRefs: ["owner-primary"],
    ownerTransferNumberRef: "owner-primary",
    warmTransferEnabled: false,
    // "What Otto does on a call": every step on is the call Otto has always run.
    callSteps: { ...DEFAULT_CALL_STEPS },
    customQuestions: [],
    calendarConnectionRef: "google-primary",
    // Book open times when a calendar is connected; with none, check_availability fails and Otto takes a message.
    bookingMode: "direct",
    bookingDefaultsVersion: BOOKING_DEFAULTS_VERSION,
    operationMode: "after_hours",
    // 2 rings ≈ 10 seconds: the GSM forwarding timer (see ringSeconds in domain/forwarding.ts). Saved shops keep theirs.
    answerAfterRings: DEFAULT_ANSWER_AFTER_RINGS,
    afterHours: {
      weekdayStart: "17:00",
      weekdayEnd: "08:00",
      weekends: true,
      holidayDates: [],
    },
    bookableHours: {
      weekdayStart: "08:00",
      weekdayEnd: "17:00",
      weekends: false,
    },
    minimumLeadTimeMinutes: 120,
    daysOff: [],
    priceSnippets: [],
    approvedKnowledge: [],
    pronunciations: [],
    serviceCategories: ["HVAC repair", "HVAC maintenance", "plumbing", "electrical", "other"],
    requireDiagnosticFeeAcceptance: true,
    // Optional, off by default (as Rosie and Goodcall do); the shop owns recording compliance under the terms.
    recordingDisclosure: "",
    dataRetentionDays: 30,
    supportEmail: null,
    planId: "solo",
    flatMonthlyPriceCents: DEFAULT_PLANS.solo.priceCents,
    includedCalls: DEFAULT_PLANS.solo.includedCalls,
    overageCentsPerCall: DEFAULT_OVERAGE_CENTS_PER_CALL,
    unlimitedCalls: false,
    // Call recordings: a paid add-on, off until the owner turns it on (domain/recordings.ts).
    callRecordings: false,
    callRecordingsSyncPending: false,
    usageAlertPercent: DEFAULT_USAGE_ALERT_PERCENT,
    customerSmsEnabled: false,
    // Morning recap text and Sunday email: on at 9 AM shop time for new shops (walk 11-30). The recap still goes
    // only to numbers with the owner's text consent.
    ownerWeeklyEmailEnabled: true,
    ownerWeeklyEmailHour: DEFAULT_SUMMARY_HOUR,
    ownerDailySmsEnabled: true,
    ownerDailySmsHour: DEFAULT_SUMMARY_HOUR,
    ownerRealtimeSmsEnabled: true,
    maxCallsPerCallerPerDay: 5,
  };
}

/** When the morning recap and the Sunday email go out by default for a new shop: 9 AM in the shop's time zone. */
export const DEFAULT_SUMMARY_HOUR = 9;
/**
 * What a shop saved before 11-30 has when a recap setting is missing from what is stored: both off, at 7 AM (the
 * recap's old default hour, and the hour the Sunday email always went out). New shops are created with every
 * setting written (createDemoConfig), so the new defaults reach new shops only.
 */
const LEGACY_SUMMARY_HOUR = 7;
const validHour = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 23;

/** Bump only with a one-time move of saved shops in normalizeBusinessConfig. */
export const BOOKING_DEFAULTS_VERSION = 2;

export function normalizeBusinessConfig(value: Partial<BusinessConfig> & Pick<BusinessConfig, "tenantId">): BusinessConfig {
  const defaults = createDemoConfig(value.tenantId);
  // Configs saved before calls-based plans: "standard"/"plus" become Solo/Pro, and minutes give way to calls.
  const { includedMinutes: _minutes, overageCentsPerMinute: _perMinute, ...rest } = value as typeof value & { includedMinutes?: unknown; overageCentsPerMinute?: unknown };
  const planId = normalizePlanId(value.planId) ?? "solo";
  const includedCalls = Number.isInteger(value.includedCalls) && Number(value.includedCalls) > 0 ? Number(value.includedCalls) : DEFAULT_PLANS[planId].includedCalls;
  const overageCentsPerCall = Number.isInteger(value.overageCentsPerCall) && Number(value.overageCentsPerCall) >= 0 ? Number(value.overageCentsPerCall) : defaults.overageCentsPerCall;
  return {
    ...defaults,
    ...rest,
    planId,
    includedCalls,
    overageCentsPerCall,
    unlimitedCalls: value.unlimitedCalls === true,
    // Recordings are a paid add-on: only an explicit yes turns them on.
    callRecordings: value.callRecordings === true,
    callRecordingsSyncPending: value.callRecordingsSyncPending === true,
    // Shops saved before the switches existed have none: every step on, no questions. Nothing is rewritten.
    callSteps: normalizeCallSteps(value.callSteps),
    customQuestions: normalizeCustomQuestions(value.customQuestions),
    afterHours: { ...defaults.afterHours, ...value.afterHours },
    bookableHours: { ...defaults.bookableHours, ...value.bookableHours },
    daysOff: Array.isArray(value.daysOff) ? value.daysOff.filter((entry) => typeof entry?.start === "string" && typeof entry?.end === "string" && isCivilDate(entry.start) && isCivilDate(entry.end) && entry.start <= entry.end).map(({ start, end }) => ({ start, end })) : [],
    usageAlertPercent: isValidUsageAlertPercent(Number(value.usageAlertPercent)) ? Number(value.usageAlertPercent) : defaults.usageAlertPercent,
    // The recap and the Sunday email are read exactly as stored: nothing is switched on, and no hour moved, for a
    // shop that already exists. A setting missing from an older shop is what it was then (off, 7 AM), never the
    // new default, so an owner who had them off is not sent a daily text or a Sunday email they never asked for.
    ownerDailySmsEnabled: value.ownerDailySmsEnabled === true,
    ownerDailySmsHour: validHour(value.ownerDailySmsHour) ? value.ownerDailySmsHour : LEGACY_SUMMARY_HOUR,
    ownerWeeklyEmailEnabled: value.ownerWeeklyEmailEnabled === true,
    ownerWeeklyEmailHour: validHour(value.ownerWeeklyEmailHour) ? value.ownerWeeklyEmailHour : LEGACY_SUMMARY_HOUR,
    // Saved before owners could choose: every one of those was forced to "confirm", so it gets the new default once.
    ...((value.bookingDefaultsVersion ?? 1) < BOOKING_DEFAULTS_VERSION ? { bookingMode: defaults.bookingMode, bookingDefaultsVersion: BOOKING_DEFAULTS_VERSION } : {}),
  };
}

export function isInServiceArea(address: string | null, config: BusinessConfig): boolean {
  return evaluateServiceArea(address, config).status === "covered";
}

export type ServiceAreaStatus = "covered" | "outside" | "unconfigured" | "incomplete";

export function evaluateServiceArea(address: string | null, config: BusinessConfig): {
  status: ServiceAreaStatus;
  matchedTerm: string | null;
} {
  const terms = config.serviceAreaTerms.map((term) => term.trim()).filter(Boolean);
  if (terms.length === 0) return { status: "unconfigured", matchedTerm: null };
  if (!address?.trim()) return { status: "incomplete", matchedTerm: null };

  const rawComponents = address.split(",").map((component) => component.trim()).filter(Boolean)
    .filter((component, index) => index === 0 || !/^(?:usa|us|u\.s\.a?\.?|united states(?: of america)?)$/i.test(component));
  // Walk 13 (Dec 1): "41 Palm Ave, Sarasota, Florida" never matched "Sarasota FL": a state written out at the end
  // of the address is read as its code ("sarasota florida" -> "sarasota fl").
  const addressComponents = rawComponents.map(normalizeCoverageText);
  const lastComponent = addressComponents.length - 1;
  if (lastComponent >= 0) {
    const words = addressComponents[lastComponent]!.split(" ");
    const zip = words.length > 0 && /^\d{5}(?:-\d{4})?$/.test(words[words.length - 1]!) ? [words.pop()!] : [];
    for (const size of [3, 2, 1]) {
      if (words.length < size) continue;
      const tail = words.slice(-size).join(" ");
      const code = tail.length > 2 ? stateCode(tail) : null;
      if (code) { addressComponents[lastComponent] = [...words.slice(0, -size), code.toLowerCase(), ...zip].join(" ").trim(); break; }
    }
  }
  // The first component is the street unless it has no digits ("Austin, TX 78701"). House
  // numbers are never read as ZIP codes ("62701 Lake Shore Dr" is not in 627xx).
  const firstIsStreet = /\d/.test(rawComponents[0] ?? "") && rawComponents.length > 1;
  const localityStart = firstIsStreet ? 1 : 0;
  const postalCodes = rawComponents.slice(localityStart).flatMap((component) => [...component.matchAll(/\b(\d{5})(?:-\d{4})?\b/g)].map((match) => match[1]!));
  const localityText = addressComponents.slice(localityStart).join(" ").split(" ");
  // Walk 12 round 2: Otto asks "What city is that in?", so a local caller often gives just the city
  // ("41 Palm Ave, Sarasota"). With no state and no ZIP in the address, a "Sarasota FL" term matches on its city.
  const localityWords = localityText.filter((word) => word && !/^\d{5}(?:-\d{4})?$/.test(word));
  const namesState = [1, 2, 3].some((size) => localityWords.length >= size && stateCode(localityWords.slice(-size).join(" ")) !== null);
  const cityOnly = !namesState && postalCodes.length === 0;
  for (const term of terms) {
    const normalizedTerm = normalizeCoverageText(term);
    // A whole-state term ("FL") covers any address that names that state ("Sarasota, FL 34236", "Tampa Florida").
    const wholeState = /^[A-Za-z]{2}$/.test(term) ? stateCode(term) : null;
    if (wholeState) {
      const lastWords = localityText.filter((word) => !/^\d{5}(?:-\d{4})?$/.test(word));
      if ([1, 2, 3].some((size) => lastWords.length >= size && stateCode(lastWords.slice(-size).join(" ")) === wholeState)) {
        return { status: "covered", matchedTerm: term };
      }
      continue;
    }
    if (/^\d{5}$/.test(normalizedTerm)) {
      if (postalCodes.includes(normalizedTerm)) return { status: "covered", matchedTerm: term };
      continue;
    }
    if (!normalizedTerm || !normalizedTerm.includes(" ")) continue;
    // "Sarasota FL" matches the locality wherever it starts, e.g. after "Apt 4".
    for (let index = localityStart; index < addressComponents.length; index += 1) {
      const locality = addressComponents.slice(index).join(" ");
      if (locality === normalizedTerm || locality.startsWith(`${normalizedTerm} `)) return { status: "covered", matchedTerm: term };
    }
    const city = cityOnly ? cityOfTerm(normalizedTerm) : null;
    if (city) {
      for (let index = localityStart; index < addressComponents.length; index += 1) {
        if (addressComponents.slice(index).join(" ") === city) return { status: "covered", matchedTerm: term };
      }
    }
  }
  return { status: "outside", matchedTerm: null };
}

/** "sarasota fl" -> "sarasota", "new york ny" -> "new york"; null when the term ends in no state. */
function cityOfTerm(normalizedTerm: string): string | null {
  const words = normalizedTerm.split(" ");
  for (const size of [2, 1]) {
    if (words.length > size && stateCode(words.slice(-size).join(" ")) !== null) return words.slice(0, -size).join(" ");
  }
  return null;
}

function normalizeCoverageText(value: string): string {
  return value.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9-]+/g, " ").trim();
}

export function isCoverageActive(config: BusinessConfig, at: Date, ownerBusy: boolean): boolean {
  if (config.operationMode === "always") return true;
  if (config.operationMode === "overflow") return ownerBusy;

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: config.timezone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const value = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? "";
  const weekday = value("weekday");
  const date = `${value("year")}-${value("month")}-${value("day")}`;
  if (config.afterHours.holidayDates.includes(date)) return true;
  // A shop that works Saturdays keeps weekday hours on Saturday; Sunday stays fully covered.
  if (config.afterHours.weekends && (weekday === "Sun" || (weekday === "Sat" && !config.afterHours.workSaturday))) return true;

  const minuteOfDay = Number(value("hour")) * 60 + Number(value("minute"));
  const parseTime = (time: string): number => {
    const [hours = "0", minutes = "0"] = time.split(":");
    return Number(hours) * 60 + Number(minutes);
  };
  // A Saturday-morning shop: Saturday's after hours starts when the morning ends.
  const saturdayClose = weekday === "Sat" && config.afterHours.workSaturday ? config.afterHours.saturdayEnd : undefined;
  const start = parseTime(saturdayClose ?? config.afterHours.weekdayStart);
  const end = parseTime(config.afterHours.weekdayEnd);
  return start <= end ? minuteOfDay >= start && minuteOfDay < end : minuteOfDay >= start || minuteOfDay < end;
}

/**
 * Parse what an owner types ("Sarasota, FL, Venice FL, 34236") into exact
 * coverage terms. A city without a state never matches anything, so it is an
 * error rather than a silently ignored term.
 */
export function normalizeServiceAreaInput(raw: string): { terms: string[]; errors: string[] } {
  const tokens = raw.split(/[,;\n]+/).map((token) => token.trim().replace(/\s+/g, " ")).filter(Boolean);
  const merged: string[] = [];
  for (const token of tokens) {
    const previous = merged.at(-1);
    if (/^[A-Za-z]{2}$/.test(token) && previous !== undefined && !/^\d{5}$/.test(previous) && !stateCode(previous)) merged[merged.length - 1] = `${previous} ${token}`;
    // "34236, FL": the state only qualifies the ZIP; it must not widen coverage to the whole state.
    else if (stateCode(token) && previous !== undefined && /^\d{5}$/.test(previous)) continue;
    else merged.push(token);
  }
  const terms: string[] = [];
  const errors: string[] = [];
  for (const term of merged) {
    const wholeState = stateCode(term);
    if (wholeState) terms.push(wholeState);
    else if (/^\d{5}$/.test(term)) terms.push(term);
    else if (/^[A-Za-z][A-Za-z .'-]* [A-Za-z]{2}$/.test(term)) terms.push(`${term.slice(0, -2).trimEnd()} ${term.slice(-2).toUpperCase()}`);
    else errors.push(term);
  }
  return { terms: [...new Set(terms)].slice(0, 100), errors };
}

/**
 * True when a job from start to end sits inside the shop's bookable hours (the same rule the calendar
 * adapters use to build offered slots). End is exclusive.
 */
export function slotWithinBookableHours(start: Date, end: Date, timeZone: string, hours: BusinessConfig["bookableHours"]): boolean {
  return withinBookableHours(start, timeZone, hours) && withinBookableHours(new Date(end.getTime() - 1), timeZone, hours);
}

function withinBookableHours(value: Date, timeZone: string, hours: BusinessConfig["bookableHours"]): boolean {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(value);
  const read = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? "";
  const weekday = read("weekday");
  if (weekday === "Sun" && !hours.weekends) return false;
  if (weekday === "Sat" && !hours.weekends && !hours.saturday) return false;
  const minute = Number(read("hour")) * 60 + Number(read("minute"));
  const toMinute = (time: string): number => {
    const [hour = "0", minuteValue = "0"] = time.split(":");
    return Number(hour) * 60 + Number(minuteValue);
  };
  const end = weekday === "Sat" && !hours.weekends && hours.saturdayEnd ? hours.saturdayEnd : hours.weekdayEnd;
  return minute >= toMinute(hours.weekdayStart) && minute < toMinute(end);
}
