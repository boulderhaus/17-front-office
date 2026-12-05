// Fills the Call Otto App Store listing from metadata.json once the app record exists (App Store Connect API).
// Dry run by default: prints what it would change. `node asc-apply.mjs --apply` writes. Never submits, never uploads
// a build. Key handling lives in asc-lib.mjs; nothing secret is printed.
//
// Checks (never writes) that the app is on the United States storefront only; anything else fails the run.
// Writes: name, subtitle, privacy policy URL, categories, age rating answers, copyright, and the version's description,
// keywords, promotional text, support and marketing URLs.
// Leaves alone unless --review is passed: App Review notes, review contact and demo login. Those need Brock's own details,
// which come from the environment (REVIEW_CONTACT_FIRST, _LAST, _PHONE, _EMAIL, DEMO_EMAIL, DEMO_PASSWORD) so no personal
// data lives in the repo.
import { readFileSync } from "node:fs";
import { readTerritories, territoryVerdict } from "./territories.mjs";

const APPLY = process.argv.includes("--apply");
const REVIEW = process.argv.includes("--review");
// App Review needs a working demo login: with either half missing, stop before anything is read or written (never
// send "<demo email>" placeholders to Apple with demoAccountRequired on).
if (REVIEW && (!process.env.DEMO_EMAIL || !process.env.DEMO_PASSWORD)) {
  console.log("FAILED: --review needs both DEMO_EMAIL and DEMO_PASSWORD set in the environment; nothing was written.");
  process.exit(1);
}
const { client, findApp } = await import("./asc-lib.mjs");
const HERE = new URL(".", import.meta.url).pathname;
const meta = JSON.parse(readFileSync(HERE + "metadata.json", "utf8"));
const api = client({ write: APPLY });
const written = [];
const failed = [];
const record = (label, result) => (result.ok ? written : failed).push(label);

// Age rating answers. Call Otto is a business tool: no objectionable content, no ads, no chat between users, no
// user-generated content anyone else sees, and the web view only opens callotto.co (other links go to Safari).
const RATING_NONE = ["alcoholTobaccoOrDrugUseOrReferences", "contests", "gamblingSimulated", "gunsOrOtherWeapons", "horrorOrFearThemes",
  "matureOrSuggestiveThemes", "medicalOrTreatmentInformation", "profanityOrCrudeHumor", "sexualContentGraphicAndNudity", "sexualContentOrNudity",
  "violenceCartoonOrFantasy", "violenceRealistic", "violenceRealisticProlongedGraphicOrSadistic"];
const RATING_NO = ["advertising", "ageAssurance", "datingAndRelationships", "gambling", "healthOrWellnessTopics", "lootBox", "messagingAndChat",
  "parentalControls", "sharedLocation", "socialMedia", "socialMediaAgeRestricted", "unrestrictedWebAccess", "userGeneratedContent"];

