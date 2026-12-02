/**
 * How the voice names the owner, and every line that promises a callback.
 *
 * Owner feedback on real call 3 (Dec 1): "the owner will call you back" on a routine job made no sense to the caller.
 * A small-shop office person says the owner's first name and why the call is coming ("I'll check with Mike to see if
 * he can move anything around and have him call you back"). So:
 * - the owner's first name when the account's name looks like one (letters only, 2 to 15, not the shop's name and not a
 *   placeholder), else "the owner"; never he or she, and no pronoun after the name ("Mike sets the schedule and will
 *   call you", never "Mike ..., so they'll call you");
 * - every callback line says its reason first, in plain spoken words, with a few variants so a second one in the same
 *   call doesn't sound canned (the pipeline voice picks one it hasn't said: say_variants).
 */

/** Words an account name can hold that are not a person's first name. */
const NOT_A_NAME = new Set([
  "owner", "shop", "admin", "office", "test", "demo", "team", "manager", "boss", "user", "info", "contact", "service",
  "services", "plumbing", "plumber", "hvac", "heating", "cooling", "air", "electric", "electrical", "company", "llc", "inc",
  "the", "mr", "mrs", "ms", "dr", "roofing", "roofer", "electrician", "hvacr", "handyman", "repair", "repairs", "home",
  "homes", "pro", "pros", "group", "corp", "co", "enterprises", "solutions", "contractor", "contractors", "construction",
  "mechanical", "drain", "drains", "sewer", "septic", "appliance", "appliances", "pest", "lawn", "garage", "door", "doors",
  "staff", "support", "reception", "frontdesk", "billing", "sales", "dispatch", "account", "accounts", "business",
]);

function letters(text: string): string {
  return text.replace(/[^A-Za-z]/g, "").toLowerCase();
}

/**
 * The first name the voice may say, or null for "the owner". `displayName` is the owner account's name; a name that is
 * the shop's own name (or its first word: "Acme" for Acme Plumbing) is not a person's.
 */
export function spokenOwnerName(displayName: string | null | undefined, businessName = ""): string | null {
  const first = (displayName ?? "").trim().split(/\s+/)[0] ?? "";
  if (!/^[A-Za-z]{2,15}$/.test(first)) return null;
  const lower = first.toLowerCase();
  if (NOT_A_NAME.has(lower)) return null;
  const shop = businessName.trim();
  // Any word of the shop's name is not a person's name ("Acme" from "The Acme Plumbing"); "Mike's" stays Mike's.
  if (shop && (letters(shop) === lower || shop.split(/\s+/).some((word) => letters(word) === lower))) return null;
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/** "Mike", or "the owner". */
export function ownerRef(name: string | null | undefined): string {
  return name?.trim() || "the owner";
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Why the owner will call: each has its reason in the words. */
export type CallbackReason =
  | "no_times"
  | "times_off"
  | "price_off"
  | "answer_off"
  | "calendar_down"
  | "no_calendar"
  | "booking_failed"
  | "booking_pending"
  | "area_unconfirmed"
  | "outside_area"
  | "no_answer"
  | "handoff"
  | "limit"
  | "routine_close"
  | "emergency_close";

/** Every variant of a callback line, the first the usual one. `owner` is spokenOwnerName's answer (null: "the owner"). */
export function callbackLines(reason: CallbackReason, owner?: string | null): string[] {
  const o = ownerRef(owner);
  const O = capitalized(o);
  switch (reason) {
    case "no_times":
      return [
        `Hmm, nothing's open on the calendar right now, so ${o} will have to see what can move around.`,
        `The calendar's full for now, so ${o} will look at what can be shuffled.`,
        `I don't see an opening yet, so ${o} will check what can move.`,
      ];
    case "times_off":
      return [
        `${O} sets the schedule and will call you to pick a time that works.`,
        `${O} handles the scheduling, so expect a call to pick a time.`,
      ];
    case "price_off":
      return [
        `${O} goes over pricing on the call back.`,
        `${O} will go over the price with you on the call back.`,
      ];
    case "answer_off":
      return [
        `That's one for ${o}, so it'll be part of the call back.`,
        `${O} can answer that best, so it'll be part of the call back.`,
      ];
    case "calendar_down":
      return [
        `I can't pull up the calendar right now, so ${o} will call you to set a time.`,
        `The calendar isn't loading for me, so ${o} will give you a call to set a time.`,
      ];
    case "no_calendar":
      return [
        `${O} sets the visit times and will call you to pick one.`,
        `${O} books the visits, so expect a call to set a time.`,
      ];
    case "booking_failed":
      return [
        `I can't lock that in from here, so ${o} will call you to confirm it.`,
        `That one won't go through on my end, so ${o} will call to confirm the time.`,
      ];
    case "booking_pending":
      return [
        `${O} confirms every visit and will call you to lock that in.`,
        `I've got that down. ${O} confirms every visit, so expect a quick call.`,
      ];
    case "area_unconfirmed":
      return [
        `I can't confirm that area from here, so ${o} will check and call you back.`,
        `That area isn't one I can confirm, so I'll have ${o} double-check and give you a call.`,
      ];
    case "outside_area":
      return [
        `That might be outside where we usually go, so ${o} will check and call you back.`,
        `That's a bit outside our usual area, so ${o} will see what we can do and give you a call.`,
      ];
    case "no_answer":
      return [
        `I don't have that one in front of me, so ${o} will cover it on the call back.`,
        `I don't have that handy, so ${o} will go over it on the call back.`,
      ];
    case "handoff":
      return [
        `I'll pass this straight to ${o} for a call back.`,
        `Let me get this to ${o} right now for a call back.`,
      ];
    case "limit":
      return [
        `Let me have ${o} follow up on that on the call back.`,
        `I'll leave that one for ${o} to go over on the call back.`,
      ];
    case "routine_close":
      return [
        `${O} gets your details right now and will call you to set it up. Thanks for calling, bye!`,
        `Alright, ${o} will have all this in a minute and give you a call to get it on the schedule. Thanks, bye!`,
      ];
    case "emergency_close":
      return [`${O} has been alerted and will call you right back. Stay safe. Bye!`];
  }
}

/** The usual callback line for `reason`. */
export function callbackLine(reason: CallbackReason, owner?: string | null): string {
  return callbackLines(reason, owner)[0]!;
}

/** A say line and its variants, for a pipeline tool answer (the voice speaks one it hasn't said yet on the call). */
export function sayWithVariants(reason: CallbackReason, owner?: string | null): { say: string; say_variants: string[] } {
  const lines = callbackLines(reason, owner);
  return { say: lines[0]!, say_variants: lines };
}
