import { describe, expect, it } from "vitest";
import { OFFER_TIMES_AREA_HINT, STEP_ROWS, stepState } from "../web/src/lib/call-steps.js";
import { jobColumns } from "../web/src/lib/jobs.js";
import { ownerTextDraft } from "../src/domain/owner-text-draft.js";

describe("walk 12 round 2: what the verification walk found", () => {
  it("never asks a gas caller when's a good time to come by", () => {
    const text = ownerTextDraft({ shop: "Sample Plumbing", timeZone: "America/New_York", now: new Date("2026-11-30T15:00:00.000Z"), phone: "+15555550142",
      call: { outcome: "handoff_queued", durationSeconds: 80, emergency: { emergency: true, severity: "life_safety", category: "gas", confidence: 0.9, evidence: ["gas"], immediateInstruction: "Leave now" } as never,
        fields: { callerName: "Jordan Lee", companyName: null, callbackNumber: "+15555550142", address: null, serviceCategory: null, serviceCategoryConfidence: 0.5, problemDescription: "smells gas near the furnace and the pilot light is out", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9 } } })!.body;
    expect(text).toBe("Hi Jordan, this is Sample Plumbing. Got your urgent call. Are you safe? I'm calling you now.");
    expect(text).not.toMatch(/good time|smells gas/);
  });

  it("Offer appointment times agrees with an empty service area on the same screen", () => {
    const row = STEP_ROWS.find((step) => step.field === "stepOfferTimes")!;
    const on = (field: string) => ["stepOfferTimes", "stepAskAddress", "stepCheckServiceArea"].includes(field);
    expect(stepState(row, on, { area: false, prices: true, answers: true }).hint).toBe(OFFER_TIMES_AREA_HINT);
    expect(stepState(row, on, { area: true, prices: true, answers: true }).hint).toBe(row.on);
    const noAreaCheck = (field: string) => ["stepOfferTimes", "stepAskAddress"].includes(field);
    expect(stepState(row, noAreaCheck, { area: false, prices: true, answers: true }).hint).toBe(row.on);
  });

  it("a life-safety call says Emergency on the Jobs board, like Calls and the call page", () => {
    const call = { id: "c1", startedAt: "2026-11-30T12:00:00.000Z", fields: { requestedStart: null }, emergency: { emergency: true, severity: "life_safety" } };
    const task = { id: "t1", callId: "c1", priority: "high" };
    const columns = jobColumns({ callsById: new Map([["c1", call]]), actionable: [task], snoozed: [], handled: [], nowMs: Date.parse("2026-11-30T13:00:00.000Z"), date: (iso: string) => iso } as never);
    expect(JSON.stringify(columns)).toContain('"label":"Emergency"');
  });
});

describe("walk 12 round 2: minor leftovers", () => {
  it("the signup limit page offers Sign in, not only the home page", async () => {
    const { readFileSync } = await import("node:fs");
    const app = readFileSync(new URL("../src/http/app.ts", import.meta.url), "utf8");
    expect(app).toContain('title: "Too many tries", message: "Wait an hour and try again. Already have an account? Sign in.", back: { href: "/login", label: "Sign in" }');
  });
});
