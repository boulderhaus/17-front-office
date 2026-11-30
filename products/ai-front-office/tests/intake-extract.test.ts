import { describe, expect, it } from "vitest";
import { answerForStep, extractAddress, extractName, isNonAnswer, problemFromOpening, spokenPhoneNumber } from "../src/domain/intake-extract.js";

// Fix 5: the server reads each step's answer itself, so the voice never stops to run a save.

describe("intake extraction", () => {
  it("names, as callers say them", () => {
    expect(extractName("Sam Carter.")).toBe("Sam Carter");
    expect(extractName("Yeah. Brock.")).toBe("Brock");
    expect(extractName("My name is sam carter")).toBe("Sam Carter");
    expect(extractName("It's Dana, thanks")).toBe("Dana");
    expect(extractName("This is Maria Lopez speaking.")).toBe("Maria Lopez");
    expect(extractName("Why do you need that?")).toBeNull();
    expect(extractName("No.")).toBeNull();
    expect(extractName("It's for my mom who lives across town near the park")).toBeNull();
    expect(extractName("123 Main")).toBeNull();
  });

  it("the callback number: yes means the number they call from; digits, said or spoken, are the number; no asks for another", () => {
    const callerId = "+15555550100";
    expect(answerForStep("callback", "Yes. It is.", { callerId })).toEqual({ callbackNumber: callerId });
    expect(answerForStep("callback", "Yes. That's the best number.", { callerId })).toEqual({ callbackNumber: callerId });
    expect(answerForStep("callback", "Yeah, this number's fine.", { callerId })).toEqual({ callbackNumber: callerId });
    expect(answerForStep("callback", "No, use my cell.", { callerId })).toEqual({ callbackDeclined: true });
    expect(answerForStep("callback", "It's 941-555-0110.", { callerId })).toEqual({ callbackNumber: "+19415550110" });
    expect(answerForStep("callback", "nine four one, five five five, oh one one oh", { callerId })).toEqual({ callbackNumber: "+19415550110" });
    // A yes with no caller ID to use: nothing to save, the backend's after-call pass fills it.
    expect(answerForStep("callback", "Yes.", { callerId: "unknown" })).toBeNull();
    expect(spokenPhoneNumber("one two three")).toBeNull();
    // Digits alone are an answer, never a filler (review fix).
    expect(answerForStep("callback", "2125551234", { callerId })).toEqual({ callbackNumber: "+12125551234" });
    expect(isNonAnswer("10001")).toBe(false);
  });

  it("addresses: fillers dropped, spoken house numbers as digits", () => {
    expect(extractAddress("One zero zero Main Street, Lakeview Springs.")).toBe("100 Main Street, Lakeview Springs");
    expect(extractAddress("It's eleven hundred Main Street, Springfield")).toBe("1100 Main Street, Springfield");
    expect(extractAddress("forty two Elm Road")).toBe("42 Elm Road");
    expect(extractAddress("one thousand two hundred Main Street, Springfield")).toBe("1200 Main Street, Springfield");
    expect(extractAddress("two hundred and five Oak Lane")).toBe("205 Oak Lane");
    expect(extractAddress("Sure, 9 Oak Court, Springfield IL 62701.")).toBe("9 Oak Court, Springfield IL 62701");
    expect(extractAddress("Why do you need my address?")).toBeNull();
    expect(extractAddress("Springfield")).toBeNull();
  });

  it("the owner's questions keep the caller's answer as said; a filler or \"Hello?\" is never an answer", () => {
    expect(answerForStep("question_1", "One small dog.")).toEqual({ extraAnswer: { slot: 0, answer: "One small dog." } });
    expect(answerForStep("question_3", "A neighbor told us.")).toEqual({ extraAnswer: { slot: 2, answer: "A neighbor told us." } });
    expect(answerForStep("question_2", "Silent waiting.")).toBeNull();
    for (const said of ["Hello?", "Hello? Are you still there?", "Um.", "Silent,", "Can you hear me?"]) expect(isNonAnswer(said), said).toBe(true);
    for (const said of ["Okay.", "Yes.", "Sam."]) expect(isNonAnswer(said), said).toBe(false);
    expect(answerForStep("times", "Tomorrow morning works.")).toBeNull();
  });
});

