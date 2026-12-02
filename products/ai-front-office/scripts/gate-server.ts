/**
 * Pre-deploy gate (voice v8): the real server code, run locally on an in-memory store, for the voice service's gate
 * calls (products/voice-pipeline/tools/gate.sh). One made-up shop on PIPELINE_TENANT_IDS, its calendar scripted per
 * scenario, and a record of every /pipeline and /tools request with its answer, for the gate's checks.
 *
 *   PIPELINE_TOKEN=... GATE_SERVER_PORT=8790 GATE_CALENDAR=two|none|timeout node --import tsx scripts/gate-server.ts
 *
 * Debug routes (gate only, never in the app): GET /debug/fake-otto (the request log, in the voice harness's shape),
 * POST /debug/fake-otto/reset {"availability": "two" | "none" | "timeout"}.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { loadEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";

const SHOP_NUMBER = "+15550100222";
const token = process.env.PIPELINE_TOKEN ?? "";
if (token.length < 32) {
  console.error("gate-server: PIPELINE_TOKEN (32+ characters) is required");
  process.exit(2);
}

type Mode = "two" | "none" | "timeout";
const asMode = (value: unknown): Mode => value === "none" || value === "timeout" ? value : "two";
// One calendar per server: the gate runs one server per calendar mode, so calls can run side by side.
let mode: Mode = asMode(process.env.GATE_CALENDAR);

/** The shop's calendar, as the scenario wants it: two open times, nothing open, or a lookup that never answers in time. */
class ScriptedCalendar extends InMemoryCalendar {
  override async listAvailableSlots(...args: Parameters<InMemoryCalendar["listAvailableSlots"]>) {
    if (mode === "none") return [];
    if (mode === "timeout") await new Promise((resolve) => setTimeout(resolve, 6_000));
    // Two open hours inside the window and the shop's hours, at least three hours apart.
    const [input, options] = args;
    const found: Awaited<ReturnType<InMemoryCalendar["listAvailableSlots"]>> = [];
    let cursor = Date.parse(input.windowStart);
    const end = Date.parse(input.windowEnd);
    while (cursor < end && found.length < 2) {
      const slot = (await super.listAvailableSlots({ ...input, windowStart: new Date(cursor).toISOString() }, options))[0];
      if (slot && (!found.length || Date.parse(slot.start) - Date.parse(found[found.length - 1]!.start) >= 3 * 3_600_000)) found.push(slot);
      cursor += 3_600_000;
    }
    return found;
  }
}

const now = () => new Date();
const env = loadEnvironment({
  NODE_ENV: "production", DEMO_MODE: "false", PROVIDER_TEST_MODE: "false", LIVE_PROVIDER_PROOF_AT: "2026-11-01T00:00:00Z",
  PUBLIC_DEMO_TENANT_ID: "shop", PUBLIC_BASE_URL: "https://gate.invalid",
  ADMIN_TOKEN: "gate-admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "gate-tool-token-abcdefghijklmnopqrstuvwxyz",
  SESSION_SIGNING_KEY: "gate-session-signing-key-abcdefghijklmnopqrstuvwxyz", DATABASE_URL: "postgresql://synthetic",
  DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"), TELNYX_ASSISTANT_ID: "gate-assistant",
  PIPELINE_TOKEN: token, PIPELINE_TENANT_IDS: "shop",
  // The gate's made-up callers (one per scenario, so no call looks like a returning caller) skip the shop's call limit.
  PIPELINE_TEST_CALLERS: Array.from({ length: 10 }, (_, i) => `+1555010013${i}`).join(","),
});
const store = new InMemoryStore();
await store.saveConfig({ ...createDemoConfig("shop"), paused: false, customQuestions: ["Do you have any pets?"], serviceAreaTerms: ["Springfield IL", "62701", "Lakeview IL"] });
await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", SHOP_NUMBER);
const app = createRequestHandler({ env, store, calendar: new ScriptedCalendar(), clock: { now }, integrations: {}, logger: () => undefined, callSummarizer: null });

const requests: Array<{ path: string; body: unknown; answer: unknown; at: string }> = [];

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
  const url = new URL(request.url ?? "/", "http://gate.local");
  if (url.pathname === "/debug/fake-otto" && request.method === "GET") {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ requests }));
    return;
  }
  if (url.pathname === "/debug/fake-otto/reset" && request.method === "POST") {
    const body = JSON.parse((await readBody(request)) || "{}") as { availability?: Mode };
    mode = asMode(body.availability);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, availability: mode }));
    return;
  }
  // Everything else goes to the real app; /pipeline and /tools requests are recorded with their answers.
  const raw = await readBody(request);
  const record = url.pathname.startsWith("/pipeline/") || url.pathname.startsWith("/tools/");
  const replay = Object.assign(request, {
    [Symbol.asyncIterator]: async function* () { yield Buffer.from(raw); },
  });
  if (record) {
    const chunks: Buffer[] = [];
    const write = response.write.bind(response);
    const end = response.end.bind(response);
    response.write = ((chunk: unknown, ...rest: unknown[]) => { if (chunk) chunks.push(Buffer.from(chunk as string)); return (write as (...a: unknown[]) => boolean)(chunk, ...rest); }) as typeof response.write;
    response.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (chunk && typeof chunk !== "function") chunks.push(Buffer.from(chunk as string));
      let body: unknown = null;
      let answer: unknown = null;
      try { body = JSON.parse(raw); } catch { body = raw; }
      try { answer = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { answer = null; }
      requests.push({ path: url.pathname, body, answer, at: new Date().toISOString() });
      return (end as (...a: unknown[]) => ServerResponse)(chunk, ...rest);
    }) as typeof response.end;
  }
  await app(replay as IncomingMessage, response);
});

const port = Number(process.env.GATE_SERVER_PORT ?? 8790);
server.listen(port, "127.0.0.1", () => console.log(`gate-server listening on 127.0.0.1:${port}`));
