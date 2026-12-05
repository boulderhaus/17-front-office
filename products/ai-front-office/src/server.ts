import { createServer } from "node:http";
import { resolve } from "node:path";
import { OutboxWorker } from "./application/outbox-worker.js";
import { CallService } from "./application/call-service.js";
import { DataDeletionService } from "./application/data-deletion.js";
import { runRetentionCycle } from "./application/retention.js";
import { GraceLineService } from "./application/grace-line.js";
import { OwnerSummaryService } from "./application/owner-summary-service.js";
import { SnoozeReminders } from "./application/snooze-reminders.js";
import { EmergencyBackup } from "./application/emergency-backup.js";
import { CallLengthGuard } from "./application/call-length.js";
import { CallRecovery } from "./application/call-recovery.js";
import { PipelineTimeBackstop } from "./application/pipeline-backstop.js";
import { LineHealthCheck } from "./application/line-health.js";
import { TelnyxAssistantMessenger, TelnyxProviderCallHistory, TelnyxRecordingClient } from "./adapters/telnyx.js";
import { loadEnvironment } from "./config/environment.js";
import { createRequestHandler, createStripeClient } from "./http/app.js";
import { OverageBillingService } from "./application/billing-jobs.js";
import { createTelemetry } from "./adapters/posthog.js";
import { systemClock } from "./ports.js";
import { createRuntime } from "./runtime.js";
import { urgentOwnerCallsConfigured } from "./adapters/telnyx-owner-call.js";
import { attachConversationEvents } from "./adapters/telnyx-conversation-events.js";
import { telnyxCallSummarizer } from "./adapters/telnyx-call-summary.js";
import { conductorQuestions, listenOnlyMessenger } from "./application/call-conductor.js";
import { conductorFacts, serviceRecorder } from "./application/conductor-recorder.js";
import { isGptLiveModel, isSpeechToSpeechTenant, speechToSpeechSettings } from "./voice/voice-mode.js";
import { createPriceGate, expectedPrices } from "./application/price-gate.js";
import { planCatalog } from "./domain/plans.js";
import { nativePushPlatforms, nativePushStatus } from "./adapters/native-push.js";
import { appLinkProblems } from "./http/app-links.js";
import { appleSiwaConfigFrom, retryPendingAppleRevocations } from "./http/apple-siwa.js";

const env = loadEnvironment(process.env);
const appleSiwa = appleSiwaConfigFrom(env);
const runtime = await createRuntime(env);
const logger = (entry: Record<string, unknown>): void => console.log(JSON.stringify({ timestamp: new Date().toISOString(), ...entry }));
// The phone app's push and link settings never stop the server: anything unusable is off, and said here once.
for (const problem of [...nativePushStatus(env).problems, ...appLinkProblems(env)]) logger({ level: "warn", event: "owner_app_config", problem });
const telemetry = createTelemetry(env);
const handler = createRequestHandler({ env, store: runtime.store, calendar: runtime.calendar, clock: systemClock, integrations: runtime.integrations, logger, telemetry, ownerWeb: { dir: resolve(process.cwd(), "web/dist") } });
// Review #173: say at boot whether every price for sale is what Stripe charges ("stripe_price_mismatch" or
// "stripe_prices_verified"). Checkout and plan changes check again on their own and refuse on any mismatch.
const bootStripe = createStripeClient(env, fetch);
if (bootStripe) void createPriceGate({ read: (priceId) => bootStripe.priceFacts(priceId), log: logger }).problems(expectedPrices(planCatalog(env)));
const server = createServer(handler);
server.requestTimeout = 15_000;
server.headersTimeout = 10_000;
server.keepAliveTimeout = 5_000;
server.maxRequestsPerSocket = 1_000;

