/**
 * "Otto's voice" (Settings › Business): the voices an owner can pick, free on every plan. The keys are the server's
 * (src/voice/otto-voices.ts); each has a short clip in assets/voices, rendered once from the same Telnyx voice.
 */
export const OTTO_VOICE_CHOICES = [
  { key: "tessa", name: "Tessa", line: "Warm and kind" },
  { key: "katie", name: "Katie", line: "Bright and upbeat" },
  { key: "keith", name: "Keith", line: "Laid-back buddy" },
  { key: "joey", name: "Joey", line: "Friendly neighborhood guy" },
] as const

export type OttoVoiceChoice = (typeof OTTO_VOICE_CHOICES)[number]["key"]

/** What a shop that never picked gets. */
export const DEFAULT_VOICE_CHOICE: OttoVoiceChoice = "tessa"

const choice = (key: string | null | undefined): OttoVoiceChoice | null => OTTO_VOICE_CHOICES.find((voice) => voice.key === key)?.key ?? null

/**
 * The voice shown as picked: what callers hear. The saved pick ("" when there is none), else the deployment's default
 * from the server (LEAN_VOICE, else Tessa), else none when that default isn't one of the four.
 */
export function shownVoice(saved: string, effectiveDefault: string | null | undefined): OttoVoiceChoice | null {
  return choice(saved) ?? (effectiveDefault === undefined ? DEFAULT_VOICE_CHOICE : choice(effectiveDefault))
}

export function voiceName(key: string): string {
  return OTTO_VOICE_CHOICES.find((voice) => voice.key === key)?.name ?? "Otto"
}
