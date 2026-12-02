import { generateKeyPairSync, randomBytes, randomUUID, verify } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createServer as createHttp2Server, type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import {
  apnsJwt, apnsPayload, fcmMessage, googleAssertion, http2Transport, listNativeDevices, nativeDeviceId, NativePushSender, parseNativeDevice, PushFanout,
  saveNativeDevice, type ApnsRequest, type ApnsResponse,
} from "../src/adapters/native-push.js";
import { OutboxWorker } from "../src/application/outbox-worker.js";
import { CallService } from "../src/application/call-service.js";
import { ownerPushNotification } from "../src/application/owner-alerts.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { appLinkFiles } from "../src/http/app-links.js";
import { createRequestHandler } from "../src/http/app.js";
import { OWNER_APP_SESSION_TTL_SECONDS, verifyOwnerSession } from "../src/security/owner-auth.js";

const now = new Date("2026-12-02T22:00:00.000Z");
const clock = { now: () => now };
const ios = { platform: "ios" as const, token: randomBytes(32).toString("hex"), environment: "production" as const, accountId: "owner" };
const android = { platform: "android" as const, token: `${randomBytes(8).toString("base64url")}:APA91b${randomBytes(110).toString("base64url")}`, environment: "production" as const, accountId: "owner" };
const message = { title: "URGENT - no AC at Maria's", body: "41 Palm Ave · Wants someone today", url: "/app/calls/call-1", tag: "call:call-1", urgent: true };

function apnsKey() {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { pem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), publicKey: pair.publicKey };
}
function googleKey() {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { pem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), publicKey: pair.publicKey };
}
const apns = apnsKey();
const google = googleKey();
const apnsConfig = { keyId: "ABC123DEFG", teamId: "3D8C673T25", privateKey: apns.pem, bundleId: "co.callotto.app" };
const fcmConfig = { projectId: "callotto-test", clientEmail: "push@callotto-test.iam.gserviceaccount.com", privateKey: google.pem };
const serviceAccount = JSON.stringify({ type: "service_account", project_id: "callotto-test", client_email: fcmConfig.clientEmail, private_key: google.pem });

function jwtParts(token: string) {
  const [head, claims, signature] = token.split(".");
  return { head: JSON.parse(Buffer.from(head!, "base64url").toString()), claims: JSON.parse(Buffer.from(claims!, "base64url").toString()), signed: `${head}.${claims}`, signature: Buffer.from(signature!, "base64url") };
}

function fakeApns(answer: (request: ApnsRequest) => ApnsResponse = () => ({ status: 200, body: "" })) {
  const requests: ApnsRequest[] = [];
  return { requests, transport: async (request: ApnsRequest) => { requests.push(request); return answer(request); } };
}

