import type { BusinessConfig } from "./models.js";
import { voiceAscii } from "../voice/voice-ascii.js";

/**
 * A label or topic as compared: case aside, and as the speech-to-speech backend reads it (its instructions fold the
 * owner's labels to ASCII: "Caf\u00e9 hours" -> "Cafe hours", "$89 special" -> "89 dollars special").
 */
function lookupKey(text: string): string {
  return voiceAscii(text).replace(/\s+/g, " ").trim().toLowerCase();
}

/** Selection only: callers and the model cannot submit a price, policy, or answer. */
export function approvedAnswer(config: BusinessConfig, kind: "price" | "answer", key: string): { status: "approved" | "unapproved"; text: string } {
  const options = kind === "price" ? config.priceSnippets.map((item) => ({ key: item.label, text: item.text })) : config.approvedKnowledge.map((item) => ({ key: item.topic, text: item.text }));
  // The owner's exact label first; else the one label that reads the same in ASCII (two that do: neither).
  const exact = options.find((item) => item.key.trim().toLowerCase() === key.trim().toLowerCase());
  const folded = options.filter((item) => lookupKey(item.key) === lookupKey(key));
  const match = exact ?? (folded.length === 1 ? folded[0] : undefined);
  return match ? { status: "approved", text: match.text } : { status: "unapproved", text: "I don’t have an approved answer for that. I can take a message for the owner." };
}
