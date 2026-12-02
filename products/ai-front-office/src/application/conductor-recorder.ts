import type { Store } from "../ports.js";
import type { CallService } from "./call-service.js";
import type { ConductorFacts, ConductorRecorder } from "./call-conductor.js";

/**
 * The conductor's saves and lookups for one call, through the same call-service paths the voice tools use: each
 * answer is saved as heard (the heard address wins over a later tool save), each problem is triaged (an emergency
 * alerts the owner at once) and the address is checked against the area. Shared by the speech-to-speech event stream
 * (server.ts) and the custom voice pipeline (/pipeline/calls/utterance).
 */
export function serviceRecorder(store: Store, service: CallService, call: { tenantId: string; callControlId: string }): ConductorRecorder {
  const { tenantId, callControlId } = call;
  const fromNumber = async () => (await store.getCallByProviderId(callControlId).catch(() => null))?.fromNumber ?? "unknown";
  return {
    saveIntake: async ({ fields, extraAnswerSlots }) => {
      await service.saveIntake({ tenantId, providerCallId: callControlId, fromNumber: await fromNumber(), fields, heard: true, ...(extraAnswerSlots ? { extraAnswerSlots } : {}) });
    },
    triage: async (words) => {
      const result = await service.triageCall({ tenantId, providerCallId: callControlId, fromNumber: await fromNumber(), problemDescription: words });
      return { emergency: result.emergency, severity: result.severity };
    },
    checkServiceArea: async (address) => service.checkServiceArea({ tenantId, providerCallId: callControlId, address }),
    raiseSafetyAlert: async (problem) => {
      await service.raiseSafetyAlert({ tenantId, providerCallId: callControlId, fromNumber: await fromNumber(), problem });
      return true;
    },
    callerId: async () => {
      const number = await fromNumber();
      return /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(number) ? number : null;
    },
  };
}

/** The server's record of the call, as the conductor reads it after a note. */
export function conductorFacts(store: Store, callControlId: string): () => Promise<ConductorFacts> {
  return async () => {
    const call = await store.getCallByProviderId(callControlId);
    if (!call) return { call: null, toolEvents: [], booked: false };
    const [toolEvents, booking] = await Promise.all([store.listToolEvents(call.id).catch(() => []), store.getBookingForCall(call.id).catch(() => null)]);
    return { call, toolEvents, booked: Boolean(booking) };
  };
}
