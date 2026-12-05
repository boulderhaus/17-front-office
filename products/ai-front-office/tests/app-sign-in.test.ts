import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import { appleAudience, appleIdentity, appSignInReturn, canSignInNatively, canUseGoogleInApp, createAppSignInCode, spendAppSignInCode } from "../src/http/app-sign-in.js";
import { runRetentionCycle } from "../src/application/retention.js";
import { requestIp } from "../src/http/security.js";
import { PLATFORM_TENANT_ID } from "../src/ports.js";
import type { IncomingMessage } from "node:http";
import { hashOwnerPassword, PASSWORDLESS_HASH } from "../src/security/owner-auth.js";

// "Continue with Google" and "Sign in with Apple" in the iPhone app (http/app-sign-in.ts): a one-time code, bound to
// the app's verifier, ends in the app's own session; the web's sign-in is untouched.

const GOOGLE_CLIENT = "synthetic-google-next-client";
const BASE = "http://127.0.0.1:8787";
const APP_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 CallOttoApp/1.0 OttoSignIn/1";
const OLD_APP_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 CallOttoApp/1.0";
const SAFARI_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const realFetch = globalThis.fetch;
const googleKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const appleKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const strangerKey = generateKeyPairSync("rsa", { modulusLength: 2048 });

function jwt(claims: Record<string, unknown>, privateKey: KeyObject, kid: string): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${part({ alg: "RS256", kid, typ: "JWT" })}.${part(claims)}`;
  return `${input}.${sign("sha256", Buffer.from(input), privateKey).toString("base64url")}`;
}

interface Harness { baseUrl: string; store: InMemoryStore; advance(ms: number): void; now(): number; googleClaims: Record<string, unknown> }
let server: Server | null = null;
afterEach(async () => {
  globalThis.fetch = realFetch;
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

async function harness(env: Record<string, string> = {}): Promise<Harness> {
  const store = new InMemoryStore();
  await store.saveConfig(createDemoConfig());
  let nowMs = Date.parse("2026-12-03T15:00:00.000Z");
  const h: Harness = { baseUrl: "", store, advance: (ms) => { nowMs += ms; }, now: () => nowMs, googleClaims: {} };
  const jwk = (key: KeyObject, kid: string) => ({ ...key.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    if (url === "https://www.googleapis.com/oauth2/v3/certs") return json({ keys: [jwk(googleKey.publicKey, "google-kid")] });
    if (url === "https://appleid.apple.com/auth/keys") return json({ keys: [jwk(appleKey.publicKey, "apple-kid")] });
    if (url === "https://oauth2.googleapis.com/token") return json({ access_token: "synthetic-access", id_token: jwt(h.googleClaims, googleKey.privateKey, "google-kid") });
    if (url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
    throw new Error(`Unexpected outbound request to ${url}`);
  }) as typeof fetch;
  server = createServer(createRequestHandler({
    env: demoEnvironment({
      ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: BASE,
      GOOGLE_CLIENT_ID: "synthetic-google-legacy-client", GOOGLE_CLIENT_SECRET: "synthetic-google-legacy-secret",
      GOOGLE_CLIENT_ID_NEXT: GOOGLE_CLIENT, GOOGLE_CLIENT_SECRET_NEXT: "synthetic-google-next-secret", GOOGLE_OAUTH_NEW_CONNECTIONS: "next",
      RESEND_API_KEY: "re_synthetic_key", RESEND_FROM_EMAIL: "hello@callotto.example", OWNER_APP_APPLE_ID: "3D8C673T25.co.callotto.app",
      ...env,
    }),
    store, calendar: new InMemoryCalendar(), clock: { now: () => new Date(nowMs) }, integrations: {}, logger: () => undefined,
  }));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  h.baseUrl = `http://127.0.0.1:${address.port}`;
  return h;
}

