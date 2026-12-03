/**
 * LAB ONLY: create (or update) the separate speech-to-speech lab assistant (voice/lab-s2s.ts). It copies the lab shop's
 * own assistant's model, voice, transcription and webhook settings (read only), keeps book_slot, triage_call and
 * hang-up from its tools, adds find_address (voice/find-address.ts: the source's own when it has one, else built on the
 * same server as its book_slot), and takes its whole prompt per call from the server ({{otto_prompt}}). It never writes
 * to the source assistant or any number. The new assistant's own TeXML app gets our call-end callback.
 *
 *   TELNYX_API_KEY=... node --import tsx scripts/lab-s2s-assistant.ts <source assistant id> <state file> [--model M] [--voice V] [--no-find-address]
 *
 * --no-find-address: for a lab shop with "Ask for the address" off (the server never mentions the tool to it anyway).
 *
 * The state file (JSON, merged) gets s2sAssistantId and s2sAppId; a second run updates that assistant in place and
 * keeps the model, voice (and its key reference) and delegation the lab assistant has now, as they may have been set
 * by hand; --model and --voice replace those two. Prints ids only, never a key.
 */
import fs from "node:fs";
import { FIND_ADDRESS_TOOL, findAddressTool } from "../src/voice/find-address.js";
import { LAB_S2S_FALLBACK_PROMPT, LAB_S2S_INSTRUCTIONS, LAB_S2S_TOOLS } from "../src/voice/lab-s2s.js";
import { LEAN_TRIAGE_PROPERTIES } from "../src/voice/lean-voice.js";

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args.splice(at, 2)[1] : undefined;
};
const modelOption = option("model");
const voiceOption = option("voice");
const flagAt = args.indexOf("--no-find-address");
const withFindAddress = flagAt < 0;
if (flagAt >= 0) args.splice(flagAt, 1);
const [sourceId, stateFile] = args;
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

// The source's book_slot, triage_call and hang-up, as configured for this shop (Telnyx's own ids left out).
const webhookName = (tool: Record<string, unknown>): string => String((tool.webhook as { name?: string } | undefined)?.name);
const sourceTools = (source.tools as Array<Record<string, unknown>> ?? []).map(({ tool_id: _id, shared: _shared, ...rest }) => rest);
const tools = sourceTools.filter((tool) => tool.type === "hangup" || (tool.type === "webhook" && (LAB_S2S_TOOLS as readonly string[]).includes(webhookName(tool))))
  // The lab's triage_call takes the model's own severity and reason, and the caller's urgent request (as the lean voice's does).
  .map((tool) => {
    if (webhookName(tool) !== "triage_call") return tool;
    const webhook = tool.webhook as { body_parameters?: { properties?: Record<string, unknown> } };
    const body = webhook.body_parameters ?? {};
    return { ...tool, webhook: { ...webhook, body_parameters: { ...body, properties: { ...body.properties, ...LEAN_TRIAGE_PROPERTIES } } } };
  });
for (const want of [...LAB_S2S_TOOLS, "hangup"]) if (!tools.some((tool) => (tool.type === "hangup" ? "hangup" : webhookName(tool)) === want)) throw new Error(`the source assistant has no ${want} tool`);
if (withFindAddress) {
  // The source's own find_address (a lean shop's assistant has one), else one on the server its book_slot calls.
  const bookUrl = String((tools.find((tool) => webhookName(tool) === "book_slot")!.webhook as { url?: string }).url);
  const findAddress = sourceTools.find((tool) => tool.type === "webhook" && webhookName(tool) === FIND_ADDRESS_TOOL) ?? findAddressTool(bookUrl.endsWith("/tools/book") ? bookUrl.slice(0, -"/tools/book".length) : new URL(bookUrl).origin);
  tools.splice(tools.findIndex((tool) => tool.type === "hangup"), 0, findAddress);
}
const names = tools.map((tool) => tool.type === "hangup" ? "hangup" : webhookName(tool));

const copied = Object.fromEntries(
  ["model", "voice_settings", "transcription", "llm_api_key_ref", "enabled_features", "insight_settings", "privacy_settings", "dynamic_variables_webhook_url", "greeting"]
    .filter((field) => source[field] !== undefined && source[field] !== null)
    .map((field) => [field, source[field]]),
);
const telephony = { ...(source.telephony_settings as Record<string, unknown> ?? {}) };
delete telephony.default_texml_app_id;
// A rebuild keeps what the lab assistant runs on now (set by hand: model, voice, delegation).
const current = state.s2sAssistantId ? await telnyx("GET", `/ai/assistants/${encodeURIComponent(state.s2sAssistantId)}`) : null;
const kept = current
  ? Object.fromEntries(["model", "voice_settings", "llm_api_key_ref", "delegation_settings"].filter((field) => current[field] !== undefined).map((field) => [field, current[field]]))
  : {};
const chosen = {
  ...(modelOption ? { model: modelOption } : {}),
  ...(voiceOption ? { voice_settings: { ...((kept.voice_settings ?? copied.voice_settings) as Record<string, unknown> ?? {}), voice: voiceOption } } : {}),
};
const payload = {
  ...copied,
  ...kept,
  ...chosen,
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
console.log(JSON.stringify({ s2sAssistantId: assistantId, s2sAppId: appId, tools: names, model: payload.model, voice: (payload.voice_settings as { voice?: string } | undefined)?.voice }));
