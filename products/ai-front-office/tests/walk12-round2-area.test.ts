import { describe, expect, it } from "vitest";
import { createDemoConfig, evaluateServiceArea } from "../src/domain/config.js";

describe("walk 12 round 2: a local caller who gives just the city", () => {
  const config = { ...createDemoConfig("t"), serviceAreaTerms: ["Sarasota FL", "34236"] };
  it("counts '41 Palm Ave, Sarasota' as in a 'Sarasota FL' area", () => {
    expect(evaluateServiceArea("41 Palm Ave, Sarasota", config)).toMatchObject({ status: "covered", matchedTerm: "Sarasota FL" });
    expect(evaluateServiceArea("41 Palm Ave, Sarasota, FL", config).status).toBe("covered");
  });
  it("never widens past what the caller said", () => {
    expect(evaluateServiceArea("41 Palm Ave, Sarasota, GA", config).status).toBe("outside");
    expect(evaluateServiceArea("41 Palm Ave, Sarasota 30301", config).status).toBe("outside");
    expect(evaluateServiceArea("41 Palm Ave, Sarasota Springs", config).status).toBe("outside");
    expect(evaluateServiceArea("41 Palm Ave, Tampa", config).status).toBe("outside");
    const springfield = { ...createDemoConfig("t"), serviceAreaTerms: ["Springfield IL"] };
    expect(evaluateServiceArea("100 Main St, Springfield", springfield).status).toBe("covered");
    expect(evaluateServiceArea("1200 Main St, Springfield, MO 65802", springfield).status).toBe("outside");
    expect(evaluateServiceArea("1200 Main St, Springfield, Missouri", springfield).status).toBe("outside");
  });
});

describe("walk 13: a state written out", () => {
  const config = { ...createDemoConfig("t"), serviceAreaTerms: ["Sarasota FL", "Bradenton FL"] };
  it("reads 'Sarasota, Florida' as Sarasota FL", () => {
    expect(evaluateServiceArea("41 Palm Ave, Sarasota, Florida", config)).toMatchObject({ status: "covered", matchedTerm: "Sarasota FL" });
    expect(evaluateServiceArea("41 Palm Ave, Sarasota Florida 34236", config).status).toBe("covered");
    expect(evaluateServiceArea("41 Palm Ave, Sarasota, Georgia", config).status).toBe("outside");
    const ny = { ...createDemoConfig("t"), serviceAreaTerms: ["New York NY"] };
    expect(evaluateServiceArea("1 Main St, New York, New York", ny).status).toBe("covered");
  });
});

describe("spoken addresses with the town after 'in' (gate, Dec 2)", () => {
  it("reads '42 Birch Lane in Lakeview' as street, town", () => {
    const config = { ...createDemoConfig("shop"), serviceAreaTerms: ["Lakeview IL"] };
    expect(evaluateServiceArea("42 Birch Lane in Lakeview", config).status).toBe("covered");
    expect(evaluateServiceArea("42 Birch Lane in Riverton", config).status).toBe("outside");
    expect(evaluateServiceArea("12 Lakeview Drive in Riverton", config).status).toBe("outside");
  });
});
