// Fills the Call Otto App Store listing from metadata.json once the app record exists (App Store Connect API).
// Dry run by default: prints what it would change. `node asc-apply.mjs --apply` writes. Never submits, never uploads
// a build. Key: ASC_KEY_ID (default HKY333Q8VA) in ~/.secrets/apple, issuer from apple.env; nothing secret is printed.
// Review contact and demo login come from the environment (REVIEW_CONTACT_FIRST, _LAST, _PHONE, _EMAIL,
// DEMO_EMAIL, DEMO_PASSWORD) so no personal data lives in the repo.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createPrivateKey, sign } from "node:crypto";
const APPLY = process.argv.includes("--apply");
const HERE = new URL(".", import.meta.url).pathname;
const meta = JSON.parse(readFileSync(HERE + "metadata.json", "utf8"));
const SECRETS = `${homedir()}/.secrets/apple`;
const env = Object.fromEntries(readFileSync(`${SECRETS}/apple.env`, "utf8").split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]));
const keyId = process.env.ASC_KEY_ID ?? "HKY333Q8VA";
const key = createPrivateKey(readFileSync(`${SECRETS}/AuthKey_${keyId}.p8`));
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = () => {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: "ES256", kid: keyId, typ: "JWT" })}.${b64({ iss: env.ASC_ISSUER_ID, iat: now, exp: now + 900, aud: "appstoreconnect-v1" })}`;
  return `${unsigned}.${sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
};
async function api(method, path, body) {
  if (method !== "GET" && !APPLY) { console.log("would", method, path, JSON.stringify(body?.data?.attributes ?? body?.data?.relationships ?? {}).slice(0, 160)); return { status: 0, json: {} }; }
  const r = await fetch(`https://api.appstoreconnect.apple.com${path}`, { method, headers: { authorization: `Bearer ${jwt()}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const json = await r.json().catch(() => ({}));
  if (r.status >= 400) console.log(method, path, r.status, (json.errors ?? []).map((e) => `${e.code}: ${e.detail ?? e.title}`).join(" | ").slice(0, 400));
  else if (method !== "GET") console.log(method, path, r.status);
  return { status: r.status, json };
}
const app = (await api("GET", "/v1/apps?filter[bundleId]=co.callotto.app")).json.data?.[0];
if (!app) { console.log("No app record for co.callotto.app yet. Create it in App Store Connect first (My Apps > + > New App)."); process.exit(1); }
console.log("app", app.id, app.attributes.name);
const info = (await api("GET", `/v1/apps/${app.id}/appInfos`)).json.data?.find((item) => item.attributes.appStoreState !== "READY_FOR_SALE") ?? null;
if (info) {
  const loc = (await api("GET", `/v1/appInfos/${info.id}/appInfoLocalizations`)).json.data?.find((item) => item.attributes.locale === meta.locale);
  if (loc) await api("PATCH", `/v1/appInfoLocalizations/${loc.id}`, { data: { type: "appInfoLocalizations", id: loc.id, attributes: { name: meta.name, subtitle: meta.subtitle, privacyPolicyUrl: meta.privacyPolicyUrl } } });
  await api("PATCH", `/v1/appInfos/${info.id}`, { data: { type: "appInfos", id: info.id, relationships: {
    primaryCategory: { data: { type: "appCategories", id: meta.primaryCategory } }, secondaryCategory: { data: { type: "appCategories", id: meta.secondaryCategory } } } } });
  const rating = (await api("GET", `/v1/appInfos/${info.id}/ageRatingDeclaration`)).json.data;
  if (rating) {
    const none = Object.fromEntries(Object.entries(rating.attributes).filter(([, value]) => typeof value === "string" && /^(NONE|INFREQUENT_OR_MILD|FREQUENT_OR_INTENSE)$/.test(value)).map(([name]) => [name, "NONE"]));
    const no = Object.fromEntries(Object.entries(rating.attributes).filter(([, value]) => typeof value === "boolean").map(([name]) => [name, false]));
    await api("PATCH", `/v1/ageRatingDeclarations/${rating.id}`, { data: { type: "ageRatingDeclarations", id: rating.id, attributes: { ...none, ...no } } });
  }
}
const version = (await api("GET", `/v1/apps/${app.id}/appStoreVersions?filter[platform]=IOS&filter[appStoreState]=PREPARE_FOR_SUBMISSION`)).json.data?.[0];
if (!version) { console.log("No 1.0 version in Prepare for Submission."); process.exit(1); }
await api("PATCH", `/v1/appStoreVersions/${version.id}`, { data: { type: "appStoreVersions", id: version.id, attributes: { copyright: meta.copyright } } });
const vloc = (await api("GET", `/v1/appStoreVersions/${version.id}/appStoreVersionLocalizations`)).json.data?.find((item) => item.attributes.locale === meta.locale);
if (vloc) await api("PATCH", `/v1/appStoreVersionLocalizations/${vloc.id}`, { data: { type: "appStoreVersionLocalizations", id: vloc.id, attributes: {
  description: meta.description, keywords: meta.keywords, promotionalText: meta.promotionalText, supportUrl: meta.supportUrl, marketingUrl: meta.marketingUrl } } });
const notes = meta.reviewNotes.replace("<demo email>", process.env.DEMO_EMAIL ?? "<demo email>").replace("<demo password>", process.env.DEMO_PASSWORD ? "(in the Sign-in fields above)" : "<demo password>");
const review = {
  notes,
  demoAccountRequired: true,
  ...(process.env.DEMO_EMAIL ? { demoAccountName: process.env.DEMO_EMAIL } : {}),
  ...(process.env.DEMO_PASSWORD ? { demoAccountPassword: process.env.DEMO_PASSWORD } : {}),
  ...(process.env.REVIEW_CONTACT_FIRST ? { contactFirstName: process.env.REVIEW_CONTACT_FIRST, contactLastName: process.env.REVIEW_CONTACT_LAST, contactPhone: process.env.REVIEW_CONTACT_PHONE, contactEmail: process.env.REVIEW_CONTACT_EMAIL } : {}),
};
const existing = (await api("GET", `/v1/appStoreVersions/${version.id}/appStoreReviewDetail`)).json.data;
if (existing) await api("PATCH", `/v1/appStoreReviewDetails/${existing.id}`, { data: { type: "appStoreReviewDetails", id: existing.id, attributes: review } });
else await api("POST", "/v1/appStoreReviewDetails", { data: { type: "appStoreReviewDetails", attributes: review, relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: version.id } } } } });
console.log(APPLY ? "done" : "dry run: nothing written (pass --apply)");