const cookieOf = (response: Response, name: string): string | null => {
  const found = response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`));
  return found ? found.split(";")[0]! : null;
};

async function ownerAccount(h: Harness, email: string, emailVerified = true): Promise<{ id: string; tenantId: string }> {
  const tenantId = `shop_${randomUUID()}`;
  const now = new Date(h.now()).toISOString();
  const account = { id: randomUUID(), tenantId, email, displayName: "Synthetic Owner", passwordHash: await hashOwnerPassword("long-password-for-tests"), status: "active" as const, emailVerifiedAt: emailVerified ? now : null, createdAt: now, updatedAt: now };
  expect(await h.store.createOwnerWorkspace({ account, config: { ...createDemoConfig(tenantId), businessName: "Synthetic Air" }, ownerPhone: null })).toBe(true);
  return account;
}

/** What the app makes for one opening: its state, and the verifier behind the challenge it sends. */
function appOpening() {
  const state = randomBytes(16).toString("hex");
  const verifier = randomBytes(32).toString("base64url");
  return { state, verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** The app's Google window: GET /auth/google/app (Safari's user agent), Google, then the shared callback. */
async function googleInApp(h: Harness, claims: (nonce: string) => Record<string, unknown>, opening = appOpening(), query = "") {
  const started = await fetch(`${h.baseUrl}/auth/google/app?state=${opening.state}&challenge=${opening.challenge}${query}`, { redirect: "manual", headers: { "user-agent": SAFARI_UA } });
  expect(started.status).toBe(303);
  const google = new URL(started.headers.get("location")!);
  expect(google.origin + google.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
  // The redirect URI Google already knows: no new one, no console change.
  expect(google.searchParams.get("redirect_uri")).toBe(`${BASE}/app/integrations/google/callback`);
  expect(google.searchParams.get("scope")).toBe("openid email profile");
  h.googleClaims = claims(google.searchParams.get("nonce")!);
  const callback = new URL(`${h.baseUrl}/app/integrations/google/callback`);
  callback.searchParams.set("state", google.searchParams.get("state")!);
  callback.searchParams.set("code", "synthetic-code");
  const done = await fetch(callback, { redirect: "manual", headers: { cookie: started.headers.get("set-cookie")!.split(";")[0]!, "user-agent": SAFARI_UA } });
  return { done, opening, back: done.headers.get("location") ? new URL(done.headers.get("location")!) : null };
}

const googleClaims = (nonce: string, now: number, extra: Record<string, unknown> = {}) => ({
  iss: "https://accounts.google.com", aud: GOOGLE_CLIENT, azp: GOOGLE_CLIENT, sub: "g-1", email: "sam@gmail.com", email_verified: true, name: "Sam Synthetic", nonce,
  iat: Math.floor(now / 1_000), exp: Math.floor(now / 1_000) + 3_600, ...extra,
});

const appleClaims = (nonce: string, now: number, extra: Record<string, unknown> = {}) => ({
  iss: "https://appleid.apple.com", aud: "co.callotto.app", sub: "001234.abcdef.1234", email: "x7k2q9@privaterelay.appleid.com", email_verified: "true", is_private_email: "true",
  nonce: createHash("sha256").update(nonce).digest("hex"), iat: Math.floor(now / 1_000), exp: Math.floor(now / 1_000) + 600, ...extra,
});

const finishInApp = (h: Harness, code: string, verifier: string, userAgent = APP_UA) =>
  fetch(`${h.baseUrl}/auth/app/finish?code=${encodeURIComponent(code)}&verifier=${encodeURIComponent(verifier)}`, { redirect: "manual", headers: { "user-agent": userAgent } });

async function appleNonce(h: Harness): Promise<string> {
  const response = await fetch(`${h.baseUrl}/auth/apple/nonce`);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return (await response.json() as { nonce: string }).nonce;
}

const postApple = (h: Harness, body: Record<string, unknown>) =>
  fetch(`${h.baseUrl}/auth/apple/app`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function appleInApp(h: Harness, claims: (nonce: string) => Record<string, unknown>, options: { key?: KeyObject; kid?: string; query?: string; name?: string } = {}) {
  const opening = appOpening();
  const nonce = await appleNonce(h);
  const identityToken = jwt(claims(nonce), options.key ?? appleKey.privateKey, options.kid ?? "apple-kid");
  const response = await postApple(h, { identityToken, nonce, challenge: opening.challenge, ...(options.query ? { query: options.query } : {}), ...(options.name ? { name: options.name } : {}) });
  return { response, body: await response.json() as { code?: string; error?: string }, opening, nonce, identityToken };
}

describe("which sign-in buttons each place gets", () => {
  it("shows Apple and Google only to the app build that does them natively; older builds keep email only; browsers keep the web's", async () => {
    const h = await harness();
    const page = async (agent: string) => (await fetch(`${h.baseUrl}/login`, { headers: { "user-agent": agent } })).text();
    const app = await page(APP_UA);
    expect(app).toContain(`href="/auth/apple"`);
    expect(app).toContain("Continue with Apple");
    expect(app).toContain(`href="/auth/google"`);
    // Apple comes first, the same kind of button (App Review 4.8: an equivalent option).
    expect(app.indexOf("Continue with Apple")).toBeLessThan(app.indexOf("Continue with Google"));
    const old = await page(OLD_APP_UA);
    expect(old).not.toContain("/auth/apple");
    expect(old).not.toContain("/auth/google");
    const web = await page(SAFARI_UA);
    expect(web).toContain(`href="/auth/google"`);
    expect(web).not.toContain("/auth/apple");
    const signup = await (await fetch(`${h.baseUrl}/signup`, { headers: { "user-agent": APP_UA } })).text();
    expect(signup).toContain(`href="/auth/apple"`);
    expect(signup).toContain(`href="/auth/google"`);
    expect(canSignInNatively(APP_UA)).toBe(true);
    // The marker alone (a browser can't claim the app) is not enough.
    expect(canSignInNatively("Mozilla/5.0 OttoSignIn/1")).toBe(false);
  });

  it("app UA signup subhead names Apple", async () => {
    const h = await harness();
    const sub = (html: string) => /<section class="formintro">.*?<p>(.*?)<\/p>/s.exec(html)?.[1];
    const app = await (await fetch(`${h.baseUrl}/signup`, { headers: { "user-agent": APP_UA } })).text();
    expect(sub(app)).toBe("Start with Apple, Google or your email.");
    const web = await (await fetch(`${h.baseUrl}/signup`, { headers: { "user-agent": SAFARI_UA } })).text();
    expect(sub(web)).toBe("Start with Google or your email.");
  });

  it("shows fixed words after a failed app sign-in, never text from the address", async () => {
    const h = await harness();
    const html = await (await fetch(`${h.baseUrl}/login?app_error=failed&with=apple`, { headers: { "user-agent": APP_UA } })).text();
    expect(html).toContain("Sign in with Apple didn’t work.");
    const injected = await fetch(`${h.baseUrl}/login?app_error=%3Cscript%3E&with=apple`, { headers: { "user-agent": APP_UA } });
    expect(injected.status).toBe(200);
    expect(await injected.text()).not.toContain("<script>");
  });
});

describe("Continue with Google in the app", () => {
  it("returns to the app on our own https return address with its state and a code, and the app's web view finishes with the normal session", async () => {
    const h = await harness();
    await ownerAccount(h, "sam@gmail.com");
    const { done, back, opening } = await googleInApp(h, (nonce) => googleClaims(nonce, h.now()));
    expect(done.status).toBe(303);
    // A verified https address only the app's own sign-in window receives; never callotto:// (any app can claim it).
    expect(`${back!.origin}${back!.pathname}`).toBe(`${BASE}/auth/app/return`);
    expect(done.headers.get("location")!.startsWith("callotto:")).toBe(false);
    expect(back!.searchParams.get("state")).toBe(opening.state);
    const code = back!.searchParams.get("code")!;
    // Nothing signs the Google window's own browser in.
    expect(cookieOf(done, "afo_owner")).toBeNull();
    const finished = await finishInApp(h, code, opening.verifier);
    expect(finished.status).toBe(303);
    expect(finished.headers.get("location")).toBe("/app");
    const session = cookieOf(finished, "afo_owner");
    expect(session).toBeTruthy();
    expect((await fetch(`${h.baseUrl}/app`, { redirect: "manual", headers: { cookie: session! } })).status).toBe(200);
  });

  it("sends a new email to sign-up's shop step with the email locked, keeping the plan and the landing page", async () => {
    const h = await harness();
    const { back, opening } = await googleInApp(h, (nonce) => googleClaims(nonce, h.now(), { email: "new-owner@gmail.com" }), appOpening(), "&plan=team");
    const finished = await finishInApp(h, back!.searchParams.get("code")!, opening.verifier);
    expect(finished.headers.get("location")).toBe("/signup?plan=team");
    const pending = cookieOf(finished, "afo_pending_identity");
    expect(pending).toBeTruthy();
    const signup = await (await fetch(`${h.baseUrl}/signup?plan=team`, { headers: { cookie: pending!, "user-agent": APP_UA } })).text();
    expect(signup).toContain("new-owner@gmail.com");
    expect(signup).toContain("Verified with Google.");
  });

  it("goes back to the app with an error, never a page in the window, when Google says no", async () => {
    const h = await harness();
    const opening = appOpening();
    const started = await fetch(`${h.baseUrl}/auth/google/app?state=${opening.state}&challenge=${opening.challenge}`, { redirect: "manual" });
    const google = new URL(started.headers.get("location")!);
    const callback = new URL(`${h.baseUrl}/app/integrations/google/callback`);
    callback.searchParams.set("state", google.searchParams.get("state")!);
    callback.searchParams.set("error", "access_denied");
    const cancelled = await fetch(callback, { redirect: "manual", headers: { cookie: started.headers.get("set-cookie")!.split(";")[0]! } });
    expect(cancelled.headers.get("location")).toBe(`${BASE}/auth/app/return?state=${opening.state}&error=cancelled`);
    // An unverified Google email: the same, with its reason.
    const unverified = await googleInApp(h, (nonce) => googleClaims(nonce, h.now(), { email_verified: false }));
    expect(unverified.back!.searchParams.get("error")).toBe("unverified");
    expect(unverified.back!.searchParams.get("state")).toBe(unverified.opening.state);
  });

  it("never puts a sign-in code on a custom scheme, and the return address is a plain page in a browser", async () => {
    const h = await harness();
    expect(appSignInReturn("https://callotto.co", "a".repeat(32), { code: "c" })).toBe(`https://callotto.co/auth/app/return?state=${"a".repeat(32)}&code=c`);
    const locations: string[] = [];
    for (const extra of [{}, { email_verified: false }, { email: "owner@oldjob.example" }]) {
      const { done } = await googleInApp(h, (nonce) => googleClaims(nonce, h.now(), extra));
      locations.push(done.headers.get("location") ?? "");
    }
    expect(locations.every((location) => location.startsWith(`${BASE}/auth/app/return?`))).toBe(true);
    // A browser that lands on the return address (the code in its address) gets a plain page; the code stays unspent.
    await ownerAccount(h, "sam@gmail.com");
    const { back, opening } = await googleInApp(h, (nonce) => googleClaims(nonce, h.now()));
    const landed = await fetch(`${h.baseUrl}${back!.pathname}${back!.search}`, { redirect: "manual", headers: { "user-agent": SAFARI_UA } });
    expect(landed.status).toBe(400);
    expect(landed.headers.get("cache-control")).toBe("no-store");
    const page = await landed.text();
    expect(page).toContain("Finish signing in from the Call Otto app.");
    expect(page).not.toContain("<form");
    expect(cookieOf(landed, "afo_owner")).toBeNull();
    expect((await finishInApp(h, back!.searchParams.get("code")!, opening.verifier)).status).toBe(303);
    // Not an app link: a universal link there would only reopen the app.
    const aasa = await (await fetch(`${h.baseUrl}/.well-known/apple-app-site-association`)).text();
    expect(aasa).not.toContain("/auth/app/return");
  });

  it("offers Google in the app only on iOS 17.4 or newer (its https return needs it); Apple stays", async () => {
    const h = await harness();
    const ua = (version: string) => APP_UA.replace("iPhone OS 18_0", `iPhone OS ${version}`);
    expect(canUseGoogleInApp(ua("17_4"))).toBe(true);
    expect(canUseGoogleInApp(ua("17_3_1"))).toBe(false);
    expect(canUseGoogleInApp(ua("16_7"))).toBe(false);
    expect(canUseGoogleInApp(ua("27_0"))).toBe(true);
    const older = await (await fetch(`${h.baseUrl}/login`, { headers: { "user-agent": ua("17_3") } })).text();
    expect(older).not.toContain("/auth/google");
    expect(older).toContain(`href="/auth/apple"`);
  });

  it("refuses a start without the app's state and challenge", async () => {
    const h = await harness();
    expect((await fetch(`${h.baseUrl}/auth/google/app?state=nothex&challenge=x`, { redirect: "manual" })).status).toBe(400);
  });

  it("emails a link instead when Google can't vouch for the address, and the app shows Check your email", async () => {
    const h = await harness();
    await ownerAccount(h, "owner@oldjob.example");
    const { back, opening } = await googleInApp(h, (nonce) => googleClaims(nonce, h.now(), { email: "owner@oldjob.example" }));
    const finished = await finishInApp(h, back!.searchParams.get("code")!, opening.verifier);
    expect(finished.status).toBe(200);
    expect(cookieOf(finished, "afo_owner")).toBeNull();
    expect(await finished.text()).toContain("Google can’t vouch for that address, so we emailed you a sign-in link.");
    expect([...h.store.notifications.values()].some((item) => item.idempotencyKey.startsWith("sign-in-link:") && item.destinationRef === "email:owner@oldjob.example")).toBe(true);
  });
});

