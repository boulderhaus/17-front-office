import { describe, expect, it } from "vitest";
import { isUsDialable } from "../src/domain/area-codes.js";

// Synthetic subscriber digits (555-01xx) only.
describe("isUsDialable: toll-fraud guard for numbers Otto dials", () => {
  it("rejects premium, personal, N11 and non-US NANP area codes", () => {
    for (const number of ["+19005550101", "+19765550101", "+18765550101", "+18095550101", "+12845550101", "+14165550101", "+15005550101", "+17005550101", "+12115550101", "+12129760101", "+19425550101", "+15245550101"]) {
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