// Speech-to-speech calls: Telnyx streams each conversation here (assistant websocket_settings) and the call's
// conductor keeps the voice on the shop's step plan (application/call-conductor.ts).
const conversationEvents = env.TELNYX_API_KEY && !env.DEMO_MODE
  ? attachConversationEvents(server, {
      secret: env.TOOL_TOKEN,
      // GPT-Live (Dec 1 lab calls): the conductor's OFFICE notes made it lose the conversation and start over, twice
      // a call. On that model the conductor only listens: captures, the instant emergency alert and the hang-up stay;
      // its notes are never sent.
      messenger: isGptLiveModel(env.TELNYX_S2S_MODEL) ? listenOnlyMessenger(new TelnyxAssistantMessenger(env.TELNYX_API_KEY)) : new TelnyxAssistantMessenger(env.TELNYX_API_KEY),
      log: logger,
      resolve: async ({ assistantId, callControlId }) => {
        const route = await runtime.store.getProviderRoute("telnyx", assistantId);
        const tenantId = route?.tenantId ?? (assistantId === env.TELNYX_ASSISTANT_ID ? env.DEFAULT_TENANT_ID : null);
        if (!tenantId) return null;
        const config = await runtime.store.getConfig(tenantId);
        const call = await runtime.store.getCallByProviderId(callControlId).catch(() => null);
        return { tenantId, config, questions: conductorQuestions(call?.tenantId === tenantId ? call : null, config) };
      },
      // The server saves each answer, triages the problem (an emergency alerts the owner at once) and checks the
      // address itself, through the same paths the voice tools use (the call service below, `recovery`), so the
      // voice never stops for them.
      recorder: ({ tenantId, callControlId }) => serviceRecorder(runtime.store, recovery, { tenantId, callControlId }),
      loadFacts: (callControlId) => conductorFacts(runtime.store, callControlId)(),
    })
  : null;

const worker = new OutboxWorker(runtime.store, runtime.sender, systemClock, { publicBaseUrl: env.PUBLIC_BASE_URL });
const recovery = new CallService(runtime.store, runtime.calendar, systemClock, env.PUBLIC_BASE_URL, {
  ownerEmailAvailable: Boolean(env.RESEND_API_KEY && env.RESEND_FROM_EMAIL), pushAvailable: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY), nativePush: nativePushPlatforms(env), urgentCallAvailable: urgentOwnerCallsConfigured(env),
  speechToSpeech: (tenantId) => isSpeechToSpeechTenant(speechToSpeechSettings(env), tenantId),
  // A recovered call's owner text leads with its summary too (see the webhook path in http/app.ts).
  summarizeCall: env.TELNYX_API_KEY && !env.DEMO_MODE && !env.PROVIDER_TEST_MODE
    ? telnyxCallSummarizer({ apiKey: env.TELNYX_API_KEY, store: runtime.store, models: [env.CALL_SUMMARY_MODEL, env.TELNYX_S2S_BACKEND_MODEL], defaultTenantId: env.DEFAULT_TENANT_ID, defaultAssistantId: env.TELNYX_ASSISTANT_ID, log: logger })
    : null,
  // Chase (off unless CHASE_ENABLED): a recovered or dropped call may be called back, as on the webhook path.
  ...(handler.chaseAfterCall ? { afterCall: handler.chaseAfterCall } : {}),
  log: logger,
});
// A call whose end-of-call callback never arrives is finished from Telnyx's own conversation history, so its
// transcript, summary, usage count and callback task are kept. Claimed per call in the shared ledger and
// finalized under the call's lock, so every replica may run it.
const callRecovery = env.TELNYX_API_KEY && !env.DEMO_MODE
  ? new CallRecovery(runtime.store, recovery, new TelnyxProviderCallHistory(env.TELNYX_API_KEY), systemClock, {
      publicBaseUrl: env.PUBLIC_BASE_URL,
      recordings: new TelnyxRecordingClient(env.TELNYX_API_KEY),
      log: logger,
      // Outcome only, like the webhook path: never the caller's name, number, address or transcript.
      onRecovered: (call) => telemetry.capture("call_finalized", call.tenantId, call.tenantId, {
        channel: "provider_history", outcome: call.outcome, emergency: call.emergency?.emergency === true,
        duration_seconds: call.durationSeconds, consent_state: call.consentState, billing_disposition: call.billingDisposition,
      }),
    })
  : null;
// Every live line must post its end-of-call callback here (go-live sets it). Read-only; an error names the shop.
const lineHealth = env.TELNYX_API_KEY && !env.DEMO_MODE
  ? new LineHealthCheck(runtime.store, {
      apiKey: env.TELNYX_API_KEY, publicBaseUrl: env.PUBLIC_BASE_URL, log: logger,
      onMissing: (tenantId) => telemetry.captureException(new Error("A live line is missing its end-of-call callback"), { route: "job:line_health", tenantId }),
    })
  : null;