describe("the one-time code", () => {
  it("works once, only with the app's verifier, only in the app, for two minutes", async () => {
    const h = await harness();
    await ownerAccount(h, "sam@gmail.com");
    const one = await googleInApp(h, (nonce) => googleClaims(nonce, h.now()));
    const code = one.back!.searchParams.get("code")!;
    // Opened in a browser (a link someone was sent): refused, and the code is still the app's.
    const browser = await finishInApp(h, code, one.opening.verifier, SAFARI_UA);
    expect(browser.status).toBe(400);
    expect(cookieOf(browser, "afo_owner")).toBeNull();
    // A wrong verifier spends it: the right one can't follow.
    expect((await finishInApp(h, code, appOpening().verifier)).status).toBe(400);
    expect((await finishInApp(h, code, one.opening.verifier)).status).toBe(400);

    const two = await googleInApp(h, (nonce) => googleClaims(nonce, h.now()));
    const twoCode = two.back!.searchParams.get("code")!;
    expect((await finishInApp(h, twoCode, two.opening.verifier)).status).toBe(303);
    // Used once already.
    expect((await finishInApp(h, twoCode, two.opening.verifier)).status).toBe(400);

    const three = await googleInApp(h, (nonce) => googleClaims(nonce, h.now()));
    h.advance(2 * 60_000 + 1);
    const late = await finishInApp(h, three.back!.searchParams.get("code")!, three.opening.verifier);
    expect(late.status).toBe(400);
    expect(await late.text()).toContain("That sign-in expired. Try again.");
  });

  it("checks codes and verifiers in the store directly too", async () => {
    const store = new InMemoryStore();
    const now = new Date("2026-12-03T15:00:00Z");
    const opening = appOpening();
    const outcome = { kind: "identity" as const, provider: "apple" as const, email: "a@icloud.com", name: null, next: null, picks: "" };
    const code = await createAppSignInCode(store, outcome, opening.challenge, now);
    expect(await spendAppSignInCode(store, "too-short", opening.verifier, now)).toBeNull();
    expect(await spendAppSignInCode(store, code, opening.verifier, now)).toEqual(outcome);
    expect(await spendAppSignInCode(store, code, opening.verifier, now)).toBeNull();
  });
});

