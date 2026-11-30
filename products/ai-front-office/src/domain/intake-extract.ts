import { MAX_EXTRA_ANSWER_LENGTH } from "./call-steps.js";
import type { PlanStepId } from "./call-plan.js";

/**
 * What the caller said to one step of the call's plan, as intake fields. On a speech-to-speech call the server saves
 * these itself, step by step (application/call-conductor.ts), instead of asking the voice to stop and run save_intake:
 * while a tool runs the voice cannot hear the caller, and on the Nov 30 lab calls the name turn became a save turn
 * ("Got it." and then silence). Speech recognition drops words, so this only takes what is plainly there; the
 * backend's post-conversation pass saves again from the whole transcript and fills anything missed.
 */
export interface StepAnswer {
  callerName?: string;
  callbackNumber?: string;
  address?: string;
  /** For question_1..3: the slot (0-based) and the caller's answer. */
  extraAnswer?: { slot: number; answer: string };
  /** The caller declined the number they are calling from: ask for another one. */
  callbackDeclined?: true;
}

const DIGIT_WORDS: Readonly<Record<string, string>> = { zero: "0", oh: "0", o: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9" };
const TEENS: Readonly<Record<string, number>> = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS: Readonly<Record<string, number>> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

/** A bare filler or a check that the line is still open: never an answer to the step. */
export function isNonAnswer(text: string): boolean {
  // Digits are an answer (a number, a ZIP code, a house number).
  if (/\d/.test(text)) return false;
  const said = text.toLowerCase().replace(/[^a-z' ]/g, " ").replace(/\s+/g, " ").trim();
  if (!said) return true;
  return /^(?:(?:hello|hi|hey|um+|uh+|hm+|mm+|mm hm|sorry|what|pardon|silent|silence|waiting|silent waiting)\s*)+$/.test(said)
    || /^(?:hello\s+)?(?:are you (?:still )?there|you still there|can you hear me)$/.test(said);
}

/** The caller's answer to `step`, or null when it holds nothing to save. `callerId` is the number the call came from. */
export function answerForStep(step: PlanStepId, text: string, options: { callerId?: string | null; questionSlot?: number } = {}): StepAnswer | null {
  const said = text.replace(/\s+/g, " ").trim();
  if (!said || isNonAnswer(said)) return null;
  if (step === "name") {
    const name = extractName(said);
    return name ? { callerName: name } : null;
  }
  if (step === "callback") return extractCallback(said, options.callerId ?? null);
  if (step === "address") {
    const address = extractAddress(said);
    return address ? { address } : null;
  }
  if (step === "question_1" || step === "question_2" || step === "question_3") {
    if (/\?\s*$/.test(said) && said.split(" ").length > 2) return null;
    const slot = options.questionSlot ?? Number(step.slice(-1)) - 1;
    return { extraAnswer: { slot, answer: said.slice(0, MAX_EXTRA_ANSWER_LENGTH).trim() } };
  }
  return null;
}

/** "Sam Carter." / "Yeah. Brock." / "My name is Sam Carter" / "It's Sam, thanks" -> the name, or null. */
export function extractName(text: string): string | null {
  if (/\?\s*$/.test(text) && text.split(/\s+/).length > 2) return null;
  let said = text.replace(/[.!,;:]+/g, " ").replace(/\s+/g, " ").trim();
  const lead = /^(?:(?:yeah|yes|yep|sure|okay|ok|um+|uh+|so|well|hi|hey|oh|right)\s+)+/i;
  said = said.replace(lead, "");
  said = said.replace(/^(?:my name is|my name's|the name is|the name's|name is|name's|this is|it is|it's|its|i am|i'm|im|call me)\s+/i, "");
  said = said.replace(/\s+(?:speaking|here|thanks|thank you|please)$/i, "").trim();
  if (!said || /\d/.test(said)) return null;
  const words = said.split(" ").filter(Boolean);
  if (words.length === 0 || words.length > 4) return null;
  if (words.some((word) => !/^[A-Za-z][A-Za-z'-]*$/.test(word))) return null;
  if (/^(?:no|nope|yes|sorry|what|why|how|when|where|i|me)$/i.test(words[0]!)) return null;
  return words.map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ");
}

/** A US number as +1XXXXXXXXXX from digits or spoken digit words, or null. */
export function spokenPhoneNumber(text: string): string | null {
  const tokens = text.toLowerCase().replace(/[^a-z0-9+ ]/g, " ").split(/\s+/).filter(Boolean);
  let digits = "";
  for (const token of tokens) {
    if (/^\+?\d+$/.test(token)) digits += token.replace("+", "");
    else if (DIGIT_WORDS[token] !== undefined) digits += DIGIT_WORDS[token];
  }
  const local = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(local) ? `+1${local}` : null;
}

function extractCallback(text: string, callerId: string | null): StepAnswer | null {
  const spoken = spokenPhoneNumber(text);
  if (spoken) return { callbackNumber: spoken };
  const said = text.toLowerCase();
  const declined = /\b(?:no|nope|nah|not (?:this|that|the best)|different number|another number|other number|my cell|work number)\b/.test(said);
  const agreed = /\b(?:yes|yeah|yep|yup|correct|right|sure|that works|that's fine|that is fine|that's it|that's the best|that is the best|this number|this one|that number|same number|use (?:this|that)|perfect|fine)\b/.test(said);
  if (declined && !/\b(?:no problem|yes)\b/.test(said)) return { callbackDeclined: true };
  if (agreed && callerId && /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(callerId)) return { callbackNumber: callerId };
  return null;
}

/**
 * "One zero zero Main Street, Lakeview Springs." -> "100 Main Street, Lakeview Springs". Leading fillers go, spoken
 * house numbers become digits, and a question back to the voice is never an address.
 */
export function extractAddress(text: string): string | null {
  if (/\?\s*$/.test(text) && text.split(/\s+/).length > 2) return null;
  let said = text.replace(/\s+/g, " ").trim().replace(/[.!]+$/, "");
  said = said.replace(/^(?:(?:yeah|yes|sure|okay|ok|um+|uh+|so|well|it's|it is|the address is|address is|i'm at|i am at|we're at|we are at)[\s,]+)+/i, "");
  said = spokenHouseNumber(said);
  if (said.split(" ").length < 2) return null;
  return said.slice(0, 200).trim();
}

/** The spoken house number at the start, as digits: "one zero zero" -> 100, "eleven hundred" -> 1100, "forty two" -> 42. */
function spokenHouseNumber(text: string): string {
  const words = text.split(" ");
  const lower = words.map((word) => word.toLowerCase().replace(/[^a-z]/g, ""));
  let index = 0;
  let digits = "";
  // Digit by digit: "one zero zero", "four two".
  while (index < lower.length && DIGIT_WORDS[lower[index]!] !== undefined && lower[index] !== "o") { digits += DIGIT_WORDS[lower[index]!]; index += 1; }
  if (digits.length >= 2) return [digits, ...words.slice(index)].join(" ");
  index = 0;
  let value = 0;
  let matched = false;
  const unit = (word: string) => (DIGIT_WORDS[word] !== undefined && word !== "o" && word !== "oh" ? Number(DIGIT_WORDS[word]) : undefined);
  const head = lower[index]!;
  if (TEENS[head] !== undefined || TENS[head] !== undefined || unit(head) !== undefined) {
    value = TEENS[head] ?? TENS[head] ?? unit(head)!;
    index += 1;
    matched = true;
    if (TENS[head] !== undefined && unit(lower[index] ?? "") !== undefined) { value += unit(lower[index]!)!; index += 1; }
    if (lower[index] === "hundred") {
      value *= 100;
      index += 1;
      const rest = lower[index] ?? "";
      if (rest === "and") index += 1;
      const tail = lower[index] ?? "";
      if (TEENS[tail] !== undefined || TENS[tail] !== undefined || unit(tail) !== undefined) {
        value += TEENS[tail] ?? TENS[tail] ?? unit(tail)!;
        index += 1;
        if (TENS[tail] !== undefined && unit(lower[index] ?? "") !== undefined) { value += unit(lower[index]!)!; index += 1; }
      }
    } else if (lower[index] === "thousand") {
      value *= 1000;
      index += 1;
    }
  }
  // A lone small word ("one Main Street") is a house number only when a street name follows.
  if (!matched || index >= words.length) return text;
  return [String(value), ...words.slice(index)].join(" ");
}