const deletion = new DataDeletionService(
  runtime.store,
  env.TELNYX_API_KEY ? new TelnyxRecordingClient(env.TELNYX_API_KEY) : null,
);
// "Later" on a call: when its time comes it is back in "Needs reply", with one reminder text.
const snoozeReminders = new SnoozeReminders(runtime.store, systemClock, { publicBaseUrl: env.PUBLIC_BASE_URL });
// Backup for emergencies: each emergency's next step (call the backup, retry once, or flag it) is a due time in
// Postgres, so a deploy or restart between the alert and the wait changes nothing. Locked per call.
const emergencyBackup = new EmergencyBackup(runtime.store, systemClock, {
  publicBaseUrl: env.PUBLIC_BASE_URL, emailAvailable: Boolean(env.RESEND_API_KEY && env.RESEND_FROM_EMAIL),
  pushAvailable: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY), nativePush: nativePushPlatforms(env), log: logger,
});
const summaries = new OwnerSummaryService(runtime.store, systemClock, env.PUBLIC_BASE_URL, { emailAvailable: Boolean(env.RESEND_API_KEY && env.RESEND_FROM_EMAIL) });
const graceLine = new GraceLineService({ store: runtime.store, env, clock: systemClock, log: logger });
// Period-end overage: extra answered calls in a closed billing period, billed once as a Stripe invoice.
const overage = new OverageBillingService(runtime.store, createStripeClient(env, fetch), systemClock, logger);
// Numbers saved before the lookup column existed: hash them so their grace-period voicemail can find the shop.
try {
  const backfill = await runtime.store.backfillInboundNumberLookups();
  if (backfill.updated > 0 || backfill.conflicts > 0) logger({ level: backfill.conflicts > 0 ? "error" : "info", event: "inbound_number_lookup_backfill", ...backfill });
} catch (error) {
  logger({ level: "error", event: "inbound_number_lookup_backfill_failed", error: error instanceof Error ? error.message.slice(0, 300) : "Unknown error" });
}
let workerActive = false;
let nextRecoveryAt = 0;
let nextRetentionAt = 0;
let nextSummaryAt = 0;
let nextGraceAt = 0;
let nextOverageAt = 0;
let nextActivationAt = 0;
let nextFounderAt = 0;
let nextLineHealthAt = 0;
let nextBackupAt = 0;
let nextChaseAt = 0;
let nextCreatorAt = 0;
const runWorker = async (): Promise<void> => {
  if (workerActive) return;
  workerActive = true;
  try {
    const result = await worker.runOnce();
    if (result.sent + result.retried + result.dead + result.held > 0) logger({ level: "info", event: "outbox_cycle", ...result });
    if (Date.now() >= nextBackupAt) {
      nextBackupAt = Date.now() + 5_000;
      try {
        const backup = await emergencyBackup.runOnce();
        if (backup.calledBackup + backup.flagged > 0) logger({ level: "info", event: "emergency_backup_cycle", ...backup });
      } catch (error) {
        logger({ level: "error", event: "emergency_backup_cycle_failed", error: error instanceof Error ? error.message.slice(0, 300) : "Unknown error" });
        telemetry.captureException(error, { route: "job:emergency_backup" });
      }
    }
    if ((env.CHASE_ENABLED || env.CHASE_LAB_TENANT_IDS.length > 0) && Date.now() >= nextChaseAt) {
      // Chase: each call back's next step is a due time in Postgres (deploy-safe), locked per call.
      nextChaseAt = Date.now() + 5_000;
      try {
        const chase = await handler.runChase();
        if (chase.dialed + chase.stopped > 0) logger({ level: "info", event: "chase_cycle", ...chase });
      } catch (error) {
        logger({ level: "error", event: "chase_cycle_failed", error: error instanceof Error ? error.message.slice(0, 300) : "Unknown error" });
        telemetry.captureException(error, { route: "job:chase" });
      }
    }
    if (Date.now() >= nextRecoveryAt) {
      nextRecoveryAt = Date.now() + 30_000;
      for (const tenantId of await runtime.store.listTenantIds()) {
        try {
          // The blind closure is the last resort: a call Telnyx still has the conversation for is finished from it.
          const recovered = await recovery.recoverStaleCalls(tenantId, undefined, callRecovery ? (call) => callRecovery.lastChance(call) : undefined);
          if (recovered > 0) logger({ level: "warn", event: "stale_calls_recovered", tenantId, recovered });
        } catch (error) {
          logger({ level: "error", event: "stale_call_recovery_failed", tenantId, error: error instanceof Error ? error.message.slice(0, 300) : "Unknown error" });
          telemetry.captureException(error, { route: "job:stale_call_recovery", tenantId });
        }
      }
    }
    if (Date.now() >= nextRetentionAt) {
      nextRetentionAt = Date.now() + 60 * 60_000;
      // A live shop's calls are kept for good (deleted when the owner asks); demo and long-cancelled shops still expire.
      const { purgedWebhooks, purgedToolLedger, purgedCalls, purgedRecordings, purgedSignIn } = await runRetentionCycle(runtime.store, new Date(), deletion, (tenantId, error) => {
        logger({ level: "error", event: "retention_cycle_failed", tenantId, error: error instanceof Error ? error.message.slice(0, 300) : "Unknown error" });
        telemetry.captureException(error, { route: "job:retention", tenantId });
      });
      if (purgedCalls > 0) logger({ level: "info", event: "retention_cycle", purged: purgedCalls });
      if (purgedRecordings > 0) logger({ level: "info", event: "recording_retention_cycle", purged: purgedRecordings });
      if (purgedWebhooks > 0) logger({ level: "info", event: "webhook_retention_cycle", purged: purgedWebhooks });
      if (purgedToolLedger > 0) logger({ level: "info", event: "tool_ledger_retention_cycle", purged: purgedToolLedger });
      if (purgedSignIn > 0) logger({ level: "info", event: "app_sign_in_retention_cycle", purged: purgedSignIn });
      // Sign in with Apple revocations Apple didn't take when an account was deleted (http/apple-siwa.ts). Not awaited:
      // a bounded batch of Apple calls runs beside the other jobs and never holds up this cycle.
      void retryPendingAppleRevocations({ store: runtime.store, fetcher: fetch, config: appleSiwa, now: () => new Date(), log: logger })
        .then((apple) => { if (apple.revoked + apple.gaveUp > 0) logger({ level: "info", event: "apple_siwa_revoke_retry", ...apple }); })
        .catch((error: unknown) => logger({ level: "error", event: "apple_siwa_revoke_retry_failed", error: error instanceof Error ? error.message.slice(0, 300) : "Unknown error" }));
    }
    if (Date.now() >= nextSummaryAt) {
      nextSummaryAt = Date.now() + 60_000;
      const queued = await summaries.runOnce();
      if (queued.smsQueued + queued.emailQueued > 0) logger({ level: "info", event: "owner_summaries_queued", ...queued });
      // Every minute too: a snoozed call comes back within a minute of its time. Locked per task, keyed in the outbox.
      try {
        const reminders = await snoozeReminders.runOnce();
        if (reminders.reopened > 0) logger({ level: "info", event: "snooze_reminders", ...reminders });
      } catch (error) {
        logger({ level: "error", event: "snooze_reminders_failed", error: error instanceof Error ? error.message.slice(0, 300) : "Unknown error" });
        telemetry.captureException(error, { route: "job:snooze_reminders" });
      }
    }
    if (Date.now() >= nextGraceAt) {
      // Billing grace line: day-23 reminder and day-30 release. Locked and idempotent, so every replica may run it.
      nextGraceAt = Date.now() + 10 * 60_000;
      const grace = await graceLine.runOnce();
      if (grace.reminded + grace.released > 0) logger({ level: "info", event: "grace_line_cycle", ...grace });
    }
    if (Date.now() >= nextActivationAt) {
      // Waiting paid shops go live once prerequisites clear; opted-in owners get the opt-in text once texting is approved.
      nextActivationAt = Date.now() + 10 * 60_000;
      const activation = await handler.runActivationJobs();
      if (activation.activated + activation.blocked + activation.optInConfirmations > 0) logger({ level: "info", event: "activation_cycle", ...activation });
    }
    if (Date.now() >= nextFounderAt) {
      // Brock's email when forwarding still isn't confirmed 20 minutes after "Set it up with me". Locked per shop
      // and keyed in the outbox, so every replica may run it.
      nextFounderAt = Date.now() + 60_000;
      const founder = await handler.runFounderFollowups();
      if (founder.queued > 0) logger({ level: "info", event: "founder_followup_cycle", ...founder });
    }
    if (lineHealth && Date.now() >= nextLineHealthAt) {
      // At startup and every six hours: two reads per shop.
      nextLineHealthAt = Date.now() + 6 * 60 * 60_000;
      const health = await lineHealth.runOnce();
      logger({ level: health.missing + health.failed > 0 ? "error" : "info", event: "line_health_cycle", ...health });
    }
    if (Date.now() >= nextOverageAt) {
      // Hourly: a period closes at most once a month per shop; locked and idempotent across replicas.
      nextOverageAt = Date.now() + 60 * 60_000;
      const billed = await overage.runOnce();
      if (billed.billed + billed.failed > 0) logger({ level: billed.failed > 0 ? "error" : "info", event: "overage_cycle", ...billed });
    }
    if (Date.now() >= nextCreatorAt) {
      // Hourly: free creator access that ended or was removed goes to the normal paywall (a removal also does it at once).
      nextCreatorAt = Date.now() + 60 * 60_000;
      try {
        const creators = await handler.runCreatorAccess();
        if (creators.ended + creators.failed > 0) logger({ level: creators.failed > 0 ? "error" : "info", event: "creator_access_cycle", ...creators });
      } catch (error) {
        logger({ level: "error", event: "creator_access_cycle_failed", error: error instanceof Error ? error.message.slice(0, 300) : "Unknown error" });
        telemetry.captureException(error, { route: "job:creator_access" });
      }
    }
  } catch (error) {
    logger({ level: "error", event: "outbox_failed", error: error instanceof Error ? error.message.slice(0, 300) : "Unknown error" });
    telemetry.captureException(error, { route: "job:outbox" });
  } finally {
    workerActive = false;
  }
};
const interval = setInterval(() => void runWorker(), 1_000);
interval.unref();