describe("Sign in with Apple in the app", () => {
  it("checks the token against Apple's keys and makes a new owner's sign-up, verified with Apple, even with Hide My Email", async () => {
    const h = await harness();
    const { response, body, opening } = await appleInApp(h, (nonce) => appleClaims(nonce, h.now()), { name: "Sam Synthetic", query: "?plan=team" });
    expect(response.status).toBe(200);
    const finished = await finishInApp(h, body.code!, opening.verifier);
    expect(finished.headers.get("location")).toBe("/signup?plan=team");
    const pending = cookieOf(finished, "afo_pending_identity")!;
    const signup = await (await fetch(`${h.baseUrl}/signup?plan=team`, { headers: { cookie: pending, "user-agent": APP_UA } })).text();
    expect(signup).toContain("x7k2q9@privaterelay.appleid.com");
    expect(signup).toContain("Verified with Apple.");
  });

  it("signs an existing iCloud account in, proving an email that was never proved", async () => {
    const h = await harness();
    const account = await ownerAccount(h, "sam@icloud.com", false);
    const { body, opening } = await appleInApp(h, (nonce) => appleClaims(nonce, h.now(), { email: "Sam@iCloud.com", is_private_email: false }));
    const finished = await finishInApp(h, body.code!, opening.verifier);
    expect(finished.headers.get("location")).toBe("/app");
    expect(cookieOf(finished, "afo_owner")).toBeTruthy();
    const after = await h.store.getOwnerAccountByEmail("sam@icloud.com");
    expect(after!.id).toBe(account.id);
    expect(after!.emailVerifiedAt).toBeTruthy();
    // The unproved password stops working, as with Google (Forgot your password? sets a new one).
    expect(after!.passwordHash).toBe(PASSWORDLESS_HASH);
  });

  it("emails a link instead for an address Apple doesn't run, so it never takes over someone's account", async () => {
    const h = await harness();
    await ownerAccount(h, "sam@gmail.com");
    const { body, opening } = await appleInApp(h, (nonce) => appleClaims(nonce, h.now(), { email: "sam@gmail.com", is_private_email: "false" }));
    const finished = await finishInApp(h, body.code!, opening.verifier);
    expect(cookieOf(finished, "afo_owner")).toBeNull();
    expect(await finished.text()).toContain("Apple can’t vouch for that address, so we emailed you a sign-in link.");
  });

  it("refuses a token for another app, an expired one, a forged one, and one used twice", async () => {
    const h = await harness();
    const audience = await appleInApp(h, (nonce) => appleClaims(nonce, h.now(), { aud: "com.someone.else" }));
    expect(audience.response.status).toBe(400);
    expect(audience.body).toEqual({ error: "failed" });
    const expired = await appleInApp(h, (nonce) => appleClaims(nonce, h.now(), { exp: Math.floor(h.now() / 1_000) - 600 }));
    expect(expired.body).toEqual({ error: "expired" });
    const forged = await appleInApp(h, (nonce) => appleClaims(nonce, h.now()), { key: strangerKey.privateKey });
    expect(forged.body).toEqual({ error: "failed" });
    const issuer = await appleInApp(h, (nonce) => appleClaims(nonce, h.now(), { iss: "https://accounts.google.com" }));
    expect(issuer.body).toEqual({ error: "failed" });
    // A token made for another nonce.
    const otherNonce = await appleInApp(h, (nonce) => appleClaims(`${nonce}x`, h.now()));
    expect(otherNonce.body).toEqual({ error: "expired" });

    // A good token, then the same token and nonce again: the nonce was spent.
    const good = await appleInApp(h, (nonce) => appleClaims(nonce, h.now()));
    expect(good.response.status).toBe(200);
    const replay = await postApple(h, { identityToken: good.identityToken, nonce: good.nonce, challenge: appOpening().challenge });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: "expired" });
    // A nonce never issued.
    const unknown = await postApple(h, { identityToken: good.identityToken, nonce: randomBytes(24).toString("base64url"), challenge: appOpening().challenge });
    expect(await unknown.json()).toEqual({ error: "expired" });
    // A nonce with its date or signature changed.
    const fresh = await appleNonce(h);
    const [random, expires, signature] = fresh.split(".");
    for (const forged of [`${random}.${Number(expires) + 3_600_000}.${signature}`, `${random}.${expires}.${signature!.slice(0, -2)}AA`, `${randomBytes(18).toString("base64url")}.${expires}.${signature}`]) {
      const token = jwt(appleClaims(forged, h.now()), appleKey.privateKey, "apple-kid");
      expect(await (await postApple(h, { identityToken: token, nonce: forged, challenge: appOpening().challenge })).json()).toEqual({ error: "expired" });
    }
    // A nonce left too long.
    const stale = await appleNonce(h);
    h.advance(10 * 60_000 + 1);
    const late = await postApple(h, { identityToken: jwt(appleClaims(stale, h.now()), appleKey.privateKey, "apple-kid"), nonce: stale, challenge: appOpening().challenge });
    expect(await late.json()).toEqual({ error: "expired" });
  });

  it("names the audience after the app's bundle id and reads Apple's email rules", () => {
    expect(appleAudience({ OWNER_APP_APPLE_ID: "3D8C673T25.co.callotto.app" })).toBe("co.callotto.app");
    expect(appleAudience({ OWNER_APP_APPLE_ID: undefined })).toBe("co.callotto.app");
    expect(appleIdentity({ email: "a@privaterelay.appleid.com", email_verified: true, is_private_email: true })).toEqual({ email: "a@privaterelay.appleid.com", vouched: true });
    expect(appleIdentity({ email: "a@me.com", email_verified: "true" })).toEqual({ email: "a@me.com", vouched: true });
    expect(appleIdentity({ email: "a@yahoo.com", email_verified: "true" })).toEqual({ email: "a@yahoo.com", vouched: false });
    // A relay flag on an address that isn't Apple's relay vouches for nothing.
    expect(appleIdentity({ email: "a@yahoo.com", email_verified: "true", is_private_email: "true" }).vouched).toBe(false);
    expect(() => appleIdentity({ email: "a@me.com", email_verified: "false" })).toThrow("unverified");
    expect(() => appleIdentity({ email_verified: "true" })).toThrow("no_email");
  });
});

