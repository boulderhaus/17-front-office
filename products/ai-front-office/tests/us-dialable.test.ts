import { describe, expect, it } from "vitest";
import { isUsDialable } from "../src/domain/area-codes.js";

// Synthetic subscriber digits (555-01xx) only.
describe("isUsDialable: toll-fraud guard for numbers Otto dials", () => {
  it("rejects premium, personal, N11 and non-US NANP area codes", () => {
    for (const number of ["+19005550101", "+19765550101", "+18765550101", "+18095550101", "+12845550101", "+14165550101", "+15005550101", "+17005550101", "+12115550101", "+12129760101", "+16005550101", "+19425550101", "+15245550101", "+14565550101", "+15325550101", "+15385550101", "+15425550101", "+15435550101", "+16225550101", "+16335550101"]) {
      expect(isUsDialable(number), number).toBe(false);
    }
  });

  it("accepts ordinary US numbers, including territories", () => {
    for (const number of ["+19415550101", "+12125550101", "+17875550101", "+16715550101"]) expect(isUsDialable(number), number).toBe(true);
  });

  it("rejects anything that is not a +1 ten-digit number", () => {
    for (const number of ["", "9415550101", "+442079460958", "+1941555010"]) expect(isUsDialable(number), number).toBe(false);
  });
});

describe("an already saved blocked number is never dialed", () => {
  it("the forwarding check and setup call refuse it before any request", async () => {
    const { TelnyxForwardingClient } = await import("../src/adapters/telnyx-forwarding.js");
    const { TelnyxSetupCaller } = await import("../src/adapters/telnyx-setup-call.js");
    let requests = 0;
    const fetcher = (async () => { requests += 1; return new Response("{}"); }) as typeof fetch;
    const check = new TelnyxForwardingClient({ apiKey: "k", fetcher });
    expect(await check.placeCheckCall({ connectionId: "c", from: "+19415550100", to: "+19005550101", webhookUrl: "https://x.test/w", tenantId: "t", startedAt: "now" })).toBeNull();
    const setup = new TelnyxSetupCaller({ apiKey: "k", fetcher } as never);
    expect(await setup.dial({ connectionId: "c", from: "+19415550100", to: "+18765550101", webhookUrl: "https://x.test/w", tenantId: "t" })).toBeNull();
    expect(requests).toBe(0);
  });
});

describe("warm transfer", () => {
  it("never offers a blocked saved number", async () => {
    const { approvedTransferTargets } = await import("../src/application/transfer-policy.js");
    const secrets: Record<string, string> = { "notifications/ref": "+19005550101" };
    const store = { getIntegrationSecret: async (_t: string, p: string, k: string) => secrets[`${p}/${k}`] ?? null } as never;
    const config = { tenantId: "t", warmTransferEnabled: true, ownerTransferNumberRef: "ref", operationMode: "answer" } as never;
    expect(await approvedTransferTargets(store, config, "+19415550101", undefined)).toEqual([]);
    secrets["notifications/ref"] = "+19415550102";
    expect(await approvedTransferTargets(store, config, "+19415550101", undefined)).toHaveLength(1);
  });
});

describe("Chase never calls back a blocked number", () => {
  it("isChaseableNumber refuses it and the caller places no request", async () => {
    const { isChaseableNumber } = await import("../src/domain/chase.js");
    const { TelnyxChaseCaller } = await import("../src/adapters/telnyx-chase-call.js");
    let requests = 0;
    const fetcher = (async () => { requests += 1; return new Response("{}"); }) as typeof fetch;
    const caller = new TelnyxChaseCaller({ apiKey: "k", connectionId: "c", webhookUrl: "https://x.test/w", fetcher });
    for (const to of ["+18765550101", "+19005550101"]) {
      expect(isChaseableNumber(to), to).toBe(false);
      expect(await caller.dial({ to, from: "+19415550100", tenantId: "t", callId: "c1", attempt: 1, generation: 1 } as never)).toMatchObject({ kind: "refused" });
    }
    expect(requests).toBe(0);
    expect(isChaseableNumber("+19415550101")).toBe(true);
  });
});
