import { connect, type ClientHttp2Session } from "node:http2";
import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { withTimeout } from "../application/retry.js";
import type { OutboxNotification } from "../domain/models.js";
import { PLATFORM_TENANT_ID, type Clock, type NotificationPort, type Store } from "../ports.js";
import { listPushSubscriptions, removePushSubscriptions, type PushMessage } from "./web-push.js";

/**
 * Native push for the Call Otto phone app (Capacitor): APNs on iPhone, FCM on Android, no dependencies.
 * It rides the same "push" outbox notifications as web push, next to texts and emails, never instead of them.
 * Off unless PUSH_ENABLED=true and the platform's credentials are set.
 */

export type NativePlatform = "ios" | "android";
export type ApnsEnvironment = "production" | "sandbox";

export interface NativeDeviceRecord {
  platform: NativePlatform;
  token: string;
  /** iPhone only: a development build's token works only against APNs' sandbox. */
  environment: ApnsEnvironment;
  accountId: string;
  /** The account's session version when it registered: "Sign out everywhere" ends this phone's pushes too. */
  sv?: number;
  /** When the app last registered (it does on every start). */
  createdAt: string;
  /** The sign-in it registered under (ownerSessionKey): once that session signs out, no push reaches this phone. */
  sessionKey?: string;
}

/** One phone, one shop and one account: the newest sign-in on the phone owns its alerts. */
export interface NativeDeviceBinding { tenantId: string; accountId: string }

/**
 * A phone the app hasn't registered from in this long belongs to a session that has expired (the app's session
 * lasts 30 days from its last use, renewed as it registers), so it gets no pushes until someone signs in again.
 */
export const NATIVE_DEVICE_STALE_MS = 30 * 24 * 60 * 60_000;

export interface ApnsConfig { keyId: string; teamId: string; privateKey: string; bundleId: string }
export interface FcmConfig { projectId: string; clientEmail: string; privateKey: string }

const MAX_DEVICES = 10;
/** APNs device tokens: 32 bytes today, hex; Apple says they may grow, so allow up to 100 bytes. */
const APNS_TOKEN = /^[0-9a-fA-F]{64,200}$/;
/** FCM registration tokens: base64url-ish with a colon, about 160 characters. */
const FCM_TOKEN = /^[A-Za-z0-9_:-]{100,1000}$/;
const deviceSchema = z.object({
  platform: z.enum(["ios", "android"]),
  token: z.string().max(1_000),
  environment: z.enum(["production", "sandbox"]).optional(),
});

/** The app's registration, checked: a well-formed token for its platform. */
export function parseNativeDevice(value: unknown): { platform: NativePlatform; token: string; environment: ApnsEnvironment } | null {
  const parsed = deviceSchema.safeParse(value);
  if (!parsed.success) return null;
  const { platform, token } = parsed.data;
  if (platform === "ios" && APNS_TOKEN.test(token)) return { platform, token: token.toLowerCase(), environment: parsed.data.environment ?? "production" };
  if (platform === "android" && FCM_TOKEN.test(token)) return { platform, token, environment: "production" };
  return null;
}

/** Short, stable id for one phone, safe to log and use as a destination ("device:{id}"), same shape as web push. */
export function nativeDeviceId(token: string): string {
  return createHash("sha256").update(`native:${token}`).digest("hex").slice(0, 16);
}

export async function listNativeDevices(store: Store, tenantId: string): Promise<NativeDeviceRecord[]> {
  const raw = await store.getIntegrationSecret(tenantId, "push", "native-devices");
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value)
      ? value.filter((item): item is NativeDeviceRecord => (item?.platform === "ios" || item?.platform === "android") && typeof item?.token === "string")
      : [];
  } catch {
    return [];
  }
}

/** Add (or refresh) one phone in one shop's list. The newest ten phones per shop are kept. Use registerNativeDevice. */
export async function saveNativeDevice(store: Store, tenantId: string, device: Omit<NativeDeviceRecord, "createdAt">, now: string): Promise<void> {
  await store.withLock(`push-native:${tenantId}`, async () => {
    const others = (await listNativeDevices(store, tenantId)).filter((item) => item.token !== device.token);
    const next = [...others, { ...device, createdAt: now }].slice(-MAX_DEVICES);
    await store.saveIntegrationSecret(tenantId, "push", "native-devices", JSON.stringify(next));
  });
}

