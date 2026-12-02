import type { BusinessConfig } from "../domain/models.js";
import { LAB_S2S_FALLBACK_PROMPT, LAB_S2S_INSTRUCTIONS } from "./lab-s2s.js";
import { buildTelnyxAssistantUpdate, DEFAULT_TELNYX_VOICE } from "./system-prompt.js";
import { rollbackFields } from "./voice-mode.js";

/**
 * The lean voice (rollout of the lab winner, Dec 2): the shop's own Telnyx assistant on a text model with a
 * text-to-speech voice (no speech-to-speech, delegation off), its whole prompt sent at call start ({{otto_prompt}},
 * built by voice/lab-s2s.ts from the shop's own facts, with the open times fetched then and its towns), and only the
 * tools a call still needs mid-call. OFF unless LEAN_VOICE_TENANT_IDS lists the shop ("*": every shop and the demo).
 *
 * Rollback: take the shop off LEAN_VOICE_TENANT_IDS (or unset it) and run scripts/configure-telnyx.ts --apply: every
 * assistant gets today's payload back (speech-to-speech or standard, as TELNYX_VOICE_MODE says).
 */
export interface LeanVoiceSettings {
  tenantIds: string[] | "all";
  model: string;
  voice: string;
}

export const LEAN_VOICE_DEFAULT_MODEL = "zai-org/GLM-5.3-Flash";

export function leanVoiceSettings(env: { LEAN_VOICE_TENANT_IDS?: string | undefined; LEAN_VOICE_MODEL?: string | undefined; LEAN_VOICE?: string | undefined }): LeanVoiceSettings {
  const raw = (env.LEAN_VOICE_TENANT_IDS ?? "").trim();
  return {
    tenantIds: raw === "*" ? "all" : [...new Set(raw.split(",").map((item) => item.trim()).filter(Boolean))],
    model: env.LEAN_VOICE_MODEL?.trim() || LEAN_VOICE_DEFAULT_MODEL,
    voice: env.LEAN_VOICE?.trim() || DEFAULT_TELNYX_VOICE,
  };
}

export function isLeanVoiceTenant(settings: LeanVoiceSettings, tenantId: string): boolean {
  return settings.tenantIds === "all" || settings.tenantIds.includes(tenantId);
}

/**
 * The webhook tools a lean call keeps: booking, the emergency alert, the owner handoff (with the transfer tool), approved
 * answers, spam marking and the one save at goodbye. Gone: check_service_area and check_availability (the towns and
 * open times are in the prompt). Each only where the shop's own tool list has it.
 */
export const LEAN_WEBHOOK_TOOLS = ["book_slot", "triage_call", "request_human", "get_approved_answer", "mark_spam_call", "save_intake"] as const;

export function leanTools(config: BusinessConfig, publicBaseUrl: string): Array<Record<string, unknown>> {
  return [...(buildTelnyxAssistantUpdate(config, publicBaseUrl).tools as Array<Record<string, unknown>>)].filter((tool) => {
    if (tool.type === "hangup" || tool.type === "transfer") return true;
    return tool.type === "webhook" && (LEAN_WEBHOOK_TOOLS as readonly string[]).includes(String((tool.webhook as { name?: string })?.name));
  });
}

/** The tool names the lean prompt may mention for this shop. */
export function leanToolNames(config: BusinessConfig, publicBaseUrl: string): string[] {
  return leanTools(config, publicBaseUrl).flatMap((tool) => tool.type === "webhook" ? [String((tool.webhook as { name?: string }).name)] : []);
}

/**
 * The shop assistant's payload on the lean voice. Everything per shop that the standard payload carries stays: the
 * greeting ({{opening_greeting}}, the recording notice in it), webhook URL, telephony settings (recording, time limit,
 * idle check-in), speech-to-text and turn-taking. On top: the text model with delegation off (and, for an assistant now
 * in speech-to-speech mode, its stream and post-conversation pass off, as a standard rollback does), the voice, the
 * call-start prompt and the lean tools.
 */
export function buildLeanAssistantPayload(config: BusinessConfig, publicBaseUrl: string, settings: LeanVoiceSettings, existing: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const standard = buildTelnyxAssistantUpdate(config, publicBaseUrl, { voice: settings.voice });
  const fromSpeechToSpeech = rollbackFields(existing, settings.model) ?? {};
  return {
    ...standard,
    ...fromSpeechToSpeech,
    model: settings.model,
    delegation_settings: { enabled: false },
    instructions: LAB_S2S_INSTRUCTIONS,
    tools: leanTools(config, publicBaseUrl),
    dynamic_variables: { ...(standard.dynamic_variables as Record<string, unknown>), otto_prompt: LAB_S2S_FALLBACK_PROMPT },
    // The call start fetches the open times (up to 1.2 s): room for that plus the round trip.
    dynamic_variables_webhook_timeout_ms: 3_000,
  };
}

/** What an assistant runs on now, for the dry run's before/after. */
export function assistantSummary(assistant: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!assistant) return null;
  const data = (assistant.data && typeof assistant.data === "object" ? assistant.data : assistant) as Record<string, unknown>;
  const tools = Array.isArray(data.tools) ? data.tools as Array<Record<string, unknown>> : [];
  return {
    model: data.model ?? null,
    voice: (data.voice_settings as { voice?: string } | undefined)?.voice ?? null,
    delegation: (data.delegation_settings as { enabled?: boolean } | undefined)?.enabled === true,
    instructionChars: typeof data.instructions === "string" ? data.instructions.length : null,
    tools: tools.map((tool) => tool.type === "webhook" ? String((tool.webhook as { name?: string })?.name) : String(tool.type)),
  };
}