describe("intake extraction: realistic answers (review round 4, probes P7 and P11)", () => {
  const callerId = "+15555550100";

  it("never takes a wait, a filler or a phrase for a name", () => {
    expect(extractName("Yeah, hold on.")).toBeNull();
    expect(extractName("Yeah")).toBeNull();
    expect(extractName("Okay.")).toBeNull();
    expect(extractName("It's for my mom's house")).toBeNull();
    expect(extractName("Hang on one sec")).toBeNull();
    expect(extractName("Actually I gotta go, bye.")).toBeNull();
    // Names that are also words still count.
    expect(extractName("Will Grace.")).toBe("Will Grace");
    expect(extractName("Yeah, it's Mark.")).toBe("Mark");
    for (const said of ["Yeah, hold on.", "Um, let me check.", "One sec.", "Hang on, hang on.", "Okay, give me a second."]) expect(isNonAnswer(said), said).toBe(true);
    for (const said of ["Hmm let me think, I'm not sure of the exact number", "Hold on, it's Sam."]) expect(isNonAnswer(said), said).toBe(false);
  });

  it("the callback number: a \"no\" that agrees is a yes; another number said outright is a no", () => {
    expect(answerForStep("callback", "No, that's the best number.", { callerId })).toEqual({ callbackNumber: callerId });
    expect(answerForStep("callback", "No, this one's fine.", { callerId })).toEqual({ callbackNumber: callerId });
    expect(answerForStep("callback", "No, that's not the best number.", { callerId })).toEqual({ callbackDeclined: true });
    expect(answerForStep("callback", "Yes, but call my cell instead.", { callerId })).toEqual({ callbackDeclined: true });
    expect(answerForStep("callback", "No.", { callerId })).toEqual({ callbackDeclined: true });
    expect(answerForStep("callback", "Hmm.", { callerId })).toBeNull();
  });

  it("an address names a street or a ZIP code; anything else is never saved", () => {
    expect(extractAddress("Hmm let me think, I'm not sure of the exact number")).toBeNull();
    expect(extractAddress("It's for my mom's house")).toBeNull();
    expect(extractAddress("Actually I gotta go, bye.")).toBeNull();
    expect(extractAddress("I'm on my way home.")).toBeNull();
    expect(extractAddress("Actually it's 200 Main Street in Lakeview Springs")).toBe("200 Main Street in Lakeview Springs");
    expect(extractAddress("200 Main Street and I'll be home all day.")).toBe("200 Main Street");
    expect(extractAddress("Okay. 200 Main Street. Lakeview Springs.")).toBe("200 Main Street, Lakeview Springs");
    expect(extractAddress("It's 42 Elm in Springfield")).toBe("42 Elm in Springfield");
    expect(extractAddress("one hundred main street")).toBe("100 main street");
    expect(extractAddress("Zip is 62701")).toBe("62701");
  });

  it("the city asked for after an address without one is added to it, and a whole new address replaces it", () => {
    const pendingAddress = "200 Main Street";
    expect(answerForStep("address", "Lakeview Springs.", { pendingAddress })).toEqual({ address: "200 Main Street, Lakeview Springs" });
    expect(answerForStep("address", "It's in Springfield.", { pendingAddress })).toEqual({ address: "200 Main Street, Springfield" });
    expect(answerForStep("address", "62701", { pendingAddress })).toEqual({ address: "200 Main Street, 62701" });
    expect(answerForStep("address", "Actually it's 300 Oak Lane in Lakeview Springs.", { pendingAddress })).toEqual({ address: "300 Oak Lane in Lakeview Springs" });
    expect(answerForStep("address", "Hmm, I'm not sure.", { pendingAddress })).toBeNull();
  });

  it("a message for the owner, and the opening words left after a request for a person", () => {
    expect(answerForStep("problem", "My water heater is leaking.")).toEqual({ problemDescription: "My water heater is leaking." });
    expect(answerForStep("problem", "No, nothing.")).toBeNull();
    expect(problemFromOpening("Hi, can I talk to the owner? My water heater is leaking.")).toBe("My water heater is leaking.");
    expect(problemFromOpening("Can I talk to the owner?")).toBeNull();
  });
});
