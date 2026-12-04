// Uploads the nine 6.9-inch iPhone screenshots (out/iphone69-01..09.png, 1320x2868) to the iOS version that is being
// prepared, in order. Dry run by default; `--apply` uploads. `--replace` first removes screenshots already in that slot
// (without it, a slot that already has screenshots is left alone). Never submits.
// The App Store Connect API files 6.9-inch screenshots under the APP_IPHONE_67 display type.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { client, findApp } from "./asc-lib.mjs";
import { screenshotVerdict } from "./screenshot-state.mjs";

const APPLY = process.argv.includes("--apply");
const REPLACE = process.argv.includes("--replace");
const HERE = new URL(".", import.meta.url).pathname;
const meta = JSON.parse(readFileSync(HERE + "metadata.json", "utf8"));
const DISPLAY_TYPE = "APP_IPHONE_67";
const FILES = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `iphone69-0${n}.png`);
const api = client({ write: APPLY });

const pngSize = (buf) => ({ width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) });
const shots = FILES.map((name) => ({ name, buf: readFileSync(`${HERE}out/${name}`) }));
for (const shot of shots) {
  const { width, height } = pngSize(shot.buf);
  if (width !== 1320 || height !== 2868) { console.log(`${shot.name} is ${width}x${height}, not 1320x2868`); process.exit(1); }
}

const { app, version } = await findApp(api);
if (!app || !version) { console.log("No app record or no iOS version in Prepare for Submission."); process.exit(1); }
// Every read must succeed: an error read as "nothing there" would create a duplicate slot or upload over screenshots.
const read = async (path) => { const result = await api("GET", path); if (!result.ok || !Array.isArray(result.json.data)) { console.log(`stopped: could not read ${path}`); process.exit(1); } return result.json.data; };
const vloc = (await read(`/v1/appStoreVersions/${version.id}/appStoreVersionLocalizations`)).find((item) => item.attributes.locale === meta.locale);
if (!vloc) { console.log(`No ${meta.locale} version localization.`); process.exit(1); }
let set = (await read(`/v1/appStoreVersionLocalizations/${vloc.id}/appScreenshotSets`)).find((item) => item.attributes.screenshotDisplayType === DISPLAY_TYPE);
if (!set) {
  const created = await api("POST", "/v1/appScreenshotSets", { data: { type: "appScreenshotSets", attributes: { screenshotDisplayType: DISPLAY_TYPE },
    relationships: { appStoreVersionLocalization: { data: { type: "appStoreVersionLocalizations", id: vloc.id } } } } });
  if (!created.ok) process.exit(1);
  set = created.json.data;
  if (!APPLY) { console.log("dry run: would upload", FILES.join(", ")); process.exit(0); }
}
const existing = await read(`/v1/appScreenshotSets/${set.id}/appScreenshots?limit=50`);
if (existing.length && !REPLACE) { console.log(`The 6.9-inch slot already has ${existing.length} screenshots; pass --replace to swap them.`); process.exit(1); }
for (const old of existing) if (!(await api("DELETE", `/v1/appScreenshots/${old.id}`)).ok) process.exit(1);
if (!APPLY) { console.log("dry run: would upload", FILES.join(", ")); process.exit(0); }

const ids = [];
for (const shot of shots) {
  const reserved = await api("POST", "/v1/appScreenshots", { data: { type: "appScreenshots", attributes: { fileName: `callotto-${shot.name}`, fileSize: shot.buf.length },
    relationships: { appScreenshotSet: { data: { type: "appScreenshotSets", id: set.id } } } } });
  if (!reserved.ok) process.exit(1);
  const id = reserved.json.data.id;
  for (const op of reserved.json.data.attributes.uploadOperations) {
    const headers = Object.fromEntries(op.requestHeaders.map((header) => [header.name, header.value]));
    const part = await fetch(op.url, { method: op.method, headers, body: shot.buf.subarray(op.offset, op.offset + op.length) });
    if (!part.ok) { console.log(`${shot.name}: upload part failed with ${part.status}`); process.exit(1); }
  }
  const done = await api("PATCH", `/v1/appScreenshots/${id}`, { data: { type: "appScreenshots", id, attributes: { uploaded: true, sourceFileChecksum: createHash("md5").update(shot.buf).digest("hex") } } });
  if (!done.ok) process.exit(1);
  ids.push(id);
}
if (!(await api("PATCH", `/v1/appScreenshotSets/${set.id}/relationships/appScreenshots`, { data: ids.map((id) => ({ type: "appScreenshots", id })) })).ok) process.exit(1);
// Apple processes each upload. Success means a good read listing every uploaded id as COMPLETE; a failed read, a
// missing id or running out of attempts exits non-zero.
let verdict = { state: "pending", lines: [] };
for (let attempt = 0; attempt < 40 && verdict.state === "pending"; attempt += 1) {
  if (attempt) await new Promise((resolve) => setTimeout(resolve, 3000));
  verdict = screenshotVerdict(await api("GET", `/v1/appScreenshotSets/${set.id}/appScreenshots?limit=50`), ids);
}
for (const line of verdict.lines) console.log(line);
if (verdict.state !== "complete") { console.log(verdict.state === "pending" ? "not confirmed: Apple has not reported every screenshot COMPLETE" : "a screenshot FAILED"); process.exit(1); }
console.log(`all ${ids.length} screenshots COMPLETE`);
