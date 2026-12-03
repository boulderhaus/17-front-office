import { describe, expect, it } from "vitest";
import { mapsAppUrl, mapsChoices, pickedMapsApp } from "../web/src/lib/maps.js";
import { mapsUrl } from "../web/src/lib/format.js";

describe("Map in the phone app: the owner's own maps app", () => {
  const address = "41 Palm Ave, Sarasota, FL";
  it("opens each app with the address, Google Maps on the web when its app isn't there", () => {
    expect(mapsAppUrl("google", address)).toBe("comgooglemaps://?q=41%20Palm%20Ave%2C%20Sarasota%2C%20FL");
    expect(mapsAppUrl("google", address, false)).toBe("https://www.google.com/maps/search/?api=1&query=41%20Palm%20Ave%2C%20Sarasota%2C%20FL");
    expect(mapsAppUrl("waze", address)).toBe("waze://?q=41%20Palm%20Ave%2C%20Sarasota%2C%20FL&navigate=yes");
    expect(mapsAppUrl("apple", address)).toBe("https://maps.apple.com/?q=41%20Palm%20Ave%2C%20Sarasota%2C%20FL");
    // Android: geo: opens the default maps app; a browser: Google Maps.
    expect(mapsUrl(address, "android")).toBe("geo:0,0?q=41%20Palm%20Ave%2C%20Sarasota%2C%20FL");
    expect(mapsUrl(address)).toMatch(/^https:\/\/www\.google\.com\/maps\/search\//);
  });

  it("offers Google Maps first, Waze only when installed, Apple Maps last, and asks again when the pick is gone", () => {
    expect(mapsChoices({ google: false, waze: false }).map((item) => item.app)).toEqual(["google", "apple"]);
    expect(mapsChoices({ google: true, waze: true }).map((item) => item.app)).toEqual(["google", "waze", "apple"]);
    expect(pickedMapsApp(null, { google: true, waze: true })).toBeNull();
    expect(pickedMapsApp("waze", { google: true, waze: false })).toBeNull();
    expect(pickedMapsApp("google", { google: false, waze: false })).toBe("google");
    expect(pickedMapsApp("apple", { google: false, waze: false })).toBe("apple");
  });
});