// Graceful call length: system messages to the live assistant at 4:30 and 5:30. Its own loop, so a slow job above
// never delays a nudge. Claimed per call in the shared ledger, so every replica may run it.
const callLength = env.TELNYX_API_KEY && !env.DEMO_MODE
  ? new CallLengthGuard(runtime.store, new TelnyxAssistantMessenger(env.TELNYX_API_KEY), systemClock, logger)
  : null;
// Custom voice pipeline calls: hung up through Call Control and finished from the record if still open at the time
// limit plus 30 s (application/pipeline-backstop.ts). Only with the pipeline on.
const pipelineBackstop = env.TELNYX_API_KEY && env.PIPELINE_TOKEN && !env.DEMO_MODE
  ? (() => {
      const control = new TelnyxAssistantMessenger(env.TELNYX_API_KEY);
      return new PipelineTimeBackstop(runtime.store, recovery, (callControlId, commandId) => control.hangUp(callControlId, commandId), systemClock, logger);
    })()
  : null;
let callLengthActive = false;
const runCallLength = async (): Promise<void> => {
  if ((!callLength && !pipelineBackstop) || callLengthActive) return;
  callLengthActive = true;
  try {
    await callLength?.runOnce();
    const backstop = await pipelineBackstop?.runOnce();
    if (backstop && backstop.closed + backstop.failed > 0) logger({ level: backstop.failed > 0 ? "error" : "warn", event: "pipeline_backstop_cycle", ...backstop });
  } catch (error) {
    logger({ level: "error", event: "call_length_cycle_failed", error: error instanceof Error ? error.message.slice(0, 300) : "Unknown error" });
    telemetry.captureException(error, { route: "job:call_length" });
  } finally {
    callLengthActive = false;
  }
};
const callLengthInterval = setInterval(() => void runCallLength(), 5_000);
callLengthInterval.unref();

