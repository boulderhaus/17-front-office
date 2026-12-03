import { generateKeyPairSync, randomBytes, randomUUID, verify } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createServer as createHttp2Server, type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import {
  apnsJwt, apnsPayload, eligibleNativeDevices, markSessionSignedOut, ownerSessionKey, revokeNativeDevice, fcmMessage, googleAssertion, http2Transport, listNativeDevices, lockScreenMessage, nativeDeviceId,
  nativePushPlatforms, nativePushStatus, NativePushSender, parseNativeDevice, PushFanout, readNativeBinding, registerNativeDevice, removeAccountPushDevices,
  saveNativeDevice, type ApnsRequest, type ApnsResponse, type NativePlatform,
} from "../src/adapters/native-push.js";
import { OutboxWorker } from "../src/application/outbox-worker.js";
import { CallService } from "../src/application/call-service.js";
import { ownerPushNotification } from "../src/application/owner-alerts.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { appLinkFiles, appLinkProblems } from "../src/http/app-links.js";
import { TeamService } from "../src/application/team-service.js";
import { listPushSubscriptions, parsePushSubscription, savePushSubscription } from "../src/adapters/web-push.js";
import { createECDH } from "node:crypto";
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

/** One shop with its owner, as sign-up makes it. Returns the owner's account id. */
async function makeShop(store: InMemoryStore, tenantId = "shop"): Promise<string> {
  const accountId = randomUUID();
  await store.createOwnerWorkspace({
    account: { id: accountId, tenantId, email: `${tenantId}-${accountId.slice(0, 6)}@example.test`, displayName: "Owner", passwordHash: "synthetic", role: "owner", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() },
    config: { ...createDemoConfig(tenantId), ownerNotificationRefs: [], ownerRealtimeSmsEnabled: false },
    ownerPhone: "+15555550100",
  });
  return accountId;
}

async function addTeammate(store: InMemoryStore, tenantId: string): Promise<string> {
  const id = randomUUID();
  await store.createTeamAccount({ id, tenantId, email: `mate-${id.slice(0, 6)}@example.test`, displayName: "Mate", passwordHash: "synthetic", role: "member", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString() });
  return id;
}