/**
 * A send learned which APNs this phone's token belongs to: change only that, on the phone's row as it is now (never
 * write back a whole row read earlier: a sign-in that happened since must keep its session). No row: nothing.
 */
export async function setNativeDeviceEnvironment(store: Store, tenantId: string, token: string, environment: ApnsEnvironment): Promise<void> {
  await store.withLock(`push-native:${tenantId}`, async () => {
    const current = await listNativeDevices(store, tenantId);
    const index = current.findIndex((item) => item.token === token);
    if (index < 0 || current[index]!.environment === environment) return;
    const next = current.map((item, at) => (at === index ? { ...item, environment } : item));
    await store.saveIntegrationSecret(tenantId, "push", "native-devices", JSON.stringify(next));
  });
}

export async function removeNativeDevices(store: Store, tenantId: string, tokens: string[]): Promise<void> {
  if (tokens.length === 0) return;
  await store.withLock(`push-native:${tenantId}`, async () => {
    const current = await listNativeDevices(store, tenantId);
    const next = current.filter((item) => !tokens.includes(item.token));
    if (next.length === current.length) return;
    if (next.length === 0) await store.deleteIntegrationSecret(tenantId, "push", "native-devices");
    else await store.saveIntegrationSecret(tenantId, "push", "native-devices", JSON.stringify(next));
  });
}

export async function readNativeBinding(store: Store, deviceId: string): Promise<NativeDeviceBinding | null> {
  const raw = await store.getIntegrationSecret(PLATFORM_TENANT_ID, "push-device", deviceId);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<NativeDeviceBinding>;
    return typeof value.tenantId === "string" && typeof value.accountId === "string" ? { tenantId: value.tenantId, accountId: value.accountId } : null;
  } catch {
    return null;
  }
}

/**
 * The app's registration: binds the phone's token to exactly this account and shop, atomically (one lock per
 * phone). Whoever signed in on the phone before, in this shop or another, stops getting its pushes: the binding
 * moves first, then the token leaves the earlier shop's list. keepEnvironment: a re-registration that didn't say
 * which APNs it is keeps what sending already learned (a development build's sandbox).
 * known: this account already had this phone (no second welcome).
 */
export async function registerNativeDevice(store: Store, input: {
  tenantId: string; accountId: string; sessionVersion: number; now: string; keepEnvironment: boolean;
  device: { platform: NativePlatform; token: string; environment: ApnsEnvironment };
  /**
   * The request's session, when there is one: a registration still in flight when that session signed out (GET
   * /logout) must not switch the phone's pushes back on. Checked under the phone's lock, the same lock the sign-out's
   * revoke takes, so the two can't interleave.
   */
  session: { accountId: string; csrf: string };
}): Promise<{ known: boolean; signedOut?: true }> {
  const id = nativeDeviceId(input.device.token);
  return store.withLock(`push-device:${id}`, async () => {
    if (await sessionSignedOut(store, input.session)) return { known: false, signedOut: true as const };
    const previous = await readNativeBinding(store, id);
    await store.saveIntegrationSecret(PLATFORM_TENANT_ID, "push-device", id, JSON.stringify({ tenantId: input.tenantId, accountId: input.accountId } satisfies NativeDeviceBinding));
    // Signed in again on this phone: an earlier sign-out's marker no longer applies.
    await store.deleteIntegrationSecret(PLATFORM_TENANT_ID, "push-device-revoked", id);
    if (previous && previous.tenantId !== input.tenantId) await removeNativeDevices(store, previous.tenantId, [input.device.token]);
    const existing = (await listNativeDevices(store, input.tenantId)).find((item) => item.token === input.device.token);
    const environment = input.keepEnvironment && existing ? existing.environment : input.device.environment;
    await saveNativeDevice(store, input.tenantId, {
      ...input.device, environment, accountId: input.accountId, sv: input.sessionVersion, sessionKey: ownerSessionKey(input.session),
    }, input.now);
    return { known: Boolean(existing && existing.accountId === input.accountId && previous?.accountId === input.accountId) };
  });
}

/**
 * One sign-in, across renewals (the app's renewed session keeps its account and CSRF token): what GET /logout marks
 * as signed out, so nothing still in flight under it can register a phone afterwards.
 */
export function ownerSessionKey(session: { accountId: string; csrf: string }): string {
  return createHash("sha256").update(`owner-session:${session.accountId}:${session.csrf}`).digest("hex").slice(0, 32);
}

