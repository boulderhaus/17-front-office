/**
 * LAB ONLY: create (or update) the separate speech-to-speech lab assistant (voice/lab-s2s.ts). It copies the lab shop's
 * own assistant's model, voice, transcription and webhook settings (read only), keeps book_slot, triage_call and
 * hang-up from its tools, and takes its whole prompt per call from the server ({{otto_prompt}}). It never writes to the
 * source assistant or any number. The new assistant's own TeXML app gets our call-end callback.
 *
 *   TELNYX_API_KEY=... node --import tsx scripts/lab-s2s-assistant.ts <source assistant id> <state file>
 *
 * The state file (JSON, merged) gets s2sAssistantId and s2sAppId; a second run updates that assistant in place.
 * Prints ids only, never a key.
 */
import fs from "node:fs";
import { LAB_S2S_FALLBACK_PROMPT, LAB_S2S_INSTRUCTIONS, LAB_S2S_TOOLS } from "../src/voice/lab-s2s.js";

const [sourceId, stateFile] = process.argv.slice(2);
const key = process.env.TELNYX_API_KEY;
if (!sourceId || !stateFile || !key) {
  console.error("usage: TELNYX_API_KEY=... node --import tsx scripts/lab-s2s-assistant.ts <source assistant id> <state file>");
  process.exit(2);
}
const CALL_END_CALLBACK = "https://callotto.co/webhooks/telnyx";

async function telnyx(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`https://api.telnyx.com/v2${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
  const json = JSON.parse(text) as { data?: Record<string, unknown> };
  return json.data ?? (json as Record<string, unknown>);
}

const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, string> : {};
const source = await telnyx("GET", `/ai/assistants/${encodeURIComponent(sourceId)}`);
if (source.model !== "openai/gpt-live-1") console.warn(`note: the source assistant's model is ${String(source.model)}`);

// The source's book_slot, triage_call and hang-up, as configured for this shop (Telnyx's own ids left out).
const tools = (source.tools as Array<Record<string, unknown>> ?? [])
  .filter((tool) => tool.type === "hangup" || (tool.type === "webhook" && (LAB_S2S_TOOLS as readonly string[]).includes(String((tool.webhook as { name?: string })?.name))))
  .map(({ tool_id: _id, shared: _shared, ...rest }) => rest);
const names = tools.map((tool) => tool.type === "hangup" ? "hangup" : String((tool.webhook as { name?: string }).name));
for (const want of [...LAB_S2S_TOOLS, "hangup"]) if (!names.includes(want)) throw new Error(`the source assistant has no ${want} tool`);

const copied = Object.fromEntries(
  ["model", "voice_settings", "transcription", "llm_api_key_ref", "enabled_features", "insight_settings", "privacy_settings", "dynamic_variables_webhook_url", "greeting"]
    .filter((field) => source[field] !== undefined && source[field] !== null)
    .map((field) => [field, source[field]]),
);
const telephony = { ...(source.telephony_settings as Record<string, unknown> ?? {}) };
delete telephony.default_texml_app_id;
const payload = {
  ...copied,
  name: "Call Otto · LAB speech-to-speech (not a shop)",
  description: "Lab only: GPT-Live with the open times and towns in the prompt (LAB_S2S_ASSISTANT).",
  instructions: LAB_S2S_INSTRUCTIONS,
  tools,
  telephony_settings: telephony,
  dynamic_variables: { ...(source.dynamic_variables as Record<string, unknown> ?? {}), otto_prompt: LAB_S2S_FALLBACK_PROMPT },
  // The call start fetches the open times (up to 1.2 s): room for that plus the round trip.
  dynamic_variables_webhook_timeout_ms: 3_000,
};

const assistant = state.s2sAssistantId
  ? await telnyx("POST", `/ai/assistants/${encodeURIComponent(state.s2sAssistantId)}`, payload)
  : await telnyx("POST", "/ai/assistants", payload);
const assistantId = String(assistant.id ?? state.s2sAssistantId);
let appId = String((assistant.telephony_settings as { default_texml_app_id?: string } | undefined)?.default_texml_app_id ?? "");
if (!appId) appId = String(((await telnyx("GET", `/ai/assistants/${encodeURIComponent(assistantId)}`)).telephony_settings as { default_texml_app_id?: string } | undefined)?.default_texml_app_id ?? "");
if (!appId) throw new Error(`assistant ${assistantId} has no TeXML app; enable telephony on it in the portal, then run again`);
// The new assistant's own app reports call ends to us, as every shop's does (the transcript becomes the intake).
await telnyx("PATCH", `/texml_applications/${encodeURIComponent(appId)}`, { status_callback: CALL_END_CALLBACK, status_callback_method: "post", call_cost_in_webhooks: true });
fs.writeFileSync(stateFile, JSON.stringify({ ...state, s2sAssistantId: assistantId, s2sAppId: appId }));
console.log(JSON.stringify({ s2sAssistantId: assistantId, s2sAppId: appId, tools: names }));
