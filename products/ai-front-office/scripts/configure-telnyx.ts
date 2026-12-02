import { pathToFileURL } from "node:url";
import { ensureCallEndCallback } from "../src/adapters/telnyx-provisioning.js";
import { withTimeout } from "../src/application/retry.js";
import { loadEnvironment } from "../src/config/environment.js";
import type { Store } from "../src/ports.js";
import { buildShopAssistantPayload, isSpeechToSpeechTenant, speechToSpeechSettings, type SpeechToSpeechSettings, type VoiceFallback } from "../src/voice/voice-mode.js";
import { buildSetupHelper } from "../src/adapters/telnyx-setup-call.js";
import { assistantSummary, buildLeanAssistantPayload, isLeanVoiceTenant, leanVoiceSettings, withoutLean, leavingLean, hasLeanSnapshot, LEAN_MARKER, type LeanVoiceSettings } from "../src/voice/lean-voice.js";
import { PLATFORM_TENANT_ID } from "../src/ports.js";

export interface AssistantPush {
  tenantId: string;
  assistantId: string;
  update: Record<string, unknown>;
  /** "speech_to_speech" when TELNYX_VOICE_MODE makes it the default, or for a tenant in TELNYX_S2S_TENANT_IDS (src/voice/voice-mode.ts); "lean" for a shop on LEAN_VOICE_TENANT_IDS (src/voice/lean-voice.ts). */
  mode?: "standard" | "speech_to_speech" | "lean";
  /** What the assistant runs on now (read-only), for the dry run's before/after. */
  current?: Record<string, unknown> | null;
  /** This push takes the assistant off the lean voice (it carried a pre-lean snapshot). */
  leavesLean?: boolean;
  /** The default asked for speech-to-speech and this assistant gets the standard payload instead: why. */
  fallback?: VoiceFallback;
  /** This push also returns a speech-to-speech assistant to its text model (the mode was turned off, or the tenant opted out or fell back). */
  rollback?: boolean;
  /** Instruction sections cut to fit the speech-to-speech limit. */
  cut?: string[];
  /** Set when this assistant can't be configured (e.g. a listed tenant with TELNYX_S2S_MODEL unset): never pushed. */
  error?: string;
}

/**
 * Every assistant we run gets the current prompt, tools, voice mode (TELNYX_VOICE_MODE; TELNYX_VOICE for the standard
 * voice), turn-taking and telephony_settings (seven-minute backstop time_limit_secs, idle timers): the demo/template
 * assistant plus each shop's provisioned assistant, all through the same build.
 */
