import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, verify, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import { APPLE_REVOKE_BATCH, APPLE_REVOKE_MAX_TRIES, APPLE_REVOKE_URL, APPLE_TOKEN_URL, appleClientSecret, appleRefreshTokens, appleSiwaConfigFrom, pendingAppleRevocations, retryPendingAppleRevocations } from "../src/http/apple-siwa.js";
import { hashOwnerPassword } from "../src/security/owner-auth.js";

// App Review 5.1.1(v): deleting an account made with Sign in with Apple revokes its Apple tokens. The app sends
// Apple's one-time authorization code with sign-in; the server trades it for a refresh token and revokes that on
// delete. Every Apple call here goes to a fake fetcher, signed with a key made for the test.

const APP_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 CallOttoApp/1.0 OttoSignIn/1";
const RELAY = "x7k2q9@privaterelay.appleid.com";
const SUB = "001234.abcdef.1234";
const appleIdKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const siwaKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const SIWA_PEM_ESCAPED = (siwaKey.privateKey.export({ format: "pem", type: "pkcs8" }) as string).trim().replace(/\n/g, "\\n");
const APPLE_ENV = { APPLE_TEAM_ID: "TEAMSYNTH1", APPLE_SIWA_KEY_ID: "KEYSYNTH01", APPLE_SIWA_PRIVATE_KEY: SIWA_PEM_ESCAPED };

function rs256(claims: Record<string, unknown>, privateKey: KeyObject, kid: string): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${part({ alg: "RS256", kid, typ: "JWT" })}.${part(claims)}`;
  return `${input}.${sign("sha256", Buffer.from(input), privateKey).toString("base64url")}`;
}

/** Checks Apple's client secret: ES256 with our key id, signed by the test key, the claims Apple asks for. */
function expectValidClientSecret(secret: string, nowMs: number): void {
  const [header, claims, signature, extra] = secret.split(".");
  expect(extra).toBeUndefined();
  expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEYSYNTH01" });
  const body = JSON.parse(Buffer.from(claims!, "base64url").toString()) as Record<string, number | string>;
  expect(body).toMatchObject({ iss: "TEAMSYNTH1", aud: "https://appleid.apple.com", sub: "co.callotto.app", iat: Math.floor(nowMs / 1_000) });
  expect(Number(body.exp) - Number(body.iat)).toBeGreaterThan(0);
  expect(Number(body.exp) - Number(body.iat)).toBeLessThanOrEqual(300);
  expect(Buffer.from(signature!, "base64url")).toHaveLength(64);
  expect(verify("sha256", Buffer.from(`${header}.${claims}`), { key: siwaKey.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url"))).toBe(true);
}

/** The id_token Apple's token endpoint returns with the refresh token: names whose code it was. */
const exchangeIdToken = (sub: string, aud = "co.callotto.app") => rs256({ iss: "https://appleid.apple.com", aud, sub, iat: 1, exp: 2 }, appleIdKey.privateKey, "apple-kid");

interface AppleCall { url: string; form: URLSearchParams }
interface Harness {
  baseUrl: string; store: InMemoryStore; now(): number; calls: AppleCall[]; logs: Record<string, unknown>[];
  token: () => Response | Promise<Response>; revoke: () => Response | Promise<Response>;
}
let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function harness(env: Record<string, string> = APPLE_ENV): Promise<Harness> {
  const store = new InMemoryStore();
  await store.saveConfig(createDemoConfig());
  const nowMs = Date.parse("2026-12-05T15:00:00.000Z");
  const h: Harness = {
    baseUrl: "", store, now: () => nowMs, calls: [], logs: [],
    token: () => json({ access_token: "synthetic-access", token_type: "Bearer", expires_in: 3600, refresh_token: "synthetic-refresh-token", id_token: exchangeIdToken(SUB) }),
    revoke: () => new Response(null, { status: 200 }),
  };
  const jwk = { ...appleIdKey.publicKey.export({ format: "jwk" }), kid: "apple-kid", alg: "RS256", use: "sig" };
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://appleid.apple.com/auth/keys") return json({ keys: [jwk] });
    if (url === APPLE_TOKEN_URL || url === APPLE_REVOKE_URL) {
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      h.calls.push({ url, form: new URLSearchParams(String(init?.body)) });
      return url === APPLE_TOKEN_URL ? h.token() : h.revoke();
    }
    throw new Error(`Unexpected outbound request to ${url}`);
  }) as typeof fetch;
  server = createServer(createRequestHandler({
    env: demoEnvironment({
      ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "http://127.0.0.1:8787",
      OWNER_APP_APPLE_ID: "3D8C673T25.co.callotto.app", ...env,
    }),
    store, calendar: new InMemoryCalendar(), clock: { now: () => new Date(nowMs) }, integrations: {}, fetcher, logger: (entry) => { h.logs.push(entry); },
  }));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  h.baseUrl = `http://127.0.0.1:${address.port}`;
  return h;
}

