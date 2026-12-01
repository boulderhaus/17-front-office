/**
 * The last resort: the call was closed with nothing from the provider (no transcript), and the owner and caller
 * were told so. Anything that arrives later only repairs the record; nobody is alerted or texted twice.
 */
export const BLIND_CLOSURE_FLAG = "call_ended_without_final_provider_payload";

/** Caller lines from a readable transcript ("Caller: …" / "Otto: …", or "AI assistant: …" before the rename), including wrapped continuation lines. */
export function callerSpeech(transcript: string | null): string {
  let speaker: "caller" | "assistant" | null = null;
  const lines: string[] = [];
  for (const line of (transcript ?? "").split("\n")) {
    if (line.startsWith("Caller:")) { speaker = "caller"; lines.push(line.slice("Caller:".length).trim()); continue; }
    if (line.startsWith("Otto:") || line.startsWith("AI assistant:")) { speaker = "assistant"; continue; }
    if (speaker === "caller") lines.push(line.trim());
  }
  return lines.filter(Boolean).join("\n");
}