describe("free creator access", () => {
  it("is claimed when Sign in with Apple proves the email, as Google and the email link do on the web", async () => {
    const h = await harness({ CREATOR_ACCESS_ENABLED: "true" });
    const granted = await fetch(`${h.baseUrl}/admin/creators`, { method: "POST", redirect: "manual", headers: { authorization: "Bearer admin-token-abcdefghijklmnopqrstuvwxyz", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ emails: "maya@icloud.com", plan: "solo", ends: "2027-01-27" }) });
    expect(granted.status).toBe(303);
    const account = await ownerAccount(h, "maya@icloud.com");
    const { body, opening } = await appleInApp(h, (nonce) => appleClaims(nonce, h.now(), { email: "maya@icloud.com", is_private_email: false }));
    expect((await finishInApp(h, body.code!, opening.verifier)).status).toBe(303);
    expect(await h.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator" });
  });

  it("isn't claimed by a Hide My Email address: the grant names the creator's real email", async () => {
    const h = await harness({ CREATOR_ACCESS_ENABLED: "true" });
    await fetch(`${h.baseUrl}/admin/creators`, { method: "POST", redirect: "manual", headers: { authorization: "Bearer admin-token-abcdefghijklmnopqrstuvwxyz", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ emails: "maya@icloud.com", plan: "solo", ends: "2027-01-27" }) });
    const relay = await ownerAccount(h, "x7k2q9@privaterelay.appleid.com");
    const { body, opening } = await appleInApp(h, (nonce) => appleClaims(nonce, h.now()));
    expect((await finishInApp(h, body.code!, opening.verifier)).status).toBe(303);
    expect((await h.store.getSubscription(relay.tenantId))?.status).not.toBe("creator");
  });
});

