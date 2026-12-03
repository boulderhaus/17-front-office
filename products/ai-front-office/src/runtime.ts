import { CapturingNotificationSender, InMemoryCalendar, InMemoryStore } from "./adapters/in-memory.js";
import { GoogleCalendarAdapter } from "./adapters/google-calendar.js";
import { anyGoogleClient, GOOGLE_ACCOUNT_KEY, GOOGLE_REVOKED_KEY, googleCredentials } from "./adapters/google-oauth-clients.js";
import { TeamCalendar } from "./adapters/team-calendar.js";
import { PostgresStore } from "./adapters/postgres-store.js";
import { TelnyxSmsAdapter } from "./adapters/telnyx.js";
import { ResendEmailAdapter, resendFrom } from "./adapters/resend.js";
import { NotificationRouter } from "./adapters/notification-router.js";
import { isCompTenant } from "./application/review-account.js";
import { WebPushSender } from "./adapters/web-push.js";
import { apnsConfigFrom, fcmConfigFrom, nativePushPlatforms, NativePushSender, PushFanout } from "./adapters/native-push.js";
import { hasOwnerCallConsent } from "./domain/owner-call-consent.js";
import { TelnyxOwnerCallSender, urgentOwnerCallsConfigured } from "./adapters/telnyx-owner-call.js";
import { urgentCallLoops } from "./application/forwarding-loop.js";
import { isBackupCallNotification, TelnyxBackupCallSender } from "./adapters/telnyx-backup-call.js";
import { backupDialGuard, EmergencyBackup } from "./application/emergency-backup.js";
import { UnavailableCalendar } from "./adapters/unavailable.js";
import { founderEmailSender, parseOwnerDestinations, type Environment } from "./config/environment.js";
import { createDemoConfig } from "./domain/config.js";
import { systemClock, type CalendarPort, type NotificationPort, type Store } from "./ports.js";
import { CryptoBox } from "./security/crypto-box.js";

export interface Runtime {
  store: Store;
  calendar: CalendarPort;
  sender: NotificationPort;
  integrations: Record<string, boolean>;
  close(): Promise<void>;
}

