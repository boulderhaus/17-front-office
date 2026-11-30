import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { BusinessConfig } from "../domain/models.js";
import { CallConductor, type ConductorFacts, type ConductorMessenger, type ConductorRecorder, type ConversationItem, type Scheduler } from "../application/call-conductor.js";
import { redactError } from "../application/retry.js";
import { CONVERSATION_EVENTS_PATH, conversationEventsToken } from "../voice/conversation-events-url.js";

export { CONVERSATION_EVENTS_PATH, conversationEventsToken, conversationEventsUrl } from "../voice/conversation-events-url.js";

/**
 * Telnyx's conversation event stream (assistant websocket_settings): Telnyx opens a WebSocket here once per
 * conversation of a speech-to-speech assistant and streams its items (caller words, the voice's words, tool calls
 * and results). Each one feeds that call's CallConductor (application/call-conductor.ts), which keeps the voice on
 * the shop's plan. The stream only observes: a dropped or refused socket never touches the call itself.
 * https://developers.telnyx.com/docs/inference/ai-assistants/conversation-event-stream
 */
export interface ResolvedConversation {
  tenantId: string;
  config: Pick<BusinessConfig, "callSteps" | "customQuestions" | "emergencyKeywords" | "emergencyThreshold">;
  questions: string[];
}

export interface ConversationEventsDependencies {
  secret: string;
  /** The shop a conversation belongs to, from its assistant; null for an assistant that is not a shop's. */
  resolve(input: { assistantId: string; callControlId: string }): Promise<ResolvedConversation | null>;
  loadFacts(callControlId: string): Promise<ConductorFacts>;
  /** The server's own saves, triage and area check for one call (application/call-conductor.ts). */
  recorder?(input: { tenantId: string; callControlId: string }): ConductorRecorder;
  messenger: ConductorMessenger;
  log: (entry: Record<string, unknown>) => void;
  scheduler?: Scheduler;
}

const MAX_FRAME_BYTES = 256 * 1024;
/** Items that arrive while the shop is being looked up; a conversation never needs more before it starts. */
const MAX_QUEUED_ITEMS = 50;

/** Handles the stream's upgrade requests on the app's own HTTP server; other upgrades are refused. */
export function attachConversationEvents(server: Server, dependencies: ConversationEventsDependencies): { close(): void; open(): number } {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const expected = Buffer.from(conversationEventsToken(dependencies.secret));
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL | null = null;
    try {
      url = new URL(request.url ?? "/", "http://localhost");
    } catch {
      url = null;
    }
    const token = Buffer.from(url?.searchParams.get("token") ?? "");
    if (!url || url.pathname !== CONVERSATION_EVENTS_PATH || token.length !== expected.length || !timingSafeEqual(token, expected)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => handleConversation(ws, dependencies));
  });
  return {
    // Live calls' sockets are cut on shutdown: Telnyx reconnects to another replica and the call never notices.
    close: () => { for (const client of wss.clients) client.terminate(); wss.close(); },
    open: () => wss.clients.size,
  };
}

export function handleConversation(ws: Pick<WebSocket, "on" | "close">, dependencies: ConversationEventsDependencies): void {
  let conductor: CallConductor | null = null;
  let starting = false;
  let ended = false;
  const queued: ConversationItem[] = [];
  const end = (): void => {
    ended = true;
    conductor?.end();
  };
  ws.on("message", (data: RawData) => {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(String(data)) as Record<string, unknown>;
    } catch {
      return;
    }
    try {
      if (event.type === "session.created" && !starting) {
        starting = true;
        const session = objectOf(event.session);
        const assistantId = stringOf(session.assistant_id);
        const callControlId = stringOf(session.call_control_id) ?? stringOf(event.call_control_id);
        if (!assistantId || !callControlId) return;
        void dependencies.resolve({ assistantId, callControlId }).then((resolved) => {
          if (!resolved || ended) return;
          conductor = new CallConductor({
            callControlId, tenantId: resolved.tenantId, config: resolved.config, questions: resolved.questions,
            messenger: dependencies.messenger, loadFacts: () => dependencies.loadFacts(callControlId), log: dependencies.log,
            ...(dependencies.recorder ? { recorder: dependencies.recorder({ tenantId: resolved.tenantId, callControlId }) } : {}),
            ...(dependencies.scheduler ? { scheduler: dependencies.scheduler } : {}),
          });
          dependencies.log({ level: "info", event: "conductor_started", tenantId: resolved.tenantId, steps: conductor.tracker.plan.map((step) => step.id).join(",") });
          for (const item of queued.splice(0)) conductor.onItem(item);
        }).catch((error: unknown) => dependencies.log({ level: "warn", event: "conductor_start_failed", error: redactError(error) }));
        return;
      }
      if (event.type === "session.ended" || event.type === "telnyx.call.hangup") {
        end();
        return;
      }
      if (event.type === "telnyx.call.transfer.completed" || event.type === "telnyx.assistant.handoff") {
        conductor?.end();
        return;
      }
      // The voice's turn as it happens, when Telnyx streams it: nothing is sent over it, and its end times the silence.
      if (event.type === "response.created") { conductor?.onVoiceTurn("start"); return; }
      if (event.type === "response.text.delta" && typeof event.delta === "string") { conductor?.onVoiceTurn("text", event.delta); return; }
      if (event.type === "response.done" || event.type === "response.output_item.done") { conductor?.onVoiceTurn("end"); return; }
      if (event.type !== "conversation.item.created") return;
      const item = conversationItem(objectOf(event.item));
      if (!item) return;
      if (conductor) conductor.onItem(item);
      else if (queued.length < MAX_QUEUED_ITEMS) queued.push(item);
    } catch (error) {
      dependencies.log({ level: "warn", event: "conductor_event_failed", error: redactError(error) });
    }
  });
  ws.on("close", end);
  ws.on("error", end);
}

/** One stream item as the conductor reads it. A voice turn with no words is its backend calling tools. */
export function conversationItem(item: Record<string, unknown>): ConversationItem | null {
  const role = stringOf(item.role);
  if (!role) return null;
  const content = item.content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => { const value = objectOf(part); return stringOf(value.text) ?? stringOf(value.transcript) ?? ""; }).join(" ")
      : "";
  const calls = Array.isArray(item.tool_calls) ? item.tool_calls.map((call) => stringOf(objectOf(objectOf(call).function).name) ?? stringOf(objectOf(call).name) ?? "unknown") : [];
  const toolCalls = role === "assistant" && (calls.length > 0 || !text.trim()) ? (calls.length > 0 ? calls : ["unknown"]) : undefined;
  return { ...(stringOf(item.id) ? { id: stringOf(item.id) } : {}), role, text, ...(toolCalls ? { toolCalls } : {}) };
}

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}
