import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canRecordHere } from "../web/src/lib/recording.js";

// Grok done-done audit P1-2 (12-05): the iOS app has no NSMicrophoneUsageDescription, so Say it must not ask for the
// mic inside the app; the owner types how the word sounds instead.
describe("Names and words: no recording inside the iOS app", () => {
  it("is off in the native app even when the web view offers getUserMedia and MediaRecorder", () => {
    expect(canRecordHere({ inApp: true, getUserMedia: true, mediaRecorder: true })).toBe(false);
  });
  it("still records in a browser that can", () => {
    expect(canRecordHere({ inApp: false, getUserMedia: true, mediaRecorder: true })).toBe(true);
    expect(canRecordHere({ inApp: false, getUserMedia: false, mediaRecorder: true })).toBe(false);
  });
  it("say-it.tsx decides with canRecordHere and the native check", () => {
    const source = readFileSync(new URL("../web/src/components/app/say-it.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/canRecordHere\(\{\s*inApp: isNativeApp\(\)/);
  });
});
