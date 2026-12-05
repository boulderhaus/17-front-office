import { isUsDialable } from "../domain/area-codes.js";
import type { ChaseDialInput, ChaseDialOutcome } from "../application/chase.js";

/**
 * Chase: Otto's call back to a missed caller. Dialed over the Call Control connection from the shop's own Call Otto
 * number (the one they called), with our webhook and this state in client_state. Once the provider's machine
 * detection says a person picked up, the webhook starts the shop's own voice assistant on the call
 * (ai_assistant_start) with the chase prompt, opening and tools; the model and voice stay the assistant's own (the
 * lean setup). Voicemail is hung up on, never left a message.
 */
const STATE_PREFIX = "chase-call:";
/** A chase call never runs past the voice's own hard limit for an incoming call (7 minutes). */
export const CHASE_CALL_TIME_LIMIT_SECS = 420;
/** Every provider request, the answer's body included, is over within this long, or it is abandoned. */
export const CHASE_REQUEST_DEADLINE_MS = 8_000;

/**
 * One provider request bounded end to end (connecting, the headers and the whole body) by one deadline: aborted then,
 * whatever stalls. Throws on the deadline or a network failure; any HTTP status is returned.
 */
export async function boundedRequest(fetcher: typeof fetch, url: string, init: RequestInit, deadlineMs = CHASE_REQUEST_DEADLINE_MS): Promise<{ ok: boolean; status: number; payload: unknown }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`no answer within ${deadlineMs} ms`));
    }, deadlineMs);
  });
  const exchange = (async () => {
    const response = await fetcher(url, { ...init, signal: controller.signal });
    const text = await response.text();
    let payload: unknown = {};
    try { payload = text ? JSON.parse(text) as unknown : {}; } catch { payload = {}; }
    return { ok: response.ok, status: response.status, payload };
  })();
  // A late failure of the abandoned exchange is never an unhandled rejection.
  exchange.catch(() => undefined);
  try {
    return await Promise.race([exchange, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ChaseCallState {
  tenantId: string;
  /** The missed call being chased. */
  callId: string;
  attempt: number;
  /** This dial's generation (the chase's dial count when it was placed): only the current dial's webhooks count. */
  generation: number;
}

export function chaseCallClientState(state: ChaseCallState): string {
  return Buffer.from(`${STATE_PREFIX}${JSON.stringify({ t: state.tenantId, c: state.callId, a: state.attempt, g: state.generation })}`).toString("base64");
}

/** A chase call's state from a (signed) webhook's client_state; null for any other call. */
export function chaseCallState(clientState: unknown): ChaseCallState | null {
  if (typeof clientState !== "string" || !clientState) return null;
  const decoded = Buffer.from(clientState, "base64").toString("utf8");
  if (!decoded.startsWith(STATE_PREFIX)) return null;
  try {
    const value = JSON.parse(decoded.slice(STATE_PREFIX.length)) as Record<string, unknown>;
    if (typeof value.t !== "string" || !/^[\w-]{1,80}$/.test(value.t) || typeof value.c !== "string" || !/^[0-9a-f-]{36}$/i.test(value.c)
      || typeof value.a !== "number" || !Number.isInteger(value.a) || value.a < 1 || value.a > 3
      || typeof value.g !== "number" || !Number.isInteger(value.g) || value.g < 1 || value.g > 100) return null;
    return { tenantId: value.t, callId: value.c, attempt: value.a, generation: value.g };
  } catch {
    return null;
  }
}

export interface ChaseAssistantStart {
  callControlId: string;
  commandId: string;
  clientState: string;
  assistantId: string;
  instructions: string;
  greeting: string;
  tools: Array<Record<string, unknown>>;
  dynamicVariables: Record<string, string>;
}

export class TelnyxChaseCaller {
  constructor(private readonly options: {
    apiKey: string;
    connectionId: string;
    webhookUrl: string;
    /** Provider test mode: only these numbers may be called. */
    allowedDestinations?: ReadonlySet<string> | undefined;
    fetcher?: typeof fetch | undefined;
    /** Each request's whole deadline (default CHASE_REQUEST_DEADLINE_MS); tests shorten it. */
    deadlineMs?: number | undefined;
  }) {}

  /** One provider request, never retried here: a timeout may still have created the call. */
  async dial(input: ChaseDialInput): Promise<ChaseDialOutcome> {
    if (!/^\+1[2-9]\d{9}$/.test(input.to) || !isUsDialable(input.to)) return { kind: "refused", reason: "No number to call back" };
    if (!/^\+1[2-9]\d{9}$/.test(input.from)) return { kind: "refused", reason: "No Call Otto number to call from" };
    if (this.options.allowedDestinations && !this.options.allowedDestinations.has(input.to)) return { kind: "refused", reason: "Provider test mode: number is not allowlisted" };
    let answer: { ok: boolean; status: number; payload: unknown };
    try {
      answer = await boundedRequest(this.options.fetcher ?? fetch, "https://api.telnyx.com/v2/calls", {
        method: "POST",
        headers: { authorization: `Bearer ${this.options.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          connection_id: this.options.connectionId,
          to: input.to,
          from: input.from,
          timeout_secs: 30,
          time_limit_secs: CHASE_CALL_TIME_LIMIT_SECS,
          // Voicemail: our webhook hangs up on a "machine" verdict (never a message left).
          answering_machine_detection: "premium",
          webhook_url: this.options.webhookUrl,
          client_state: chaseCallClientState({ tenantId: input.tenantId, callId: input.callId, attempt: input.attempt, generation: input.generation }),
        }),
      }, this.options.deadlineMs);
    } catch (error) {
      // No answer in time (the body included) or no connection: the call may exist. Unknown, never retried.
      return { kind: "unknown", reason: `Chase call not confirmed, not retried: ${error instanceof Error ? error.message.slice(0, 120) : "request failed"}` };
    }
    const payload = answer.payload as { data?: { call_control_id?: unknown } };
    const callControlId = typeof payload.data?.call_control_id === "string" ? payload.data.call_control_id : null;
    if (answer.ok && callControlId) return { kind: "placed", callControlId };
    // A 5xx may or may not have created the call; a 4xx did not.
    return answer.status >= 500 || answer.ok ? { kind: "unknown", reason: `Chase call unconfirmed (HTTP ${answer.status}), not retried` } : { kind: "refused", reason: `Chase call refused with HTTP ${answer.status}` };
  }

  /**
   * Picked up: the shop's own assistant runs the call. Only the instructions, opening, tools and variables are sent;
   * the model and voice are the assistant's own, so the call sounds exactly like the shop's incoming calls.
   */
  async start(input: ChaseAssistantStart): Promise<void> {
    await this.request(`/calls/${encodeURIComponent(input.callControlId)}/actions/ai_assistant_start`, {
      assistant: { id: input.assistantId, instructions: input.instructions, greeting: input.greeting, tools: input.tools, dynamic_variables: input.dynamicVariables },
      greeting: input.greeting,
      client_state: input.clientState,
      command_id: input.commandId,
    }, [422]);
  }

  /**
   * Otto's opening line, spoken by the call itself (Call Control speak): no speech recognition, no tools, nothing
   * listening. In the shop's own assistant voice (Telnyx.Ultra voices work for in-call speak).
   */
  async speak(input: { callControlId: string; commandId: string; clientState: string; text: string; voice: string }): Promise<void> {
    await this.request(`/calls/${encodeURIComponent(input.callControlId)}/actions/speak`, {
      payload: input.text, payload_type: "text", voice: input.voice, client_state: input.clientState, command_id: input.commandId,
    }, [422]);
  }

  async hangUp(callControlId: string, commandId: string): Promise<void> {
    await this.request(`/calls/${encodeURIComponent(callControlId)}/actions/hangup`, { command_id: commandId }, [404, 422]);
  }

  private async request(path: string, body: Record<string, unknown>, tolerated: number[]): Promise<void> {
    const answer = await boundedRequest(this.options.fetcher ?? fetch, `https://api.telnyx.com/v2${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.options.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }, this.options.deadlineMs);
    if (!answer.ok && !tolerated.includes(answer.status)) throw new Error(`Telnyx chase request failed with HTTP ${answer.status}`);
  }
}