export async function markSessionSignedOut(store: Store, session: { accountId: string; csrf: string }, now: string): Promise<void> {
  await store.saveIntegrationSecret(PLATFORM_TENANT_ID, "owner-session-out", ownerSessionKey(session), now);
}

export async function sessionSignedOut(store: Store, session: { accountId: string; csrf: string }): Promise<boolean> {
  return sessionKeySignedOut(store, ownerSessionKey(session));
}

async function sessionKeySignedOut(store: Store, key: string): Promise<boolean> {
  return Boolean(await store.getIntegrationSecret(PLATFORM_TENANT_ID, "owner-session-out", key));
}

/** When a phone was signed out but its revoke couldn't finish: no push reaches it until it registers again. */
async function revokedAt(store: Store, deviceId: string): Promise<number | null> {
  const raw = await store.getIntegrationSecret(PLATFORM_TENANT_ID, "push-device-revoked", deviceId);
  const at = raw ? Date.parse(raw) : Number.NaN;
  return Number.isNaN(at) ? null : at;
}

/**
 * GET /logout on the phone: the phone's alerts end before the session does. The revoke is tried twice; if it still
 * can't finish, a durable "revoked at" goes on the phone instead, which every send checks. False only when neither
 * could be written, and then the sign-out must not go ahead (the session stays, the owner tries again).
 */
export async function signOutPhone(store: Store, deviceId: string, now: string): Promise<boolean> {
  if (!/^[0-9a-f]{16}$/.test(deviceId)) return true;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await revokeNativeDevice(store, deviceId);
      return true;
    } catch {
      // try again, then fall back to the marker
    }
  }
  // The mark goes on under the phone's lock (in order with any send to it), or without it if the lock can't be had.
  try {
    await store.withLock(`push-device:${deviceId}`, () => store.saveIntegrationSecret(PLATFORM_TENANT_ID, "push-device-revoked", deviceId, now));
    return true;
  } catch {
    try {
      await store.saveIntegrationSecret(PLATFORM_TENANT_ID, "push-device-revoked", deviceId, now);
      return true;
    } catch {
      return false;
    }
  }
}

/** Sign-out on the phone (or the app turning alerts off): the phone leaves its shop and its binding goes. */
export async function revokeNativeDevice(store: Store, deviceId: string): Promise<void> {
  if (!/^[0-9a-f]{16}$/.test(deviceId)) return;
  await store.withLock(`push-device:${deviceId}`, async () => {
    const binding = await readNativeBinding(store, deviceId);
    if (!binding) return;
    const tokens = (await listNativeDevices(store, binding.tenantId)).filter((item) => nativeDeviceId(item.token) === deviceId).map((item) => item.token);
    await removeNativeDevices(store, binding.tenantId, tokens);
    await store.deleteIntegrationSecret(PLATFORM_TENANT_ID, "push-device", deviceId);
  });
}

/** A teammate removed (or every teammate, on reclaim): none of their phones, app or browser, get the shop's pushes. */
export async function removeAccountPushDevices(store: Store, tenantId: string, accountId: string): Promise<void> {
  for (const device of (await listNativeDevices(store, tenantId)).filter((item) => item.accountId === accountId)) await revokeNativeDevice(store, nativeDeviceId(device.token));
  // Anything left behind (no binding, an older record): out of the list all the same.
  await removeNativeDevices(store, tenantId, (await listNativeDevices(store, tenantId)).filter((item) => item.accountId === accountId).map((item) => item.token));
  await removePushSubscriptions(store, tenantId, (await listPushSubscriptions(store, tenantId)).filter((item) => item.accountId === accountId).map((item) => item.endpoint));
}

/**
 * The phones that may get this shop's pushes right now, checked at every send: the phone is still bound to this shop
 * and this account, the account is in this shop and not removed, it hasn't signed out everywhere since, and the app
 * registered within a session's lifetime.
 */