/** What POST /api/app/push/native/register does for a signed-in account. */
async function register(store: InMemoryStore, tenantId: string, accountId: string, device: { platform: NativePlatform; token: string; environment: "production" | "sandbox" }, at = now): Promise<void> {
  const sessionVersion = (await store.getOwnerAccountById(accountId))?.sessionVersion ?? 0;
  await registerNativeDevice(store, { tenantId, accountId, sessionVersion, now: at.toISOString(), keepEnvironment: false, device: { platform: device.platform, token: device.token, environment: device.environment }, session: { accountId, csrf: `csrf-${accountId}` } });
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
    expect(apnsPayload(message)).toEqual({ aps: { alert: { title: "Urgent call", body: "Tap to see the call and call back." }, sound: "default", "interruption-level": "time-sensitive", "thread-id": "calls" }, url: "/app/calls/call-1" });
    expect(apnsPayload({ ...message, urgent: false, tag: "push-welcome" }).aps).toMatchObject({ "interruption-level": "active", "thread-id": "account" });
    expect(fcmMessage("tok", message)).toEqual({ message: {
      token: "tok", notification: { title: "Urgent call", body: "Tap to see the call and call back." }, data: { url: "/app/calls/call-1", tag: "call:call-1" },
      android: { priority: "HIGH", ttl: "3600s", collapse_key: "call:call-1", notification: { channel_id: "urgent", sound: "default", tag: "call:call-1" } },
    } });
    expect((fcmMessage("tok", { ...message, urgent: false }).message as { android: { notification: { channel_id: string } } }).android.notification.channel_id).toBe("calls");
  });

  it("never puts a caller's name, street or problem on the lock screen; the kind of call is enough, and an emergency reads as one", () => {
    const caller = { title: "New call - Maria", body: "AC not cooling · 41 Palm Ave, Sarasota", url: "/app/calls/call-1", tag: "call:call-1", urgent: false };
    expect(lockScreenMessage(caller)).toMatchObject({ title: "New call - needs a callback", body: "Tap to see the call.", url: "/app/calls/call-1" });
    expect(lockScreenMessage({ ...caller, title: "URGENT - Maria wants you", urgent: true })).toMatchObject({ title: "Urgent call", urgent: true });
    expect(lockScreenMessage({ ...caller, title: "URGENT - gas smell at Maria's", urgent: true, level: "emergency" })).toMatchObject({ title: "Emergency call - call now", urgent: true });
    expect(lockScreenMessage({ ...caller, tag: "call-update:call-1" })).toMatchObject({ title: "Call update" });
    expect(lockScreenMessage({ title: "Dana has the emergency", body: "Maria · gas smell", url: "/app/calls/call-1", tag: "call-backup:call-1" })).toMatchObject({ title: "Your backup has the emergency", body: "Tap to see the call." });
    // No caller data in these: they pass through as written.
    const welcome = { title: "Call alerts are on", body: "You’ll get an alert like this for every new call.", url: "/app", tag: "push-welcome" };
    expect(lockScreenMessage(welcome)).toEqual(welcome);
    for (const shown of [apnsPayload({ ...caller, level: "emergency", urgent: true }), fcmMessage("tok", caller)]) {
      const text = JSON.stringify(shown);
      for (const detail of ["Maria", "Palm", "Sarasota", "AC not cooling", "gas"]) expect(text, detail).not.toContain(detail);
    }
    const emergency = apnsPayload({ ...caller, level: "emergency" }) as { aps: Record<string, unknown> };
    expect(emergency.aps["interruption-level"]).toBe("time-sensitive");
    expect(((fcmMessage("tok", { ...caller, level: "emergency" }).message as { android: { priority: string; notification: { channel_id: string } } }).android)).toMatchObject({ priority: "HIGH", notification: { channel_id: "urgent" } });
  });

  it("binds each phone to one account and one shop: the newest sign-in on it owns its alerts", async () => {
    const store = new InMemoryStore();
    const first = await makeShop(store, "shop_a");
    const second = await makeShop(store, "shop_b");
    await register(store, "shop_a", first, ios);
    await register(store, "shop_b", second, ios);
    expect(await readNativeBinding(store, nativeDeviceId(ios.token))).toEqual({ tenantId: "shop_b", accountId: second });
    expect(await listNativeDevices(store, "shop_a")).toEqual([]);
    const apnsServer = fakeApns();
    const sender = new NativePushSender({ store, clock, apns: apnsConfig, fcm: null, apnsTransport: apnsServer.transport });
    expect((await sender.send(ownerPushNotification({ tenantId: "shop_a", callId: null, message, keyBase: "a", now: now.toISOString() }))).providerReceipt).toMatch(/:none$/);
    expect((await sender.send(ownerPushNotification({ tenantId: "shop_b", callId: null, message, keyBase: "b", now: now.toISOString() }))).providerReceipt).toMatch(/:1$/);
    // An old list entry the move didn't clean (a crash between the two writes) still gets nothing: the binding decides.
    await saveNativeDevice(store, "shop_a", { ...ios, accountId: first }, now.toISOString());
    expect(await eligibleNativeDevices(store, "shop_a", await listNativeDevices(store, "shop_a"), now)).toEqual([]);
    // A teammate signing in on the owner's phone in the same shop takes it over too.
    const mate = await addTeammate(store, "shop_b");
    await register(store, "shop_b", mate, ios);
    expect((await listNativeDevices(store, "shop_b")).map((item) => item.accountId)).toEqual([mate]);
  });

  it("checks the account at every send: a removed teammate, a 'Sign out everywhere' or an expired session gets nothing", async () => {
    const store = new InMemoryStore();
    const owner = await makeShop(store);
    const mate = await addTeammate(store, "shop");
    const matePhone = { ...ios, token: randomBytes(32).toString("hex") };
    await register(store, "shop", owner, ios);
    await register(store, "shop", mate, matePhone);
    const eligible = async (at = now) => (await eligibleNativeDevices(store, "shop", await listNativeDevices(store, "shop"), at)).map((item) => item.accountId).sort();
    expect(await eligible()).toEqual([owner, mate].sort());
    // Suspended without the cleanup (any path): the send-time check alone stops it.
    await store.updateOwnerAccountStatus(mate, "suspended", now.toISOString());
    expect(await eligible()).toEqual([owner]);
    await store.updateOwnerAccountStatus(mate, "active", now.toISOString());
    // Sign out everywhere bumps the session version.
    await store.revokeOwnerSessions(owner, now.toISOString());
    expect(await eligible()).toEqual([mate]);
    // Thirty days without the app registering: its session is over.
    expect(await eligible(new Date(now.getTime() + 31 * 24 * 60 * 60_000))).toEqual([]);
  });

  it("forgets a removed teammate's phones (app and browser) on removal and on reclaim", async () => {
    const store = new InMemoryStore();
    const owner = await makeShop(store);
    const mate = await addTeammate(store, "shop");
    const ownerPhone = { ...ios, token: randomBytes(32).toString("hex") };
    await register(store, "shop", owner, ownerPhone);
    await register(store, "shop", mate, ios);
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const browser = parsePushSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/mate-laptop", keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } })!;
    await savePushSubscription(store, "shop", { ...browser, accountId: mate }, now.toISOString());
    await removeAccountPushDevices(store, "shop", mate);
    expect((await listNativeDevices(store, "shop")).map((item) => item.token)).toEqual([ownerPhone.token]);
    expect(await readNativeBinding(store, nativeDeviceId(ios.token))).toBeNull();
    expect(await listPushSubscriptions(store, "shop")).toEqual([]);
    // Reclaim removes every teammate, phones included.
    const other = await addTeammate(store, "shop");
    await register(store, "shop", other, ios);
    await new TeamService(store, clock).reclaim("shop");
    expect((await listNativeDevices(store, "shop")).map((item) => item.accountId)).toEqual([owner]);
  });

  it("sends to every iPhone over APNs (sandbox for a development build), forgets a gone phone, and retries a temporary failure", async () => {
    const store = new InMemoryStore();
    const sandbox = { ...ios, token: randomBytes(32).toString("hex"), environment: "sandbox" as const };
    const gone = { ...ios, token: randomBytes(32).toString("hex") };
    const owner = await makeShop(store);
    for (const device of [ios, sandbox, gone]) await register(store, "shop", owner, device);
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
    await register(store, "shop", owner, dev);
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
    await register(store, "shop", owner, junk);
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
    const owner = await makeShop(store);
    await register(store, "shop", owner, android);
    await register(store, "shop", owner, stale);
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
    const owner = await makeShop(store);
    await register(store, "shop", owner, ios);
    await register(store, "shop", owner, android);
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
      await register(store, tenantId, await makeShop(store, tenantId), ios);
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

  it("never stops the server over push settings: off unless PUSH_ENABLED, and a bad credential turns that platform off", () => {
    const base = { ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz" };
    const secret = "-----BEGIN PRIVATE KEY-----\nTHIS-IS-NOT-A-KEY-1234567890-abcdefghijklmnopqrstuvwxyz\n-----END PRIVATE KEY-----";
    // PUSH_ENABLED unset: partial, malformed and unreadable settings all load; nothing is read, nothing is on.
    for (const overrides of [
      { APNS_KEY_ID: "ABC123DEFG" },
      { APNS_KEY_ID: "not-a-key-id", APNS_TEAM_ID: "x", APNS_PRIVATE_KEY: secret },
      { FCM_SERVICE_ACCOUNT_JSON: "{not json" },
      { OWNER_APP_APPLE_ID: "nope", OWNER_APP_ANDROID_PACKAGE: "co.callotto.app" },
    ]) {
      const env = demoEnvironment({ ...base, ...overrides });
      expect(nativePushPlatforms(env)).toEqual({ ios: false, android: false });
      expect(nativePushStatus(env).problems).toEqual([]);
    }
    // PUSH_ENABLED on: each broken platform is off and says why, without the key in the words.
    const status = (overrides: Record<string, string>) => nativePushStatus(demoEnvironment({ ...base, PUSH_ENABLED: "true", ...overrides }));
    expect(status({ APNS_KEY_ID: "ABC123DEFG" })).toMatchObject({ ios: null, problems: ["APNs off: APNS_KEY_ID, APNS_TEAM_ID and APNS_PRIVATE_KEY must all be set"] });
    const unreadable = status({ APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: secret });
    expect(unreadable.problems).toEqual(["APNs off: APNS_PRIVATE_KEY is not a readable private key"]);
    expect(JSON.stringify(unreadable.problems)).not.toContain("THIS-IS-NOT-A-KEY");
    expect(status({ APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: google.pem }).problems).toEqual(["APNs off: APNS_PRIVATE_KEY must be an EC private key"]);
    expect(status({ APNS_KEY_ID: "lower", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: apns.pem }).problems).toEqual(["APNs off: APNS_KEY_ID must be the 10-character key id"]);
    expect(status({ FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: "callotto-test" }) }).problems).toEqual(["FCM off: FCM_SERVICE_ACCOUNT_JSON needs project_id, client_email and private_key"]);
    expect(status({ FCM_SERVICE_ACCOUNT_JSON: "{not json" }).problems).toEqual(["FCM off: FCM_SERVICE_ACCOUNT_JSON must be a Google service account JSON"]);
    expect(status({}).problems).toEqual(["PUSH_ENABLED is on but neither APNs nor FCM credentials are set"]);
    // One platform broken never takes the other down.
    const mixed = status({ APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: secret, FCM_SERVICE_ACCOUNT_JSON: serviceAccount });
    expect({ ios: mixed.ios !== null, android: mixed.android !== null }).toEqual({ ios: false, android: true });
    // Literal \n (one-line env vars) and base64 of the .p8 file both work.
    const env = demoEnvironment({ ...base, PUSH_ENABLED: "true", APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: apns.pem.replace(/\n/g, "\\n"), FCM_SERVICE_ACCOUNT_JSON: Buffer.from(serviceAccount).toString("base64") });
    expect(nativePushPlatforms(env)).toEqual({ ios: true, android: true });
    expect(nativePushPlatforms(demoEnvironment({ ...base, PUSH_ENABLED: "true", APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: Buffer.from(apns.pem).toString("base64") }))).toEqual({ ios: true, android: false });
    // App links: a malformed value serves nothing and is reported, never fatal.
    const links = demoEnvironment({ ...base, OWNER_APP_APPLE_ID: "nope", OWNER_APP_ANDROID_PACKAGE: "co.callotto.app" });
    expect(appLinkFiles(links)).toEqual({ apple: null, android: null });
    expect(appLinkProblems(links)).toHaveLength(2);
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

    // Signing out on the phone revokes it in the same request that clears the session: no second call to lose.
    const again = await post("/api/app/push/native/register", { platform: "ios", token: ios.token });
    const deviceCookie = again.headers.getSetCookie().find((item) => item.startsWith("afo_app_device="))!;
    expect(deviceCookie).toContain(`afo_app_device=${nativeDeviceId(ios.token)}`);
    expect(deviceCookie).toContain("HttpOnly");
    expect(await listNativeDevices(on.store, account.tenantId)).toHaveLength(1);
    const out = await fetch(`${on.base}/logout`, { redirect: "manual", headers: { cookie: `${on.cookie}; ${deviceCookie.split(";")[0]}`, "user-agent": app } });
    expect(out.headers.get("location")).toBe("/login");
    expect(out.headers.getSetCookie().some((item) => item.startsWith("afo_app_device=;"))).toBe(true);
    expect(out.headers.getSetCookie().some((item) => item.startsWith("afo_owner=;"))).toBe(true);
    expect(await listNativeDevices(on.store, account.tenantId)).toEqual([]);
    expect(await readNativeBinding(on.store, nativeDeviceId(ios.token))).toBeNull();
  });

  it("removing a teammate from the app stops their phone's alerts at once", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUSH_ENABLED: "true", APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: apns.pem });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const email = `owner-${randomUUID().slice(0, 6)}@push.example`;
    const signup = await fetch(`${base}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Gulf Air", email, password: "synthetic-password-42", consent: "yes", phone: "9415550199" }) });
    const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const { csrf } = await (await fetch(`${base}/api/app/dashboard`, { headers: { cookie } })).json() as { csrf: string };
    const owner = (await store.getOwnerAccountByEmail(email))!;
    const mate = await addTeammate(store, owner.tenantId);
    await register(store, owner.tenantId, mate, ios);
    expect(await listNativeDevices(store, owner.tenantId)).toHaveLength(1);
    const removed = await fetch(`${base}/api/app/team/remove`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ accountId: mate }) });
    expect(removed.status).toBe(200);
    expect(await listNativeDevices(store, owner.tenantId)).toEqual([]);
    expect(await readNativeBinding(store, nativeDeviceId(ios.token))).toBeNull();
  });

  it("signs a phone out only once its alerts are off: the revoke is retried, then marked, and the cookies wait for it", async () => {
    /** A store whose writes for some push records fail (a database blip during sign-out). */
    class FlakyStore extends InMemoryStore {
      failing = new Set<string>();
      failOnce = new Set<string>();
      private blip(provider: string): void {
        if (this.failOnce.delete(provider) || this.failing.has(provider)) throw new Error("database unavailable");
      }
      override async deleteIntegrationSecret(tenantId: string, provider: string, key: string): Promise<void> {
        this.blip(provider);
        return super.deleteIntegrationSecret(tenantId, provider, key);
      }
      override async saveIntegrationSecret(tenantId: string, provider: string, key: string, value: string): Promise<void> {
        this.blip(provider);
        return super.saveIntegrationSecret(tenantId, provider, key, value);
      }
    }
    const store = new FlakyStore();
    await store.saveConfig(createDemoConfig());
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUSH_ENABLED: "true", APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: apns.pem });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const email = `owner-${randomUUID().slice(0, 6)}@push.example`;
    const signup = await fetch(`${base}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Gulf Air", email, password: "synthetic-password-42", consent: "yes", phone: "9415550199" }) });
    const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const account = (await store.getOwnerAccountByEmail(email))!;
    const phones = [ios, { ...ios, token: randomBytes(32).toString("hex") }, { ...ios, token: randomBytes(32).toString("hex") }];
    for (const phone of phones) await register(store, account.tenantId, account.id, phone);
    const logout = (phone: typeof ios) => fetch(`${base}/logout`, { redirect: "manual", headers: { cookie: `${cookie}; afo_app_device=${nativeDeviceId(phone.token)}`, "user-agent": "Mozilla/5.0 (iPhone) CallOttoApp/1.0" } });
    const sendable = async () => (await eligibleNativeDevices(store, account.tenantId, await listNativeDevices(store, account.tenantId), now)).map((item) => item.token);

    // One failed write: the retry finishes the revoke, then the cookies go.
    store.failOnce.add("push-device");
    const first = await logout(phones[0]!);
    expect(first.status).toBe(303);
    expect(first.headers.getSetCookie().some((item) => item.startsWith("afo_owner=;"))).toBe(true);
    expect(await sendable()).not.toContain(phones[0]!.token);

    // The revoke keeps failing: a durable "revoked at" goes on the phone instead, which every send honors.
    store.failing = new Set(["push", "push-device"]);
    const second = await logout(phones[1]!);
    expect(second.status).toBe(303);
    store.failing = new Set();
    expect((await listNativeDevices(store, account.tenantId)).map((item) => item.token)).toContain(phones[1]!.token);
    expect(await sendable()).not.toContain(phones[1]!.token);
    // Signing in again on that phone clears the mark.
    await register(store, account.tenantId, account.id, phones[1]!, new Date(now.getTime() + 60_000));
    expect(await eligibleNativeDevices(store, account.tenantId, await listNativeDevices(store, account.tenantId), new Date(now.getTime() + 60_000))).toEqual(expect.arrayContaining([expect.objectContaining({ token: phones[1]!.token })]));

    // Nothing can be written: no sign-out at all. The session and the phone stay as they were; the owner tries again.
    store.failing = new Set(["push", "push-device", "push-device-revoked"]);
    const third = await logout(phones[2]!);
    expect(third.status).toBe(503);
    expect(third.headers.getSetCookie()).toEqual([]);
    store.failing = new Set();
    expect(await sendable()).toContain(phones[2]!.token);
  });

  it("never lets a registration still in flight switch a signed-out phone back on (review round 3)", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUSH_ENABLED: "true", APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "3D8C673T25", APNS_PRIVATE_KEY: apns.pem });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: () => undefined }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const email = `owner-${randomUUID().slice(0, 6)}@push.example`;
    const signup = await fetch(`${base}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Gulf Air", email, password: "synthetic-password-42", consent: "yes", phone: "9415550199" }) });
    const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const { csrf } = await (await fetch(`${base}/api/app/dashboard`, { headers: { cookie } })).json() as { csrf: string };
    const account = (await store.getOwnerAccountByEmail(email))!;
    const registerPhone = () => fetch(`${base}/api/app/push/native/register`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ platform: "ios", token: ios.token }) });
    const first = await registerPhone();
    expect(first.status).toBe(200);
    const deviceCookie = first.headers.getSetCookie().find((item) => item.startsWith("afo_app_device="))!.split(";")[0]!;
    // Sign out on the phone; then the registration that was still on its way lands with the old session.
    const out = await fetch(`${base}/logout`, { redirect: "manual", headers: { cookie: `${cookie}; ${deviceCookie}`, "user-agent": "Mozilla/5.0 (iPhone) CallOttoApp/1.0" } });
    expect(out.status).toBe(303);
    const late = await registerPhone();
    expect(late.status).toBe(401);
    expect(await listNativeDevices(store, account.tenantId)).toEqual([]);
    expect(await readNativeBinding(store, nativeDeviceId(ios.token))).toBeNull();
    // The same check holds inside the phone's lock, for a registration that was already past the route's door.
    const ownerId = await makeShop(store, "shop_late");
    await markSessionSignedOut(store, { accountId: ownerId, csrf: "csrf-of-the-ended-session" }, now.toISOString());
    const result = await registerNativeDevice(store, { tenantId: "shop_late", accountId: ownerId, sessionVersion: 0, now: now.toISOString(), keepEnvironment: false, device: { platform: "ios", token: ios.token, environment: "production" }, session: { accountId: ownerId, csrf: "csrf-of-the-ended-session" } });
    expect(result).toEqual({ known: false, signedOut: true });
    expect(await listNativeDevices(store, "shop_late")).toEqual([]);
  });

  it("checks each phone again right before its own send: one signed out mid-batch gets nothing (review round 3)", async () => {
    const store = new InMemoryStore();
    const owner = await makeShop(store);
    const phoneA = { ...ios, token: randomBytes(32).toString("hex") };
    const phoneB = { ...ios, token: randomBytes(32).toString("hex") };
    await register(store, "shop", owner, phoneA);
    await register(store, "shop", owner, phoneB);
    const sentTo: string[] = [];
    const transport = async (request: ApnsRequest): Promise<ApnsResponse> => {
      sentTo.push(request.path.split("/").pop()!);
      // While A's alert is going out, B signs out (its revoke completes before B's turn).
      if (sentTo.length === 1) await revokeNativeDevice(store, nativeDeviceId(phoneB.token));
      return { status: 200, body: "" };
    };
    const result = await new NativePushSender({ store, clock, apns: apnsConfig, fcm: null, apnsTransport: transport })
      .send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "batch", now: now.toISOString() }));
    expect(sentTo).toEqual([phoneA.token]);
    expect(result.providerReceipt).toMatch(/:1$/);
  });

  it("stops pushes to a phone whose sign-in ended, even when that logout never saw the phone's cookie (review round 4)", async () => {
    const store = new InMemoryStore();
    const owner = await makeShop(store);
    const session = { accountId: owner, csrf: "csrf-of-this-sign-in" };
    // The registration passed the session check and saved; the logout (no device cookie) lands right after.
    await registerNativeDevice(store, { tenantId: "shop", accountId: owner, sessionVersion: 0, now: now.toISOString(), keepEnvironment: false, device: { platform: "ios", token: ios.token, environment: "production" }, session });
    expect((await listNativeDevices(store, "shop"))[0]?.sessionKey).toMatch(/^[0-9a-f]{32}$/);
    const apnsServer = fakeApns();
    const sender = new NativePushSender({ store, clock, apns: apnsConfig, fcm: null, apnsTransport: apnsServer.transport });
    expect((await sender.send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "before", now: now.toISOString() }))).providerReceipt).toMatch(/:1$/);
    await markSessionSignedOut(store, session, now.toISOString());
    expect((await sender.send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "after", now: now.toISOString() }))).providerReceipt).toMatch(/:none$/);
    expect(apnsServer.requests).toHaveLength(1);
    // Signing in again on the phone (a new session) brings it back.
    await registerNativeDevice(store, { tenantId: "shop", accountId: owner, sessionVersion: 0, now: now.toISOString(), keepEnvironment: false, device: { platform: "ios", token: ios.token, environment: "production" }, session: { accountId: owner, csrf: "csrf-of-the-next-sign-in" } });
    expect((await sender.send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "again", now: now.toISOString() }))).providerReceipt).toMatch(/:1$/);
  });

  it("sends nothing to a phone row from before phones kept their sign-in, until the app registers again (review round 5)", async () => {
    const store = new InMemoryStore();
    const owner = await makeShop(store);
    await register(store, "shop", owner, ios);
    // The same row as an older build saved it: no sessionKey.
    const [row] = await listNativeDevices(store, "shop");
    const { sessionKey: _dropped, ...legacy } = row!;
    await store.saveIntegrationSecret("shop", "push", "native-devices", JSON.stringify([legacy]));
    expect(await eligibleNativeDevices(store, "shop", await listNativeDevices(store, "shop"), now)).toEqual([]);
    const apnsServer = fakeApns();
    const sender = new NativePushSender({ store, clock, apns: apnsConfig, fcm: null, apnsTransport: apnsServer.transport });
    expect((await sender.send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "legacy", now: now.toISOString() }))).providerReceipt).toMatch(/:none$/);
    expect(apnsServer.requests).toEqual([]);
    // The app's next open registers it again, with its session: back on.
    await register(store, "shop", owner, ios);
    expect((await sender.send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "legacy-2", now: now.toISOString() }))).providerReceipt).toMatch(/:1$/);
  });

  it("learning a sandbox token changes only the environment, never a newer sign-in on the phone (review round 5)", async () => {
    /** Signs the phone out and back in (a new session) the moment the send's lock on it is let go. */
    class RelogStore extends InMemoryStore {
      relog: (() => Promise<void>) | null = null;
      override async withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
        const result = await super.withLock(key, task);
        if (this.relog && key.startsWith("push-device:")) { const relog = this.relog; this.relog = null; await relog(); }
        return result;
      }
    }
    const store = new RelogStore();
    const owner = await makeShop(store);
    const devToken = randomBytes(32).toString("hex");
    const first = { accountId: owner, csrf: "csrf-first-sign-in" };
    const second = { accountId: owner, csrf: "csrf-second-sign-in" };
    await registerNativeDevice(store, { tenantId: "shop", accountId: owner, sessionVersion: 0, now: now.toISOString(), keepEnvironment: false, device: { platform: "ios", token: devToken, environment: "production" }, session: first });
    // A development build's token: production refuses it, the sandbox takes it.
    const apnsServer = fakeApns((request) => request.origin === "https://api.push.apple.com" ? { status: 400, body: JSON.stringify({ reason: "BadDeviceToken" }) } : { status: 200, body: "" });
    const sender = new NativePushSender({ store, clock, apns: apnsConfig, fcm: null, apnsTransport: apnsServer.transport });
    store.relog = async () => {
      await markSessionSignedOut(store, first, now.toISOString());
      await registerNativeDevice(store, { tenantId: "shop", accountId: owner, sessionVersion: 0, now: now.toISOString(), keepEnvironment: true, device: { platform: "ios", token: devToken, environment: "production" }, session: second });
    };
    expect((await sender.send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "dev", now: now.toISOString() }))).providerReceipt).toMatch(/:1$/);
    const [row] = await listNativeDevices(store, "shop");
    expect(row).toMatchObject({ environment: "sandbox", sessionKey: ownerSessionKey(second) });
    // The new sign-in keeps getting pushes, straight to the sandbox.
    const before = apnsServer.requests.length;
    expect((await sender.send(ownerPushNotification({ tenantId: "shop", callId: null, message, keyBase: "dev-2", now: now.toISOString() }))).providerReceipt).toMatch(/:1$/);
    expect(apnsServer.requests.slice(before).map((item) => item.origin)).toEqual(["https://api.sandbox.push.apple.com"]);
  });
});
