// node --test store/  (App Store privacy labels in metadata.json must match the app's PrivacyInfo.xcprivacy)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const here = (p) => new URL(p, import.meta.url);
const metadata = JSON.parse(readFileSync(here("./metadata.json"), "utf8"));
const plist = readFileSync(here("../ios/App/App/PrivacyInfo.xcprivacy"), "utf8");

const LABEL_TO_CONSTANT = {
  Name: "Name",
  "Email Address": "EmailAddress",
  "Phone Number": "PhoneNumber",
  "Physical Address": "PhysicalAddress",
  "Audio Data": "AudioData",
  "Other User Content": "OtherUserContent",
  "Customer Support": "CustomerSupport",
  "User ID": "UserID",
  "Device ID": "DeviceID",
  "Product Interaction": "ProductInteraction",
  "Other Usage Data": "OtherUsageData",
  "Crash Data": "CrashData",
};
const PURPOSE_TO_CONSTANT = { "App Functionality": "AppFunctionality", Analytics: "Analytics" };

const labelKey = (type) => type.replace(/\s*\(.*\)\s*$/, "");
const fromMetadata = () =>
  new Map(
    metadata.privacyLabels.collected.map((c) => {
      const key = labelKey(c.type);
      assert.ok(LABEL_TO_CONSTANT[key], `unknown label type: ${c.type}`);
      return [LABEL_TO_CONSTANT[key], { linked: c.linked, purposes: c.purposes.map((p) => PURPOSE_TO_CONSTANT[p]).sort() }];
    }),
  );
const fromPlist = () => {
  const section = plist.split("<key>NSPrivacyCollectedDataTypes</key>")[1].split("<key>NSPrivacyAccessedAPITypes</key>")[0];
  return new Map(
    section.split("<dict>").slice(1).map((d) => {
      const type = d.match(/<string>NSPrivacyCollectedDataType([A-Za-z]+)<\/string>/)[1];
      const linked = /NSPrivacyCollectedDataTypeLinked<\/key>\s*<true\/>/.test(d);
      const purposes = [...d.matchAll(/<string>NSPrivacyCollectedDataTypePurpose([A-Za-z]+)<\/string>/g)].map((m) => m[1]).sort();
      return [type, { linked, purposes }];
    }),
  );
};

test("metadata labels and PrivacyInfo.xcprivacy list the same data types, linking and purposes", () => {
  const a = fromMetadata();
  const b = fromPlist();
  assert.deepEqual([...a.keys()].sort(), [...b.keys()].sort());
  for (const [type, v] of a) assert.deepEqual(b.get(type), v, `mismatch for ${type}`);
});

test("the labels cover what the service collects", () => {
  const types = [...fromPlist().keys()];
  for (const t of ["PhysicalAddress", "OtherUserContent", "OtherUsageData"]) assert.ok(types.includes(t), `missing ${t}`);
  for (const t of ["Contacts", "PreciseLocation", "CoarseLocation"]) assert.ok(!types.includes(t), `must not declare ${t}`);
});

test("no tracking, everything linked", () => {
  assert.equal(metadata.privacyLabels.tracking, false);
  assert.match(plist, /NSPrivacyTracking<\/key>\s*<false\/>/);
  assert.ok(metadata.privacyLabels.collected.every((c) => c.linked === true));
  assert.ok(!/NSPrivacyCollectedDataTypeTracking<\/key>\s*<true\/>/.test(plist));
});
