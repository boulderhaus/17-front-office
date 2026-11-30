import { wordClipKey } from "../ports.js";

/**
 * "Say it" clips for Settings > Names and words (walk 11-26, SET-05). The app stops recording after about
 * 5 seconds; the byte cap is what the server enforces (5 s of iPhone AAC is ~80 KB, Chrome Opus ~30 KB).
 */
export const WORD_CLIP_MAX_BYTES = 256_000;
export const WORD_CLIP_MIN_BYTES = 400;
/** The longest a clip may say it is; the app stops at 5 s. */
export const WORD_CLIP_MAX_MS = 8_000;

type ClipType = "audio/webm" | "audio/mp4" | "audio/ogg";

/** The base type of what the browser recorded ("audio/webm;codecs=opus" is audio/webm), or null when we don't take it. */
export function clipType(declared: unknown): ClipType | null {
  if (typeof declared !== "string") return null;
  const base = declared.split(";")[0]!.trim().toLowerCase();
  if (base === "audio/webm" || base === "video/webm") return "audio/webm";
  if (base === "audio/mp4" || base === "audio/x-m4a" || base === "audio/m4a" || base === "video/mp4" || base === "audio/aac") return "audio/mp4";
  if (base === "audio/ogg") return "audio/ogg";
  return null;
}

/** The bytes really are that container (EBML, ISO "ftyp", "OggS"), so nothing else is stored or served as audio. */
export function clipBytesMatch(type: ClipType, audio: Buffer): boolean {
  if (type === "audio/webm") return audio.length > 4 && audio.readUInt32BE(0) === 0x1a45dfa3;
  if (type === "audio/mp4") return audio.length > 8 && audio.toString("latin1", 4, 8) === "ftyp";
  return audio.toString("latin1", 0, 4) === "OggS";
}

export type ClipProblem = { status: number; error: string };

export interface ClipUpload {
  term: string;
  mimeType: ClipType;
  audio: Buffer;
}

/** Checks one upload ({ term, mimeType, audio: base64, durationMs? }); the error is one plain line. */
export function parseClipUpload(body: unknown): ClipUpload | ClipProblem {
  const value = (body ?? {}) as { term?: unknown; mimeType?: unknown; audio?: unknown; durationMs?: unknown };
  const term = typeof value.term === "string" ? value.term.replace(/\s+/g, " ").trim() : "";
  // No word typed yet: allowed (walk 11-30). The server takes the word from what it hears (wordFromHeard).
  if (term.length > 120 || term.includes(":")) return { status: 400, error: "Use a shorter word, with no colon." };
  const mimeType = clipType(value.mimeType);
  if (!mimeType) return { status: 415, error: "This browser records in a format we can’t use. Type how it sounds instead." };
  if (typeof value.audio !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.audio)) return { status: 400, error: "That recording didn’t come through. Try again." };
  if (typeof value.durationMs === "number" && value.durationMs > WORD_CLIP_MAX_MS) return { status: 413, error: "Keep it to one word, about 5 seconds." };
  const audio = Buffer.from(value.audio, "base64");
  if (audio.length > WORD_CLIP_MAX_BYTES) return { status: 413, error: "Keep it to one word, about 5 seconds." };
  if (audio.length < WORD_CLIP_MIN_BYTES) return { status: 400, error: "We didn’t hear anything. Try again." };
  if (!clipBytesMatch(mimeType, audio)) return { status: 415, error: "That recording didn’t come through. Try again." };
  return { term, mimeType, audio };
}

