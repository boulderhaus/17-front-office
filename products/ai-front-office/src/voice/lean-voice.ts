import type { BusinessConfig } from "../domain/models.js";
import { callSteps } from "../domain/call-steps.js";
import { findAddressTool } from "./find-address.js";
import { LAB_S2S_INSTRUCTIONS, labS2sFallbackPrompt } from "./lab-s2s.js";
import { DEFAULT_OTTO_VOICE, isOttoVoice, telnyxVoiceFor } from "./otto-voices.js";
import { buildTelnyxAssistantUpdate } from "./system-prompt.js";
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
  /** For a shop that hasn't picked "Otto's voice": LEAN_VOICE, else Tessa (voice/otto-voices.ts). */
  voice: string;
}

export const LEAN_VOICE_DEFAULT_MODEL = "zai-org/GLM-5.3-Flash";

export function leanVoiceSettings(env: { LEAN_VOICE_TENANT_IDS?: string | undefined; LEAN_VOICE_MODEL?: string | undefined; LEAN_VOICE?: string | undefined }): LeanVoiceSettings {
  const raw = (env.LEAN_VOICE_TENANT_IDS ?? "").trim();
  return {
    tenantIds: raw === "*" ? "all" : [...new Set(raw.split(",").map((item) => item.trim()).filter(Boolean))],
    model: env.LEAN_VOICE_MODEL?.trim() || LEAN_VOICE_DEFAULT_MODEL,
    voice: env.LEAN_VOICE?.trim() || telnyxVoiceFor(DEFAULT_OTTO_VOICE),
  };
}

export function isLeanVoiceTenant(settings: LeanVoiceSettings, tenantId: string): boolean {
  return settings.tenantIds === "all" || settings.tenantIds.includes(tenantId);
}

/**
 * The webhook tools a lean call keeps: booking, the emergency alert, the owner handoff (with the transfer tool), approved
 * answers, spam marking and the one save at goodbye. Gone: check_service_area and check_availability (the towns and
 * open times are in the prompt). Each only where the shop's own tool list has it. On top, find_address for a shop that
 * asks for an address (voice/find-address.ts): only called when a caller gives a place instead of an address.
 */
export const LEAN_WEBHOOK_TOOLS = ["book_slot", "triage_call", "request_human", "get_approved_answer", "mark_spam_call", "save_intake"] as const;

/**
 * The lean voice's triage_call also takes urgent_requested (the caller asked for urgent; src/domain/triage.ts). Only
 * here: every other shop's tool list stays byte for byte as it is.
 */
/** What the lean voice's and the lab's triage_call add: the caller's urgent request, and the model's own severity and reason. */
export const LEAN_TRIAGE_PROPERTIES = {
  urgent_requested: { type: "boolean", description: "True only when the caller asks for it to be treated as urgent." },
  severity: { type: "string", enum: ["routine", "urgent", "emergency"], description: "Your judgment from what the caller says is happening now. A past or fixed problem is routine unless it is happening again." },
  reason: { type: "string", description: "A few words on why, in the caller's words." },
} as const;

function withUrgentRequest(tool: Record<string, unknown>): Record<string, unknown> {
  const webhook = tool.webhook as { name?: string; body_parameters?: { properties?: Record<string, unknown> } } | undefined;
  if (tool.type !== "webhook" || webhook?.name !== "triage_call") return tool;
  const body = webhook.body_parameters ?? {};
  return { ...tool, webhook: { ...webhook, body_parameters: { ...body, properties: { ...body.properties, ...LEAN_TRIAGE_PROPERTIES } } } };
}