async function ownerAccount(h: Harness, email: string): Promise<{ id: string; tenantId: string }> {
  const tenantId = `shop_${randomUUID()}`;
  const now = new Date(h.now()).toISOString();
  const account = { id: randomUUID(), tenantId, email, displayName: "Synthetic Owner", passwordHash: await hashOwnerPassword("long-password-for-tests"), status: "active" as const, emailVerifiedAt: now, createdAt: now, updatedAt: now };
  expect(await h.store.createOwnerWorkspace({ account, config: { ...createDemoConfig(tenantId), businessName: "Synthetic Air" }, ownerPhone: null })).toBe(true);
  return account;
}

/** The app's Sign in with Apple: nonce, Apple's identity token (and authorization code, from new builds), finish. */
async function appleSignIn(h: Harness, authorizationCode?: string) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const nonce = (await (await fetch(`${h.baseUrl}/auth/apple/nonce`)).json() as { nonce: string }).nonce;
  const now = Math.floor(h.now() / 1_000);
  const identityToken = rs256({
    iss: "https://appleid.apple.com", aud: "co.callotto.app", sub: SUB, email: RELAY, email_verified: "true", is_private_email: "true",
    nonce: createHash("sha256").update(nonce).digest("hex"), iat: now, exp: now + 600,
  }, appleIdKey.privateKey, "apple-kid");
  const response = await fetch(`${h.baseUrl}/auth/apple/app`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ identityToken, nonce, challenge, ...(authorizationCode ? { authorizationCode } : {}) }),
  });
  const body = await response.json() as { code?: string; error?: string };
  return { response, body, verifier };
}

async function signInAndDelete(h: Harness, authorizationCode?: string): Promise<Response> {
  const { body, verifier } = await appleSignIn(h, authorizationCode);
  const finished = await fetch(`${h.baseUrl}/auth/app/finish?code=${encodeURIComponent(body.code!)}&verifier=${encodeURIComponent(verifier)}`, { redirect: "manual", headers: { "user-agent": APP_UA } });
  const cookie = finished.headers.getSetCookie().find((value) => value.startsWith("afo_owner="))!.split(";")[0]!;
  const page = await (await fetch(`${h.baseUrl}/app/settings`, { headers: { cookie } })).text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
  return fetch(`${h.baseUrl}/app/account/delete`, {
    method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, confirm: "DELETE" }),
  });
}

describe("Apple's client secret", () => {
  it("is an ES256 JWT with Apple's claims, living at most five minutes; the PEM may carry literal \\n", () => {
    const config = appleSiwaConfigFrom({ ...APPLE_ENV, OWNER_APP_APPLE_ID: "3D8C673T25.co.callotto.app" })!;
    expect(config).not.toBeNull();
    const now = Date.parse("2026-12-05T15:00:00.000Z");
    expectValidClientSecret(appleClientSecret(config, new Date(now)), now);
  });

  it("is off unless all three settings are there", () => {
    expect(appleSiwaConfigFrom({})).toBeNull();
    expect(appleSiwaConfigFrom({ APPLE_TEAM_ID: "TEAMSYNTH1", APPLE_SIWA_KEY_ID: "KEYSYNTH01" })).toBeNull();
    expect(appleSiwaConfigFrom({ APPLE_SIWA_PRIVATE_KEY: SIWA_PEM_ESCAPED })).toBeNull();
  });
});

