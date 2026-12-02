import type { CallRecord } from "./models.js";

/**
 * A call answered by the custom voice pipeline (Pipecat on Telnyx media streaming, POST /pipeline/calls/start), not
 * by a Telnyx AI assistant. Kept on the call's quality flags from its first save to its last, so tool answers follow
 * the call plan (as a speech-to-speech shop's do) and the jobs that talk to Telnyx AI-assistant endpoints (call
 * length nudges, provider-history recovery) leave it alone.
 */
export const PIPELINE_CALL_FLAG = "pipeline_call";

export function isPipelineCall(call: Pick<CallRecord, "qualityFlags"> | null | undefined): boolean {
  return call?.qualityFlags.includes(PIPELINE_CALL_FLAG) === true;
}

/**
 * The pipeline's stream dropped and the TeXML fallback took the call over (POST /texml/pipeline-fallback): the
 * fallback's own record holds the owner's one follow-up, so a later end report for this call only repairs its record
 * (no second callback task, no text to the caller, no new owner alert unless it uncovers an emergency).
 */
export const PIPELINE_FALLBACK_FLAG = "pipeline_fallback_took_over";
