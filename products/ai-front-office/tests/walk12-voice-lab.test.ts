import { describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { CallService, sameStreetOtherNumber } from "../src/application/call-service.js";
import { createDemoConfig } from "../src/domain/config.js";
import { extractAddress, extractName } from "../src/domain/intake-extract.js";

/** The Dec 1 lab call after round 2 (a synthetic gas caller): what it showed, pinned. */
describe("walk 12 lab call (Dec 1): the voice fixes", () => {
  it("hears a name given after an acknowledgement", () => {
    expect(extractName("I will. My name is Sam Carter.")).toBe("Sam Carter");
    expect(extractName("Okay I'm outside now. This is Dana Lee.")).toBe("Dana Lee");
    expect(extractName("Sam Carter.")).toBe("Sam Carter");
    expect(extractName("I will leave right now.")).toBeNull();
    expect(extractName("Is this the plumber?")).toBeNull();
  });

  it("reads 'one zero zero' as 100", () => {
    expect(extractAddress("One zero zero Main Street, Lakeview Springs.")).toMatch(/^100 Main Street/);
  });

  it("keeps the house number the caller said when the backend saves another one for the same street", async () => {
    expect(sameStreetOtherNumber("100 Main Street, Lakeview Springs", "1100 Main St, Lakeview Springs")).toBe(true);
    expect(sameStreetOtherNumber("100 Main Street, Lakeview Springs", "100 Main Street, Lakeview Springs")).toBe(false);
    expect(sameStreetOtherNumber("100 Main Street, Lakeview Springs", "42 Oak Ave, Lakeview Springs")).toBe(false);

    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const clock = { now: () => new Date("2026-01-15T15:00:00.000Z") };
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example", { speechToSpeech: () => true });
    const id = "lab-address";
    await service.recordStarted({ eventId: `start:${id}`, tenantId: "demo", providerCallId: id, fromNumber: "+15555550100", startedAt: clock.now().toISOString() });
    await service.saveIntake({ tenantId: "demo", providerCallId: id, fromNumber: "+15555550100", fields: { address: "100 Main Street, Lakeview Springs" }, heard: true });
    await service.saveIntake({ tenantId: "demo", providerCallId: id, fromNumber: "+15555550100", fields: { callerName: "Sam Carter", address: "1100 Main Street, Lakeview Springs" } });
    expect((await store.getCallByProviderId(id))!.fields.address).toBe("100 Main Street, Lakeview Springs");
    // A different street from the backend is a real change and is kept.
    await service.saveIntake({ tenantId: "demo", providerCallId: id, fromNumber: "+15555550100", fields: { address: "42 Oak Ave, Lakeview Springs" } });
    expect((await store.getCallByProviderId(id))!.fields.address).toBe("42 Oak Ave, Lakeview Springs");
  });

  it("an emergency with its name, number and place taken gets the goodbye next, not the shop's other questions", async () => {
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig(), customQuestions: ["Do you have pets?"] } as never);
    const clock = { now: () => new Date("2026-01-15T15:00:00.000Z") };
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example", { speechToSpeech: () => true });
    const id = "lab-gas";
    await service.recordStarted({ eventId: `start:${id}`, tenantId: "demo", providerCallId: id, fromNumber: "+15555550100", startedAt: clock.now().toISOString() });
    await service.saveIntake({ tenantId: "demo", providerCallId: id, fromNumber: "+15555550100", heard: true, fields: { callerName: "Sam Carter", callbackNumber: "+15555550100", address: "100 Main Street, Springfield IL" } });
    const triaged = await service.triageCall({ tenantId: "demo", providerCallId: id, fromNumber: "+15555550100", problemDescription: "I smell gas in my kitchen right now" });
    expect(triaged.emergency).toBe(true);
    expect(triaged.next_question).toMatch(/Say next, word for word: "The owner has been alerted/);
    expect(triaged.next_question).not.toMatch(/pets/);
  });
});
