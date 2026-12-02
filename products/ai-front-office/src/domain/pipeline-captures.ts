/**
 * What the server takes down for a custom-voice-pipeline call that its talking model used to save with save_intake
 * (voice v5): a name the caller gives in passing, and the day or time they want the visit. Pure; the conductor runs these
 * only for pipeline calls (application/call-conductor.ts), so every other voice is exactly as before.
 */
import { extractName } from "./intake-extract.js";

// --- the preferred time -------------------------------------------------------------------------------------------

const DAY_OR_TIME = /\b(?:today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mondays|tuesdays|wednesdays|thursdays|fridays|saturdays|sundays|weekends?|weekdays?|week|morning|mornings|afternoon|afternoons|evening|evenings|noon|lunch|anytime|any time|whenever|asap|soon|first thing|early|late|o'clock|\d{1,2}(?::\d{2})?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/i;
const NEGATION = /\b(?:not|no|never|except|can't|cannot|can not|won't|don't|doesn't|isn't|aren't|avoid|busy|unavailable|out of town)\b|n't\b/i;
/** The voice's question is about something past or about calling back, never the visit. */
const NOT_A_VISIT = /\b(?:did|was|were|started|start|happen|happened|notice|noticed|last|ago|since|call(?:ing)? (?:you )?back|reach you|best number)\b/i;
/** The voice asks when the visit should be. */
const VISIT_TIME_ASK = /\b(?:what|which) (?:day|days|time|times)\b[^?]*\b(?:works?|good|best|suits?|better|would you like|do you want|prefer|for (?:the|a) visit|to come (?:out|by))\b|\bwhen (?:works|would (?:you like|be good|work|suit)|is (?:good|best|better)|suits|do you want|should (?:we|someone|he|she|they) come|can (?:we|someone|he|she|they) come)\b|\bmorning or (?:the )?afternoon\b|\b(?:does|do|would) (?:either|that|those|one of those)(?: one| times?)?(?: of (?:those|them|these))? work\b|\bwhich (?:one )?works\b|\bwhat works (?:best|better)\b|\bwhat day(?:'s| is) (?:best|good|better)\b|\bany (?:day|time) (?:that )?(?:works|is best)\b/i;

/** The voice's last question asks when the visit should be (not when something happened, not a callback time). */
export function asksVisitTime(text: string): boolean {
  const questions = text.match(/[^.?!]*\?/g);
  const last = (questions?.at(-1) ?? text).trim();
  return VISIT_TIME_ASK.test(last) && !NOT_A_VISIT.test(last);
}

/** The caller's answer names a day or a time. */
export function namesDayOrTime(text: string): boolean {
  return DAY_OR_TIME.test(text);
}

/** The part of the access notes after the last "Prefers:", or null. */
export function preferencePart(notes: string | null | undefined): string | null {
  const at = notes ? notes.search(/Prefers:/i) : -1;
  return at >= 0 ? notes!.slice(at + "Prefers:".length).trim() : null;
}

/**
 * The caller's preference holds a time that works, not only times that don't: "not Tuesday" and "anything but
 * mornings" are noted but leave the times goal open; "not Tuesday, Wednesday's fine" closes it.
 */
export function hasPositivePreference(notes: string | null | undefined): boolean {
  const part = preferencePart(notes);
  if (!part) return false;
  const pieces = part.replace(/\b(anything|any time|anytime|any day) but\b/gi, "$1 except").split(/[,;]|\.(?!m\.)|\bbut\b|\bthough\b|\bor\b/i);
  return pieces.some((piece) => DAY_OR_TIME.test(piece) && !NEGATION.test(piece));
}

/**
 * The access notes with the caller's preference: what was there is kept, an earlier "Prefers:" part is replaced (never
 * a second one), the caller's own words go after "Prefers:".
 */
export function withPreference(notes: string | null | undefined, said: string): string {
  const words = said.replace(/\s+/g, " ").trim().slice(0, 160);
  const base = (notes ?? "").replace(/\s*Prefers:[\s\S]*$/i, "").trim();
  if (!base) return `Prefers: ${words}`;
  return `${base}${/[.!?;]$/.test(base) ? "" : "."} Prefers: ${words}`;
}

// --- a name given in passing ----------------------------------------------------------------------------------------

const BUSINESS_WORDS = /\b(?:plumbing|plumbers?|heating|cooling|hvac|air|electric|electrical|electricians?|roofing|roofers?|services?|company|co|corp|inc|llc|ltd|contractors?|construction|repairs?|builders?|solutions|group|enterprises|home|homes|supply|mechanical|handyman|drains?|sewer|septic|appliances?|shop|store)\b/i;
const REPORTED = /\b(?:said|says|told|tells|asked|wrote|called|calls|named|his|her|their|the)\s*$/i;

/**
 * The caller's own name, given in passing: only first-person self-identification ("my name is Dana Reyes", "Hi, this
 * is Dana"), never reported speech ("the contractor said the name is Smith Plumbing"), a business-like name, or the
 * shop's or owner's name. "Dr." and the like keep the rest of the name.
 */
export function nameInPassing(text: string, notCaller: readonly string[] = []): string | null {
  const said = text.replace(/\b(Dr|Mr|Mrs|Ms|Mx)\./g, "$1");
  let found = null as string | null;
  const mine = /\bmy name(?: is|'s|’s)\s+([^,;!?]+?)(?=\s+(?:and|but|so|from|calling|i|i'm|we|it|it's|with|about)\b|[.,;!?]|$)/i.exec(said);
  if (mine && !REPORTED.test(said.slice(0, mine.index).split(/[.!?]/).at(-1) ?? "") && !/\b(?:said|says|told|asked)\b/i.test(said.slice(0, mine.index).split(/[.!?]/).at(-1) ?? "")) {
    found = mine[1]!;
  } else {
    // "this is Dana" only opening the line (after a greeting), and only a capitalised name.
    const opening = said.replace(/^\W*(?:(?:hi|hello|hey|yeah|yes|um|uh|oh|so|well|okay|ok)\W+)*/i, "");
    const intro = /^[Tt]his is\s+((?:Dr |Mr |Mrs |Ms |Mx )?[A-Z][a-z'’-]+(?:\s+[A-Z][a-z'’-]+){0,2})\b/.exec(opening);
    if (intro) found = intro[1]!;
  }
  if (!found) return null;
  const name = extractName(`my name is ${found}`);
  if (!name || !nameAnswerOk(said, name, notCaller)) return null;
  return name;
}

const tokens = (value: string): string[] => value.toLowerCase().match(/[a-z']+/g) ?? [];

/**
 * A name the caller gave is theirs: not a business ("Smith Plumbing"), not reported speech ("the contractor said the
 * name is ..."), not the shop's or the owner's name. Used for pipeline calls only.
 */
export function nameAnswerOk(text: string, name: string, notCaller: readonly string[] = []): boolean {
  if (BUSINESS_WORDS.test(name)) return false;
  if (/\b(?:said|says|told|tells|asked|wrote)\b[^.!?]*\b(?:name|named|called)\b/i.test(text)) return false;
  if (/\b(?:his|her|their|the) name(?: is|'s)\b/i.test(text) && !/\bmy name\b/i.test(text)) return false;
  const mine: string[] = tokens(name);
  for (const other of notCaller) {
    const theirs = tokens(other).filter((token) => !/^(?:the|and|of)$/.test(token));
    if (theirs.length && theirs.every((token) => mine.includes(token))) return false;
    if (theirs.length && mine.length && mine.every((token) => theirs.includes(token))) return false;
  }
  return true;
}