export async function eligibleNativeDevices(store: Store, tenantId: string, devices: NativeDeviceRecord[], now: Date): Promise<NativeDeviceRecord[]> {
  const accounts = new Map<string, Awaited<ReturnType<Store["getOwnerAccountById"]>>>();
  const out: NativeDeviceRecord[] = [];
  for (const device of devices) {
    // A row from before phones kept their sign-in can't be checked against a sign-out: treated as not registered
    // (no sends). The app registers again, with its session, the next time it opens.
    if (!device.sessionKey) continue;
    if (!(now.getTime() - Date.parse(device.createdAt) <= NATIVE_DEVICE_STALE_MS)) continue;
    const id = nativeDeviceId(device.token);
    const binding = await readNativeBinding(store, id);
    if (!binding || binding.tenantId !== tenantId || binding.accountId !== device.accountId) continue;
    // Signed out on the phone after it last registered (a revoke that couldn't finish left this mark).
    const revoked = await revokedAt(store, id);
    if (revoked !== null && revoked >= Date.parse(device.createdAt)) continue;
    // The sign-in it registered under has signed out (even if that logout never saw this phone's cookie).
    if (await sessionKeySignedOut(store, device.sessionKey)) continue;
    if (!accounts.has(device.accountId)) accounts.set(device.accountId, await store.getOwnerAccountById(device.accountId));
    const account = accounts.get(device.accountId);
    if (!account || account.tenantId !== tenantId || account.status === "suspended") continue;
    if ((account.sessionVersion ?? 0) !== (device.sv ?? 0)) continue;
    out.push(device);
  }
  return out;
}

/** A .p8 or service-account key as PEM: pasted as is, with literal \n, or base64 of the whole file. */
export function pemFromEnv(value: string): string {
  const text = value.includes("-----BEGIN") ? value : Buffer.from(value, "base64").toString("utf8");
  return text.replace(/\\n/g, "\n").trim();
}

/** The APNs settings from the environment, or null when any part is missing. */
export function apnsConfigFrom(env: { APNS_KEY_ID?: string | undefined; APNS_TEAM_ID?: string | undefined; APNS_PRIVATE_KEY?: string | undefined; APNS_BUNDLE_ID: string }): ApnsConfig | null {
  if (!env.APNS_KEY_ID || !env.APNS_TEAM_ID || !env.APNS_PRIVATE_KEY) return null;
  return { keyId: env.APNS_KEY_ID, teamId: env.APNS_TEAM_ID, privateKey: pemFromEnv(env.APNS_PRIVATE_KEY), bundleId: env.APNS_BUNDLE_ID };
}

/** The FCM settings from a Google service-account JSON (pasted, or base64), or null. Throws on a malformed one (see nativePushStatus). */
export function fcmConfigFrom(env: { FCM_SERVICE_ACCOUNT_JSON?: string | undefined; FCM_PROJECT_ID?: string | undefined }): FcmConfig | null {
  if (!env.FCM_SERVICE_ACCOUNT_JSON) return null;
  const raw = env.FCM_SERVICE_ACCOUNT_JSON.trim().startsWith("{") ? env.FCM_SERVICE_ACCOUNT_JSON : Buffer.from(env.FCM_SERVICE_ACCOUNT_JSON, "base64").toString("utf8");
  let parsed: { project_id?: unknown; client_email?: unknown; private_key?: unknown };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    throw new Error("FCM_SERVICE_ACCOUNT_JSON must be a Google service account JSON");
  }
  const projectId = env.FCM_PROJECT_ID ?? (typeof parsed.project_id === "string" ? parsed.project_id : null);
  if (!projectId || typeof parsed.client_email !== "string" || typeof parsed.private_key !== "string") throw new Error("FCM_SERVICE_ACCOUNT_JSON needs project_id, client_email and private_key");
  return { projectId, clientEmail: parsed.client_email, privateKey: pemFromEnv(parsed.private_key) };
}

type PushEnv = Parameters<typeof apnsConfigFrom>[0] & Parameters<typeof fcmConfigFrom>[0] & { PUSH_ENABLED: boolean };

/**
 * Which platforms can send, and why any can't. Never throws and never echoes a key: with PUSH_ENABLED off nothing
 * is even read; with it on, a missing, partial or unreadable credential turns that platform off (fail closed) and
 * says so in `problems` for the start-up log. The server always starts.
 */
