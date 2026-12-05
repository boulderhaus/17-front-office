import { describe, expect, it } from "vitest";
import { renderPrivacy } from "../src/admin/render.js";
import { createDemoConfig } from "../src/domain/config.js";

// Grok done-done audit P1-3 (12-05): /privacy's date predated Places (#214) and Meta (#218), and "does not sell"
// sat alone above the Meta section.
describe("/privacy after the Dec 4 processor changes", () => {
  const page = renderPrivacy(createDemoConfig());
  it("is dated on or after the last processor change", () => {
    expect(page).toContain("Updated December 5, 2026.");
    expect(page).not.toContain("Updated November 24, 2026.");
  });
  it("says next to 'does not sell' that limited sign-up details go to Meta for ad measurement", () => {
    expect(page).toContain('The service does not sell caller or owner data. It shares limited sign-up details with Meta to measure its own ads (see <a href="#ad-measurement">Ad measurement</a>).');
    expect(page).toContain('<h2 id="ad-measurement">Ad measurement</h2>');
  });
});
