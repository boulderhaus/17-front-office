import type { PlaceHit, PlacesSearchResult } from "../adapters/google-places.js";
import { callSteps } from "../domain/call-steps.js";
import { evaluateServiceArea } from "../domain/config.js";
import type { BusinessConfig } from "../domain/models.js";

/**
 * find_address (lean voice and the lab assistant only): the caller describes a place instead of an address ("I'm at
 * the Publix on Honore and Fruitville") and Otto finds the street address (Google Places Text Search, biased to the
 * shop's area) and confirms it once in words. Only for a shop that asks for an address; never on the standard stack.
 */
export const FIND_ADDRESS_TOOL = "find_address";
export const FIND_ADDRESS_PATH = "/tools/find-address";
/** Said while the lookup runs (voice lab round 2: a line that says what is happening covers the tool's silence). */
export const FIND_ADDRESS_FILLER = "Let me look that up.";

/** The Telnyx webhook tool, in the same shape as the shop's other tools (voice/system-prompt.ts buildTelnyxTools). */
export function findAddressTool(publicBaseUrl: string): Record<string, unknown> {
  return {
    type: "webhook",
    timeout_ms: 5_000,
    webhook: {
      name: FIND_ADDRESS_TOOL,
      description: "Find the street address of a place the caller describes instead of giving an address: a store or business name, a landmark, cross streets, or part of an address. Returns up to two real addresses with a spoken line for each, or not_found. Only for that; never for an address the caller already gave in full.",
      url: `${publicBaseUrl.replace(/\/$/, "")}${FIND_ADDRESS_PATH}`,
      method: "POST",
      body_parameters: {
        type: "object",
        properties: {
          place: { type: "string", description: "The place as the caller described it, e.g. \"Publix on Honore and Fruitville\" or \"the corner of Main and Fifth\"." },
          town: { type: "string", description: "The town, only if the caller said one." },
        },
        required: ["place"],
      },
      preset_body_fields: { provider_call_id: "{{call_control_id}}" },
      messages: [{ type: "request_start", content: FIND_ADDRESS_FILLER }],
    },
  };
}

/** Where to bias the search when the caller named no town: the shop's first town, else its first ZIP, else its state. */
export function areaHint(config: Pick<BusinessConfig, "serviceAreaTerms">): string | null {
  const terms = config.serviceAreaTerms.map((term) => term.trim()).filter(Boolean);
  return terms.find((term) => /[a-z]/i.test(term) && !/^[A-Za-z]{2}$/.test(term))
    ?? terms.find((term) => /^\d{5}$/.test(term))
    ?? terms[0]
    ?? null;
}

/** The Text Search query: the caller's words, then their town, or "near" the shop's area. */
export function placesQuery(place: string, town: string | undefined, config: Pick<BusinessConfig, "serviceAreaTerms">): string {
  const said = place.replace(/\s+/g, " ").trim();
  const theirs = town?.replace(/\s+/g, " ").trim();
  if (theirs) return said.toLowerCase().includes(theirs.toLowerCase()) ? said : `${said}, ${theirs}`;
  const hint = areaHint(config);
  if (!hint) return said;
  const city = hint.replace(/\s+[A-Za-z]{2}$/, "").toLowerCase();
  return said.toLowerCase().includes(city) ? said : `${said} near ${hint}`;
}

export interface FindAddressCandidate {
  /** The place's name as Google has it ("Publix Super Market at Honore Plaza"). */
  name: string;
  /** The full address, for book_slot only (it has digits; never said as is). */
  address: string;
  /** The street and town in words, the way a person says it ("fifty-three ninety-one Fruitville Road in Sarasota"). */
  say: string;
  town: string | null;
  /** Only for a shop that checks its area: whether the address is in it. */
  in_area?: boolean;
}

export type FindAddressAnswer =
  | { status: "found"; candidates: FindAddressCandidate[]; instruction: string }
  | { status: "not_found" | "switched_off"; instruction: string };

/** A shop that takes no address ("What Otto does on a call"): the tool is never in its list; called anyway, nothing runs. */
export const FIND_ADDRESS_OFF: FindAddressAnswer = {
  status: "switched_off",
  instruction: "This shop doesn't take an address on the phone. Do not call find_address again and don't ask for an address; carry on with the call.",
};

