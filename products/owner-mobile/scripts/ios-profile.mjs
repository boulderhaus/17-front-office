// Installs a "Call Otto App Store …" provisioning profile for co.callotto.app, signed by the team's distribution
// certificate that already lives in this Mac's build keychain (~/.secrets/apple/distribution.cer; the same one the
// No-mind and Nitelite uploads use). Reuses an active one for that certificate, otherwise creates one with a dated name
// (scripts/profile-name.mjs), and writes the name to ~/.cache/callotto-ios/profile-name for testflight.sh. Never
// creates or revokes a certificate and never deletes a profile. Nothing secret is printed.
//   node scripts/ios-profile.mjs
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { APP_BUNDLE_ID, client } from "../store/asc-lib.mjs";
import { pickProfile } from "./profile-name.mjs";

const api = client({ write: true });
const must = (result, what) => { if (!result.ok) { console.log(`stopped: ${what}`); process.exit(1); } return result.json; };

const bundle = must(await api("GET", `/v1/bundleIds?filter[identifier]=${APP_BUNDLE_ID}`), "bundle id lookup").data?.find((item) => item.attributes.identifier === APP_BUNDLE_ID);
if (!bundle) { console.log(`stopped: no bundle id ${APP_BUNDLE_ID} in the developer account`); process.exit(1); }
const serial = execFileSync("openssl", ["x509", "-inform", "DER", "-in", `${homedir()}/.secrets/apple/distribution.cer`, "-noout", "-serial"], { encoding: "utf8" }).replace("serial=", "").trim().toUpperCase();
const certs = must(await api("GET", "/v1/certificates?filter[certificateType]=IOS_DISTRIBUTION,DISTRIBUTION&fields[certificates]=serialNumber,displayName,expirationDate"), "certificate lookup").data ?? [];
const cert = certs.find((item) => String(item.attributes.serialNumber).toUpperCase() === serial);
if (!cert) { console.log("stopped: the build keychain's distribution certificate is not listed on the account"); process.exit(1); }
const profiles = must(await api("GET", `/v1/bundleIds/${bundle.id}/profiles?limit=200&fields[profiles]=name,profileState,uuid,profileContent,certificates,expirationDate,profileType`), "profile lookup").data ?? [];
// The bundle's profiles don't carry their certificates: read them for the App Store ones.
for (const item of profiles) item.relationships = { certificates: must(await api("GET", `/v1/profiles/${item.id}/relationships/certificates`), "profile certificates") };
const { reuse, createName } = pickProfile(profiles.filter((item) => item.attributes.profileType === "IOS_APP_STORE"), cert.id);
let profile = reuse;
if (!profile) {
  profile = must(await api("POST", "/v1/profiles", { data: { type: "profiles", attributes: { name: createName, profileType: "IOS_APP_STORE" },
    relationships: { bundleId: { data: { type: "bundleIds", id: bundle.id } }, certificates: { data: [{ type: "certificates", id: cert.id }] } } } }), "profile creation").data;
  console.log(`created profile ${profile.attributes.uuid}`);
} else console.log(`reusing profile ${profile.attributes.uuid}`);
const dir = `${homedir()}/Library/MobileDevice/Provisioning Profiles`;
mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}/${profile.attributes.uuid}.mobileprovision`, Buffer.from(profile.attributes.profileContent, "base64"));
const state = `${homedir()}/.cache/callotto-ios`;
mkdirSync(state, { recursive: true });
writeFileSync(`${state}/profile-name`, `${profile.attributes.name}\n`);
console.log(`installed ${profile.attributes.name} (${profile.attributes.uuid}), expires ${profile.attributes.expirationDate}`);
