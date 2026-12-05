import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

// Runs public/assets/meta-pixel.js against a stub page (no network) and records what it queues for Meta.
function runPixel() {
  const appended: unknown[] = [];
  const window: Record<string, any> = {};
  const document = {
    cookie: "",
    head: { appendChild: (node: unknown) => appended.push(node) },
    createElement: () => ({}),
    querySelector: (selector: string) => (selector === 'meta[name="meta-pixel-id"]' ? { getAttribute: () => "1313934207279832" } : null),
  };
  const context = { window, document, navigator: {}, location: { search: "", protocol: "https:" } };
  runInNewContext(readFileSync(new URL("../public/assets/meta-pixel.js", import.meta.url), "utf8"), context);
  const fbq = window.fbq;
  return { fbq, calls: (fbq.queue as IArguments[]).map((args) => Array.from(args)) };
}

describe("the Meta Pixel sends only the events we name", () => {
  it("turns off automatic button-click and form/page-metadata collection before init (/signup has the phone field)", () => {
    const { calls } = runPixel();
    const init = calls.findIndex((call) => call[0] === "init");
    const autoConfig = calls.findIndex((call) => call[0] === "set" && call[1] === "autoConfig" && call[2] === false && call[3] === "1313934207279832");
    expect(autoConfig).toBeGreaterThanOrEqual(0);
    expect(autoConfig).toBeLessThan(init);
  });

  it("does not send a PageView on history changes (the success page is the signed-in owner app)", () => {
    const { fbq } = runPixel();
    expect(fbq.disablePushState).toBe(true);
  });
});
