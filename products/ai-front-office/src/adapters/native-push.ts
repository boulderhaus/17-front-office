import { connect, type ClientHttp2Session } from "node:http2";
import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { z } from "zod";
import { withTimeout } from "../application/retry.js";
import type { OutboxNotification } from "../domain/models.js";
import type { Clock, NotificationPort, Store } from "../ports.js";
import { listPushSubscriptions, type PushMessage } from "./web-push.js";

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
  createdAt: string;
}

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

/** Add (or refresh) one phone. The newest ten phones per shop are kept. */
export async function saveNativeDevice(store: Store, tenantId: string, device: Omit<NativeDeviceRecord, "createdAt">, now: string): Promise<void> {
  await store.withLock(`push-native:${tenantId}`, async () => {
    const others = (await listNativeDevices(store, tenantId)).filter((item) => item.token !== device.token);
    const next = [...others, { ...device, createdAt: now }].slice(-MAX_DEVICES);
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

/** The FCM settings from a Google service-account JSON (pasted, or base64), or null. Throws on a malformed one. */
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

/** Whether native push is switched on and at least one platform can send. */
export function nativePushPlatforms(env: Parameters<typeof apnsConfigFrom>[0] & Parameters<typeof fcmConfigFrom>[0] & { PUSH_ENABLED: boolean }): { ios: boolean; android: boolean } {
  if (!env.PUSH_ENABLED) return { ios: false, android: false };
  return { ios: apnsConfigFrom(env) !== null, android: fcmConfigFrom(env) !== null };
}

/** A key that parses, without ever echoing it. */
export function assertPrivateKey(pem: string, name: string, type: "ec" | "rsa"): void {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error(`${name} is not a readable private key`);
  }
  if (key.asymmetricKeyType !== type) throw new Error(`${name} must be an ${type.toUpperCase()} private key`);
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
export function apnsPayload(message: PushMessage): Record<string, unknown> {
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
export function fcmMessage(token: string, message: PushMessage): Record<string, unknown> {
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
    const targets = (notification.destinationRef === "devices" ? all : all.filter((item) => `device:${nativeDeviceId(item.token)}` === notification.destinationRef))
      // A platform without credentials is skipped, not retried forever.
      .filter((item) => (item.platform === "ios" ? this.options.apns : this.options.fcm) !== null);
    if (targets.length === 0) return { providerReceipt: `native:${notification.id}:none` };
    const gone: string[] = [];
    const sandboxed: NativeDeviceRecord[] = [];
    let delivered = 0;
    let lastError: string | null = null;
    const ownTransport = this.options.apnsTransport ? null : http2Transport();
    try {
      for (const target of targets) {
        try {
          const result = target.platform === "ios"
            ? await this.sendApns(target, message, notification.id, this.options.apnsTransport ?? ownTransport!)
            : await this.sendFcm(target, message);
          if (result === "gone") gone.push(target.token);
          else if (result === "ok") delivered += 1;
          else if (result === "ok-sandbox") { delivered += 1; sandboxed.push(target); }
          else lastError = result.error;
        } catch (error) {
          lastError = error instanceof Error ? error.message.slice(0, 200) : "native push failed";
        }
      }
    } finally {
      ownTransport?.close();
    }
    // A development or Xcode build's token: remember it is a sandbox token, so later sends go straight there.
    for (const device of sandboxed) await saveNativeDevice(this.options.store, notification.tenantId, { platform: device.platform, token: device.token, environment: "sandbox", accountId: device.accountId }, device.createdAt);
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
export async function nativeDeviceCount(store: Store, tenantId: string, platforms: { ios: boolean; android: boolean }): Promise<number> {
  if (!platforms.ios && !platforms.android) return 0;
  return (await listNativeDevices(store, tenantId)).filter((item) => platforms[item.platform]).length;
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
export async function pushDeviceCount(store: Store, tenantId: string, reach: PushReach): Promise<number> {
  const web = reach.web ? (await listPushSubscriptions(store, tenantId)).length : 0;
  return web + await nativeDeviceCount(store, tenantId, reach);
}