// Call recovery: its own loop, so a slow job above never delays a call's record.
let callRecoveryActive = false;
const runCallRecovery = async (): Promise<void> => {
  if (!callRecovery || callRecoveryActive) return;
  callRecoveryActive = true;
  try {
    const result = await callRecovery.runOnce();
    if (result.recovered + result.failed > 0) logger({ level: result.failed > 0 ? "warn" : "info", event: "call_recovery_cycle", ...result });
  } catch (error) {
    logger({ level: "error", event: "call_recovery_cycle_failed", error: error instanceof Error ? error.message.slice(0, 300) : "Unknown error" });
    telemetry.captureException(error, { route: "job:call_recovery" });
  } finally {
    callRecoveryActive = false;
  }
};
const callRecoveryInterval = setInterval(() => void runCallRecovery(), 15_000);
callRecoveryInterval.unref();

await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(env.PORT, env.HOST, () => resolve());
});
logger({ level: "info", event: "server_started", host: env.HOST, port: env.PORT, demoMode: env.DEMO_MODE, analytics: telemetry.enabled });
void runWorker();

const shutdown = async (signal: string): Promise<void> => {
  logger({ level: "info", event: "shutdown_started", signal });
  clearInterval(interval);
  clearInterval(callLengthInterval);
  clearInterval(callRecoveryInterval);
  conversationEvents?.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await runtime.close();
  // Deliver queued analytics and errors before the container stops.
  await telemetry.shutdown().catch(() => undefined);
  process.exit(0);
};
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));
