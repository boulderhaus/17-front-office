/**
 * Score one speech-to-speech call (src/voice/call-scorer.ts) from its conversation messages. Read-only.
 *   node --import tsx scripts/score-call.ts <messages.json> [--steps-off askAddress,offerTimes] [--questions "Do you have pets?|..."]
 *        [--alert-at <ISO>] [--hangup-at <ISO>] [--hangup-by server|caller|voice|idle_timeout|unknown] [--idle 30]
 *   railway ssh ... "cd /app && node dist/scripts/score-call.js --call <call_control_id> [--hangup-by server]"
 * <messages.json>: Telnyx's GET /v2/ai/conversations/{id}/messages data, as an array or as { messages: [...] } (the
 * lab's conv-*.json). --call reads the conversation from Telnyx (TELNYX_API_KEY) and the shop's steps, the owner's
 * alert time and the call's end from the database (the server's env), so it runs where the server runs.
 * Prints one JSON line: pass, the plan steps asked in order, forced turns, and each check with its detail.
 */
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createDemoConfig } from "../src/domain/config.js";
import { normalizeCallSteps } from "../src/domain/call-steps.js";
import { conversationZero, fromTelnyxMessages, scoreCall, type CallScoreInput } from "../src/voice/call-scorer.js";

type Hangup = NonNullable<CallScoreInput["hangup"]>["by"];

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function telnyxMessages(callControlId: string, apiKey: string): Promise<Array<Record<string, unknown>>> {
  const get = async (path: string) => (await (await fetch(`https://api.telnyx.com/v2${path}`, { headers: { authorization: `Bearer ${apiKey}` } })).json()) as { data?: Array<Record<string, unknown>>; meta?: { total_pages?: number } };
  const conversations = (await get(`/ai/conversations?metadata->call_control_id=eq.${encodeURIComponent(callControlId)}&limit=3`)).data ?? [];
  const messages: Array<Record<string, unknown>> = [];
  for (const conversation of conversations) {
    for (let page = 1; page < 20; page += 1) {
      const result = await get(`/ai/conversations/${String(conversation.id)}/messages?page[number]=${page}`);
      messages.push(...(result.data ?? []));
      if (!result.meta?.total_pages || page >= result.meta.total_pages) break;
    }
  }
  return messages;
}

export async function main(args: string[]): Promise<Record<string, unknown>> {
  const callId = flag(args, "--call");
  let raw: Array<Record<string, unknown>>;
  let config: CallScoreInput["config"] = createDemoConfig();
  let questions: string[] | undefined = flag(args, "--questions")?.split("|").map((item) => item.trim()).filter(Boolean);
  let alertAt = flag(args, "--alert-at");
  let hangupAt = flag(args, "--hangup-at");
  const offSteps = flag(args, "--steps-off")?.split(",").map((item) => item.trim()).filter(Boolean) ?? [];
  if (offSteps.length > 0) config = { ...config, callSteps: normalizeCallSteps(Object.fromEntries(offSteps.map((key) => [key, false]))) };
  if (questions) config = { ...config, customQuestions: questions };
  if (callId) {
    const { loadEnvironment } = await import("../src/config/environment.js");
    const { createRuntime } = await import("../src/runtime.js");
    const env = loadEnvironment(process.env);
    if (!env.TELNYX_API_KEY) throw new Error("TELNYX_API_KEY is required with --call");
    const runtime = await createRuntime(env);
    const call = await runtime.store.getCallByProviderId(callId);
    if (!call) throw new Error("No call with that call_control_id");
    config = await runtime.store.getConfig(call.tenantId);
    questions = call.fields.askedQuestions ?? questions;
    const alert = (await runtime.store.listNotifications(call.id)).filter((item) => item.idempotencyKey.startsWith("human-handoff:")).map((item) => item.createdAt).sort()[0];
    alertAt ??= alert;
    hangupAt ??= call.endedAt ?? undefined;
    raw = await telnyxMessages(callId, env.TELNYX_API_KEY);
  } else {
    const file = args.find((arg, index) => !arg.startsWith("--") && (index === 0 || !args[index - 1]!.startsWith("--")));
    if (!file) throw new Error("Give a messages JSON file or --call <call_control_id>");
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    raw = (Array.isArray(parsed) ? parsed : (parsed as { messages?: unknown }).messages ?? (parsed as { data?: unknown }).data) as Array<Record<string, unknown>>;
  }
  const zero = conversationZero(raw);
  const msFromZero = (value: string | undefined) => (value ? (/^\d+$/.test(value) ? Number(value) : Date.parse(value) - zero) : null);
  const hangupMs = msFromZero(hangupAt);
  const score = scoreCall({
    messages: fromTelnyxMessages(raw),
    config,
    ...(questions ? { questions } : {}),
    ownerAlertMs: msFromZero(alertAt),
    hangup: hangupMs === null ? null : { atMs: hangupMs, by: (flag(args, "--hangup-by") ?? "unknown") as Hangup },
    idleTimeoutSecs: Number(flag(args, "--idle") ?? 30),
  });
  return { pass: score.pass, mode: score.mode, asked: score.asked, forcedTurns: score.forcedTurns, checks: score.checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((result) => { console.log(JSON.stringify(result)); process.exit(0); }, (error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });
}
