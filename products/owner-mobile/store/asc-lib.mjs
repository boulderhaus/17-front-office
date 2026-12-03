// App Store Connect API access for the store scripts. Key: ASC_KEY_ID (default HKY333Q8VA) in ~/.secrets/apple, issuer
// from apple.env. Nothing secret is printed. Writes only happen when the calling script passes write: true.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createPrivateKey, sign } from "node:crypto";

export const APP_BUNDLE_ID = "co.callotto.app";
const SECRETS = `${homedir()}/.secrets/apple`;
const env = Object.fromEntries(readFileSync(`${SECRETS}/apple.env`, "utf8").split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]));
export const keyId = process.env.ASC_KEY_ID ?? "HKY333Q8VA";
export const issuerId = env.ASC_ISSUER_ID;
export const keyPath = `${SECRETS}/AuthKey_${keyId}.p8`;
const key = createPrivateKey(readFileSync(keyPath));
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = () => {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: "ES256", kid: keyId, typ: "JWT" })}.${b64({ iss: issuerId, iat: now, exp: now + 900, aud: "appstoreconnect-v1" })}`;
  return `${unsigned}.${sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
};

/** One API call. Writes are skipped (and described) unless `write` is true. Failures are printed, never thrown. */
export function client({ write }) {
  return async function api(method, path, body) {
    if (method !== "GET" && !write) {
      console.log("would", method, path, JSON.stringify(body?.data?.attributes ?? body?.data?.relationships ?? body?.data ?? {}).slice(0, 200));
      return { status: 0, ok: true, json: {} };
    }
    const r = await fetch(`https://api.appstoreconnect.apple.com${path}`, { method, headers: { authorization: `Bearer ${jwt()}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const json = await r.json().catch(() => ({}));
    if (r.status >= 400) console.log(method, path, r.status, (json.errors ?? []).map((e) => `${e.code}: ${e.detail ?? e.title}`).join(" | ").slice(0, 600));
    else if (method !== "GET") console.log(method, path, r.status);
    return { status: r.status, ok: r.status < 400, json };
  };
}

/** The app record and its iOS version that is still being prepared (1.0 until it ships). */
export async function findApp(api) {
  const app = (await api("GET", `/v1/apps?filter[bundleId]=${APP_BUNDLE_ID}`)).json.data?.find((item) => item.attributes.bundleId === APP_BUNDLE_ID);
  if (!app) return { app: null, version: null };
  const version = (await api("GET", `/v1/apps/${app.id}/appStoreVersions?filter[platform]=IOS&filter[appStoreState]=PREPARE_FOR_SUBMISSION`)).json.data?.[0] ?? null;
  return { app, version };
}
