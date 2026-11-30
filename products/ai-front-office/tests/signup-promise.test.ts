import { describe, expect, it } from "vitest";
import { renderOwnerSignup } from "../src/admin/render.js";

describe("signup screen 1 says why to keep going", () => {
  it("shows the one-line benefit above the sign-in choices, and only on screen 1", () => {
    const start = renderOwnerSignup();
    expect(start).toContain('<aside class="whyotto">');
    expect(start).toContain("Every missed call is a job someone else gets.");
    expect(start).toContain('<p class="whyhead">');
    expect(start).toContain("One booked job a month can cover Otto.");
    expect((start.match(/class="tick"/g) ?? []).length).toBe(3);
    expect(start.indexOf("whyotto\">")).toBeLessThan(start.indexOf("publicform signupstart"));
    expect(start).not.toMatch(/ — /);
    const shop = renderOwnerSignup("", {}, { verified: { email: "owner@example.test", provider: "password" } } as never);
    expect(shop).not.toContain('<aside class="whyotto">');
  });
});
