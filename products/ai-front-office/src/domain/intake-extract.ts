import { MAX_EXTRA_ANSWER_LENGTH } from "./call-steps.js";
import type { PlanStepId } from "./call-plan.js";
import { isExplicitHumanRequest } from "./human-request.js";

/**
 * What the caller said to one step of the call's plan, as intake fields. On a speech-to-speech call the server saves
 * these itself, step by step (application/call-conductor.ts), instead of asking the voice to stop and run save_intake:
 * while a tool runs the voice cannot hear the caller, and on the Nov 30 lab calls the name turn became a save turn
 * ("Got it." and then silence). Speech recognition drops words, so this only takes what is plainly there; the
 * backend's post-conversation pass saves again from the whole transcript and fills anything missed. Anything that is
 * not plainly the answer ("Yeah, hold on.", "It's for my mom's house", "I'm not sure of the exact number") is never
 * saved: the step is asked again instead (once), so junk never reaches the owner's text.
 */
export interface StepAnswer {
  callerName?: string;
  callbackNumber?: string;
  address?: string;
  /** For question_1..3: the slot (0-based) and the caller's answer. */
  extraAnswer?: { slot: number; answer: string };
  /** The caller declined the number they are calling from: ask for another one. */
  callbackDeclined?: true;
  /** For a caller who asked for a person: what to tell the owner. */
  problemDescription?: string;
}