describe("bounded writes", () => {
  it("asking for an Apple nonce writes nothing, and a bad token doesn't use the nonce up", async () => {
    const h = await harness();
    const before = h.store.integrationSecrets.size;
    for (let i = 0; i < 5; i += 1) await appleNonce(h);
    expect(h.store.integrationSecrets.size).toBe(before);
    const opening = appOpening();
    const nonce = await appleNonce(h);
    const wrongAudience = jwt(appleClaims(nonce, h.now(), { aud: "com.someone.else" }), appleKey.privateKey, "apple-kid");
    expect((await postApple(h, { identityToken: wrongAudience, nonce, challenge: opening.challenge })).status).toBe(400);
    expect(h.store.integrationSecrets.size).toBe(before);
    const good = jwt(appleClaims(nonce, h.now()), appleKey.privateKey, "apple-kid");
    expect((await postApple(h, { identityToken: good, nonce, challenge: opening.challenge })).status).toBe(200);
  });

  it("the hourly clean-up deletes used nonces and unused codes older than an hour, and nothing else", async () => {
    const store = new InMemoryStore();
    const now = new Date("2026-12-03T15:00:00Z");
    const old = new Date(now.getTime() - 61 * 60_000).toISOString();
    const recent = new Date(now.getTime() - 59 * 60_000).toISOString();
    const put = async (provider: string, key: string, savedAt: string, tenant = PLATFORM_TENANT_ID) => {
      await store.saveIntegrationSecret(tenant, provider, key, "x");
      store.integrationSecretSavedAt.set(`${tenant}:${provider}:${key}`, savedAt);
    };
    await put("app-sign-in", "old-code", old);
    await put("app-sign-in", "new-code", recent);
    await put("apple-sign-in-nonce", "old-nonce", old);
    await put("apple-sign-in-nonce", "new-nonce", recent);
    await put("app-handoff", "old-handoff", old);
    await put("founder-calendar", "refresh", old);
    await put("app-sign-in", "a-shop-secret", old, "shop_1");
    const result = await runRetentionCycle(store, now);
    expect(result.purgedSignIn).toBe(2);
    const left = [...store.integrationSecrets.keys()].sort();
    expect(left).toEqual([
      `${PLATFORM_TENANT_ID}:app-handoff:old-handoff`, `${PLATFORM_TENANT_ID}:app-sign-in:new-code`, `${PLATFORM_TENANT_ID}:apple-sign-in-nonce:new-nonce`,
      `${PLATFORM_TENANT_ID}:founder-calendar:refresh`, "shop_1:app-sign-in:a-shop-secret",
    ].sort());
  });
});

