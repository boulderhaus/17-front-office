import { isPipelineCall } from "../domain/pipeline-call.js";
import type { Clock, Store } from "../ports.js";
import { CALL_TIME_LIMIT_SECONDS } from "../voice/system-prompt.js";
import type { CallService } from "./call-service.js";
import { redactError } from "./retry.js";

/** A pipeline call still open this long after it started is ended by the server: the pipeline's limit plus 30 s. */
export const PIPELINE_BACKSTOP_SECONDS = CALL_TIME_LIMIT_SECONDS + 30;
const CLAIM_KEY = "pipeline:backstop";
const CLAIM_STALE_MS = 60_000;
/** Far past any call: a pipeline call older than this is the blind closure's, not ours. */
const LOOK_BACK_MS = 2 * 60 * 60_000;

/**
 * The server's time backstop for the custom voice pipeline: a pipeline call still open at its time limit plus 30 s
 * (the pipeline crashed, or lost the call) is hung up through Telnyx Call Control by its call_control_id, never an
 * AI-assistant endpoint, and finished from what is on record, the same way an end report would. Claimed per call in
 * the shared ledger, so every replica may run it; a hang-up that fails for a reason a retry can fix is tried again.
 */
export class PipelineTimeBackstop {
  constructor(
    private readonly store: Store,
    private readonly service: CallService,
    private readonly hangUp: (callControlId: string, commandId: string) => Promise<"sent" | "call_ended" | "rejected">,
    private readonly clock: Clock,
    private readonly log: (entry: Record<string, unknown>) => void,
  ) {}

  async runOnce(): Promise<{ closed: number; failed: number }> {
    const now = this.clock.now();
    const totals = { closed: 0, failed: 0 };
    for (const call of await this.store.listInProgressCalls(new Date(now.getTime() - LOOK_BACK_MS).toISOString(), 500)) {
      if (!isPipelineCall(call)) continue;
      const startedAt = Date.parse(call.startedAt);
      if (!Number.isFinite(startedAt) || now.getTime() - startedAt < PIPELINE_BACKSTOP_SECONDS * 1000) continue;
      const claim = await this.store.claimToolResult(call.providerCallId, CLAIM_KEY, now.toISOString(), new Date(now.getTime() - CLAIM_STALE_MS).toISOString());
      if (claim.status !== "claimed") continue;
      try {
        const result = await this.hangUp(call.providerCallId, "otto-pipeline-backstop");
        const ended = this.clock.now();
        await this.service.finalizeReported({
          webhookEventId: `pipeline-backstop:${call.providerCallId}`, tenantId: call.tenantId, providerCallId: call.providerCallId,
          fromNumber: call.fromNumber, startedAt: call.startedAt, endedAt: ended.toISOString(),
          durationSeconds: Math.round((ended.getTime() - startedAt) / 1000), fields: call.fields, transcript: call.transcript,
          recordingUrl: null, consentState: call.consentState,
        });
        await this.store.completeToolResult(call.providerCallId, CLAIM_KEY, { result }, this.clock.now().toISOString());
        this.log({ level: "warn", event: "pipeline_call_backstop", result, tenantId: call.tenantId, callId: call.id });
        totals.closed += 1;
      } catch (error) {
        await this.store.releaseToolResult(call.providerCallId, CLAIM_KEY).catch(() => undefined);
        this.log({ level: "error", event: "pipeline_call_backstop_failed", tenantId: call.tenantId, callId: call.id, error: redactError(error) });
        totals.failed += 1;
      }
    }
    return totals;
  }
}
