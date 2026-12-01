import type { Store } from "../ports.js";
import type { CallSummarizer, ChatMessage } from "../domain/call-summary.js";
import { currentTextModel } from "../voice/voice-mode.js";
import { redactError } from "../application/retry.js";

/**
 * The call summary's text model, through Telnyx's OpenAI-compatible chat completions:
 * POST /v2/ai/openai/chat/completions, Bearer API key, { model, messages, max_tokens, temperature }; the answer is
 * choices[0].message.content. (The older /v2/ai/chat/completions takes the same body and is deprecated.)
 *
 * The model is never fixed here: CALL_SUMMARY_MODEL, else TELNYX_S2S_BACKEND_MODEL, else the text model the shop's
 * own assistant runs on (its speech-to-speech backend model, read from Telnyx and kept for ten minutes). With none,
 * there is no summary and the owner's text shows the saved problem.
 */
export const TELNYX_CHAT_COMPLETIONS_URL = "https://api.telnyx.com/v2/ai/openai/chat/completions";
const MODEL_CACHE_MS = 10 * 60_000;

type Log = (entry: Record<string, unknown>) => void;

export interface TelnyxCallSummaryOptions {
  apiKey: string;
  store: Pick<Store, "getProviderRouteForTenant">;
  /** CALL_SUMMARY_MODEL, then TELNYX_S2S_BACKEND_MODEL: the first one set is used for every shop. */
  models: ReadonlyArray<string | undefined>;
  /** The demo line's assistant (TELNYX_ASSISTANT_ID) for the default tenant, which may have no saved route. */
  defaultTenantId?: string | undefined;
  defaultAssistantId?: string | undefined;
  fetcher?: typeof fetch;
  log?: Log;
  now?: () => number;
  /** The answer's token budget (the summary's 800 when unset). "Fill from your website" asks for a longer list. */
  maxTokens?: number;
  /** The log events' name ("call_summary" when unset), so another use of this model logs as itself. */
  purpose?: string;
}

export function telnyxCallSummarizer(options: TelnyxCallSummaryOptions): CallSummarizer {
  const fetcher = options.fetcher ?? fetch;
  const log: Log = options.log ?? ((entry) => console.log(JSON.stringify(entry)));
  const now = options.now ?? Date.now;
  const fixed = options.models.map((model) => model?.trim()).find((model): model is string => Boolean(model)) ?? null;
  const headers = { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json", accept: "application/json" };
  const cache = new Map<string, { model: string | null; until: number }>();
  const purpose = options.purpose ?? "call_summary";

  /** The shop assistant's text model, read from Telnyx; null when it can't be read. */
  async function assistantModel(tenantId: string, signal: AbortSignal): Promise<string | null> {
    const cached = cache.get(tenantId);
    if (cached && cached.until > now()) return cached.model;
    const route = await options.store.getProviderRouteForTenant("telnyx", tenantId).catch(() => null);
    const assistantId = route?.externalId ?? (tenantId === options.defaultTenantId ? options.defaultAssistantId : undefined);
    if (!assistantId) return null;
    const response = await fetcher(`https://api.telnyx.com/v2/ai/assistants/${encodeURIComponent(assistantId)}`, { headers, signal });
    if (!response.ok) throw new Error(`Assistant read failed with HTTP ${response.status}`);
    const model = currentTextModel(await response.json() as Record<string, unknown>);
    cache.set(tenantId, { model, until: now() + MODEL_CACHE_MS });
    return model;
  }

  return async ({ tenantId, messages, signal }) => {
    try {
      const model = fixed ?? await assistantModel(tenantId, signal);
      if (!model) {
        log({ level: "warn", event: `${purpose}_skipped`, tenantId, reason: "no_model" });
        return null;
      }
      return await chatCompletion(fetcher, headers, model, messages, signal, options.maxTokens);
    } catch (error) {
      log({ level: "warn", event: `${purpose}_failed`, tenantId, error: redactError(error) });
      throw error;
    }
  };
}

/** One chat completion: the answer's text, or null when it has none. Throws on an HTTP or network failure. */
export async function chatCompletion(fetcher: typeof fetch, headers: Record<string, string>, model: string, messages: ChatMessage[], signal: AbortSignal, maxTokens = 800): Promise<string | null> {
  const response = await fetcher(TELNYX_CHAT_COMPLETIONS_URL, {
    method: "POST",
    headers,
    // Room for a reasoning model's thinking (zai-org/GLM-5.3-Flash used 250 tokens of it for a 112-character note).
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0.2 }),
    signal,
  });
  if (!response.ok) throw new Error(`Chat completion failed with HTTP ${response.status}`);
  const payload = await response.json().catch(() => null) as { choices?: Array<{ message?: { content?: unknown } }> } | null;
  const content = payload?.choices?.[0]?.message?.content;
  return typeof content === "string" ? content : null;
}