const { app, version } = await findApp(api);
if (!app) { console.log("No app record for co.callotto.app yet. Create it in App Store Connect first (My Apps > + > New App)."); process.exit(1); }
console.log("app", app.id, app.attributes.name);
// Checked, never written: availability is set by hand (US only). Any other storefront fails the run.
const territories = territoryVerdict(await readTerritories(api, app.id));
console.log("availability:", territories.reason);
// Stop before any write: a listing on the wrong storefronts isn't one to fill in.
if (!territories.ok) { console.log("FAILED: availability:", territories.reason); process.exit(1); }
const info = (await api("GET", `/v1/apps/${app.id}/appInfos`)).json.data?.find((item) => item.attributes.appStoreState !== "READY_FOR_SALE") ?? null;
if (info) {
  const loc = (await api("GET", `/v1/appInfos/${info.id}/appInfoLocalizations`)).json.data?.find((item) => item.attributes.locale === meta.locale);
  if (loc) record("name, subtitle, privacy policy URL", await api("PATCH", `/v1/appInfoLocalizations/${loc.id}`, { data: { type: "appInfoLocalizations", id: loc.id, attributes: { name: meta.name, subtitle: meta.subtitle, privacyPolicyUrl: meta.privacyPolicyUrl } } }));
  record("categories", await api("PATCH", `/v1/appInfos/${info.id}`, { data: { type: "appInfos", id: info.id, relationships: {
    primaryCategory: { data: { type: "appCategories", id: meta.primaryCategory } }, secondaryCategory: { data: { type: "appCategories", id: meta.secondaryCategory } } } } }));
  const rating = (await api("GET", `/v1/appInfos/${info.id}/ageRatingDeclaration`)).json.data;
  if (rating) {
    // Only answer questions this account's declaration actually has (Apple adds new ones over time).
    const has = (name) => Object.hasOwn(rating.attributes, name);
    const attributes = { ...Object.fromEntries(RATING_NONE.filter(has).map((name) => [name, "NONE"])), ...Object.fromEntries(RATING_NO.filter(has).map((name) => [name, false])) };
    const unanswered = Object.keys(rating.attributes).filter((name) => !(name in attributes) && rating.attributes[name] === null && !/Rating|Override|kidsAgeBand|Url$|Number$/.test(name));
    if (unanswered.length) console.log("age rating questions this script doesn't know (left for App Store Connect):", unanswered.join(", "));
    record("age rating", await api("PATCH", `/v1/ageRatingDeclarations/${rating.id}`, { data: { type: "ageRatingDeclarations", id: rating.id, attributes } }));
  }
}
if (!version) { console.log("No iOS version in Prepare for Submission."); process.exit(1); }
record("copyright", await api("PATCH", `/v1/appStoreVersions/${version.id}`, { data: { type: "appStoreVersions", id: version.id, attributes: { copyright: meta.copyright } } }));
const vloc = (await api("GET", `/v1/appStoreVersions/${version.id}/appStoreVersionLocalizations`)).json.data?.find((item) => item.attributes.locale === meta.locale);
if (vloc) record("description, keywords, promotional text, support URL, marketing URL", await api("PATCH", `/v1/appStoreVersionLocalizations/${vloc.id}`, { data: { type: "appStoreVersionLocalizations", id: vloc.id, attributes: {
  description: meta.description, keywords: meta.keywords, promotionalText: meta.promotionalText, supportUrl: meta.supportUrl, marketingUrl: meta.marketingUrl } } }));

if (REVIEW) {
  const notes = meta.reviewNotes.replace("<demo email>", process.env.DEMO_EMAIL ?? "<demo email>").replace("<demo password>", process.env.DEMO_PASSWORD ? "(in the Sign-in fields above)" : "<demo password>");
  const review = {
    notes,
    demoAccountRequired: true,
    ...(process.env.DEMO_EMAIL ? { demoAccountName: process.env.DEMO_EMAIL } : {}),
    ...(process.env.DEMO_PASSWORD ? { demoAccountPassword: process.env.DEMO_PASSWORD } : {}),
    ...(process.env.REVIEW_CONTACT_FIRST ? { contactFirstName: process.env.REVIEW_CONTACT_FIRST, contactLastName: process.env.REVIEW_CONTACT_LAST, contactPhone: process.env.REVIEW_CONTACT_PHONE, contactEmail: process.env.REVIEW_CONTACT_EMAIL } : {}),
  };
  const existing = (await api("GET", `/v1/appStoreVersions/${version.id}/appStoreReviewDetail`)).json.data;
  record("App Review notes and contact", existing
    ? await api("PATCH", `/v1/appStoreReviewDetails/${existing.id}`, { data: { type: "appStoreReviewDetails", id: existing.id, attributes: review } })
    : await api("POST", "/v1/appStoreReviewDetails", { data: { type: "appStoreReviewDetails", attributes: review, relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: version.id } } } } }));
}
console.log(APPLY ? "written:" : "would write:", written.join("; ") || "nothing");
if (failed.length) console.log("FAILED:", failed.join("; "));
if (!REVIEW) console.log("left blank: App Review notes, review contact, demo login (pass --review with the env vars once Brock has them)");
console.log(APPLY ? "done" : "dry run: nothing written (pass --apply)");
process.exit(failed.length ? 1 : 0);