export function nativePushStatus(env: PushEnv): { ios: ApnsConfig | null; android: FcmConfig | null; problems: string[] } {
  if (!env.PUSH_ENABLED) return { ios: null, android: null, problems: [] };
  const problems: string[] = [];
  let ios: ApnsConfig | null = null;
  const apnsParts = [env.APNS_KEY_ID, env.APNS_TEAM_ID, env.APNS_PRIVATE_KEY].filter(Boolean).length;
  if (apnsParts > 0 && apnsParts < 3) problems.push("APNs off: APNS_KEY_ID, APNS_TEAM_ID and APNS_PRIVATE_KEY must all be set");
  else if (apnsParts === 3) {
    const config = apnsConfigFrom(env)!;
    const problem = !/^[A-Z0-9]{10}$/.test(config.keyId) ? "APNS_KEY_ID must be the 10-character key id"
      : !/^[A-Z0-9]{10}$/.test(config.teamId) ? "APNS_TEAM_ID must be the 10-character Apple team id"
      : !/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(config.bundleId) ? "APNS_BUNDLE_ID must be a bundle id"
      : privateKeyProblem(config.privateKey, "APNS_PRIVATE_KEY", "ec");
    if (problem) problems.push(`APNs off: ${problem}`);
    else ios = config;
  }
  let android: FcmConfig | null = null;
  try {
    const config = fcmConfigFrom(env);
    const problem = !config ? null
      : !/^[a-z0-9-]{4,40}$/.test(config.projectId) ? "FCM project id must be a Firebase project id"
      : privateKeyProblem(config.privateKey, "FCM_SERVICE_ACCOUNT_JSON private_key", "rsa");
    if (problem) problems.push(`FCM off: ${problem}`);
    else android = config;
  } catch (error) {
    problems.push(`FCM off: ${error instanceof Error ? error.message : "unreadable FCM_SERVICE_ACCOUNT_JSON"}`);
  }
  if (!ios && !android && problems.length === 0) problems.push("PUSH_ENABLED is on but neither APNs nor FCM credentials are set");
  return { ios, android, problems };
}

/** Whether native push is switched on and each platform can send (fail closed: see nativePushStatus). */
export function nativePushPlatforms(env: PushEnv): { ios: boolean; android: boolean } {
  const status = nativePushStatus(env);
  return { ios: status.ios !== null, android: status.android !== null };
}

/** Why a key can't be used, without ever echoing it; null when it's a readable key of the right type. */
function privateKeyProblem(pem: string, name: string, type: "ec" | "rsa"): string | null {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    return `${name} is not a readable private key`;
  }
  return key.asymmetricKeyType === type ? null : `${name} must be an ${type.toUpperCase()} private key`;
}

/**
 * What a lock screen may show: no caller name, street or problem (anyone can read a locked phone). The kind of
 * call is enough to act on; the details load once the app is open and signed in. Alerts that carry no caller data
 * (call alerts on, your line is ready) pass through unchanged.
 */
