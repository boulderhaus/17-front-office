import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { forwardingOffInstruction } from "../src/domain/forwarding.js";
import { deleteForwardingNote } from "../web/src/lib/delete-account.js";

const line = (number: string | null, family: "verizon" | "gsm" | "office" | "unknown" | null, businessNumber: string | null = "+15555550100", name: string | null = null) =>
  ({ number, business: { number: businessNumber, carrier: family ? { family, name } : null } });

describe("delete card: how to turn call forwarding off", () => {
  it("tells a Verizon owner *73", () => {
    expect(deleteForwardingNote(line("+15555550111", "verizon"))).toContain("*73");
  });
  it("tells an AT&T or T-Mobile owner ##002#", () => {
    expect(deleteForwardingNote(line("+15555550111", "gsm"))).toContain("##002#");
  });
  it("gives office and unknown carriers the website wording", () => {
    for (const family of ["office", "unknown", null] as const) {
      const note = deleteForwardingNote(line("+15555550111", family));
      expect(note).toContain("phone company’s website");
    }
  });
  it("Fi line: note says the Google Fi app, no *73/##002#", () => {
    const note = deleteForwardingNote(line("+15555550111", "office", "+15555550100", "Google Fi"))!;
    expect(note).toContain("Google Fi app");
    expect(note).not.toContain("*73");
    expect(note).not.toContain("##002#");
    expect(forwardingOffInstruction("office", "Google Fi")).toBe(note);
    // Any other office line keeps the general wording.
    expect(deleteForwardingNote(line("+15555550111", "office", "+15555550100", "Comcast"))).toContain("phone company’s website");
  });
  it("says nothing for a shop that never set up a line or a business number", () => {
    expect(deleteForwardingNote(line(null, "verizon"))).toBeNull();
    expect(deleteForwardingNote(line("+15555550111", "verizon", null))).toBeNull();
    expect(deleteForwardingNote(undefined)).toBeNull();
  });
  it("shows the note before the delete button", () => {
    const source = readFileSync(new URL("../web/src/pages/settings-sections.tsx", import.meta.url), "utf8");
    const form = source.slice(source.indexOf('action="/app/account/delete"'));
    expect(form.indexOf("forwardingNote")).toBeGreaterThan(-1);
    expect(form.indexOf("forwardingNote")).toBeLessThan(form.indexOf("Delete my account for good"));
  });
});
