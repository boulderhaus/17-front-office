import type { BusinessConfig, EmergencyDecision } from "./models.js";

const LIFE_SAFETY_RULES: Array<{ pattern: RegExp; evidence: string; instruction: string }> = [
  {
    pattern: /\b(immediate danger|can'?t breathe|cannot breathe|(?:no ?one|nobody) can breathe|trouble breathing|unconscious|passed out)\b/gi,
    evidence: "reported immediate danger",
    instruction: "Leave the danger area and call 911. Do not attempt a repair.",
  },
  {
    // Smoke needs context: "smoke detector chirping" and "I don't smoke" are not emergencies.
    pattern: /\b(smoke (?:is |was )?(?:coming|pouring|filling|in the|from|everywhere)|(?:full of|filled with) smoke|(?:see|seeing|saw|smell|smelling|smelled) smoke|smoky|burning (?:smell|odor)|smells? like (?:something )?burning|(?:house|home|room|kitchen|garage|attic|basement|bedroom|building) is burning)\b/gi,
    evidence: "reported smoke",
    instruction: "Leave the danger area and call 911. Do not attempt a repair.",
  },
  {
    pattern: /\b(gas (?:leak|odor|smell)|gas is leaking|leaking gas|smell(?:s|ed|ing)?\s+(?:(?:kind of|sort of|a little|like)\s+)*(?:natural )?gas|(?:smell|odor|whiff|scent) of (?:natural )?gas|(?:natural gas|propane) (?:odor|smell|leak)|(?:propane|natural gas|gas)(?: lines?| pipes?| tanks?| meters?| bottles?)? (?:is |are |has been |was |keeps? )?(?:still )?leaking|leak(?:ing|s)? (?:of )?(?:propane|natural gas)|(?:smell|odor|whiff) of propane|smell(?:s|ed|ing)? (?:like )?propane|rotten eggs?|hissing gas|sulfur smell)\b/gi,
    evidence: "possible gas leak",
    instruction: "Leave the building, avoid switches or flames, and call 911 or the gas utility from outside.",
  },
  {
    pattern: /\b(carbon[ -]?monoxide|co (?:alarms?|detectors?)|fumes?\b.{0,40}\b(?:headache|dizzy|nause\w*|sick))/gi,
    evidence: "possible carbon monoxide exposure",
    instruction: "Move everyone outside and call 911. Do not re-enter until responders say it is safe.",
  },
  {
    // No bare "fire" or "flame": "furnace won't fire" and "flame sensor" are routine repairs.
    pattern: /\b(on fire|caught fire|active fire|there(?:'s| is) a fire|fire in the|(?:house|electrical|kitchen|attic|basement|garage) fire|open flames?|(?:see|seeing|saw) flames?|flames? (?:coming|shooting|rolling|everywhere|out of)|sparks? (?:and|with) smoke|electrical smoke)\b/gi,
    evidence: "possible fire",
    instruction: "Leave the building and call 911. Do not attempt a repair.",
  },
];

/**
 * Gas released, said about the gas itself (Codex on #176): in one clause, gas, propane or natural gas (or its line,
 * pipe, meter, tank, hose...) as the subject of a leak, hiss, vent, escape, rupture or smell ("the gas line won't stop
 * leaking", "natural gas is venting", "the gas pipe ruptured"), or the object of one ("a leak in the propane line",
 * "hissing from the gas meter"). An appliance that only has gas in its name ("gas water heater is leaking water") is not
 * gas, and a denied predicate ("the propane tank is not leaking", "the gas pipe has no leak") is not a report.
 */
const GAS_SUBJECT = String.raw`(?:natural gas|propane|lpg|gas)(?: (?:supply |service )?(?:lines?|pipes?|piping|meters?|tanks?|cylinders?|bottles?|hoses?|connections?|valves?|regulators?|mains?|fittings?))?`;
const GAS_FILLER = String.raw`(?:is|are|was|were|has|have|had|been|keeps?|kept|still|just|now|already|started|starting|a|an|the|got|really|very|suddenly|definitely|(?:won't|will not|can't|cannot|doesn't|does not) stop|keeps on)`;
const GAS_RELEASE = String.raw`(?:releas\w*|leak\w*|hiss\w*|venting|vents?|vented|escap\w*|blowing|blew|blown|spew\w*|ruptur\w*|burst\w*|broke|broken|split|snapped|smell\w*|stinks?|stinking|reeks?|coming out|pouring out|gushing)`;
const GAS_APPLIANCE = String.raw`(?:[\w-]+\s+){0,2}(?:heaters?|boilers?|furnaces?|dryers?|stoves?|ovens?|ranges?|cooktops?|fireplaces?|grills?|appliances?|logs?|detectors?|bills?|stations?|inspections?|flues?|chimneys?|vents?|exhausts?)\b`;
const GAS_AS_SUBJECT = new RegExp(String.raw`\b${GAS_SUBJECT}\b(?:\s+${GAS_FILLER}){0,4}\s+${GAS_RELEASE}\b`, "gi");
const GAS_AS_OBJECT = new RegExp(String.raw`\b(?:leak\w*|hiss\w*|venting|escap\w*|blowing|spray\w*|spew\w*|pouring|coming out|smell\w*|odou?rs?|whiff|stink\w*)\s+(?:in|from|at|on|of|out of|around|near|by)\s+(?:(?:the|my|our|a|this|that)\s+)?${GAS_SUBJECT}\b(?!\s+${GAS_APPLIANCE})`, "gi");
const CLAUSE_BREAKS = /[.,;:!?\n]|\b(?:and|but|while|although|though|whereas|yet|however)\b/i;
const GAS_INSTRUCTION = "Leave the building, avoid switches or flames, and call 911 or the gas utility from outside.";

/** Said as done ("it was repaired and is safe now", "replaced and passed inspection"): the new gas rule steps aside; main's rules still run. */
const GAS_DONE = /\b(?:(?:was|were|been|got|is|it's|has been|have been)\s+(?:\w+\s+)?(?:repaired|replaced|fixed|sealed)|passed inspection|(?:is|it's|we're|we are) safe now|no (?:gas )?smell now)\b/i;

function gasReported(text: string): boolean {
  if (GAS_DONE.test(text)) return false;
  return text.split(CLAUSE_BREAKS).some((clause) =>
    [GAS_AS_SUBJECT, GAS_AS_OBJECT].some((pattern) => [...clause.matchAll(pattern)].some((match) => !negated(clause, match.index ?? 0))));
}

/**
 * "I don't smell gas" / "no gas leak" answers a screening question; it is not a report.
 * Only a negation in the same clause, at most two words before the phrase, cancels it,
 * so "not a joke, I smell gas" still escalates.
 */
function negated(text: string, index: number): boolean {
  // "Can't stop" is never a denial ("I can't stop the gas leaking").
  const clause = (text.slice(0, index).split(/[.,;:!?\n]/).at(-1) ?? "").replace(/\b(?:can'?t|cannot|can not|couldn'?t|won'?t|will not)\s+stop\b/gi, " stop");
  return /(?:\b(?:no|not|never|without)|n't)\s+(?:[\w']+\s+){0,2}$/i.test(clause);
}

function reported(text: string, pattern: RegExp): boolean {
  for (const match of text.matchAll(pattern)) if (!negated(text, match.index ?? 0)) return true;
  return false;
}

const SMELL_WORD = /^(?:smell(?:s|ed|ing|y)?|smelt|odou?rs?|stink(?:s|y|ing)?|stank|whiff)$/;
const GAS_WORD = /^(?:gas|gassy|propane)$/;
const SMOKE_WORD = /^(?:smoke|smoky|smokey|burning)$/;
/** Words after "gas" or "smoke" that make it a thing, not a hazard: "gas bill", "smoke detector". */
const NAMES_A_THING = /^(?:station|bill|bills|mileage|price|prices|money|pedal|detector|detectors|alarm|alarms|break)$/;
/** At most this many words between the smell and the gas or smoke ("this smell is in our house, not sure if it's gas"). */
export const SMELL_WINDOW_WORDS = 10;

/** A negation right before a word, except doubt: "not sure if it's gas" and "don't know, maybe smoke" still count. */
function deniedAt(line: string, index: number): boolean {
  const before = line.slice(0, index).replace(/(?:\bnot|n't|\bno)\s+(?:sure|certain|know|idea)\b/gi, " ");
  return negated(before, before.length);
}

/**
 * A smell said loosely with gas, smoke, propane or burning near it: "trying to figure out what this smell is in the
 * house, not sure if it's gas or smoke", "there's an odor, might be propane", "is that gas I smell?". Either order,
 * within SMELL_WINDOW_WORDS words, in one caller turn (one line). A denial of either word cancels the pair ("I don't
 * smell gas", "the smell isn't smoke"); doubt never does. Null when there is none, else what was smelled.
 */
function hazardSmell(text: string): { gas: boolean; smoke: boolean } | null {
  const found = { gas: false, smoke: false };
  for (const line of text.split("\n")) {
    const words = [...line.matchAll(/[A-Za-z]+(?:['’][A-Za-z]+)?/g)].map((match) => ({ word: match[0].toLowerCase().replace(/’/g, "'"), index: match.index ?? 0 }));
    const smells = words.flatMap((item, position) => (SMELL_WORD.test(item.word) && !deniedAt(line, item.index) ? [position] : []));
    if (smells.length === 0) continue;
    const hazard = (position: number): boolean => {
      const item = words[position];
      if (!item || (!GAS_WORD.test(item.word) && !SMOKE_WORD.test(item.word))) return false;
      return !NAMES_A_THING.test(words[position + 1]?.word ?? "") && !deniedAt(line, item.index);
    };
    const near = (position: number) => smells.some((smell) => Math.abs(smell - position) - 1 <= SMELL_WINDOW_WORDS);
    words.forEach((item, position) => {
      if (!hazard(position)) return;
      // "gas or smoke": the second of a pair counts with the first.
      const paired = [position - 2, position + 2].some((other) => /^(?:or|and)$/.test(words[(position + other) / 2]?.word ?? "") && hazard(other) && near(other));
      if (!near(position) && !paired) return;
      if (GAS_WORD.test(item.word)) found.gas = true;
      if (SMOKE_WORD.test(item.word)) found.smoke = true;
    });
  }
  return found.gas || found.smoke ? found : null;
}

/** The one safety tip that fits active water (Dec 2 review: a tip must match the hazard). */
export const WATER_SHUTOFF_INSTRUCTION = "If it's safe, shut off the main water valve.";

/** A word between a hazard's noun and its verb that is not a denial ("water is still pouring", not "water is not pouring"). */
const NOT_DENIED = String.raw`(?:\s+(?!(?:not|never|no|isn't|aren't|wasn't|weren't|hasn't|haven't|won't|can't|cannot|nothing)\b)[a-z]+(?:'[a-z]+)?)`;
/**
 * Active water or sewage damage happening now (keywords only ever raise severity; the voice model judges the rest).
 * Up to three words may sit between the noun and the verb ("water has started gushing", "sewage has been backing up").
 */
const ACTIVE_WATER = new RegExp(String.raw`\b(?:` + [
  String.raw`(?:burst(?:ed)?|bust(?:ed)?|broken|ruptured|split) (?:water |supply )?(?:pipes?|lines?|mains?)`,
  String.raw`(?:pipes?|(?:water|supply) (?:lines?|mains?)|mains?)${NOT_DENIED}{0,3}? (?:burst|busted|broke|broken|bursting|split|snapped|blown|blew|ruptured?)`,
  String.raw`(?:(?:rain|flood|storm|ground)?water|it)(?:'s)?${NOT_DENIED}{0,4}? (?:pouring|rushing|gushing|spraying|streaming|shooting|spewing|flooding|coming in|coming through|running down|spreading|everywhere|leaking (?:fast|badly|heavily|a lot|everywhere))`,
  String.raw`filling (?:up )?with water|(?:ankle|knee|waist)[ -]deep`,
  String.raw`(?:pouring|rushing|gushing|spraying|streaming) water`,
  String.raw`water (?:all over|everywhere|on the floor)`,
  String.raw`raw sewage`,
  String.raw`(?:sewage|human waste)${NOT_DENIED}{0,2}? (?:everywhere|all over|on the floor)`,
  String.raw`(?:sewage|human waste|sewer(?: lines?| mains?)?|septic(?: tanks?| systems?)?|waste ?water|drains?|toilets?|sinks?|tubs?|bathtubs?|showers?)${NOT_DENIED}{0,3}? (?:backup|back(?:ed|ing|s)?[ -]?up|coming up|coming in|overflow(?:ing|ed|s)?|rising|gurgling up|bubbling up|spilling|pouring out|flowing out|burst)`,
  String.raw`steam${NOT_DENIED}{0,2}? (?:spraying|pouring|gushing|everywhere)`,
].join("|") + String.raw`)\b`, "i");
/** Flooding: the one water word a direct denial cancels ("no flooding", "not flooding", "isn't flooding", "without flooding"). */
const FLOODING = /\b(?:active flooding|flood(?:ed|ing|s)?)\b/gi;
const FLOOD_DENIAL = /\b(?:no|not|never|without|isn't|aren't|wasn't|weren't)\s+(?:(?:any|a|sign of|signs of|experiencing|seeing|having|actual|active)\s+)*$/i;
/**
 * Water that won't stop: a water noun, then "won't / will not / can't / cannot stop, shut off or turn off", the stop
 * bound to water flow ("stop running", "stop leaking", or nothing after it), so "the fan won't stop running" (no water
 * noun) and "the water heater won't stop beeping" (not flow) are not water emergencies. "Water" naming an appliance
 * (heater, softener, pump, filter) is not water.
 */
const PERSISTENT_WATER = /\b(?:water|valves?|faucets?|taps?|toilets?|pipes?|hoses?|sprinklers?|showers?|tubs?|sinks?)\b(?:\s+[\w']+){0,3}?\s+(?:won'?t|will not|can'?t|cannot|can not|does(?:n'?t| not))\s+(?:stop(?:\s+(?:running|leaking|flowing|pouring|flooding|spraying|gushing|overflowing|filling|dripping))?(?!\s+\w+ing)|shut (?:it |itself )?off|be shut off|turn (?:it )?off)\b/i;
/** Clean supply-water flow: the only hazard that gets the shutoff tip. */
const SUPPLY_FLOW = /\b(?:pouring|rushing|spraying|gushing|streaming|burst(?:ed|ing)?|busted|ruptured|broken pipes?|pipes? (?:(?:are|is|have|has|just) )?(?:burst|busted|broke|broken|split))\b/i;
/** Water the main valve doesn't stop (sewage, drains, rain, flood water, a sump, steam), or a past or fixed problem: no shutoff tip. */
const NO_SHUTOFF = /\b(?:gas|propane|fuel|heaters?|softeners?|pumps?|filters?|fans?|sewage|sewer|septic|toilets?|drains?|waste ?water|roofs?|rain\w*|storms?|flood ?water|street|sump|steam|radiators?|(?:was|were|been|got|is|it's|already|now)\s+(?:\w+\s+)?(?:repaired|fixed)|dry now|(?:is|was|it's|everything's) dry|yesterday|last (?:night|week|month|year)|ago)\b/i;
/** A caller asking for it to be treated as urgent ("mark it urgent", "this is an emergency"). */
export const URGENT_REQUEST = /\b(?:mark(?:ed)? (?:it |this )?(?:as )?urgent|asks? (?:to |for )?(?:mark|make) it (?:as )?urgent|(?:it'?s|it is|this is|that'?s) (?:an? )?(?:urgent|emergency)|urgent(?:ly)?,? please|please (?:make it|mark it) urgent|as soon as (?:possible|you can)|asap)\b/i;

/**
 * A negator that directly governs the hazard: within NEGATION_REACH words before it, with no comma, stop or
 * conjunction in between ("slow drip, no flooding", "without flooding", "do not mark it urgent"). Anything looser counts
 * as said: a false urgent is cheap, a false routine is dangerous ("not draining and water is pouring out").
 */
const NEGATOR = /^(?:no|not|never|without|nothing|dont|doesnt|didnt|isnt|arent|wasnt|werent|wont|cant|cannot|aint)$/;
const NEGATION_REACH = 3;
const BREAKS = /[.,;:!?\n]|\b(?:and|but|so|plus|or|then|because|while|whilst|although|though|whereas|yet|however)\b/gi;

function governedByNegation(before: string): boolean {
  const parts = before.split(BREAKS);
  const words = (parts.at(-1) ?? "").toLowerCase().replace(/['’]/g, "").match(/[a-z]+/g) ?? [];
  return words.slice(-NEGATION_REACH).some((word) => NEGATOR.test(word));
}

/** The clauses where `pattern` is said and not directly negated (governedByNegation). */
function saidClauses(text: string, pattern: RegExp): string[] {
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  const found: string[] = [];
  for (const match of text.matchAll(global)) {
    const start = match.index ?? 0;
    if (governedByNegation(text.slice(0, start))) continue;
    const before = text.slice(0, start).split(/[.,;:!?\n]/).at(-1) ?? "";
    const after = text.slice(start).split(/[.,;:!?\n]/)[0] ?? "";
    found.push(before + after);
  }
  return found;
}

const URGENT_RULES: Array<{ pattern: RegExp; evidence: string }> = [
  { pattern: ACTIVE_WATER, evidence: "active water or sewage damage" },
  { pattern: /\b(no heat|heat (?:is )?out|furnace (?:is )?out|(?:below|under) freezing|freezing (?:in here|inside|in the house))\b/i, evidence: "loss of heat" },
  { pattern: /\b(no ac|no a\/c|air conditioner (?:is )?(?:out|broken))\b/i, evidence: "loss of cooling" },
  { pattern: /\b(baby|infant|elderly|medical condition|oxygen)\b/i, evidence: "vulnerable occupant" },
];

/** Active water or sewage, or water that won't stop. Only "flooding" can be cancelled, by a direct denial right before it. */
/** "The toilet's overflowing", "they're backing up": contractions opened for the water patterns. */
function opened(text: string): string {
  return text.replace(/(\w)'s\b/g, "$1 is").replace(/(\w)'re\b/g, "$1 are");
}

function activeWater(raw: string): boolean {
  const text = opened(raw);
  if (ACTIVE_WATER.test(text) || PERSISTENT_WATER.test(text)) return true;
  for (const match of text.matchAll(FLOODING)) if (!FLOOD_DENIAL.test(text.slice(0, match.index ?? 0))) return true;
  return false;
}

/** Clean supply water flowing (pouring, rushing, spraying, gushing, a burst pipe, or won't stop), and no drain, toilet, sewage or septic anywhere. */
function supplyWater(raw: string): boolean {
  const text = opened(raw);
  return (SUPPLY_FLOW.test(text) || PERSISTENT_WATER.test(text)) && !NO_SHUTOFF.test(text);
}

export function triageEmergency(
  description: string,
  config: Pick<BusinessConfig, "emergencyKeywords" | "emergencyThreshold">,
  llmScore?: number,
  llmReason?: string,
  /**
   * urgentRequested: the caller asked for it to be urgent (triage_call's urgent_requested). severity: the voice model's
   * own judgment (lean voice and lab). The result is the higher of that and the keywords: keywords only ever raise it.
   * The model's "emergency" makes the call urgent and alerts the owner; the leave-and-call-911 line comes from the
   * life-safety keywords only.
   */
  options: { urgentRequested?: boolean; severity?: "routine" | "urgent" | "emergency"; severityReason?: string } = {},
): EmergencyDecision {
  // One apostrophe everywhere first ("water’s pouring", "won’t stop").
  description = description.replace(/[’‘`´]/g, "'");
  const evidence: string[] = [];
  for (const rule of LIFE_SAFETY_RULES) {
    if (reported(description, rule.pattern)) {
      return {
        emergency: true,
        severity: "life_safety",
        score: 1,
        evidence: [rule.evidence],
        immediateInstruction: rule.instruction,
        spokenTip: rule.instruction,
      };
    }
  }
  const smelled = hazardSmell(description);
  if (smelled) {
    return {
      emergency: true,
      severity: "life_safety",
      score: 1,
      evidence: [smelled.gas && smelled.smoke ? "possible gas or smoke smell" : smelled.gas ? "possible gas smell" : "possible smoke smell"],
      immediateInstruction: smelled.gas
        ? "Leave the building, avoid switches or flames, and call 911 or the gas utility from outside."
        : "Leave the danger area and call 911. Do not attempt a repair.",
      spokenTip: smelled.gas
        ? "Leave the building, avoid switches or flames, and call 911 or the gas utility from outside."
        : "Leave the danger area and call 911. Do not attempt a repair.",
    };
  }

  // Any gas, propane or natural gas word with a leak, smell, hiss or odor in one sentence (after the smell check, which names what was smelled).
  if (gasReported(description)) {
    return { emergency: true, severity: "life_safety", score: 1, evidence: ["possible gas leak"], immediateInstruction: GAS_INSTRUCTION, spokenTip: GAS_INSTRUCTION };
  }
  let urgentMatches = 0;
  let hazard = false;
  for (const rule of URGENT_RULES) {
    // Active water: only "flooding" can be cancelled, and only by a direct denial ("no flooding").
    if (rule.pattern === ACTIVE_WATER ? activeWater(description) : rule.pattern.test(description)) {
      urgentMatches += 1;
      evidence.push(rule.evidence);
      if (rule.pattern === ACTIVE_WATER) hazard = true;
    }
  }
  // Owner and trade phrases: whole words, any case or apostrophes, and never when negated ("no flooding").
  const notes = plainWords(description);
  let ownerMatches = 0;
  for (const keyword of config.emergencyKeywords) {
    const phrase = plainWords(keyword);
    if (phrase !== "" && saidPlainly(notes, phrase)) {
      evidence.push(`configured keyword: ${keyword}`);
      urgentMatches += 1;
      ownerMatches += 1;
    }
  }

  const deterministicScore = urgentMatches === 0 ? 0 : Math.min(0.95, 0.55 + urgentMatches * 0.15);
  const boundedLlmScore = llmScore === undefined || !Number.isFinite(llmScore) ? 0 : Math.max(0, Math.min(1, llmScore));
  const threshold = Math.min(0.9, Math.max(0.5, config.emergencyThreshold));
  // A caller asking for urgent is urgent (the owner decides what it really is on the callback).
  const askedUrgent = options.urgentRequested === true || saidClauses(description, URGENT_REQUEST).length > 0;
  if (askedUrgent) evidence.push("caller asked for it to be urgent");
  const modelUrgent = options.severity === "urgent" || options.severity === "emergency";
  if (modelUrgent) evidence.push(`voice judged it ${options.severity}${options.severityReason ? `: ${options.severityReason.slice(0, 200)}` : ""}`);
  // Something the owner ticked as an emergency always counts, however strict the setting: the setting only
  // tunes Otto's own judgment of everything else.
  // A recognized water or sewage hazard is urgent however strict the owner's threshold (Codex on #174).
  const score = Math.max(deterministicScore, boundedLlmScore, ownerMatches > 0 || askedUrgent || modelUrgent || hazard ? threshold : 0);
  if (llmReason && boundedLlmScore >= threshold) {
    evidence.push(`model judgment: ${llmReason}`);
  }

  return {
    emergency: score >= threshold,
    severity: score >= threshold ? "urgent" : "routine",
    score,
    evidence: [...new Set(evidence)],
    immediateInstruction: null,
    // The one tip that fits, from the whole clause: clean water gets the shutoff; sewage wins over water and gets none.
    spokenTip: score >= threshold && supplyWater(description) ? WATER_SHUTOFF_INSTRUCTION : null,
  };
}

/**
 * Lowercase words that read the same however they were typed: contractions opened ("roof's" is
 * "roof is"), other apostrophes and hyphens dropped ("won’t", "wont"; "break-in", "break in"),
 * spaces collapsed. Line breaks and clause punctuation stay: they end a negation's reach.
 */
function plainWords(text: string): string {
  return text.toLowerCase()
    .replace(/(\w)['’]s\b/g, "$1 is")
    .replace(/(\w)['’]re\b/g, "$1 are")
    .replace(/['’‘`]/g, "")
    .replace(/[-‐‑–—_/]/g, " ")
    .replace(/[^\S\n]+/g, " ")
    .trim();
}

// "no", "isn't", "won't" right before a phrase (at most one word between) cancel it, except
// "won't stop sparking": stop/quit there mean it keeps happening.
const KEYWORD_NEGATION = /(?:^|\s)(?:no|not|never|without|nothing|dont|doesnt|didnt|isnt|wasnt|arent|werent|cant|cannot|couldnt|wont|havent|hasnt)\s+(?:(?!stop|quit)\S+\s+)?$/;
const STARTS_NEGATED = /^(?:no|not|never|without|dont|doesnt|didnt|cant|cannot|wont)\s/;

/**
 * A configured phrase said as whole words and not negated in its own clause ("no flooding",
 * "isn't sparking"). An owner's stem still covers its endings ("drip" → "dripping", "trap" →
 * "trapped", "leak" → "leaky", "burn" → "burnt"), but "power out" never matches "outlet" or "outage".
 * A phrase that is itself a negation ("no running water", "won't close") skips the check, so
 * "we don't have no running water" still counts. Any one plain mention counts.
 */
function saidPlainly(notes: string, phrase: string): boolean {
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const last = /[a-z]$/.test(phrase) ? phrase.at(-1) : "";
  const pattern = new RegExp(`(?<![a-z0-9])${escaped}(?:s|es|y|t|${last}?(?:ed|ing))?(?![a-z0-9])`, "g");
  for (const match of notes.matchAll(pattern)) {
    if (STARTS_NEGATED.test(phrase)) return true;
    const before = notes.slice(Math.max(0, match.index - 60), match.index);
    const clause = before.split(/[.,;:!?\n]/).at(-1) ?? "";
    if (!KEYWORD_NEGATION.test(clause)) return true;
  }
  return false;
}