describe("the client address behind Railway", () => {
  const request = (headers: Record<string, string | string[]>, remoteAddress = "10.0.0.9") => ({ headers, socket: { remoteAddress } }) as unknown as IncomingMessage;
  it("takes Railway's X-Real-IP, else the right-most forwarded entry, never a client-written first entry", () => {
    expect(requestIp(request({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "6.6.6.6, 203.0.113.7" }))).toBe("203.0.113.7");
    expect(requestIp(request({ "x-forwarded-for": "6.6.6.6, 198.51.100.4" }))).toBe("198.51.100.4");
    expect(requestIp(request({ "x-forwarded-for": "198.51.100.4" }))).toBe("198.51.100.4");
    expect(requestIp(request({ "x-forwarded-for": ["6.6.6.6", "198.51.100.5"] }))).toBe("198.51.100.5");
    expect(requestIp(request({}))).toBe("10.0.0.9");
  });

  it("keeps the per-address limit when the first forwarded entry is spoofed", async () => {
    const h = await harness();
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 32; attempt += 1) {
      statuses.push((await fetch(`${h.baseUrl}/auth/apple/nonce`, { headers: { "x-forwarded-for": `10.${attempt}.0.1, 192.0.2.10` } })).status);
    }
    expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
    expect(statuses.slice(30)).toEqual([429, 429]);
  });
});