/** Said before the word was typed: the word is what was heard, capitalized like a name ("myakka" -> "Myakka"). */
export function wordFromHeard(heard: string | null): string | null {
  const text = cleanHeard(heard)?.replace(/[^\p{L}\p{N}' &.-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  if (!text) return null;
  return text.replace(/(^|\s)(\p{Ll})/gu, (_, space: string, letter: string) => space + letter.toUpperCase());
}

/** What speech-to-text heard, tidied for the "sounds like" field: no end punctuation or quotes, one line, 240 max. */
export function cleanHeard(text: string | null): string | null {
  if (!text) return null;
  const cleaned = text.replace(/[\r\n]+/g, " ").replace(/:/g, " ").replace(/^[\s"'“”‘’«»()[\]…*.,!?¡¿;-]+|[\s"'“”‘’«»()[\]…*.,!?;-]+$/g, "").replace(/\s+/g, " ").trim().slice(0, 240);
  return cleaned || null;
}

/** The pronunciation list with this word's "sounds like" set (added at the end when new, at most 100). */
export function withPronunciation(list: Array<{ term: string; spokenAs: string }>, term: string, spokenAs: string): Array<{ term: string; spokenAs: string }> {
  const key = wordClipKey(term);
  const at = list.findIndex((item) => wordClipKey(item.term) === key);
  if (at >= 0) return list.map((item, index) => (index === at ? { term: item.term, spokenAs } : item));
  return list.length >= 100 ? list : [...list, { term, spokenAs }];
}

const VOWEL = /[aeiouy]/;
const DIGRAPHS = new Set(["ch", "sh", "th", "ph", "wh", "gh", "ck"]);

/** One word's syllables by a plain spelling rule: vowel groups, consonants split between them, a silent final e. */
function syllables(word: string): string[] {
  const lower = word.toLowerCase();
  // Each letter: a vowel or not. A y opening the word, or before another vowel at the start, is a consonant ("yard").
  const vowel = [...lower].map((letter, index) => VOWEL.test(letter) && !(letter === "y" && index === 0));
  // A final e after a consonant is silent ("lake", "Venice"), unless it is the word's only vowel ("me").
  const last = lower.length - 1;
  if (lower.length > 2 && lower[last] === "e" && !vowel[last - 1] && vowel.slice(0, last).some(Boolean)) vowel[last] = false;
  const nuclei: Array<[number, number]> = [];
  for (let index = 0; index < lower.length; index += 1) {
    if (!vowel[index]) continue;
    // A y after a consonant and before another vowel starts its own syllable ("my-ak-ka"); so do i/e before a, o ("ri-o").
    const startsHiatus = index > 0 && vowel[index - 1] && ((lower[index - 1] === "y" && index - 1 > 0 && !vowel[index - 2]) || (/[ie]/.test(lower[index - 1]!) && /[ao]/.test(lower[index]!)));
    const open = nuclei[nuclei.length - 1];
    if (open && open[1] === index - 1 && !startsHiatus) open[1] = index;
    else nuclei.push([index, index]);
  }
  if (nuclei.length < 2) return [word];
  const cuts: number[] = [];
  for (let at = 1; at < nuclei.length; at += 1) {
    const end = nuclei[at - 1]![1];
    const start = nuclei[at]![0];
    // The consonants between, with ch, sh, th, ph, wh, gh and ck each kept as one sound.
    const units: number[] = [];
    for (let index = end + 1; index < start; index += 1) {
      units.push(index);
      if (index + 1 < start && DIGRAPHS.has(lower.slice(index, index + 2))) index += 1;
    }
    // V-CV with one consonant (or none: a hiatus), VC-CV with two or more (a doubled letter splits: "ak-ka").
    cuts.push(units.length <= 1 ? end + 1 : units[1]!);
  }
  const parts: string[] = [];
  let from = 0;
  for (const cut of cuts) { parts.push(word.slice(from, cut)); from = cut; }
  parts.push(word.slice(from));
  return parts.filter(Boolean);
}

/**
 * What speech-to-text heard, as a dictionary-style respelling the owner can edit: each longer word in syllables
 * with the stressed one in capitals ("Myakka" -> "my-AK-ka", "tomatoes" -> "to-MA-toes"). There is no text model
 * on this path, so it is a deterministic spelling rule: stress on the first of two syllables, the second to last
 * of three or more. Short words stay as heard, and text already written as a respelling (a syllable in capitals,
 * like "my AK uh") is kept as it is.
 */
export function respell(heard: string | null): string | null {
  const text = cleanHeard(heard);
  if (!text) return null;
  if (/\b[A-Z]{2,}\b/.test(text) && /[a-z]/.test(text)) return text;
  return text.replace(/[A-Za-z]+/g, (word) => {
    const parts = syllables(word);
    if (parts.length < 2) return word;
    const stress = parts.length === 2 ? 0 : parts.length - 2;
    return parts.map((part, index) => (index === stress ? part.toUpperCase() : part.toLowerCase())).join("-");
  }).slice(0, 240);
}
