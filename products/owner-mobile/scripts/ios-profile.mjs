// Installs the "Call Otto App Store 2" provisioning profile for co.callotto.app, signed by the team's distribution
// certificate that already lives in this Mac's build keychain (~/.secrets/apple/distribution.cer; the same one the
// No-mind and Nitelite uploads use). Reuses an active profile for that certificate, otherwise creates one beside any
// older one. Never creates or revokes a certificate and never deletes a profile. Nothing secret is printed.
//   node scripts/ios-profile.mjs
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { APP_BUNDLE_ID, client } from "../store/asc-lib.mjs";

export const PROFILE_NAME = "Call Otto App Store 2";
const api = client({ write: true });
const must = (result, what) => { if (!result.ok) { console.log(`stopped: ${what}`); process.exit(1); } return result.json; };

const bundle = must(await api("GET", `/v1/bundleIds?filter[identifier]=${APP_BUNDLE_ID}`), "bundle id lookup").data?.find((item) => item.attributes.identifier === APP_BUNDLE_ID);
if (!bundle) { console.log(`stopped: no bundle id ${APP_BUNDLE_ID} in the developer account`); process.exit(1); }
const serial = execFileSync("openssl", ["x509", "-inform", "DER", "-in", `${homedir()}/.secrets/apple/distribution.cer`, "-noout", "-serial"], { encoding: "utf8" }).replace("serial=", "").trim().toUpperCase();
const certs = must(await api("GET", "/v1/certificates?filter[certificateType]=IOS_DISTRIBUTION,DISTRIBUTION&fields[certificates]=serialNumber,displayName,expirationDate"), "certificate lookup").data ?? [];
const cert = certs.find((item) => String(item.attributes.serialNumber).toUpperCase() === serial);
if (!cert) { console.log("stopped: the build keychain's distribution certificate is not listed on the account"); process.exit(1); }
const profiles = must(await api("GET", `/v1/profiles?filter[name]=${encodeURIComponent(PROFILE_NAME)}&fields[profiles]=name,profileState,uuid,profileContent,certificates,expirationDate&include=certificates`), "profile lookup").data ?? [];
let profile = profiles.find((item) => item.attributes.profileState === "ACTIVE" && (item.relationships?.certificates?.data ?? []).some((c) => c.id === cert.id));
if (!profile) {
  profile = must(await api("POST", "/v1/profiles", { data: { type: "profiles", attributes: { name: PROFILE_NAME, profileType: "IOS_APP_STORE" },
    relationships: { bundleId: { data: { type: "bundleIds", id: bundle.id } }, certificates: { data: [{ type: "certificates", id: cert.id }] } } } }), "profile creation").data;
  console.log(`created profile ${profile.attributes.uuid}`);
} else console.log(`reusing profile ${profile.attributes.uuid}`);
const dir = `${homedir()}/Library/MobileDevice/Provisioning Profiles`;
mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}/${profile.attributes.uuid}.mobileprovision`, Buffer.from(profile.attributes.profileContent, "base64"));
console.log(`installed ${PROFILE_NAME} (${profile.attributes.uuid}), expires ${profile.attributes.expirationDate}`);