describe("Sign in with Apple keeps a refresh token to revoke later", () => {
  it("trades the authorization code at Apple and keeps the refresh token, keyed by Apple's sub", async () => {
    const h = await harness();
    const { response, body } = await appleSignIn(h, "synthetic-authorization-code");
    expect(response.status).toBe(200);
    expect(body.code).toBeTruthy();
    expect(h.calls).toHaveLength(1);
    const [call] = h.calls;
    expect(call!.url).toBe("https://appleid.apple.com/auth/token");
    expect(call!.form.get("grant_type")).toBe("authorization_code");
    expect(call!.form.get("code")).toBe("synthetic-authorization-code");
    expect(call!.form.get("client_id")).toBe("co.callotto.app");
    expectValidClientSecret(call!.form.get("client_secret")!, h.now());
    expect(await appleRefreshTokens(h.store, RELAY)).toEqual([{ sub: SUB, refreshToken: "synthetic-refresh-token" }]);
  });

  it("keeps nothing and calls Apple for nothing when an older build sends no code", async () => {
    const h = await harness();
    const { response, body } = await appleSignIn(h);
    expect(response.status).toBe(200);
    expect(body.code).toBeTruthy();
    expect(h.calls).toEqual([]);
    expect(await appleRefreshTokens(h.store, RELAY)).toEqual([]);
  });

  it("still signs in when Apple refuses the code or can't be reached, and never logs a token or the code", async () => {
    for (const failure of [() => json({ error: "invalid_grant" }, 400), () => { throw new Error("network down token=synthetic-refresh-token"); }]) {
      const h = await harness();
      h.token = failure;
      const { response, body } = await appleSignIn(h, "synthetic-authorization-code");
      expect(response.status).toBe(200);
      expect(body.code).toBeTruthy();
      expect(await appleRefreshTokens(h.store, RELAY)).toEqual([]);
      const logged = JSON.stringify(h.logs);
      expect(logged).toContain("apple_siwa_token_exchange_failed");
      expect(logged).not.toContain("synthetic-authorization-code");
      expect(logged).not.toContain("synthetic-refresh-token");
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("keeps nothing when the code belongs to another Apple account or another app, and still signs in", async () => {
    for (const idToken of [exchangeIdToken("000999.someone.else"), exchangeIdToken(SUB, "com.someone.else"), "not-a-jwt", undefined]) {
      const h = await harness();
      h.token = () => json({ refresh_token: "synthetic-refresh-token", ...(idToken ? { id_token: idToken } : {}) });
      const { response, body } = await appleSignIn(h, "synthetic-authorization-code");
      expect(response.status).toBe(200);
      expect(body.code).toBeTruthy();
      expect(await appleRefreshTokens(h.store, RELAY)).toEqual([]);
      expect(JSON.stringify(h.logs)).toContain("identity mismatch");
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("with the Apple settings unset, sign-in with a code calls Apple for nothing and keeps nothing", async () => {
    const h = await harness({});
    const { response } = await appleSignIn(h, "synthetic-authorization-code");
    expect(response.status).toBe(200);
    expect(h.calls).toEqual([]);
    expect(await appleRefreshTokens(h.store, RELAY)).toEqual([]);
  });
});

describe("deleting the account revokes Sign in with Apple", () => {
  it("revokes the refresh token at Apple with a valid client secret, then forgets it and deletes the shop", async () => {
    const h = await harness();
    await ownerAccount(h, RELAY);
    const deleted = await signInAndDelete(h, "synthetic-authorization-code");
    expect(deleted.status).toBe(303);
    const revoke = h.calls.find((call) => call.url === "https://appleid.apple.com/auth/revoke");
    expect(revoke).toBeTruthy();
    expect([...revoke!.form.keys()].sort()).toEqual(["client_id", "client_secret", "token", "token_type_hint"]);
    expect(revoke!.form.get("client_id")).toBe("co.callotto.app");
    expect(revoke!.form.get("token")).toBe("synthetic-refresh-token");
    expect(revoke!.form.get("token_type_hint")).toBe("refresh_token");
    expectValidClientSecret(revoke!.form.get("client_secret")!, h.now());
    expect(await appleRefreshTokens(h.store, RELAY)).toEqual([]);
    expect(await h.store.getOwnerAccountByEmail(RELAY)).toBeNull();
  });

  it("still deletes when Apple refuses the revoke or can't be reached, and logs it without the token", async () => {
    for (const failure of [() => new Response(JSON.stringify({ error: "invalid_client" }), { status: 400 }), () => { throw new Error("socket hang up"); }]) {
      const h = await harness();
      h.revoke = failure;
      await ownerAccount(h, RELAY);
      const deleted = await signInAndDelete(h, "synthetic-authorization-code");
      expect(deleted.status).toBe(303);
      expect(h.calls.map((call) => call.url)).toContain("https://appleid.apple.com/auth/revoke");
      expect(await h.store.getOwnerAccountByEmail(RELAY)).toBeNull();
      expect(await appleRefreshTokens(h.store, RELAY)).toEqual([]);
      // Not lost: the hourly job retries it.
      expect((await pendingAppleRevocations(h.store)).map((item) => item.refreshToken)).toEqual(["synthetic-refresh-token"]);
      const logged = JSON.stringify(h.logs);
      expect(logged).toContain("apple_siwa_revoke_failed");
      expect(logged).not.toContain("synthetic-refresh-token");
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("with the Apple settings unset, deleting calls Apple for nothing", async () => {
    const h = await harness({});
    await ownerAccount(h, RELAY);
    const deleted = await signInAndDelete(h, "synthetic-authorization-code");
    expect(deleted.status).toBe(303);
    expect(h.calls).toEqual([]);
    expect(await h.store.getOwnerAccountByEmail(RELAY)).toBeNull();
  });

  it("revokes on an hourly retry what Apple didn't take at delete time, and gives up (logged) after the last try", async () => {
    const h = await harness();
    h.revoke = () => new Response(null, { status: 503 });
    await ownerAccount(h, RELAY);
    expect((await signInAndDelete(h, "synthetic-authorization-code")).status).toBe(303);
    const config = appleSiwaConfigFrom({ ...APPLE_ENV, OWNER_APP_APPLE_ID: "3D8C673T25.co.callotto.app" });
    const revokes: URLSearchParams[] = [];
    let up = false;
    const fetcher = (async (_input: string | URL | Request, init?: RequestInit) => {
      revokes.push(new URLSearchParams(String(init?.body)));
      return new Response(null, { status: up ? 200 : 503 });
    }) as typeof fetch;
    const logs: Record<string, unknown>[] = [];
    const retry = () => retryPendingAppleRevocations({ store: h.store, fetcher, config, now: () => new Date(h.now()), log: (entry) => { logs.push(entry); } });
    expect(await retry()).toEqual({ revoked: 0, waiting: 1, gaveUp: 0 });
    up = true;
    expect(await retry()).toEqual({ revoked: 1, waiting: 0, gaveUp: 0 });
    expect(revokes.at(-1)!.get("token")).toBe("synthetic-refresh-token");
    expect(await pendingAppleRevocations(h.store)).toEqual([]);
    // Unconfigured: nothing is called.
    expect(await retryPendingAppleRevocations({ store: h.store, fetcher, config: null, now: () => new Date(), log: () => undefined })).toEqual({ revoked: 0, waiting: 0, gaveUp: 0 });

    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    const g = await harness();
    g.revoke = () => new Response(null, { status: 503 });
    await ownerAccount(g, RELAY);
    expect((await signInAndDelete(g, "synthetic-authorization-code")).status).toBe(303);
    up = false;
    const giveUp = () => retryPendingAppleRevocations({ store: g.store, fetcher, config, now: () => new Date(g.now()), log: (entry) => { logs.push(entry); } });
    for (let tries = 1; tries < APPLE_REVOKE_MAX_TRIES - 1; tries += 1) await giveUp();
    expect(await giveUp()).toEqual({ revoked: 0, waiting: 0, gaveUp: 1 });
    expect(JSON.stringify(logs)).toContain("apple_siwa_revoke_gave_up");
    expect(JSON.stringify(logs)).not.toContain("synthetic-refresh-token");
  });

  it("keeps the tokens under the email when the retry list can't be saved, so a failed revoke is never lost", async () => {
    const h = await harness();
    h.revoke = () => new Response(null, { status: 503 });
    await ownerAccount(h, RELAY);
    const withLock = h.store.withLock.bind(h.store);
    h.store.withLock = (async (key: string, work: () => Promise<unknown>) => {
      if (key.includes("pending-revocations")) throw new Error("lock timeout");
      return withLock(key, work);
    }) as typeof h.store.withLock;
    expect((await signInAndDelete(h, "synthetic-authorization-code")).status).toBe(303);
    expect(await h.store.getOwnerAccountByEmail(RELAY)).toBeNull();
    expect(await appleRefreshTokens(h.store, RELAY)).toEqual([{ sub: SUB, refreshToken: "synthetic-refresh-token" }]);
    expect(JSON.stringify(h.logs)).toContain("apple_siwa_revoke_queue_failed");
  });

  it("leaves the tokens in place when they can't be read at delete time, rather than forgetting them unread", async () => {
    const h = await harness();
    await ownerAccount(h, RELAY);
    const { body, verifier } = await appleSignIn(h, "synthetic-authorization-code");
    expect(body.code).toBeTruthy();
    expect(verifier).toBeTruthy();
    const get = h.store.getIntegrationSecret.bind(h.store);
    let reads = 0;
    h.store.getIntegrationSecret = (async (tenant: string, provider: string, key: string) => {
      if (provider === "apple-siwa-refresh" && key !== "pending-revocations") { reads += 1; throw new Error("read failed"); }
      return get(tenant, provider, key);
    }) as typeof h.store.getIntegrationSecret;
    const { revokeAppleSignIns } = await import("../src/http/apple-siwa.js");
    await revokeAppleSignIns({ store: h.store, fetcher: (async () => new Response(null)) as unknown as typeof fetch, config: appleSiwaConfigFrom(APPLE_ENV), emails: [RELAY], now: () => new Date(h.now()), log: (entry) => { h.logs.push(entry); }, tenantId: "shop_x" });
    expect(reads).toBe(1);
    h.store.getIntegrationSecret = get;
    expect(await appleRefreshTokens(h.store, RELAY)).toEqual([{ sub: SUB, refreshToken: "synthetic-refresh-token" }]);
  });

  it("forgets only the tokens it handled, so one saved by a sign-in meanwhile stays", async () => {
    const h = await harness();
    const { saveAppleRefreshToken, revokeAppleSignIns } = await import("../src/http/apple-siwa.js");
    await saveAppleRefreshToken(h.store, RELAY, SUB, "synthetic-old-token");
    const fetcher = (async () => {
      await saveAppleRefreshToken(h.store, RELAY, "000555.other.device", "synthetic-new-token");
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    await revokeAppleSignIns({ store: h.store, fetcher, config: appleSiwaConfigFrom(APPLE_ENV), emails: [RELAY], now: () => new Date(h.now()), log: () => undefined, tenantId: "shop_x" });
    expect(await appleRefreshTokens(h.store, RELAY)).toEqual([{ sub: "000555.other.device", refreshToken: "synthetic-new-token" }]);
  });

  it("calls Apple for at most one batch per run, retried tokens going to the back", async () => {
    const h = await harness();
    const now = new Date(h.now());
    await h.store.saveIntegrationSecret("platform", "apple-siwa-refresh", "pending-revocations", JSON.stringify(
      Array.from({ length: APPLE_REVOKE_BATCH + 5 }, (_, index) => ({ refreshToken: `synthetic-${index}`, tries: 1, since: now.toISOString(), tenantId: "shop_x" }))));
    const config = appleSiwaConfigFrom({ ...APPLE_ENV });
    let calls = 0;
    const fetcher = (async () => { calls += 1; return new Response(null, { status: 503 }); }) as unknown as typeof fetch;
    expect(await retryPendingAppleRevocations({ store: h.store, fetcher, config, now: () => now, log: () => undefined })).toEqual({ revoked: 0, waiting: APPLE_REVOKE_BATCH + 5, gaveUp: 0 });
    expect(calls).toBe(APPLE_REVOKE_BATCH);
    expect((await pendingAppleRevocations(h.store))[0]!.refreshToken).toBe(`synthetic-${APPLE_REVOKE_BATCH}`);
  });

  it("tells people on /support where to remove Call Otto from their Apple sign-ins themselves", async () => {
    const h = await harness();
    const page = await (await fetch(`${h.baseUrl}/support`)).text();
    expect(page).toContain("Sign in with Apple");
    expect(page).toContain("Settings &gt; your name &gt; Sign in with Apple");
  });
});