export async function createRuntime(env: Environment): Promise<Runtime> {
  if (env.DEMO_MODE) {
    const store = new InMemoryStore();
    await store.saveConfig({
      ...createDemoConfig(env.DEFAULT_TENANT_ID),
      businessName: env.DEFAULT_BUSINESS_NAME,
      timezone: env.DEFAULT_TIMEZONE,
    });
    return {
      store,
      calendar: new InMemoryCalendar(),
      sender: new CapturingNotificationSender(),
      integrations: { "Telnyx Voice": false, "Google Calendar": false, "Telnyx SMS": false, "Demo simulator": true },
      close: async () => undefined,
    };
  }

  const destinations = parseOwnerDestinations(env.OWNER_DESTINATIONS_JSON, false);
  const store = new PostgresStore(env.DATABASE_URL!, new CryptoBox(env.DATA_ENCRYPTION_KEY!));
  await store.ping();
  try {
    await store.getConfig(env.DEFAULT_TENANT_ID);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("No business configuration")) throw error;
    await store.saveConfig({
      ...createDemoConfig(env.DEFAULT_TENANT_ID),
      businessName: env.DEFAULT_BUSINESS_NAME,
      timezone: env.DEFAULT_TIMEZONE,
      ownerNotificationRefs: Object.keys(destinations),
      ownerTransferNumberRef: Object.keys(destinations)[0] ?? null,
    });
  }
  for (const [reference, phone] of Object.entries(destinations)) {
    if (!await store.getIntegrationSecret(env.DEFAULT_TENANT_ID, "notifications", reference)) {
      await store.saveIntegrationSecret(env.DEFAULT_TENANT_ID, "notifications", reference, phone);
    }
  }
  if (env.TELNYX_ASSISTANT_ID) {
    const now = new Date().toISOString();
    const existing = await store.getProviderRoute("telnyx", env.TELNYX_ASSISTANT_ID);
    if (!existing) await store.saveProviderRoute({ provider: "telnyx", externalId: env.TELNYX_ASSISTANT_ID, tenantId: env.DEFAULT_TENANT_ID, createdAt: now, updatedAt: now });
  }
  const googleConfigured = anyGoogleClient(env);
  const telnyxVoiceConfigured = Boolean(env.TELNYX_API_KEY && env.TELNYX_PUBLIC_KEY && env.TELNYX_ASSISTANT_ID);
  const telnyxSmsConfigured = Boolean(env.TELNYX_API_KEY && env.TELNYX_FROM_NUMBER && env.TELNYX_MESSAGING_PROFILE_ID);
  // The owner's calendar stopped working (revoked or expired): forget it and leave a note, so Settings says
  // "connect it again" instead of a plain Connect.
  const ownerGoogleRevoked = async (tenantId: string) => {
    await store.deleteIntegrationSecret(tenantId, "google", "refresh_token");
    await store.deleteIntegrationSecret(tenantId, "google", GOOGLE_ACCOUNT_KEY);
    await store.saveIntegrationSecret(tenantId, "google", GOOGLE_REVOKED_KEY, new Date().toISOString());
  };
  const soloCalendar = googleConfigured
    ? new GoogleCalendarAdapter({
        getCredentials: (tenantId) => googleCredentials(store, env, tenantId, "refresh_token"),
        onRevoked: ownerGoogleRevoked,
        calendarId: env.GOOGLE_CALENDAR_ID,
      })
    : new UnavailableCalendar();
  const calendar = new TeamCalendar(store, soloCalendar, (accountId, owner) => googleConfigured ? new GoogleCalendarAdapter({
    calendarId: owner ? env.GOOGLE_CALENDAR_ID : "primary",
    getCredentials: (tenantId) => googleCredentials(store, env, tenantId, owner ? "refresh_token" : `refresh_token:${accountId}`),
    onRevoked: (tenantId) => (owner ? ownerGoogleRevoked(tenantId) : store.deleteIntegrationSecret(tenantId, "google", `refresh_token:${accountId}`)),
  }) : new UnavailableCalendar());
  const smsSender = telnyxSmsConfigured
    ? new TelnyxSmsAdapter({
        apiKey: env.TELNYX_API_KEY!,
        fromNumber: env.TELNYX_FROM_NUMBER!,
        ...(env.FOUNDER_WELCOME_FROM_NUMBER ? { founderFromNumber: env.FOUNDER_WELCOME_FROM_NUMBER } : {}),
        messagingProfileId: env.TELNYX_MESSAGING_PROFILE_ID!,
        resolveDestination: async (tenantId, reference) =>
          (await store.getIntegrationSecret(tenantId, "notifications", reference)) ?? null,
        isOptedOut: (tenantId, phone) => store.isSmsOptedOut(tenantId, phone),
        // Every shop with an owner account needs its owner's yes on file. Only the operator's own default shop with
        // no owner account (numbers set by the operator in OWNER_DESTINATIONS_JSON or /admin/config) goes without.
        hasOwnerTextConsent: async (tenantId) => Boolean(await store.getIntegrationSecret(tenantId, "notifications", "owner_sms_consent"))
          || (tenantId === env.DEFAULT_TENANT_ID && !await store.getOwnerAccountByTenant(tenantId)),
        claimStopNotice: (phone, notificationId, firstAttempt) => store.claimSmsStopNotice(phone, notificationId, new Date().toISOString(), firstAttempt),
        webhookUrl: `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/webhooks/telnyx`,
        textingApproved: env.TELNYX_MESSAGING_APPROVED,
        // Our own links (the signed call-back page) are sent exactly as written; nothing else may carry a number.
        keepLinks: [env.PUBLIC_BASE_URL],
        ...(env.PROVIDER_TEST_MODE ? { allowedDirectDestinations: new Set(Object.values(destinations)) } : {}),
      })
    : null;
  const emailConfigured = Boolean(env.RESEND_API_KEY && env.RESEND_FROM_EMAIL);
  const emailSender = emailConfigured
    ? new ResendEmailAdapter({ apiKey: env.RESEND_API_KEY!, from: resendFrom(env.RESEND_FROM_NAME, env.RESEND_FROM_EMAIL!), founder: founderEmailSender(env) })
    : null;
  const webPushSender = env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY
    ? new WebPushSender({ store, clock: systemClock, vapid: { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT } })
    : null;
  // The phone app (APNs/FCM): only with PUSH_ENABLED=true, beside web push on the same "push" notifications.
  const nativePlatforms = nativePushPlatforms(env);
  const nativePushSender = nativePlatforms.ios || nativePlatforms.android
    ? new NativePushSender({ store, clock: systemClock, apns: nativePlatforms.ios ? apnsConfigFrom(env) : null, fcm: nativePlatforms.android ? fcmConfigFrom(env) : null })
    : null;
  const pushSenders = [webPushSender, nativePushSender].filter((item): item is NonNullable<typeof item> => item !== null);
  const pushSender = pushSenders.length === 0 ? null : pushSenders.length === 1 ? pushSenders[0]! : new PushFanout(pushSenders);
  // Backup for emergencies: the follow-up learns when the owner's alert call or a backup call never got placed.
  const backup = new EmergencyBackup(store, systemClock, { publicBaseUrl: env.PUBLIC_BASE_URL });
  const ownerCallSender = urgentOwnerCallsConfigured(env)
    ? new TelnyxOwnerCallSender({
        apiKey: env.TELNYX_API_KEY!, connectionId: env.TELNYX_CHECK_CONNECTION_ID!, from: env.TELNYX_FROM_NUMBER!, clock: systemClock,
        webhookUrl: `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/webhooks/telnyx`,
        resolveDestination: async (tenantId, reference) => (await store.getIntegrationSecret(tenantId, "notifications", reference)) ?? null,
        claimDial: (key) => store.claimWebhook(key),
        hasConsent: (tenantId, phone) => hasOwnerCallConsent(store, tenantId, phone),
        forwardsToOtto: (tenantId, phone) => urgentCallLoops(store, systemClock, tenantId, phone),
        // When an urgent call goes out: one of ours reaching the shop's line right after is that call looped back,
        // never a forwarding test's leg (http/app.ts noteForwardedCall).
        onDial: (tenantId) => store.saveIntegrationSecret(tenantId, "forwarding", "urgent_call_at", systemClock.now().toISOString()),
        offerAck: async (_tenantId, callId) => (await store.getEmergencyFollowup(callId))?.status === "waiting",
        onDialFailed: (tenantId, callId) => backup.ownerCallFailed(tenantId, callId),
        ...(env.PROVIDER_TEST_MODE ? { allowedDestinations: new Set(Object.values(destinations)) } : {}),
      })
    : null;
  // Calls to the shop's backup person ride the same Call Control connection, number and webhook.
  const backupCallSender = urgentOwnerCallsConfigured(env)
    ? new TelnyxBackupCallSender({
        apiKey: env.TELNYX_API_KEY!, connectionId: env.TELNYX_CHECK_CONNECTION_ID!, from: env.TELNYX_FROM_NUMBER!, clock: systemClock,
        webhookUrl: `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/webhooks/telnyx`,
        // Right before each dial, under the locks acknowledging and removing take: still needed, same backup, agreed.
        guard: backupDialGuard(store, backup),
        ...(env.PROVIDER_TEST_MODE ? { allowedDestinations: new Set(Object.values(destinations)) } : {}),
      })
    : null;
  const voiceSender: NotificationPort | null = ownerCallSender && backupCallSender
    ? { send: (notification) => (isBackupCallNotification(notification) ? backupCallSender : ownerCallSender).send(notification) }
    : null;
  // Same rule as the answering exemption: the named demo tenant, and only while no owner account exists for it.
  // The Google review account (a complimentary shop) is silent too: no text, email, push or call ever leaves it.
  const sender = new NotificationRouter(smsSender, emailSender, pushSender, voiceSender,
    async (tenantId) => (tenantId === env.PUBLIC_DEMO_TENANT_ID && !await store.getOwnerAccountByTenant(tenantId)) || await isCompTenant(store, tenantId));
  return {
    store,
    calendar,
    sender,
    integrations: { "Telnyx Voice": telnyxVoiceConfigured, "Google Calendar": googleConfigured, "Telnyx SMS": telnyxSmsConfigured, "Weekly Email": emailConfigured, "Web Push": Boolean(webPushSender), "App Push": Boolean(nativePushSender), "Urgent owner calls": Boolean(voiceSender) },
    close: () => store.close(),
  };
}