describe("native push (the Call Otto phone app)", () => {
  let server: Server | null = null;
  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  });

  it("accepts only well-formed APNs and FCM tokens, one id per phone", () => {
    expect(parseNativeDevice({ platform: "ios", token: ios.token.toUpperCase() })).toEqual({ platform: "ios", token: ios.token, environment: "production" });
    expect(parseNativeDevice({ platform: "ios", token: ios.token, environment: "sandbox" })?.environment).toBe("sandbox");
    expect(parseNativeDevice({ platform: "android", token: android.token })?.platform).toBe("android");
    expect(parseNativeDevice({ platform: "ios", token: "not-hex" })).toBeNull();
    expect(parseNativeDevice({ platform: "android", token: "short" })).toBeNull();
    expect(parseNativeDevice({ platform: "web", token: ios.token })).toBeNull();
    expect(parseNativeDevice({ platform: "android", token: `${android.token}/../x` })).toBeNull();
    expect(nativeDeviceId(ios.token)).toMatch(/^[0-9a-f]{16}$/);
    expect(nativeDeviceId(ios.token)).not.toBe(nativeDeviceId(android.token));
  });

  it("signs an APNs provider token and a Google service-account assertion that verify", () => {
    const apnsToken = jwtParts(apnsJwt(apnsConfig, now));
    expect(apnsToken.head).toEqual({ alg: "ES256", kid: "ABC123DEFG" });
    expect(apnsToken.claims).toEqual({ iss: "3D8C673T25", iat: Math.floor(now.getTime() / 1_000) });
    expect(verify("sha256", Buffer.from(apnsToken.signed), { key: apns.publicKey, dsaEncoding: "ieee-p1363" }, apnsToken.signature)).toBe(true);
    const assertion = jwtParts(googleAssertion(fcmConfig, now));
    expect(assertion.claims).toMatchObject({ iss: fcmConfig.clientEmail, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token" });
    expect(verify("sha256", Buffer.from(assertion.signed), google.publicKey, assertion.signature)).toBe(true);
  });

  it("shapes the alert for each phone: urgent calls are time-sensitive (iPhone) and on the Urgent channel (Android)", () => {
    expect(apnsPayload(message)).toEqual({ aps: { alert: { title: message.title, body: message.body }, sound: "default", "interruption-level": "time-sensitive", "thread-id": "calls" }, url: "/app/calls/call-1" });
    expect(apnsPayload({ ...message, urgent: false, tag: "push-welcome" }).aps).toMatchObject({ "interruption-level": "active", "thread-id": "account" });
    expect(fcmMessage("tok", message)).toEqual({ message: {
      token: "tok", notification: { title: message.title, body: message.body }, data: { url: "/app/calls/call-1", tag: "call:call-1" },
      android: { priority: "HIGH", ttl: "3600s", collapse_key: "call:call-1", notification: { channel_id: "urgent", sound: "default", tag: "call:call-1" } },
    } });
    expect((fcmMessage("tok", { ...message, urgent: false }).message as { android: { notification: { channel_id: string } } }).android.notification.channel_id).toBe("calls");
  });

  it("sends to every iPhone over APNs (sandbox for a development build), forgets a gone phone, and retries a temporary failure", async () => {
    const store = new InMemoryStore();
    const sandbox = { ...ios, token: randomBytes(32).toString("hex"), environment: "sandbox" as const };
    const gone = { ...ios, token: randomBytes(32).toString("hex") };
    for (const device of [ios, sandbox, gone]) await saveNativeDevice(store, "shop", device, now.toISOString());
    const apnsServer = fakeApns((request) => request.path.endsWith(gone.token) ? { status: 410, body: JSON.stringify({ reason: "Unregistered" }) } : { status: 200, body: "" });
    const sender = new NativePushSender({ store, clock, apns: apnsConfig, fcm: null, apnsTransport: apnsServer.transport });
    const result = await sender.send(ownerPushNotification({ tenantId: "shop", callId: "call-1", message, keyBase: "k1", now: now.toISOString() }));
    expect(result.providerReceipt).toMatch(/:2$/);
    expect(apnsServer.requests.map((item) => item.origin)).toEqual(["https://api.push.apple.com", "https://api.sandbox.push.apple.com", "https://api.push.apple.com"]);
    const first = apnsServer.requests[0]!;
    expect(first.path).toBe(`/3/device/${ios.token}`);
    expect(first.headers).toMatchObject({ "apns-topic": "co.callotto.app", "apns-push-type": "alert", "apns-priority": "10", "apns-collapse-id": "call:call-1" });
    expect(first.headers.authorization).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(JSON.parse(first.body)).toEqual(apnsPayload(message));
    expect((await listNativeDevices(store, "shop")).map((item) => item.token)).toEqual([ios.token, sandbox.token]);

    // A development build's token: production says BadDeviceToken, the sandbox takes it, and the phone is remembered as sandbox.
    const dev = { ...ios, token: randomBytes(32).toString("hex") };
    await saveNativeDevice(store, "shop", dev, now.toISOString());
    const devServer = fakeApns((request) => request.path.endsWith(dev.token) && request.origin === "https://api.push.apple.com" ? { status: 400, body: JSON.stringify({ reason: "BadDeviceToken" }) } : { status: 200, body: "" });
    const devSender = new NativePushSender({ store, clock, apns: apnsConfig, fcm: null, apnsTransport: devServer.transport });
    const one = ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "k-dev", now: now.toISOString(), destinationRef: `device:${nativeDeviceId(dev.token)}` });
    expect((await devSender.send(one)).providerReceipt).toMatch(/:1$/);
    expect(devServer.requests.map((item) => item.origin)).toEqual(["https://api.push.apple.com", "https://api.sandbox.push.apple.com"]);
    expect((await listNativeDevices(store, "shop")).find((item) => item.token === dev.token)?.environment).toBe("sandbox");
    await devSender.send(one);
    expect(devServer.requests.at(-1)!.origin).toBe("https://api.sandbox.push.apple.com");
    // A token neither APNs knows is forgotten.
    const junk = { ...ios, token: randomBytes(32).toString("hex") };
    await saveNativeDevice(store, "shop", junk, now.toISOString());
    const junkSender = new NativePushSender({ store, clock, apns: apnsConfig, fcm: null, apnsTransport: fakeApns(() => ({ status: 400, body: JSON.stringify({ reason: "BadDeviceToken" }) })).transport });
    await junkSender.send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "k-junk", now: now.toISOString(), destinationRef: `device:${nativeDeviceId(junk.token)}` }));
    expect((await listNativeDevices(store, "shop")).some((item) => item.token === junk.token)).toBe(false);

    const busy = new NativePushSender({ store, clock, apns: apnsConfig, fcm: null, apnsTransport: fakeApns(() => ({ status: 503, body: JSON.stringify({ reason: "ServiceUnavailable" }) })).transport });
    await expect(busy.send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "k2", now: now.toISOString() }))).rejects.toThrow("APNs HTTP 503 ServiceUnavailable");
    expect(await listNativeDevices(store, "shop")).toHaveLength(3);
  });

  it("sends to Android over FCM v1 with a cached Google token, and forgets an unregistered phone", async () => {
    const store = new InMemoryStore();
    const stale = { ...android, token: `${android.token.slice(0, -4)}zzzz` };
    await saveNativeDevice(store, "shop", android, now.toISOString());
    await saveNativeDevice(store, "shop", stale, now.toISOString());
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "synthetic-google-access", expires_in: 3_600 });
      const body = JSON.parse(String(init?.body)) as { message: { token: string } };
      if (body.message.token === stale.token) return Response.json({ error: { status: "NOT_FOUND", message: "Requested entity was not found.", details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 });
      return Response.json({ name: "projects/callotto-test/messages/1" });
    }) as unknown as typeof fetch;
    const sender = new NativePushSender({ store, clock, apns: null, fcm: fcmConfig, fetcher });
    expect((await sender.send(ownerPushNotification({ tenantId: "shop", callId: "call-1", message, keyBase: "k1", now: now.toISOString() }))).providerReceipt).toMatch(/:1$/);
    await sender.send(ownerPushNotification({ tenantId: "shop", callId: "call-1", message, keyBase: "k2", now: now.toISOString() }));
    expect(calls.filter((item) => item.url.includes("oauth2")).length).toBe(1);
    const send = calls.find((item) => item.url.includes("fcm.googleapis.com"))!;
    expect(send.url).toBe("https://fcm.googleapis.com/v1/projects/callotto-test/messages:send");
    expect((send.init?.headers as Record<string, string>).authorization).toBe("Bearer synthetic-google-access");
    expect((await listNativeDevices(store, "shop")).map((item) => item.token)).toEqual([android.token]);
  });

  it("skips a platform it has no credentials for, sends one phone only for device:{id}, and runs beside web push", async () => {
    const store = new InMemoryStore();
    await saveNativeDevice(store, "shop", ios, now.toISOString());
    await saveNativeDevice(store, "shop", android, now.toISOString());
    const apnsServer = fakeApns();
    const sender = new NativePushSender({ store, clock, apns: apnsConfig, fcm: null, apnsTransport: apnsServer.transport });
    expect((await sender.send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "k", now: now.toISOString() }))).providerReceipt).toMatch(/:1$/);
    const one = await sender.send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "k3", now: now.toISOString(), destinationRef: `device:${nativeDeviceId(ios.token)}` }));
    expect(one.providerReceipt).toMatch(/:1$/);
    expect((await sender.send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "k4", now: now.toISOString(), destinationRef: "device:0000000000000000" }))).providerReceipt).toMatch(/:none$/);
    // Fan-out: the web sender failing still lets the app phones get it, and the notification retries.
    const web = { send: vi.fn(async () => { throw new Error("Web push failed (0 delivered): push service HTTP 500"); }) };
    const before = apnsServer.requests.length;
    await expect(new PushFanout([web, sender]).send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "k5", now: now.toISOString() }))).rejects.toThrow("Web push failed");
    expect(apnsServer.requests.length).toBe(before + 1);
    const ok = await new PushFanout([{ send: async () => ({ providerReceipt: "push:x:0" }) }, sender]).send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "k6", now: now.toISOString() }));
    expect(ok.providerReceipt).toMatch(/^push:x:0 native:.+:1$/);
  });

  it("queues a push for every lead when the shop's only phone is the app, and none while the app's push is off", async () => {
    const make = async (nativePush: { ios: boolean; android: boolean }) => {
      const store = new InMemoryStore();
      const tenantId = `shop_${randomUUID().slice(0, 6)}`;
      await store.createOwnerWorkspace({
        account: { id: randomUUID(), tenantId, email: `${tenantId}@example.test`, displayName: "Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() },
        config: { ...createDemoConfig(tenantId), ownerNotificationRefs: [], ownerRealtimeSmsEnabled: false },
        ownerPhone: "+15555550100",
      });
      await saveNativeDevice(store, tenantId, ios, now.toISOString());
      const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example", { nativePush });
      await service.finalize({
        webhookEventId: `end:${tenantId}`, tenantId, providerCallId: `native-${tenantId}`, fromNumber: "+15555550142", startedAt: "2026-12-02T21:50:00.000Z", endedAt: now.toISOString(), durationSeconds: 95,
        fields: { callerName: "Maria Gonzalez", companyName: null, callbackNumber: "+15555550142", address: "41 Palm Ave, Sarasota, FL", serviceCategory: "HVAC repair", serviceCategoryConfidence: 0.9, problemDescription: "AC not cooling", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9 },
        transcript: "Synthetic", recordingUrl: null, consentState: "disclosed",
      });
      return [...store.notifications.values()].filter((item) => item.channel === "push");
    };
    const on = await make({ ios: true, android: false });
    expect(on).toHaveLength(1);
    expect(JSON.parse(on[0]!.body)).toMatchObject({ title: "New call - Maria", url: expect.stringMatching(/^\/app\/calls\//) });
    expect(await make({ ios: false, android: false })).toHaveLength(0);
    // An Android-only server never counts an iPhone it can't reach.
    expect(await make({ ios: false, android: true })).toHaveLength(0);
  });

  it("checks the push settings at start-up without ever echoing a key", () => {
    const base = { ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz" };
    expect(() => demoEnvironment({ ...base, APNS_KEY_ID: "ABC123DEFG" })).toThrow("must be configured together");
    const secret = "-----BEGIN PRIVATE KEY-----\nTHIS-IS-NOT-A-KEY-1234567890-abcdefghijklmnopqrstuvwxyz\n-----END PRIVATE KEY-----";
    let message = "";
    try {
      demoEnvironment({ ...base, APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: secret });
    } catch (error) {
      message = error instanceof Error ? error.message : "";
    }
    expect(message).toBe("APNS_PRIVATE_KEY is not a readable private key");
    expect(() => demoEnvironment({ ...base, APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: google.pem })).toThrow("must be an EC private key");
    expect(() => demoEnvironment({ ...base, FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: "callotto-test", note: "no client email or key in this one" }) })).toThrow("needs project_id, client_email and private_key");
    // Literal \n (one-line env vars) and base64 of the .p8 file both work.
    const env = demoEnvironment({ ...base, PUSH_ENABLED: "true", APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: apns.pem.replace(/\n/g, "\\n"), FCM_SERVICE_ACCOUNT_JSON: Buffer.from(serviceAccount).toString("base64") });
    expect(env.PUSH_ENABLED).toBe(true);
    expect(demoEnvironment({ ...base, APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: Buffer.from(apns.pem).toString("base64") }).PUSH_ENABLED).toBe(false);
  });

  it("talks HTTP/2 the way APNs needs (one session, status and body back)", async () => {
    const h2 = createHttp2Server();
    const seen: Array<{ path: string; topic: string; body: string }> = [];
    h2.on("stream", (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
      let body = "";
      stream.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      stream.on("end", () => {
        seen.push({ path: String(headers[":path"]), topic: String(headers["apns-topic"]), body });
        stream.respond({ ":status": seen.length === 1 ? 200 : 410 });
        stream.end(seen.length === 1 ? "" : JSON.stringify({ reason: "Unregistered" }));
      });
    });
    await new Promise<void>((resolve) => h2.listen(0, "127.0.0.1", resolve));
    const port = (h2.address() as { port: number }).port;
    const transport = http2Transport();
    try {
      const request = { origin: `http://127.0.0.1:${port}`, headers: { "apns-topic": "co.callotto.app" }, body: "{\"aps\":{}}" };
      expect(await transport({ ...request, path: "/3/device/abc" })).toEqual({ status: 200, body: "" });
      expect(await transport({ ...request, path: "/3/device/def" })).toEqual({ status: 410, body: "{\"reason\":\"Unregistered\"}" });
      expect(seen).toEqual([{ path: "/3/device/abc", topic: "co.callotto.app", body: "{\"aps\":{}}" }, { path: "/3/device/def", topic: "co.callotto.app", body: "{\"aps\":{}}" }]);
    } finally {
      transport.close();
      await new Promise<void>((resolve) => h2.close(() => resolve()));
    }
  });

  it("serves the app-link files only when the app's identity is set", () => {
    expect(appLinkFiles({ OWNER_APP_APPLE_ID: undefined, OWNER_APP_ANDROID_PACKAGE: undefined, OWNER_APP_ANDROID_SHA256: undefined })).toEqual({ apple: null, android: null });
    const fingerprint = Array.from({ length: 32 }, () => "AB").join(":");
    const files = appLinkFiles({ OWNER_APP_APPLE_ID: "3D8C673T25.co.callotto.app", OWNER_APP_ANDROID_PACKAGE: "co.callotto.app", OWNER_APP_ANDROID_SHA256: fingerprint });
    expect(files.apple).toEqual({
      applinks: { details: [{ appIDs: ["3D8C673T25.co.callotto.app"], components: [{ "/": "/login/link" }, { "/": "/app/calls/*" }] }] },
      webcredentials: { apps: ["3D8C673T25.co.callotto.app"] },
    });
    expect(files.android).toEqual([expect.objectContaining({ target: { namespace: "android_app", package_name: "co.callotto.app", sha256_cert_fingerprints: [fingerprint] } })]);
  });

  it("registers the app's phone with a confirmation push to it, keeps the app signed in, and stays off without PUSH_ENABLED", async () => {
    const start = async (overrides: Record<string, string>) => {
      const store = new InMemoryStore();
      await store.saveConfig(createDemoConfig());
      const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", ...overrides });
      server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined }));
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      const base = `http://127.0.0.1:${address.port}`;
      const email = `owner-${randomUUID().slice(0, 6)}@push.example`;
      const signup = await fetch(`${base}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Gulf Air", email, password: "synthetic-password-42", consent: "yes", phone: "9415550199" }) });
      const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
      return { store, env, base, cookie, email };
    };
    const app = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 CallOttoApp/1.0";

    // Off by default: the dashboard is exactly as before and registering is refused.
    const off = await start({});
    const offDashboard = await (await fetch(`${off.base}/api/app/dashboard`, { headers: { cookie: off.cookie } })).json() as { csrf: string; push: unknown };
    expect(offDashboard.push).toEqual({ publicKey: null, devices: 0 });
    const refused = await fetch(`${off.base}/api/app/push/native/register`, { method: "POST", headers: { cookie: off.cookie, "content-type": "application/json", "x-csrf-token": offDashboard.csrf }, body: JSON.stringify({ platform: "ios", token: ios.token }) });
    expect(refused.status).toBe(404);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;

    const on = await start({ PUSH_ENABLED: "true", APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: apns.pem });
    const first = await fetch(`${on.base}/api/app/dashboard`, { headers: { cookie: on.cookie, "user-agent": app } });
    const dashboard = await first.json() as { csrf: string; push: { devices: number; native: { ios: boolean; android: boolean } } };
    expect(dashboard.push).toEqual({ publicKey: null, devices: 0, native: { ios: true, android: false } });
    // The app's session is renewed to 30 days with the same CSRF token; the web's is left alone.
    const renewed = first.headers.getSetCookie().find((item) => item.startsWith("afo_owner="))!;
    expect(renewed).toContain(`Max-Age=${OWNER_APP_SESSION_TTL_SECONDS}`);
    const session = verifyOwnerSession(decodeURIComponent(renewed.split(";")[0]!.slice("afo_owner=".length)), on.env.SESSION_SIGNING_KEY!, now.getTime())!;
    expect(session.csrf).toBe(dashboard.csrf);
    expect(session.expiresAt).toBe(now.getTime() + OWNER_APP_SESSION_TTL_SECONDS * 1_000);
    expect(session.signedInAt).toBeLessThanOrEqual(now.getTime());
    expect((await fetch(`${on.base}/api/app/dashboard`, { headers: { cookie: on.cookie } })).headers.getSetCookie()).toEqual([]);

    const post = (path: string, body: unknown, csrf = dashboard.csrf) => fetch(`${on.base}${path}`, { method: "POST", headers: { cookie: on.cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(body) });
    expect((await post("/api/app/push/native/register", { platform: "ios", token: ios.token }, "forged")).status).toBe(403);
    expect((await post("/api/app/push/native/register", { platform: "ios", token: "nope" })).status).toBe(400);
    expect((await post("/api/app/push/native/register", { platform: "android", token: android.token })).status).toBe(404);
    const saved = await post("/api/app/push/native/register", { platform: "ios", token: ios.token, environment: "sandbox" });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ on: true, devices: 1 });
    // Opening the app again re-registers the same phone without a second welcome, and keeps its sandbox.
    await post("/api/app/push/native/register", { platform: "ios", token: ios.token });
    const account = (await on.store.getOwnerAccountByEmail(on.email))!;
    const welcomes = [...on.store.notifications.values()].filter((item) => item.channel === "push" && item.tenantId === account.tenantId);
    expect(welcomes).toHaveLength(1);
    expect(welcomes[0]!.destinationRef).toBe(`device:${nativeDeviceId(ios.token)}`);
    expect(JSON.parse(welcomes[0]!.body)).toMatchObject({ title: "Call alerts are on", url: "/app" });
    const apnsServer = fakeApns();
    const result = await new OutboxWorker(on.store, new NativePushSender({ store: on.store, clock, apns: apnsConfig, fcm: null, apnsTransport: apnsServer.transport }), clock).runOnce();
    expect(result.sent).toBeGreaterThanOrEqual(1);
    expect(apnsServer.requests.map((item) => item.origin)).toEqual(["https://api.sandbox.push.apple.com"]);

    const gone = await post("/api/app/push/native/unregister", { token: ios.token });
    expect(await gone.json()).toEqual({ on: false, devices: 0 });
    expect(await listNativeDevices(on.store, account.tenantId)).toEqual([]);
  });
});