const DIGIT_WORDS: Readonly<Record<string, string>> = { zero: "0", oh: "0", o: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9" };
const TEENS: Readonly<Record<string, number>> = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS: Readonly<Record<string, number>> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

/** "Hold on", "one sec", "let me check": the caller is getting the answer. */
const WAIT_PHRASES = /\b(?:hold on|hang on|one (?:sec|second|moment|minute)|just a (?:sec|second|moment|minute)|give me a (?:sec|second|moment|minute)|let me (?:think|check|see|look|grab|find)(?: (?:it|that))?|wait(?: a (?:sec|second|moment|minute))?)\b/g;
/** Words that, around a wait phrase, carry no answer. */
const WAIT_FILLERS = new Set("yeah yes yep okay ok sure um uh umm uhh hmm hm mm well so oh ah sorry alright right please".split(" "));

/** A bare filler, a check that the line is still open, or "hold on": never an answer to the step. */
export function isNonAnswer(text: string): boolean {
  // Digits are an answer (a number, a ZIP code, a house number).
  if (/\d/.test(text)) return false;
  const said = text.toLowerCase().replace(/[^a-z' ]/g, " ").replace(/\s+/g, " ").trim();
  if (!said) return true;
  if (/^(?:(?:hello|hi|hey|um+|uh+|hm+|mm+|mm hm|sorry|what|pardon|silent|silence|waiting|silent waiting)\s*)+$/.test(said)
    || /^(?:hello\s+)?(?:are you (?:still )?there|you still there|can you hear me)$/.test(said)) return true;
  // "Yeah, hold on." / "Um, let me check.": a wait with nothing else in it.
  if (!said.match(WAIT_PHRASES)) return false;
  return said.replace(WAIT_PHRASES, " ").split(" ").filter(Boolean).every((word) => WAIT_FILLERS.has(word));
}

/** The caller's answer to `step`, or null when it holds nothing to save. `callerId` is the number the call came from. */
export function answerForStep(step: PlanStepId, text: string, options: { callerId?: string | null; questionSlot?: number; pendingAddress?: string | null } = {}): StepAnswer | null {
  const said = text.replace(/\s+/g, " ").trim();
  if (!said || isNonAnswer(said)) return null;
  if (step === "name") {
    const name = extractName(said);
    return name ? { callerName: name } : null;
  }
  if (step === "callback") return extractCallback(said, options.callerId ?? null);
  if (step === "address") {
    const address = extractAddress(said);
    // The city or ZIP code asked for after an address without one: added to it, unless the caller gave a whole
    // address again ("Actually it's 200 Main Street in Lakeview Springs").
    if (options.pendingAddress) {
      if (address && hasStreet(address)) return { address };
      const place = extractPlace(said);
      return place ? { address: `${options.pendingAddress}, ${place}` } : null;
    }
    return address ? { address } : null;
  }
  if (step === "problem") {
    if (/\?\s*$/.test(said) && said.split(" ").length > 2) return null;
    if (/^(?:no|nope|nah|nothing|not really)\b[\s\w,.']{0,20}$/i.test(said) && said.split(" ").length <= 4) return null;
    // The caller's words about it, without the fillers; words that only ask for help are kept as said (short).
    return { problemDescription: problemWords([said]) || said.slice(0, PROBLEM_MAX_CHARS).trim() };
  }
  if (step === "question_1" || step === "question_2" || step === "question_3") {
    if (/\?\s*$/.test(said) && said.split(" ").length > 2) return null;
    const slot = options.questionSlot ?? Number(step.slice(-1)) - 1;
    return { extraAnswer: { slot, answer: said.slice(0, MAX_EXTRA_ANSWER_LENGTH).trim() } };
  }
  return null;
}

/**
 * Words that never make up a name: "Yeah, hold on." is not "Hold On", "It's for my mom's house" is not "For My Mom's
 * House". Names that are also words (Will, Grace, Mark, May, Joy, Hope, Bill) are left off on purpose.
 */
const NOT_NAME = new Set((
  "a an and the of for to in on at by with from about as or but if than then " +
  "my mine your yours our his her hers their its it it's is was be been being am are were this that these those there here " +
  "mom mom's mother dad dad's father wife husband son daughter house home place apartment unit building office business company " +
  "hold hang wait sec second moment minute just let think see check look find grab " +
  "sure not know don't dont i i'm im i'll you you're we we're they he she him them us me " +
  "yes yeah yep yup no nope nah okay ok um uh hmm well so oh actually gotta go going bye goodbye hello hi hey thanks thank please sorry " +
  "what who why how when where which calling call called about need needs want wants got get can could would should do does did " +
  "have has had name number address phone cell water heater heat ac furnace leak leaking broken problem issue"
).split(" "));

/** "Sam Carter." / "Yeah. Brock." / "My name is Sam Carter" / "It's Sam, thanks" -> the name, or null. */
export function extractName(text: string): string | null {
  if (/\?\s*$/.test(text) && text.split(/\s+/).length > 2) return null;
  let said = text.replace(/[.!,;:]+/g, " ").replace(/\s+/g, " ").trim();
  // Leading fillers go, also when nothing follows them ("Yeah." is no name).
  const lead = /^(?:(?:yeah|yes|yep|sure|okay|ok|um+|uh+|so|well|hi|hey|oh|right)(?:\s+|$))+/i;
  said = said.replace(lead, "");
  // An explicit introduction after an acknowledgement counts too: "I will. My name is Sam Carter." (walk 12 lab call:
  // the gas caller agreed to leave, then gave the name; the step reopened and Otto was nudged to ask it again).
  const intro = said.match(/(?:^|\s)(?:my name is|my name's|the name is|the name's|this is|call me)\s+(.+)$/i);
  if (intro && intro.index! > 0) said = intro[1]!;
  said = said.replace(/^(?:my name is|my name's|the name is|the name's|name is|name's|this is|it is|it's|its|i am|i'm|im|call me)\s+/i, "");
  said = said.replace(/\s+(?:speaking|here|thanks|thank you|please)$/i, "").trim();
  if (!said || /\d/.test(said)) return null;
  const words = said.split(" ").filter(Boolean);
  if (words.length === 0 || words.length > 4) return null;
  if (words.some((word) => !/^[A-Za-z][A-Za-z'-]*$/.test(word))) return null;
  if (words.some((word) => NOT_NAME.has(word.toLowerCase()))) return null;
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
  const said = text.toLowerCase().replace(/\s+/g, " ");
  // Another number, said outright: "not this one", "use my cell", "call my work number".
  const another = /\b(?:not (?:this|that|the best|a good|my)|isn't|is not|wrong number|different number|another number|other number|better number|my cell|cell phone|my mobile|work number|my wife's|my husband's)\b/.test(said);
  // This number: "yes", "that's the best number", and a "no" that only agrees ("No, that's the best number", "No,
  // this one's fine").
  const agreed = /\b(?:yes|yeah|yep|yup|uh-huh|mm-hmm|correct|right|sure|it is|that works|that's fine|that is fine|that's it|(?:that|this|it)(?:'s| is) (?:the )?best|best number|this number|this one|that number|that one|same number|use (?:this|that)|(?:this|that|it)(?:'s| is| one's| one is) (?:fine|good|ok|okay|great)|perfect|fine)\b/.test(said);
  if (another && !/\bno problem\b/.test(said)) return { callbackDeclined: true };
  if (agreed) return callerId && /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(callerId) ? { callbackNumber: callerId } : null;
  if (/^(?:no|nope|nah)\b/.test(said.trim())) return { callbackDeclined: true };
  return null;
}

/** Street words, lower-case or capitalized ("Main Street", "main street"; never "my way" for a named street). */
const STREET_WORDS = "street|st|avenue|ave|road|rd|drive|dr|lane|ln|court|ct|boulevard|blvd|way|place|pl|circle|cir|parkway|pkwy|highway|hwy|terrace|trail|trl|loop|square|pike|plaza|route|rte"
  .split("|").map((word) => `[${word[0]!.toUpperCase()}${word[0]}]${word.slice(1)}`).join("|");
/** A house number with a street: "100 Main Street", "9 Oak Ct", "2100 County Road 12". */
const NUMBERED_STREET = new RegExp(`\\b\\d{1,6}[a-zA-Z]?\\s+(?:[\\w'.-]+\\s+){0,3}(?:${STREET_WORDS})\\b`);
/** A house number followed by a street's name, as speech recognition writes it: "200 Main", "42 Elm". */
const NUMBERED_NAME = /\b\d{1,6}[a-z]?\s+(?:[NSEW]\.?\s+)?[A-Z][a-z]+/;
/** A named street with no number: "Main Street". */
const NAMED_STREET = new RegExp(`\\b[A-Z][a-z]+(?:\\s+[A-Z][a-z]+)*\\s+(?:${STREET_WORDS})\\b`);
const ZIP_CODE = /\b\d{5}(?:-\d{4})?\b/;

/** The address names a street (with or without a number), not only a city or ZIP code. */
function hasStreet(address: string): boolean {
  return NUMBERED_STREET.test(address) || NUMBERED_NAME.test(address) || NAMED_STREET.test(address);
}

/**
 * "One zero zero Main Street, Lakeview Springs." -> "100 Main Street, Lakeview Springs". Leading fillers go, spoken
 * house numbers become digits, and a question back to the voice is never an address. Only words that hold a street
 * or a ZIP code are an address: "Hmm let me think, I'm not sure of the exact number", "It's for my mom's house" and
 * "Actually I gotta go, bye." are not, and are never saved. Words after the address ("and I'll be home all day") go.
 */
export function extractAddress(text: string): string | null {
  if (/\?\s*$/.test(text) && text.split(/\s+/).length > 2) return null;
  const sentences = text.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/);
  const lead = /^(?:(?:yeah|yes|sure|okay|ok|um+|uh+|so|well|actually|it's|it is|that's|that is|the address is|address is|my address is|the zip code is|zip code is|the zip is|zip is|i'm at|i am at|we're at|we are at|i'm on|we're on|it's on|on)[\s,]+)+/i;
  const clean = (sentence: string) => spokenHouseNumber(sentence.replace(/[.!]+$/, "").replace(lead, "").trim());
  const index = sentences.findIndex((sentence) => { const said = clean(sentence); return hasStreet(said) || ZIP_CODE.test(said); });
  if (index < 0) return null;
  let address = clean(sentences[index]!)
    // "100 Main Street and I'll be home all day": the address ends where the caller moves on.
    .replace(/\s*,?\s+(?:and|but|so|because)\s+(?:i|i'm|i'll|my|we|we're|it|it's|there|they|the (?:dog|kids?|gate|door|owner))\b.*$/i, "")
    .trim();
  // "100 Main Street. Lakeview Springs.": a short next sentence that is only the city or ZIP code goes with it.
  const following = sentences[index + 1] ? extractPlace(sentences[index + 1]!) : null;
  if (following && !address.toLowerCase().includes(following.toLowerCase())) address = `${address}, ${following}`;
  if (address.split(" ").length < 2 && !ZIP_CODE.test(address)) return null;
  return address.slice(0, 200).trim();
}

/** Words that are never part of a city's name ("I'm not sure", "let me check"). */
const NOT_PLACE = /\b(?:i|i'm|im|not|sure|know|don't|dont|think|check|hold|wait|sorry|what|bye|goodbye|gotta|go|need|my|mom's|house|home|number|address)\b/i;

/** A city or ZIP code on its own: "Lakeview Springs", "It's in Springfield.", "three four two three six" not. */
export function extractPlace(text: string): string | null {
  const said = text.replace(/\s+/g, " ").trim().replace(/[.!]+$/, "")
    .replace(/^(?:(?:yeah|yes|sure|okay|ok|um+|uh+|so|well|oh|it's|it is|that's|that is|that's in|it's in|in|the city is|city is|the zip code is|zip code is|the zip is|zip is)[\s,]+)+/i, "").trim();
  if (!said || /\?\s*$/.test(said)) return null;
  const zip = ZIP_CODE.exec(said);
  if (zip && said.split(" ").length <= 2) return zip[0];
  const words = said.split(" ");
  if (words.length > 4 || /\d/.test(said) || NOT_PLACE.test(said)) return null;
  if (words.some((word) => !/^[A-Za-z][A-Za-z'.-]*,?$/.test(word))) return null;
  return said.replace(/,$/, "");
}

/**
 * A caller who asked for a person first: whatever else their opening words said, kept as the problem ("Can I talk to
 * the owner? My water heater's leaking." -> "My water heater's leaking."). Null when the request was all of it.
 */
export function problemFromOpening(text: string): string | null {
  const rest = text.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/)
    .filter((sentence) => !isExplicitHumanRequest(sentence) && !/^(?:hi|hello|hey|yes|yeah|ok|okay|good (?:morning|afternoon|evening))\b[^a-z]*$/i.test(sentence))
    .join(" ").trim();
  return rest || null;
}

/** The longest problem the server saves from the caller's own words: one owner text line, give or take. */
export const PROBLEM_MAX_CHARS = 160;

/** Greetings and fillers at the start of a sentence: "Yeah. Hey. Um, so..." */
const PROBLEM_LEAD = /^(?:(?:yeah|yes|yep|yup|hey there|hey|hi|hello|um+|uh+|uhm|er|hmm+|so|well|okay|ok|oh|alright|all right|right|good (?:morning|afternoon|evening))(?![a-z'])[\s,.!-]*)+/i;
/** Words that, on their own, only say there is a problem or ask for help: "I'm having some trouble", "I need your help pretty quickly if you're available". */
const EMPTY_PROBLEM_WORDS = new Set((
  "i i'm im i've ive i'd id we we're we've me my us our you you're your yours a an the some any this that it it's its there there's is are was were be been am " +
  "need needs needed want wanted wants help helping trouble problem problems issue issues having have has had got get getting " +
  "pretty really very quickly quick asap soon now today right away fast urgently if possible possibly available please can could would you'll will " +
  "just kind of sort little bit hoping hope wondering calling call called about because with for to and or but so like um uh yeah hey hi hello okay ok thanks thank"
).split(" "));

/**
 * The caller's words about their problem, for the owner: their answer to "How can I help?" and what they added before
 * the first step, never the whole call. Greetings and fillers go ("Yeah. Hey.", "um", "like,", "or whatever"), a
 * stutter is said once ("I I need"), and sentences that only ask for help go ("I need your help pretty quickly if
 * you're available"). At most `max` characters, ending at a word. "" when nothing is left.
 */
export function problemWords(lines: readonly string[], max = PROBLEM_MAX_CHARS): string {
  const sentences = lines.flatMap((line) => line.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/));
  const kept = sentences.flatMap((sentence) => {
    let said = sentence.replace(PROBLEM_LEAD, "")
      // "I need some help with my furnace" is "my furnace"; "I need help figuring out this smell" is "figuring out this smell".
      .replace(/^(?:i|we)\s+(?:really\s+|just\s+)?(?:need|want|would like|'d like)\s+(?:some\s+|your\s+)?help\s+(?:with\s+)?(?=\S+\s+\S)/i, "")
      .replace(/,\s*(?:like|you know|i mean|um+|uh+),\s*/gi, " ")
      .replace(/\b(?:um+|uh+|uhm)\b,?\s*/gi, "")
      .replace(/,?\s+or (?:whatever|something(?: like that)?)(?=[.!?]?$)/gi, "")
      .replace(/\b(\w+)(?:\s+\1\b)+/gi, "$1")
      .replace(/\s+([,.!?])/g, "$1")
      .replace(/^[\s,.!?-]+/, "")
      .trim();
    const words = said.toLowerCase().match(/[a-z']+/g) ?? [];
    if (words.length === 0 || words.every((word) => EMPTY_PROBLEM_WORDS.has(word))) return [];
    said = said.charAt(0).toUpperCase() + said.slice(1);
    return [/[.!?]$/.test(said) ? said : `${said}.`];
  });
  const text = kept.join(" ").trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1);
  const end = cut.lastIndexOf(" ");
  return (end > max / 2 ? cut.slice(0, end) : text.slice(0, max))
    .replace(/[\s,;:-]+$/, "")
    .replace(/\s+(?:and|or|but|so|the|a|an|of|to|in|on|at|for|with|if|it's|is|as|was|are)$/i, "")
    .replace(/[\s,;:-]+$/, "")
    .trim();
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
  const unit = (word: string) => (DIGIT_WORDS[word] !== undefined && word !== "o" && word !== "oh" ? Number(DIGIT_WORDS[word]) : undefined);
  /** One to ninety-nine at `index` ("seven", "twelve", "forty two"), or null. */
  const small = (): number | null => {
    const word = lower[index] ?? "";
    const value = TEENS[word] ?? TENS[word] ?? unit(word);
    if (value === undefined) return null;
    index += 1;
    if (TENS[word] !== undefined && unit(lower[index] ?? "") !== undefined) { index += 1; return value + unit(lower[index - 1]!)!; }
    return value;
  };
  // "[X thousand] [Y hundred] [and] [Z]": "one thousand two hundred", "eleven hundred", "forty two".
  let value = 0;
  let matched = false;
  let part = small();
  if (part !== null && lower[index] === "thousand") { value += part * 1000; index += 1; matched = true; part = small(); }
  if (part !== null && lower[index] === "hundred") { value += part * 100; index += 1; matched = true; if (lower[index] === "and") index += 1; part = small(); }
  if (part !== null) { value += part; matched = true; }
  // A lone small word ("one Main Street") is a house number only when a street name follows.
  if (!matched || index >= words.length) return text;
  return [String(value), ...words.slice(index)].join(" ");
}