export const FIND_ADDRESS_NOT_FOUND: FindAddressAnswer = {
  status: "not_found",
  instruction: "Nothing came up for that place. Never guess or make up an address: ask the caller for the street address with the town, and don't call find_address again for the same place.",
};

/** The answer for the model: at most two distinct addresses, each in words, with the area check where the shop has one. */
export function findAddressAnswer(result: PlacesSearchResult, config: BusinessConfig): FindAddressAnswer {
  if (!result.ok) return FIND_ADDRESS_NOT_FOUND;
  const seen = new Set<string>();
  const hits = result.places.filter((hit) => {
    const key = hit.formattedAddress.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 2);
  if (hits.length === 0) return FIND_ADDRESS_NOT_FOUND;
  const steps = callSteps(config);
  const checksArea = steps.checkServiceArea && config.serviceAreaTerms.some((term) => term.trim());
  const candidates = hits.map((hit): FindAddressCandidate => ({
    name: hit.name,
    address: hit.formattedAddress.replace(/,\s*(?:USA|United States)$/i, ""),
    say: spokenPlace(hit),
    town: townOf(hit),
    ...(checksArea ? { in_area: evaluateServiceArea(hit.formattedAddress, config).status === "covered" } : {}),
  }));
  const outside = checksArea && candidates.some((candidate) => candidate.in_area === false);
  return {
    status: "found",
    candidates,
    instruction: [
      "Confirm the first one with the caller once, in words: the place's short name and its say line, then ask if that's right (\"the <short name> at <say>, that right?\").",
      "Never say the address field or any digits; it is only for book_slot.",
      candidates.length > 1 ? "If they say it's not that one, offer the second one the same way; if that's not it either, ask for the street address with the town." : "If they say it's not that one, ask for the street address with the town.",
      "Never say an address this tool didn't return.",
      ...(outside ? ["A candidate with in_area false is outside the shop's towns: once they confirm it, say the owner will check whether they can get out there and call back; never promise a visit there."] : []),
    ].join(" "),
  };
}

const LOCALITY_TYPES = ["locality", "postal_town", "sublocality_level_1", "sublocality", "neighborhood", "administrative_area_level_3"];

function townOf(hit: PlaceHit): string | null {
  for (const type of LOCALITY_TYPES) {
    const found = hit.components.find((component) => component.types.includes(type));
    if (found?.longText.trim()) return found.longText.trim();
  }
  return null;
}

/** The street line in words, then "in <town>". */
export function spokenPlace(hit: PlaceHit): string {
  const number = hit.components.find((component) => component.types.includes("street_number"))?.longText.trim();
  const route = hit.components.find((component) => component.types.includes("route"))?.longText.trim();
  const street = route ? [number, route].filter(Boolean).join(" ") : hit.formattedAddress.split(",")[0]!.trim();
  const town = townOf(hit);
  const spoken = spokenStreet(street);
  return town && !spoken.toLowerCase().endsWith(town.toLowerCase()) ? `${spoken} in ${town}` : spoken;
}

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const ORDINAL_ONES = ["zeroth", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth", "nineteenth"];
const ORDINAL_TENS = ["", "", "twentieth", "thirtieth", "fortieth", "fiftieth", "sixtieth", "seventieth", "eightieth", "ninetieth"];

function underHundred(n: number): string {
  if (n < 20) return ONES[n]!;
  return n % 10 ? `${TENS[Math.floor(n / 10)]}-${ONES[n % 10]}` : TENS[Math.floor(n / 10)]!;
}

/** The last two digits of a house number: "oh-five" for 1 to 9. */
function pair(n: number): string {
  return n < 10 ? `oh-${ONES[n]}` : underHundred(n);
}

function cardinal(n: number): string {
  if (n < 100) return underHundred(n);
  if (n < 1_000) return `${ONES[Math.floor(n / 100)]} hundred${n % 100 ? ` ${underHundred(n % 100)}` : ""}`;
  return `${cardinal(Math.floor(n / 1_000))} thousand${n % 1_000 ? ` ${cardinal(n % 1_000)}` : ""}`;
}

/**
 * A house number the way people say it: 41 "forty-one", 480 "four-eighty", 105 "one-oh-five", 5391 "fifty-three
 * ninety-one", 1205 "twelve-oh-five", 3100 "thirty-one hundred", 2000 "two thousand", 13451 "thirteen four fifty-one".
 * Six digits or more: digit by digit.
 */
export function spokenHouseNumber(digits: string): string {
  const n = Number(digits);
  if (!/^\d+$/.test(digits) || !Number.isSafeInteger(n)) return digits;
  if (digits.length > 5 || (digits.length > 1 && digits.startsWith("0"))) return [...digits].map((digit) => ONES[Number(digit)]).join(" ");
  if (n < 100) return underHundred(n);
  if (n < 1_000) return n % 100 === 0 ? cardinal(n) : `${ONES[Math.floor(n / 100)]}-${pair(n % 100)}`;
  if (n < 10_000) {
    const high = Math.floor(n / 100);
    const low = n % 100;
    if (n % 1_000 === 0 || (high % 10 === 0 && low < 10)) return cardinal(n);
    if (low === 0) return `${underHundred(high)} hundred`;
    return low < 10 ? `${underHundred(high)}-${pair(low)}` : `${underHundred(high)} ${pair(low)}`;
  }
  const rest = n % 1_000;
  return `${underHundred(Math.floor(n / 1_000))} ${rest === 0 ? "thousand" : rest < 100 ? `oh ${underHundred(rest)}` : `${ONES[Math.floor(rest / 100)]}${rest % 100 === 0 ? " hundred" : ` ${pair(rest % 100)}`}`}`;
}

function ordinal(n: number): string {
  if (n >= 100) return n % 100 === 0 ? `${cardinal(n)}th` : `${cardinal(n - (n % 100))} ${ordinal(n % 100)}`;
  if (n < 20) return ORDINAL_ONES[n]!;
  return n % 10 ? `${TENS[Math.floor(n / 10)]}-${ORDINAL_ONES[n % 10]}` : ORDINAL_TENS[Math.floor(n / 10)]!;
}

const STREET_SUFFIXES: Readonly<Record<string, string>> = {
  rd: "Road", st: "Street", ave: "Avenue", av: "Avenue", blvd: "Boulevard", dr: "Drive", ln: "Lane", ct: "Court", pl: "Place",
  pkwy: "Parkway", hwy: "Highway", cir: "Circle", ter: "Terrace", trl: "Trail", sq: "Square", plz: "Plaza", expy: "Expressway",
};
const DIRECTIONS: Readonly<Record<string, string>> = { n: "North", s: "South", e: "East", w: "West", ne: "Northeast", nw: "Northwest", se: "Southeast", sw: "Southwest" };

/** A street line in words: every number spoken, ordinals as words, a trailing suffix and directions written out. */
export function spokenStreet(street: string): string {
  const words = street.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  return words.map((word, index) => {
    const bare = word.replace(/[.,]$/, "");
    const key = bare.toLowerCase();
    const ordinalMatch = /^(\d+)(?:st|nd|rd|th)$/i.exec(bare);
    if (ordinalMatch) return ordinal(Number(ordinalMatch[1]));
    // "US-41" is "US forty-one", "123A" is "one-twenty-three A", and a range "123-125" says both numbers.
    if (/\d/.test(bare)) return bare.split(/(\d+)/).filter(Boolean).map((part) => /^\d+$/.test(part) ? ` ${spokenHouseNumber(part)} ` : part.replace(/-/g, " ")).join("").replace(/\s+/g, " ").trim();
    // Only the last word is a street type ("St Armands Circle" keeps its "St").
    if (index === words.length - 1 && STREET_SUFFIXES[key]) return STREET_SUFFIXES[key];
    if (DIRECTIONS[key] && (index === 0 || index === words.length - 1 || /^\d/.test(words[index - 1] ?? ""))) return DIRECTIONS[key];
    return bare;
  }).join(" ");
}
