/**
 * "Otto's voice" (Settings › Business, Dec 2): the voices an owner can pick, free on every plan. All are Telnyx Ultra
 * voices in American English (the same family as Tessa, so the same speed). They apply to a shop on the lean voice
 * (voice/lean-voice.ts); a shop that hasn't picked gets Tessa, Brock's pick. Keys are what the shop's config stores, so
 * a voice id can change here without touching any saved shop. The owner app lists the same keys (web/src/lib/voices.ts).
 *
 * Keith and Joey (the men): rendered with Tessa and Katie saying the demo greeting; Whisper (large-v3) heard all four
 * word for word, and a listening judge ranked Keith then Joey warmest and most "one of the guys" of four men tried
 * (Joey, Jordan, Jameson, Keith).
 */
export const OTTO_VOICES = [
  { key: "tessa", name: "Tessa", telnyxVoice: "Telnyx.Ultra.6ccbfb76-1fc6-48f7-b71d-91ac6298247b" },
  { key: "katie", name: "Katie", telnyxVoice: "Telnyx.Ultra.f786b574-daa5-4673-aa0c-cbe3e8534c02" },
  { key: "keith", name: "Keith", telnyxVoice: "Telnyx.Ultra.9fa83ce3-c3a8-4523-accc-173904582ced" },
  { key: "joey", name: "Joey", telnyxVoice: "Telnyx.Ultra.34575e71-908f-4ab6-ab54-b08c95d6597d" },
] as const;

export type OttoVoiceKey = (typeof OTTO_VOICES)[number]["key"];

export const DEFAULT_OTTO_VOICE: OttoVoiceKey = "tessa";

export function isOttoVoice(value: unknown): value is OttoVoiceKey {
  return OTTO_VOICES.some((voice) => voice.key === value);
}

/** The key whose Telnyx voice this is, or null (a LEAN_VOICE outside the catalog). */
export function ottoVoiceKeyFor(telnyxVoice: string): OttoVoiceKey | null {
  return OTTO_VOICES.find((voice) => voice.telnyxVoice === telnyxVoice)?.key ?? null;
}

/** The Telnyx voice id for a key. */
export function telnyxVoiceFor(key: OttoVoiceKey): string {
  return OTTO_VOICES.find((voice) => voice.key === key)!.telnyxVoice;
}