export async function planAssistantPushes(input: {
  store: Store;
  defaultTenantId: string;
  demoAssistantId?: string | undefined;
  publicBaseUrl: string;
  voice?: string | undefined;
  /** The voice mode settings. The opt-in list never applies to the demo assistant; the default mode does. */
  speechToSpeech?: SpeechToSpeechSettings | undefined;
  /** Reads an assistant as Telnyx has it (GET), for the speech-to-speech backend model and for rollback. */
  readAssistant?: ((assistantId: string) => Promise<Record<string, unknown>>) | undefined;
  /** The lean voice rollout (LEAN_VOICE_TENANT_IDS); absent or empty: nobody. */
  lean?: LeanVoiceSettings | undefined;
}): Promise<AssistantPush[]> {
  const pushes: AssistantPush[] = [];
  const seen = new Set<string>();
  const speechToSpeech = input.speechToSpeech ? { ...input.speechToSpeech, demoTenantId: input.defaultTenantId } : undefined;
  const plan = async (tenantId: string, assistantId: string): Promise<AssistantPush> => {
    const config = await input.store.getConfig(tenantId);
    const asked = isSpeechToSpeechTenant(speechToSpeech, tenantId);
    let existing: Record<string, unknown> | null = null;
    if (input.readAssistant) {
      try { existing = await input.readAssistant(assistantId); }
      catch (error) {
        // Never push blind: an assistant we can't read may still be in speech-to-speech mode, and today's payload alone
        // would leave its speaking model on with a text-to-speech voice. Reported as failed; rerun configure.
        return { tenantId, assistantId, update: {}, error: `assistant read failed${asked ? " (speech-to-speech)" : ""}: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    if (input.lean && isLeanVoiceTenant(input.lean, tenantId)) {
      // Never pushed blind: the lean payload turns off what a speech-to-speech assistant has on, so it needs the read.
      if (!input.readAssistant) return { tenantId, assistantId, update: {}, mode: "lean", error: "lean voice needs the assistant read (TELNYX_API_KEY)" };
      try {
        return { tenantId, assistantId, mode: "lean", current: assistantSummary(existing), update: buildLeanAssistantPayload(config, input.publicBaseUrl, input.lean, existing) };
      } catch (error) {
        return { tenantId, assistantId, update: {}, mode: "lean", error: error instanceof Error ? error.message : String(error) };
      }
    }
    try {
      // An assistant on the lean voice that leaves it: built from what it ran on before (withoutLean), exactly as if
      // the lean voice had never been applied.
      const built = buildShopAssistantPayload(config, input.publicBaseUrl, { voice: input.voice, speechToSpeech, existing: withoutLean(existing) });
      return { tenantId, assistantId, update: leavingLean(built.payload, existing), ...(hasLeanSnapshot(existing) ? { leavesLean: true } : {}), mode: built.mode, ...(built.fallback ? { fallback: built.fallback } : {}), ...(built.rollback ? { rollback: true } : {}), ...(built.cut.length ? { cut: built.cut } : {}) };
    } catch (error) {
      return { tenantId, assistantId, update: {}, error: error instanceof Error ? error.message : String(error) };
    }
  };
  if (input.demoAssistantId) {
    pushes.push(await plan(input.defaultTenantId, input.demoAssistantId));
    seen.add(input.demoAssistantId);
  }
  for (const tenantId of (await input.store.listTenantIds()).sort()) {
    const route = await input.store.getProviderRouteForTenant("telnyx", tenantId);
    if (!route || seen.has(route.externalId)) continue;
    seen.add(route.externalId);
    pushes.push(await plan(tenantId, route.externalId));
  }
  return pushes;
}

/**
 * `--only <tenant id>`: absent gives undefined (every assistant). Present with no value, an empty one or another flag
 * after it is refused, before anything is planned: it must never quietly mean "every assistant".
 */
export function parseOnlyArg(argv: readonly string[]): string | undefined {
  const at = argv.indexOf("--only");
  if (at < 0) return undefined;
  const value = argv[at + 1]?.trim();
  if (!value || value.startsWith("--")) throw new Error("--only needs a tenant id");
  return value;
}

/** One line per assistant for the dry run: who, which voice mode and why, and the fields that differ between modes. */
export function describePush(push: AssistantPush): Record<string, unknown> {
  return {
    tenantId: push.tenantId, assistantId: push.assistantId, mode: push.mode ?? "standard", fallback: push.fallback ?? null, rollback: push.rollback ?? false, cut: push.cut ?? [], error: push.error,
    instructionChars: typeof push.update.instructions === "string" ? push.update.instructions.length : null,
    model: push.update.model, delegation_settings: push.update.delegation_settings, voice_settings: push.update.voice_settings, telephony_settings: push.update.telephony_settings,
    // The lean rollout's before/after for this assistant.
    ...(push.mode === "lean" ? { now: push.current ?? null, after: assistantSummary(push.update) } : {}),
  };
}

export interface CallEndCallbackOutcome {
  tenantId: string;
  assistantId: string;
  action: "already_set" | "set" | "would_set" | "failed";
  error?: string;
}

/**
 * The repair path for end-of-call callbacks: every assistant we push to (the demo assistant and each shop's own)
 * gets status_callback, POST and call cost on its own TeXML app. Without apply it only reads and reports.
 * One assistant failing never stops the rest.
 */
export async function syncCallEndCallbacks(input: { pushes: AssistantPush[]; apiKey: string; publicBaseUrl: string; apply: boolean; fetcher?: typeof fetch | undefined; sleep?: ((ms: number) => Promise<void>) | undefined }): Promise<CallEndCallbackOutcome[]> {
  const outcomes: CallEndCallbackOutcome[] = [];
  for (const push of input.pushes) {
    try {
      const result = await ensureCallEndCallback({ apiKey: input.apiKey, assistantId: push.assistantId, publicBaseUrl: input.publicBaseUrl, apply: input.apply, fetcher: input.fetcher, sleep: input.sleep });
      outcomes.push({ tenantId: push.tenantId, assistantId: push.assistantId, action: result.action });
    } catch (error) {
      outcomes.push({ tenantId: push.tenantId, assistantId: push.assistantId, action: "failed", error: error instanceof Error ? error.message : String(error) });
    }
  }
  return outcomes;
}

export interface SetupHelperPlan {
  /** The existing setup helper to update, or null to create one. */
  assistantId: string | null;
  body: Record<string, unknown>;
  mode: "standard" | "speech_to_speech";
  /** The default asked for speech-to-speech and the helper gets the standard payload instead: why. */
  fallback?: VoiceFallback;
  /** The helper is still in speech-to-speech mode and this plan puts it back on its text model. */
  rollback: boolean;
  cut: string[];
}

/**
 * The "Call me now" setup helper: one assistant for every shop, with Otto's speech settings, its own tools and Otto's
 * voice mode (buildSetupHelper): in speech-to-speech mode the same speaking model, voice and backend text model as
 * Otto; in standard mode Otto's text model (copied from Otto's assistant, never named here) and TELNYX_VOICE.
 * TELNYX_SETUP_ASSISTANT_ID wins, then the id the app saved. `readAssistant` reads the helper as Telnyx has it, so a
 * helper still in speech-to-speech mode is put back; a helper that can't be read is never pushed blind (it throws).
 */
export async function planSetupHelper(input: {
  store: Store; setupAssistantId?: string | undefined; ottoAssistant: Record<string, unknown>; publicBaseUrl: string; voice?: string | undefined;
  speechToSpeech?: SpeechToSpeechSettings | undefined;
  readAssistant?: ((assistantId: string) => Promise<Record<string, unknown>>) | undefined;
}): Promise<SetupHelperPlan> {
  const assistantId = input.setupAssistantId ?? await input.store.getIntegrationSecret(PLATFORM_TENANT_ID, "telnyx", "setup_assistant_id");
  const existing = assistantId && input.readAssistant ? await input.readAssistant(assistantId) : null;
  return { assistantId, ...buildSetupHelper({ publicBaseUrl: input.publicBaseUrl, voice: input.voice, ottoAssistant: input.ottoAssistant, speechToSpeech: input.speechToSpeech, existing }) };
}

/** The setup helper's plan for the dry run, like describePush. */
export function describeSetupHelper(plan: SetupHelperPlan): Record<string, unknown> {
  return {
    action: plan.assistantId ? "would_update" : "would_create", tenantId: PLATFORM_TENANT_ID, assistantId: plan.assistantId, mode: plan.mode, fallback: plan.fallback ?? null, rollback: plan.rollback, cut: plan.cut,
    instructionChars: typeof plan.body.instructions === "string" ? plan.body.instructions.length : null,
    model: plan.body.model, delegation_settings: plan.body.delegation_settings, voice_settings: plan.body.voice_settings,
    tools: (plan.body.tools as Array<{ type: string; webhook?: { name: string } }>).map((tool) => tool.webhook?.name ?? tool.type), telephony_settings: plan.body.telephony_settings,
  };
}

/** Create or update the setup helper; a new one's id is saved where the app reads it. */
export async function applySetupHelper(input: { plan: SetupHelperPlan; store: Store; request: <T>(path: string, init?: RequestInit) => Promise<T> }): Promise<{ assistantId: string; action: "updated" | "created" }> {
  if (input.plan.assistantId) {
    await input.request(`/ai/assistants/${encodeURIComponent(input.plan.assistantId)}`, { method: "POST", body: JSON.stringify(input.plan.body) });
    return { assistantId: input.plan.assistantId, action: "updated" };
  }
  const created = await input.request<{ data?: { id?: unknown }; id?: unknown }>("/ai/assistants", { method: "POST", headers: { "idempotency-key": "call-otto-setup-helper-v2" }, body: JSON.stringify(input.plan.body) });
  const id = typeof created.data?.id === "string" ? created.data.id : typeof created.id === "string" ? created.id : null;
  if (!id) throw new Error("Telnyx did not return a setup assistant id");
  await input.store.saveIntegrationSecret(PLATFORM_TENANT_ID, "telnyx", "setup_assistant_id", id);
  return { assistantId: id, action: "created" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apply = process.argv.includes("--apply");
  const env = loadEnvironment(process.env);
  const { createRuntime } = await import("../src/runtime.js");
  const runtime = await createRuntime(env);

  try {
    const speechToSpeech = speechToSpeechSettings(env);
    // Read-only GETs, in dry runs too: an assistant's backend text model, and rollback for one still in speech-to-speech mode.
    const readAssistant = env.TELNYX_API_KEY ? (assistantId: string) => telnyxRequest<Record<string, unknown>>(env.TELNYX_API_KEY!, `/ai/assistants/${encodeURIComponent(assistantId)}`) : undefined;
    // --only <tenant id>: plan (and with --apply push) that shop's assistant alone, e.g. the lean voice's first shop.
    const only = parseOnlyArg(process.argv);
    const planned = await planAssistantPushes({
      store: runtime.store, defaultTenantId: env.DEFAULT_TENANT_ID, demoAssistantId: env.TELNYX_ASSISTANT_ID, publicBaseUrl: env.PUBLIC_BASE_URL, voice: env.TELNYX_VOICE,
      speechToSpeech,
      ...(readAssistant ? { readAssistant } : {}),
      lean: leanVoiceSettings(env),
    });
    const pushes = only ? planned.filter((push) => push.tenantId === only) : planned;
    if (only && pushes.length === 0) throw new Error(`--only ${only}: no assistant for that shop`);
    if (!apply) {
      // The setup helper as --apply would build it: from Otto's assistant as it is now (read-only).
      const setupHelper = await (async () => {
        const ottoAssistant = readAssistant && env.TELNYX_ASSISTANT_ID ? dataOf(await readAssistant(env.TELNYX_ASSISTANT_ID)) : {};
        return describeSetupHelper(await planSetupHelper({ store: runtime.store, setupAssistantId: env.TELNYX_SETUP_ASSISTANT_ID, ottoAssistant, publicBaseUrl: env.PUBLIC_BASE_URL, voice: env.TELNYX_VOICE, speechToSpeech, ...(readAssistant ? { readAssistant } : {}) }));
      })().catch((error: unknown) => ({ action: "failed", tenantId: PLATFORM_TENANT_ID, error: error instanceof Error ? error.message : String(error) }));
      console.log(JSON.stringify({
        mode: "dry_run",
        // The plan in one place: the default, who is listed either way, and whether the speaking model and voice are set.
        voice: {
          defaultMode: speechToSpeech.defaultMode ?? "standard", speechToSpeechTenantIds: speechToSpeech.tenantIds, standardTenantIds: speechToSpeech.standardTenantIds ?? [],
          speechToSpeechModel: speechToSpeech.model ?? null, speechToSpeechVoice: speechToSpeech.voice ?? null, backendModel: speechToSpeech.backendModel ?? "each assistant's own text model",
          counts: { lean: pushes.filter((push) => !push.error && push.mode === "lean").length, speech_to_speech: pushes.filter((push) => push.mode === "speech_to_speech").length, standard: pushes.filter((push) => !push.error && push.mode !== "speech_to_speech" && push.mode !== "lean").length, fallback: pushes.filter((push) => push.fallback).length, rollback: pushes.filter((push) => push.rollback).length, failed: pushes.filter((push) => push.error).length },
        },
        assistants: pushes.map(describePush),
        demoUpdate: pushes.find((push) => push.assistantId === env.TELNYX_ASSISTANT_ID)?.update ?? null,
        // Read-only: which assistants' TeXML apps still lack the end-of-call callback ("would_set").
        callEndCallbacks: env.TELNYX_API_KEY ? await syncCallEndCallbacks({ pushes, apiKey: env.TELNYX_API_KEY, publicBaseUrl: env.PUBLIC_BASE_URL, apply: false }) : "TELNYX_API_KEY not set",
        // The "Call me now" setup helper, in the same voice mode as Otto.
        setupHelper,
      }, null, 2));
    } else {
      if (!env.TELNYX_API_KEY || !env.TELNYX_ASSISTANT_ID || !env.TELNYX_MESSAGING_PROFILE_ID) {
        throw new Error("TELNYX_API_KEY, TELNYX_ASSISTANT_ID, and TELNYX_MESSAGING_PROFILE_ID are required with --apply");
      }
      const apiKey = env.TELNYX_API_KEY;
      const current = await telnyxRequest<Record<string, unknown>>(apiKey, `/ai/assistants/${encodeURIComponent(env.TELNYX_ASSISTANT_ID)}`);
      let updated: Record<string, unknown> = {};
      const failed: Array<{ tenantId: string; assistantId: string; error: string }> = [];
      for (const push of pushes) {
        if (push.error) {
          failed.push({ tenantId: push.tenantId, assistantId: push.assistantId, error: push.error });
          continue;
        }
        try {
          // The shop's lean marker (src/voice/lean-voice.ts LEAN_MARKER) is stored before its assistant goes lean, and
          // removed only after it is back; a marker left behind only makes the next owner save read the assistant.
          if (push.mode === "lean") await runtime.store.saveIntegrationSecret(push.tenantId, LEAN_MARKER.provider, LEAN_MARKER.key, "on");
          const result = await telnyxRequest<Record<string, unknown>>(apiKey, `/ai/assistants/${encodeURIComponent(push.assistantId)}`, { method: "POST", body: JSON.stringify(push.update) });
          if (push.leavesLean) await runtime.store.deleteIntegrationSecret(push.tenantId, LEAN_MARKER.provider, LEAN_MARKER.key).catch((error: unknown) => console.warn(JSON.stringify({ event: "lean_marker_delete_failed", tenantId: push.tenantId, error: error instanceof Error ? error.message : String(error) })));
          if (push.assistantId === env.TELNYX_ASSISTANT_ID) updated = result;
        } catch (error) {
          failed.push({ tenantId: push.tenantId, assistantId: push.assistantId, error: error instanceof Error ? error.message : String(error) });
        }
      }
      const assistantUpdateFailures = failed.length;
      const texmlAppId = readTexmlAppId(updated) ?? readTexmlAppId(current);
      if (!texmlAppId) throw new Error("Telnyx assistant did not expose telephony_settings.default_texml_app_id");
      // Every assistant has its own TeXML app: the demo assistant's and each shop's must all post the
      // end-of-call callback here, or that line's calls are never finalized.
      const callEndCallbacks = await syncCallEndCallbacks({ pushes, apiKey, publicBaseUrl: env.PUBLIC_BASE_URL, apply: true });
      for (const outcome of callEndCallbacks) {
        if (outcome.action === "failed") failed.push({ tenantId: outcome.tenantId, assistantId: outcome.assistantId, error: `call-end callback: ${outcome.error ?? "failed"}` });
      }
      // The setup helper: same voice mode, speech settings and model as Otto (read before the pushes above, so its
      // text model is known either way). A failure is reported, never hides the rest.
      let setupHelper: { assistantId: string; action: string; mode: string; fallback: VoiceFallback | null; rollback: boolean } | { action: "failed"; error: string };
      try {
        const plan = await planSetupHelper({ store: runtime.store, setupAssistantId: env.TELNYX_SETUP_ASSISTANT_ID, ottoAssistant: dataOf(current), publicBaseUrl: env.PUBLIC_BASE_URL, voice: env.TELNYX_VOICE, speechToSpeech, ...(readAssistant ? { readAssistant } : {}) });
        setupHelper = { ...await applySetupHelper({ plan, store: runtime.store, request: (path, init) => telnyxRequest(apiKey, path, init) }), mode: plan.mode, fallback: plan.fallback ?? null, rollback: plan.rollback };
      } catch (error) {
        setupHelper = { action: "failed", error: error instanceof Error ? error.message : String(error) };
        failed.push({ tenantId: PLATFORM_TENANT_ID, assistantId: "setup-helper", error: setupHelper.error });
      }
      await telnyxRequest(apiKey, `/messaging_profiles/${encodeURIComponent(env.TELNYX_MESSAGING_PROFILE_ID)}`, {
        method: "PATCH",
        body: JSON.stringify({
          webhook_api_version: "2",
          webhook_url: `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/webhooks/telnyx`,
        }),
      });
      console.log(JSON.stringify({
        mode: "applied",
        assistantId: env.TELNYX_ASSISTANT_ID,
        assistantsUpdated: pushes.length - assistantUpdateFailures,
        // Which voice each assistant was pushed in, and why a default speech-to-speech one stayed standard.
        voiceModes: pushes.filter((push) => !push.error).map((push) => ({ tenantId: push.tenantId, assistantId: push.assistantId, mode: push.mode ?? "standard", fallback: push.fallback ?? null, rollback: push.rollback ?? false, cut: push.cut ?? [] })),
        failed,
        callEndCallbacks: callEndCallbacks.map(({ tenantId, assistantId, action }) => ({ tenantId, assistantId, action })),
        texmlAppId,
        setupHelper,
        messagingProfileId: env.TELNYX_MESSAGING_PROFILE_ID,
        webhookUrl: `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/webhooks/telnyx`,
      }));
      if (failed.length > 0) process.exitCode = 1;
    }
  } finally {
    await runtime.close();
  }
}

async function telnyxRequest<T = unknown>(apiKey: string, path: string, init: RequestInit = {}): Promise<T> {
  const response = await withTimeout(fetch(`https://api.telnyx.com/v2${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      ...init.headers,
    },
  }), 8_000);
  const payload = await response.json().catch(() => ({})) as T & { errors?: Array<{ detail?: string }> };
  if (!response.ok) throw new Error(`Telnyx ${init.method ?? "GET"} ${path} failed with HTTP ${response.status}${payload.errors?.[0]?.detail ? `: ${payload.errors[0].detail}` : ""}`);
  return payload;
}

function dataOf(value: Record<string, unknown>): Record<string, unknown> {
  return value.data && typeof value.data === "object" && !Array.isArray(value.data) ? value.data as Record<string, unknown> : value;
}

function readTexmlAppId(value: Record<string, unknown>): string | null {
  const data = value.data && typeof value.data === "object" ? value.data as Record<string, unknown> : value;
  const telephony = data.telephony_settings && typeof data.telephony_settings === "object"
    ? data.telephony_settings as Record<string, unknown>
    : null;
  return typeof telephony?.default_texml_app_id === "string" ? telephony.default_texml_app_id : null;
}