export function lockScreenMessage(message: PushMessage): PushMessage {
  const tag = message.tag ?? "";
  if (tag.startsWith("call-backup:")) return { ...message, title: "Your backup has the emergency", body: "Tap to see the call." };
  if (!/^\/app\/calls\//.test(message.url) && !tag.startsWith("call")) return message;
  if (message.level === "emergency") return { ...message, title: "Emergency call - call now", body: "Tap to see who called and call them back.", urgent: true };
  if (message.urgent) return { ...message, title: "Urgent call", body: "Tap to see the call and call back." };
  if (tag.startsWith("call-update:")) return { ...message, title: "Call update", body: "Tap to see what changed." };
  return { ...message, title: "New call - needs a callback", body: "Tap to see the call." };
}

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** APNs provider token: ES256, kid = key id, iss = team id. Apple wants it reused for up to an hour. */
export function apnsJwt(config: Pick<ApnsConfig, "keyId" | "teamId" | "privateKey">, now: Date): string {
  const unsigned = `${b64({ alg: "ES256", kid: config.keyId })}.${b64({ iss: config.teamId, iat: Math.floor(now.getTime() / 1_000) })}`;
  return `${unsigned}.${sign("sha256", Buffer.from(unsigned), { key: config.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

/** The service-account assertion Google trades for an FCM access token (RS256). */
export function googleAssertion(config: Pick<FcmConfig, "clientEmail" | "privateKey">, now: Date): string {
  const iat = Math.floor(now.getTime() / 1_000);
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: config.clientEmail, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 3_600 })}`;
  return `${unsigned}.${sign("sha256", Buffer.from(unsigned), config.privateKey).toString("base64url")}`;
}

/** What an iPhone shows: the alert, a sound, and the page a tap opens. Urgent calls break through Focus where allowed. */
export function apnsPayload(original: PushMessage): Record<string, unknown> {
  const message = lockScreenMessage(original);
  return {
    aps: {
      alert: { title: message.title.slice(0, 80), body: message.body.slice(0, 240) },
      sound: "default",
      "interruption-level": message.urgent ? "time-sensitive" : "active",
      "thread-id": message.tag?.startsWith("call") ? "calls" : "account",
    },
    url: message.url,
  };
}

/** What an Android phone shows, on the app's "Urgent calls" or "Calls" channel; data.url is the page a tap opens. */
export function fcmMessage(token: string, original: PushMessage): Record<string, unknown> {
  const message = lockScreenMessage(original);
  return {
    message: {
      token,
      notification: { title: message.title.slice(0, 80), body: message.body.slice(0, 240) },
      data: { url: message.url, ...(message.tag ? { tag: message.tag } : {}) },
      android: {
        priority: message.urgent ? "HIGH" : "NORMAL",
        ttl: message.urgent ? "3600s" : "86400s",
        ...(message.tag ? { collapse_key: message.tag.slice(0, 64) } : {}),
        notification: { channel_id: message.urgent ? "urgent" : "calls", sound: "default", ...(message.tag ? { tag: message.tag.slice(0, 64) } : {}) },
      },
    },
  };
}

export interface ApnsRequest { origin: string; path: string; headers: Record<string, string>; body: string }
export interface ApnsResponse { status: number; body: string }
/** One HTTP/2 request to APNs (injectable for tests). */
export type ApnsTransport = (request: ApnsRequest) => Promise<ApnsResponse>;

/** APNs only speaks HTTP/2. One short-lived session per origin per send batch. */
export function http2Transport(): ApnsTransport & { close(): void } {
  const sessions = new Map<string, ClientHttp2Session>();
  const session = (origin: string): ClientHttp2Session => {
    const existing = sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const created = connect(origin);
    created.on("error", () => sessions.delete(origin));
    created.on("close", () => sessions.delete(origin));
    sessions.set(origin, created);
    return created;
  };
  const transport = (request: ApnsRequest): Promise<ApnsResponse> => new Promise((resolve, reject) => {
    const stream = session(request.origin).request({ ":method": "POST", ":path": request.path, ...request.headers });
    let status = 0;
    const chunks: Buffer[] = [];
    stream.on("response", (headers) => { status = Number(headers[":status"] ?? 0); });
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
    stream.on("error", reject);
    stream.end(request.body);
  });
  return Object.assign(transport, { close: () => { for (const item of sessions.values()) item.close(); sessions.clear(); } });
}

const APNS_ORIGIN: Record<ApnsEnvironment, string> = { production: "https://api.push.apple.com", sandbox: "https://api.sandbox.push.apple.com" };
/** APNs reasons that mean this token will never work again for this app. */
const APNS_GONE = new Set(["Unregistered", "DeviceTokenNotForTopic", "ExpiredToken"]);

/**
 * Sends a "push" outbox notification to the shop's app phones: destinationRef "devices" (every phone) or
 * "device:{id}" (one phone). A phone Apple or Google says is gone is forgotten. Any temporary failure throws so the
 * outbox retries; the collapse id (the notification's tag) makes the retry replace the first copy on phones that got it.
 */
export class NativePushSender implements NotificationPort {
  #apnsToken: { value: string; at: number } | null = null;
  #googleToken: { value: string; expiresAt: number } | null = null;

  constructor(private readonly options: {
    store: Store;
    clock: Clock;
    apns: ApnsConfig | null;
    fcm: FcmConfig | null;
    apnsTransport?: ApnsTransport;
    fetcher?: typeof fetch;
    log?: (entry: Record<string, unknown>) => void;
  }) {}

  async send(notification: OutboxNotification): Promise<{ providerReceipt: string }> {
    if (notification.channel !== "push") throw new Error("Native push only sends push notifications");
    const message = JSON.parse(notification.body) as PushMessage;
    const all = await listNativeDevices(this.options.store, notification.tenantId);
    const picked = (notification.destinationRef === "devices" ? all : all.filter((item) => `device:${nativeDeviceId(item.token)}` === notification.destinationRef))
      // A platform without credentials is skipped, not retried forever.
      .filter((item) => (item.platform === "ios" ? this.options.apns : this.options.fcm) !== null);
    // Checked at every send, not only at sign-out: a removed teammate, a phone someone else signed in on since, a
    // "Sign out everywhere", an expired session.
    const targets = await eligibleNativeDevices(this.options.store, notification.tenantId, picked, this.options.clock.now());
    if (targets.length === 0) return { providerReceipt: `native:${notification.id}:none` };
    const gone: string[] = [];
    let delivered = 0;
    let lastError: string | null = null;
    const ownTransport = this.options.apnsTransport ? null : http2Transport();
    try {
      for (const target of targets) {
        try {
          // Checked again right before this phone's send, under its lock (the one a sign-out's revoke takes), with
          // fresh reads: a phone signed out while this batch was going out gets nothing.
          // The phone's row as it is now (a sign-in since the batch began may have changed it), not the batch's copy.
          const result = await this.options.store.withLock(`push-device:${nativeDeviceId(target.token)}`, async () => {
            const current = (await listNativeDevices(this.options.store, notification.tenantId)).find((item) => item.token === target.token);
            if (!current || (await eligibleNativeDevices(this.options.store, notification.tenantId, [current], this.options.clock.now())).length === 0) return "skipped" as const;
            const sent = current.platform === "ios"
              ? await this.sendApns(current, message, notification.id, this.options.apnsTransport ?? ownTransport!)
              : await this.sendFcm(current, message);
            // A development or Xcode build's token: remember it is a sandbox token, so later sends go straight there.
            // Only the environment changes, on the row as it is now, still under this phone's lock.
            if (sent === "ok-sandbox") await setNativeDeviceEnvironment(this.options.store, notification.tenantId, current.token, "sandbox");
            return sent;
          });
          if (result === "skipped") continue;
          if (result === "gone") gone.push(target.token);
          else if (result === "ok" || result === "ok-sandbox") delivered += 1;
          else lastError = result.error;
        } catch (error) {
          lastError = error instanceof Error ? error.message.slice(0, 200) : "native push failed";
        }
      }
    } finally {
      ownTransport?.close();
    }
    if (gone.length > 0) {
      await removeNativeDevices(this.options.store, notification.tenantId, gone);
      this.options.log?.({ level: "info", event: "native_push_devices_forgotten", tenantId: notification.tenantId, count: gone.length });
    }
    if (lastError) throw new Error(`Native push failed (${delivered} delivered): ${lastError}`);
    return { providerReceipt: `native:${notification.id}:${delivered}` };
  }

  private apnsBearer(): string {
    const now = this.options.clock.now();
    // Apple refuses a token older than an hour and throttles fresh ones more often than every 20 minutes.
    if (!this.#apnsToken || now.getTime() - this.#apnsToken.at > 45 * 60_000) this.#apnsToken = { value: apnsJwt(this.options.apns!, now), at: now.getTime() };
    return this.#apnsToken.value;
  }

  /**
   * The app can't tell which APNs it was built for, so a phone starts as production. Apple answers BadDeviceToken
   * for a development build's token there: that one phone is tried once on the sandbox before it counts as gone.
   */
  private async sendApns(target: NativeDeviceRecord, message: PushMessage, id: string, transport: ApnsTransport): Promise<"ok" | "ok-sandbox" | "gone" | { error: string }> {
    const result = await this.sendApnsTo(target.environment === "sandbox" ? "sandbox" : "production", target, message, id, transport);
    if (result !== "bad-token") return result;
    if (target.environment === "sandbox") return "gone";
    const sandbox = await this.sendApnsTo("sandbox", target, message, id, transport);
    return sandbox === "ok" ? "ok-sandbox" : sandbox === "bad-token" ? "gone" : sandbox;
  }

  private async sendApnsTo(environment: ApnsEnvironment, target: NativeDeviceRecord, message: PushMessage, id: string, transport: ApnsTransport): Promise<"ok" | "gone" | "bad-token" | { error: string }> {
    const apns = this.options.apns!;
    const expiration = Math.floor(this.options.clock.now().getTime() / 1_000) + (message.urgent ? 3_600 : 86_400);
    const response = await withTimeout(transport({
      origin: APNS_ORIGIN[environment],
      path: `/3/device/${target.token}`,
      headers: {
        authorization: `bearer ${this.apnsBearer()}`,
        "apns-topic": apns.bundleId,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(expiration),
        "apns-id": toUuid(id),
        ...(message.tag ? { "apns-collapse-id": message.tag.slice(0, 64) } : {}),
        "content-type": "application/json",
      },
      body: JSON.stringify(apnsPayload(message)),
    }), 5_000);
    if (response.status === 200) return "ok";
    const reason = safeJson(response.body)?.reason;
    if (reason === "BadDeviceToken") return "bad-token";
    if (response.status === 410 || (typeof reason === "string" && APNS_GONE.has(reason))) return "gone";
    // A provider token Apple calls expired: mint a new one for the retry.
    if (reason === "ExpiredProviderToken") this.#apnsToken = null;
    return { error: `APNs HTTP ${response.status}${typeof reason === "string" ? ` ${reason}` : ""}` };
  }

  private async googleBearer(): Promise<string> {
    const now = this.options.clock.now().getTime();
    if (this.#googleToken && this.#googleToken.expiresAt - now > 5 * 60_000) return this.#googleToken.value;
    const response = await withTimeout((this.options.fetcher ?? fetch)("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: googleAssertion(this.options.fcm!, new Date(now)) }).toString(),
    }), 5_000);
    const body = await response.json().catch(() => ({})) as { access_token?: unknown; expires_in?: unknown };
    if (!response.ok || typeof body.access_token !== "string") throw new Error(`Google token HTTP ${response.status}`);
    this.#googleToken = { value: body.access_token, expiresAt: now + (typeof body.expires_in === "number" ? body.expires_in : 3_600) * 1_000 };
    return this.#googleToken.value;
  }

  private async sendFcm(target: NativeDeviceRecord, message: PushMessage): Promise<"ok" | "gone" | { error: string }> {
    const fcm = this.options.fcm!;
    const response = await withTimeout((this.options.fetcher ?? fetch)(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(fcm.projectId)}/messages:send`, {
      method: "POST",
      headers: { authorization: `Bearer ${await this.googleBearer()}`, "content-type": "application/json" },
      body: JSON.stringify(fcmMessage(target.token, message)),
    }), 5_000);
    if (response.ok) return "ok";
    const error = (await response.json().catch(() => ({})) as { error?: { status?: unknown; message?: unknown; details?: Array<{ errorCode?: unknown }> } }).error;
    const code = error?.details?.find((item) => typeof item?.errorCode === "string")?.errorCode;
    if (response.status === 404 || code === "UNREGISTERED") return "gone";
    if (response.status === 400 && typeof error?.message === "string" && /registration token/i.test(error.message)) return "gone";
    if (response.status === 401) this.#googleToken = null;
    return { error: `FCM HTTP ${response.status}${typeof code === "string" ? ` ${code}` : ""}` };
  }
}

/**
 * Every push channel at once: web push phones and app phones. Each sender finds its own phones (a "device:{id}"
 * matches one kind only); both always run, and a failure in either retries the notification.
 */
export class PushFanout implements NotificationPort {
  constructor(private readonly senders: NotificationPort[]) {}

  async send(notification: OutboxNotification): Promise<{ providerReceipt: string }> {
    const results = await Promise.allSettled(this.senders.map((sender) => sender.send(notification)));
    const failed = results.find((item): item is PromiseRejectedResult => item.status === "rejected");
    if (failed) throw failed.reason instanceof Error ? failed.reason : new Error("Push failed");
    return { providerReceipt: results.map((item) => (item as PromiseFulfilledResult<{ providerReceipt: string }>).value.providerReceipt).join(" ") };
  }
}

/** How many phones get this shop's pushes, counting only the kinds this server can send to. */
export async function nativeDeviceCount(store: Store, tenantId: string, platforms: { ios: boolean; android: boolean }, now = new Date()): Promise<number> {
  if (!platforms.ios && !platforms.android) return 0;
  return (await eligibleNativeDevices(store, tenantId, (await listNativeDevices(store, tenantId)).filter((item) => platforms[item.platform]), now)).length;
}

function safeJson(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** APNs wants apns-id as a UUID; outbox ids already are one, anything else is hashed into that shape. */
function toUuid(id: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return id;
  const hex = createHash("sha256").update(id).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Which kinds of phones this server can push to: web push (VAPID) and the app on each platform. */
export interface PushReach { web: boolean; ios: boolean; android: boolean }

export const NO_PUSH: PushReach = { web: false, ios: false, android: false };

export function anyPush(reach: PushReach): boolean {
  return reach.web || reach.ios || reach.android;
}

/** Every phone that gets this shop's pushes: browsers with web push on, plus app phones this server can reach. */
export async function pushDeviceCount(store: Store, tenantId: string, reach: PushReach, now = new Date()): Promise<number> {
  const web = reach.web ? (await listPushSubscriptions(store, tenantId)).length : 0;
  return web + await nativeDeviceCount(store, tenantId, reach, now);
}