export function leanTools(config: BusinessConfig, publicBaseUrl: string): Array<Record<string, unknown>> {
  const kept = [...(buildTelnyxAssistantUpdate(config, publicBaseUrl).tools as Array<Record<string, unknown>>)].filter((tool) => {
    if (tool.type === "hangup" || tool.type === "transfer") return true;
    return tool.type === "webhook" && (LEAN_WEBHOOK_TOOLS as readonly string[]).includes(String((tool.webhook as { name?: string })?.name));
  }).map(withUrgentRequest);
  if (!callSteps(config).askAddress) return kept;
  // Before the transfer and hang-up, after the shop's own webhook tools.
  const at = kept.findIndex((tool) => tool.type !== "webhook");
  return at < 0 ? [...kept, findAddressTool(publicBaseUrl)] : [...kept.slice(0, at), findAddressTool(publicBaseUrl), ...kept.slice(at)];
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
 * call-start prompt and the lean tools. The voice is the owner's pick ("Otto's voice"), else the default.
 */
export function buildLeanAssistantPayload(config: BusinessConfig, publicBaseUrl: string, settings: LeanVoiceSettings, existing: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const standard = buildTelnyxAssistantUpdate(config, publicBaseUrl, { voice: leanVoiceFor(config, settings) });
  const before = withoutLean(existing);
  const fromSpeechToSpeech = rollbackFields(before, settings.model) ?? {};
  return {
    ...standard,
    ...fromSpeechToSpeech,
    model: settings.model,
    delegation_settings: { enabled: false },
    instructions: LAB_S2S_INSTRUCTIONS,
    tools: leanTools(config, publicBaseUrl),
    // The lean voice's one turn-taking change: the caller can't cut into the greeting. On real calls the text model
    // took the greeting's own echo for the caller's first words and answered it. Every other setting stays the
    // standard payload's, and a rollback puts this one back (the standard payload always sends it).
    interruption_settings: { ...(standard.interruption_settings as Record<string, unknown>), disable_greeting_interruption: true },
    dynamic_variables: {
      ...(standard.dynamic_variables as Record<string, unknown>),
      otto_prompt: labS2sFallbackPrompt(config),
      // What the assistant ran on before the lean voice, kept on the assistant itself for the rollback (withoutLean).
      // A second lean push keeps the first snapshot.
      [PRE_LEAN_KEY]: preLeanSnapshot(existing),
    },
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

/** The dynamic variable holding the pre-lean fields (JSON). Never in any prompt; Telnyx only stores it. */
export const PRE_LEAN_KEY = "otto_pre_lean";
/** The fields today's payload builder reads from an assistant (voice/voice-mode.ts: mode, backend model, rollback). */
const PRE_LEAN_FIELDS = ["model", "delegation_settings", "websocket_settings", "post_conversation_settings"] as const;

function data(assistant: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!assistant) return null;
  return (assistant.data && typeof assistant.data === "object" && !Array.isArray(assistant.data) ? assistant.data : assistant) as Record<string, unknown>;
}

function storedSnapshot(assistant: Record<string, unknown> | null): Record<string, unknown> | null {
  const raw = (assistant?.dynamic_variables as Record<string, unknown> | undefined)?.[PRE_LEAN_KEY];
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The snapshot to store on a lean push: the one already there, else the assistant's fields now. */
export function preLeanSnapshot(existing: Record<string, unknown> | null | undefined): string {
  const assistant = data(existing);
  const kept = storedSnapshot(assistant);
  if (kept) return JSON.stringify(kept);
  return JSON.stringify(Object.fromEntries(PRE_LEAN_FIELDS.map((field) => [field, assistant?.[field] ?? null])));
}

/**
 * The assistant as it was before the lean voice: its stored pre-lean fields put back (a field that was absent is
 * removed). An assistant that was never lean comes back unchanged, so today's builder sees exactly what it always saw.
 */
export function withoutLean<T extends Record<string, unknown> | null | undefined>(existing: T): T {
  const assistant = data(existing);
  const snapshot = storedSnapshot(assistant);
  if (!assistant || !snapshot) return existing;
  const restored: Record<string, unknown> = { ...assistant };
  for (const field of PRE_LEAN_FIELDS) {
    if (snapshot[field] === null || snapshot[field] === undefined) delete restored[field];
    else restored[field] = snapshot[field];
  }
  return restored as T;
}

/**
 * Today's payload for an assistant leaving the lean voice. Today's builder sends no model in standard mode (each
 * assistant keeps its own), so the model it had before the lean voice is put back explicitly; everything else is the
 * builder's own payload. An assistant that was never lean gets the payload unchanged.
 */
export function leavingLean(payload: Record<string, unknown>, existing: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const snapshot = storedSnapshot(data(existing));
  if (!snapshot) return payload;
  return {
    ...payload,
    ...(payload.model === undefined && typeof snapshot.model === "string" ? { model: snapshot.model } : {}),
    // Telnyx reports a standard assistant's delegation as null; off is how it is sent.
    ...(payload.delegation_settings === undefined ? { delegation_settings: snapshot.delegation_settings ?? { enabled: false } } : {}),
  };
}

/** The voice a lean shop's assistant speaks in: the owner's pick ("Otto's voice"), else the default. */
export function leanVoiceFor(config: Pick<BusinessConfig, "ottoVoice">, settings: LeanVoiceSettings): string {
  return isOttoVoice(config.ottoVoice) ? telnyxVoiceFor(config.ottoVoice) : settings.voice;
}

/** True when the assistant carries a pre-lean snapshot (it is, or was, on the lean voice). */
export function hasLeanSnapshot(existing: Record<string, unknown> | null | undefined): boolean {
  return storedSnapshot(data(existing)) !== null;
}

/**
 * Per shop, in the store: "this shop's assistant was put on the lean voice", so a later owner save reads the assistant
 * (and restores its pre-lean model) even after LEAN_VOICE_TENANT_IDS is unset. Cleared once it is back on today's payload.
 */
export const LEAN_MARKER = { provider: "telnyx", key: "lean_voice" } as const;
