import { ICON_FILES } from "../admin/icons.js";
import { callRecordingOn, greetingWithNotice, RECORDING_KEEP_DAYS, RECORDINGS_DEFAULT_CENTS, recordingsPriceIds } from "../domain/recordings.js";
import { recordingLink, registerPotentialRecording } from "../application/call-recovery.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { continueOwnerAlertCall, ownerAlertState, urgentOwnerCallsConfigured } from "../adapters/telnyx-owner-call.js";
import { backupCallState, continueBackupCall } from "../adapters/telnyx-backup-call.js";
import { EmergencyBackup, recordBackupAgreement } from "../application/emergency-backup.js";
import { backupGotItWords } from "../domain/emergency-backup.js";
import { ackBy, acknowledgeOpened, apiFollowup, backupApi, backupSettings } from "./backup-routes.js";
import { grantOwnerCallConsent, hasOwnerCallConsent, OWNER_CALL_CONSENT_SETTINGS_DETAIL, OWNER_CALL_CONSENT_SETTINGS_VERSION, revokeOwnerCallConsent } from "../domain/owner-call-consent.js";
import { deviceId, listPushSubscriptions, parsePushSubscription, removePushSubscriptions, savePushSubscription } from "../adapters/web-push.js";
import { appleSiwaConfigFrom, appleSiwaConfigProblem, revokeAppleSignIns } from "./apple-siwa.js";
import { revokeGoogleGrants } from "./google-revoke.js";
import { APP_DEVICE_COOKIE, appDeviceCookie, appLinkFiles, clearAppDeviceCookie, isOwnerAppRequest } from "./app-links.js";
import { META_ATTRIBUTION_KEY, META_MAX_SEND_ROUNDS, META_PROVIDER, META_RETRY_WAITS_MS, META_SUBSCRIBE_PENDING_KEY, META_SUBSCRIBE_SENT_KEY, allowMetaPixel, injectMetaPixel, metaBrowserIds, metaEventId, parseAttribution, prefersNoTracking, sendMetaEvent, subscribeEvent, type MetaAttribution, type MetaSubscribe } from "./meta-conversions.js";
import { HANDOFF_BILLING_FAILED, HANDOFF_CHECKOUT_FAILED, HANDOFF_NEXTS, HANDOFF_PAGES, HANDOFF_TOO_MANY, SHEET_FALLBACK_PAGES, createHandoff, handoffDoneUrl, handoffReturn, handoffReturnWords, handoffVia, isHandoffState, renderHandoffExpired, renderHandoffPage, renderHandoffReturn, sheetPageOf, spendHandoff, type HandoffKind, type HandoffNext, type HandoffStatus } from "./app-handoff.js";
import { nativeDeviceId, nativePushPlatforms, parseNativeDevice, pushDeviceCount, markSessionSignedOut, readNativeBinding, registerNativeDevice, removeNativeDevices, revokeNativeDevice, signOutPhone, type PushReach } from "../adapters/native-push.js";
import { lineLiveNotifications, ownerPushNotification } from "../application/owner-alerts.js";
import { SERVICE_WORKER, WEB_MANIFEST } from "./pwa.js";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { z } from "zod";
import { renderAdminResetLink, renderCallbackLink, renderForgotPassword, renderResetPassword, renderCallDetail, renderConfig, renderCreatorConfirmSent, renderDashboard, renderLanding, renderLogin, renderOwnerAccounts, renderOwnerDashboard, renderOwnerLogin, renderOwnerSignup, renderPilotSignups, renderPrivacy, renderSupport, renderPrompt, renderReadiness, renderSimulator, renderStart, renderStartReceived, renderTerms, PASSWORD_MIN_LENGTH, SIGNUP_EMAIL_TAKEN, type AdminChrome, type CreatorAccessSection, type SignupFieldErrors } from "../admin/render.js";
import { buildActivationReport, shopActivationBlockers, type ActivationReport } from "../application/readiness.js";
import { runAllSimulations, runSimulation, SIMULATION_SCENARIOS, type SimulationScenarioId } from "../application/simulator.js";
import { CallService, ToolWriteInProgressError } from "../application/call-service.js";
import { approvedTransferTargets } from "../application/transfer-policy.js";
import { joinTeam, queueEmailConfirmation, teamApi } from "./team-routes.js";
import { CALL_PATH_SCRIPT, renderCallPath, renderOwnerCallRecord, renderOwnerSettings } from "../admin/owner-app.js";
import { buildCallPath, type CallPath } from "../domain/call-path.js";
import { chargeSentence, CREATOR_ADDON_NOTE, hasPlanAccess, isCompStatus, isCreatorStatus, isPaidStatus, isUnpaidSignup, maySendAsShop } from "../domain/billing.js";
import { ADDON_NAME, ADDON_RETIRED, ADDON_RETIRED_AT, addOneMonth, billedPlan, currentPlan, oneMonthBefore, hasUnlimitedPrice, introCouponId, knownPlans, legacyPlanPriceIds, monthlyCents, normalizePlanId, pickPlan, planCatalog, planForPriceIds, planPriceIds, priceQuote, prorationEstimateCents, unlimitedPriceIds, withoutAddOn, type Plan, type PlanId } from "../domain/plans.js";
import { GuaranteeError, LeadGuaranteeService, recordFirstPaid, recordUnlimitedObservation, type UnlimitedItem } from "../application/billing-jobs.js";
import { callbackLinkMatches, OWNER_SMS_OPT_IN_CONFIRMATION, pausedVoicemailNote, readCallbackLinkToken, voicemailSms } from "../domain/owner-sms.js";
import { isCallLinkCode } from "../domain/call-links.js";
import { ownerCallLink } from "../application/call-links.js";
import { callsCsv, callsCsvFileName, callsCsvRange, callsInRange } from "./calls-csv.js";
import { hoursFromChoice } from "../domain/hours.js";
import { SMS_CONSENT_VERSION } from "../admin/footer.js";
import { renderDialHandoff, renderErrorPage } from "../admin/error-page.js";
import { EMAILED_HANDOFF_TTL_MS, HANDOFF_PROVIDER, isShortHandoffId, readDialHandoffToken, readShortHandoff, SHORT_HANDOFF_PREFIX, shortHandoffId, shortHandoffRecord } from "../domain/dial-handoff.js";

import { ALL_PARTY_CONSENT_STATES, isUsDialable, serviceAreaState, stateForPhone, timezoneForState } from "../domain/area-codes.js";
import { areaForPhone } from "../domain/area-cities.js";
import { ALWAYS_ON_LINE, ALWAYS_ON_WORDS, EMERGENCY_CHOICES } from "../domain/emergency-choices.js";
import { otherServiceProblem, REPEAT_CALLER_DAILY_LIMIT } from "../domain/owner-inputs.js";
import { MAX_USAGE_ALERT_PERCENT, MIN_USAGE_ALERT_PERCENT, currentBillingPeriod, isValidUsageAlertPercent } from "../domain/usage.js";

export { currentBillingPeriod };
import { localDate, parseDaysOff } from "../domain/days-off.js";
import { apiCall, apiDashboard, apiSettings, apiTask, CALL_STEP_FIELDS, maskedPhone, mergedSettingsForm, ownerMobileShown, sentAlerts, settingsUpdate, textsOn, type ApiCallDetail, type ApiPlan, type ApiRecordingState, type SettingsUpdate } from "./owner-api-model.js";
import { approvedAnswer } from "../domain/approved-answer.js";
import { isExplicitHumanRequest } from "../domain/human-request.js";
import { resolvesToSpeechToSpeech, saveAssistantConfig } from "../adapters/assistant-config.js";
import { DataDeletionService } from "../application/data-deletion.js";
import { claimDailyAllowance, claimDailyAllowanceAt, returnDailyAllowanceAt } from "../application/daily-allowance.js";
import { TeamService } from "../application/team-service.js";
import { formatBrandedEmailBody, formatEmailBody } from "../adapters/resend.js";
import { EMAIL_LOGO_PATH } from "../domain/email-layout.js";
import { voicemailEmailContent } from "../domain/owner-email.js";
import { billingPausedText, billingRestoredText, forwardingHelpEmail, readableCarrier } from "../domain/notices.js";
import { anyGoogleClient, clientForAttempt, clientForNewConnections, encodeGoogleConnection, GOOGLE_ACCOUNT_KEY, GOOGLE_CALENDAR_SCOPES, GOOGLE_REVOKED_KEY, missingCalendarPermissions, oauthAttemptKey, type GoogleOAuthClient } from "../adapters/google-oauth-clients.js";
import { redactError, withTimeout } from "../application/retry.js";
import { parseOwnerDestinations, type Environment } from "../config/environment.js";
import { createDemoConfig, normalizeServiceAreaInput } from "../domain/config.js";
import { CALL_STEP_KEYS, callSteps, hiddenCallPathSteps, MAX_CUSTOM_QUESTION_LENGTH, MAX_CUSTOM_QUESTIONS, normalizeCallSteps, normalizeCustomQuestions, parseCustomQuestions, switchedOffStep, type CallSteps } from "../domain/call-steps.js";
import { TRADES, tradeForShopName, tradeShortLabel } from "../domain/trades.js";
import type { BusinessConfig, CallbackTask, CallRecord, OwnerAccount, PilotSignup, SubscriptionRecord, UsageSummary } from "../domain/models.js";
import type { OwnerSession } from "../security/owner-auth.js";
import { clearOwnerSessionCookie, createPasswordResetToken, hasUsablePassword, hashOwnerPassword, isPasswordless, hashPasswordResetToken, mintOwnerSession, ownerSessionCookie, ownerSessionIssuedAt, OWNER_APP_SESSION_TTL_SECONDS, PASSWORDLESS_HASH, renewedAppSession, sessionMatchesAccount, verifyOwnerCsrf, verifyOwnerPassword, verifyOwnerSession, BILLING_SESSION_COOKIE, billingSessionCookie, billingSessionKey, clearBillingSessionCookie, mintBillingSession, verifyBillingSession, type BillingSession } from "../security/owner-auth.js";
import { createAdminSignIn } from "./admin-sign-in.js";
import { createOwnerSignIn, GOOGLE_SIGN_IN_CALLBACK, isSignInState, safeNext, verifiedSignupEmail, type PendingSignup } from "./owner-sign-in.js";
import { audioRecordingEnabled, buildTelnyxAssistantUpdate, buildTelnyxGreeting, buildVoiceSystemPrompt, CALL_TIME_LIMIT_SECONDS, SPAM_CATEGORIES, TRANSFER_RECORDING_NOTICE, WRAP_UP_AFTER_SECONDS } from "../voice/system-prompt.js";
import { isSpeechToSpeechTenant, speechToSpeechInstructionsFit, speechToSpeechSettings, voiceAscii } from "../voice/voice-mode.js";
import { buildSpeechToSpeechPrompt, speechToSpeechPrompts } from "../voice/s2s-prompt.js";
import { buildPipelinePrompt, buildPipelineTools, type PipelineCallContext } from "../voice/pipeline-prompt.js";
import { buildLabS2sPrompt, labS2sToolNames, type LabS2sFacts } from "../voice/lab-s2s.js";
import { isLeanVoiceTenant, leanToolNames, leanVoiceFor, leanVoiceSettings } from "../voice/lean-voice.js";
import { changedPrices, chargedPrices, createPriceGate, isAddOnRemoval, planForChange, type ExpectedPrice } from "../application/price-gate.js";
import { isOttoVoice, ottoVoiceKeyFor } from "../voice/otto-voices.js";
import { FIND_ADDRESS_NOT_FOUND, FIND_ADDRESS_OFF, FIND_ADDRESS_PATH, findAddressAnswer, placesQuery } from "../voice/find-address.js";
import { searchPlacesText } from "../adapters/google-places.js";

/** LAB ONLY: how long after the lab assistant's call-start webhook arrives its prompt's facts may take, in all. */
const LAB_S2S_BUDGET_MS = 1_200;
/** A Chase call's own call-control events (the assistant's events fall through to the usual handlers). */
const CHASE_CONTROL_EVENTS = new Set(["call.initiated", "call.answered", "call.hangup", "call.speak.ended", "call.machine.premium.detection.ended", "call.machine.premium.greeting.ended"]);
import { pipelineMessage, pipelineSay } from "../voice/pipeline-say.js";
import { ownerTextDraft } from "../domain/owner-text-draft.js";
import { pipelineGreetings } from "../voice/pipeline-prompt.js";
import { spokenOwnerName } from "../voice/owner-words.js";
import { PipelineConductors } from "../application/pipeline-conductors.js";
import { claimOnce } from "../application/claim-once.js";
import { conductorQuestions } from "../application/call-conductor.js";
import { isPipelineCall } from "../domain/pipeline-call.js";
import { isVoiceLabTenant, readVoiceLabLine } from "../application/voice-lab.js";
import { FAILED_TOOL_STATUSES, failureVariants, LEAN_TOOL_ROUTES, MAX_PROVIDER_CALL_ID_LENGTH, TOOL_DEADLINE_MS, TOOL_FAILED_EVENT, TOOL_ROUTES, toolFailure, toolLimitReached, toolSwitchedOff, withinToolBudget, withNextQuestion, withNextQuestionHint, type ToolFailure, type ToolLimitReason, type VoiceToolName } from "../voice/tool-results.js";
import { callScreeningSetting, ensureCallEndCallback, ensureInboundCallScreening, NumberUnavailableError, TelnyxProvisioner } from "../adapters/telnyx-provisioning.js";
import { AMD_ENDED_EVENT, FORWARDING_CHECK_SPEECH, forwardingCheckState, GREETING_ENDED_EVENT, SCREENING_DETECTED_EVENT, TelnyxForwardingClient, TelnyxRequestError } from "../adapters/telnyx-forwarding.js";
import { SETUP_CALL_TIME_LIMIT_SECS, SETUP_CALLS_PER_DAY, SETUP_HELP_TOOL_NAMES, SETUP_HELP_TOOL_PREFIX, setupHelpState, setupSorrySpeech, TelnyxSetupCaller, type SetupCallFacts, type SetupHelpToolName, type SetupTestSummary } from "../adapters/telnyx-setup-call.js";
import { FOUNDER_GOOGLE_SCOPES, FounderCalendarReadError, FounderCalendars, FounderConnectError } from "../adapters/founder-calendar.js";
import { FounderFollowup, type FounderBookingFacts } from "../application/founder-followup.js";
import { founderBookingToken, founderCallIcs, founderConnectTokenValid, ownerFirstName, prettyPhone, readFounderBookingToken, slotFullLabel } from "../domain/founder-booking.js";
import { renderFounderBooking, renderFounderCalendars, type FounderBookingView } from "../admin/founder.js";
import { ensureReviewAccount, isLinkPreview, REVIEW_NO_LINE, ReviewAccountError, reviewAccountTokenValid } from "../application/review-account.js";
import { renderReviewAccount } from "../admin/review-account.js";
import { dialsBackToOtto } from "../application/forwarding-loop.js";
import { forwardingHeaderLog, maskPhones } from "../domain/forwarding-headers.js";
import { liveSinceLock } from "../application/owner-summary-service.js";
import { carrierFamily, voicemailMiss, everyCallLikelyOn, mayForwardAll, everyCallProven, forwardingChoice, RING_FIRST_INSTEAD_MISSES, forwardingOffInstruction, forwardingStopCode, parseTestedFor, everyCallVerdict, rangSeconds, ringFirstVerdict, SETUP_CALL_STALE_MS, type CarrierFamily, type CarrierInfo, forwardingPlan, gsmNetwork, parseRingFirstMisses, ringFirstMissesKept, type ForwardingMode, type TestedFor } from "../domain/forwarding.js";
import { forwardingClear, forwardingSteps, forwardToDigits, ringFirstNext } from "../domain/forwarding-steps.js";
import { currentTestedFor, FORWARDING_CHECK_WINDOW_MS, forwardingCheckStatus, forwardingUpdateNow, shopForwardingPlan, type ForwardingCheckRecord, type ForwardingState } from "./owner-api-model.js";
import {
  clearGrace,
  recordGraceVoicemail,
  GRACE_DAYS,
  GRACE_PROVIDER,
  GRACE_STARTED_KEY,
  graceStartedAt,
  queueOwnerMessage,
  releaseProvisionedLine as releaseLine,
  renderHangupTexml,
  renderVoicemailTexml,
  transcriptSnippet,
  VOICEMAIL_FALLBACK_DELAY_MS,
  voicemailToken,
  voicemailTokenMatches,
  type GraceContext,
} from "../application/grace-line.js";
import { PLATFORM_TENANT_ID, type CalendarPort, type Clock, type Store } from "../ports.js";
import {
  asTelnyxConversationEnded,
  asTelnyxInitialization,
  callerReputation,
  asTelnyxMessageFinalized,
  asTelnyxMessageReceived,
  parseTelnyxEnvelope,
  parseTelnyxTexmlCallback,
  TelnyxRecordingClient,
  TelnyxVoiceRoutingClient,
  telnyxEventId,
  toTelnyxCallSummary,
  toTelnyxTexmlCallSummary,
  verifyTelnyxWebhook,
} from "../adapters/telnyx.js";
import { CARD_UPDATE_TAG, firstChargeFromEvent, StripeBillingClient, subscriptionFromStripeEvent, verifyStripeWebhook, type BillLine, type CardOnFile, type StripeEvent } from "../adapters/stripe.js";
import { noopTelemetry, type Telemetry } from "../adapters/posthog.js";
import { TelnyxTranscriber, type Transcriber } from "../adapters/telnyx-transcribe.js";
import { telnyxCallSummarizer } from "../adapters/telnyx-call-summary.js";
import type { CallSummarizer } from "../domain/call-summary.js";
import { nodePageFetcher, systemResolver, websiteSuggestions, websiteUrl, WebsiteError, type PageFetcher, type Resolver, type SuggestionModel } from "../application/website-suggestions.js";
import { cleanHeard, parseClipUpload, respell, withPronunciation, wordFromHeard, WORD_CLIP_MAX_BYTES } from "../domain/word-clips.js";
import { taskChoice, withOwnerBookings, type TaskChoice } from "../domain/task-outcome.js";
import { injectAnalytics, POSTHOG_PROXY_PREFIX, proxyToPostHog } from "./posthog-proxy.js";
import {
  adminCookie,
  bearerMatches,
  clearGoogleOAuthCookie,
  createGoogleOAuthAttempt,
  csrfForSession,
  HttpError,
  isCrossSiteFormPost,
  mintAdminSession,
  parseForm,
  parseJson,
  RateLimiter,
  readBody,
  readCookie,
  requestIp,
  redirect,
  sendHtml,
  sendJson,
  setSecurityHeaders,
  verifyAdminSession,
  verifyCsrf,
  verifyGoogleOAuthAttempt,
} from "./security.js";
import { ROBOTS_TXT, SITE_URL, sitemapXml } from "../admin/seo.js";
import { chaseCallClientState, chaseCallState, TelnyxChaseCaller, type ChaseCallState } from "../adapters/telnyx-chase-call.js";
import { Chase, chaseError } from "../application/chase.js";
import { CreatorAccess, type CreatorProof } from "../application/creator-access.js";
import { creatorEndsAt, creatorGrantState, defaultCreatorEndDate, parseCreatorPlan } from "../domain/creator-access.js";
import { CHASE_CALL_FLAG, CHASE_VERDICT_WAIT_MS, chaseOpeningMs, chaseOpeningParts, type ChaseItem } from "../domain/chase.js";
import { buildChasePrompt, chaseToolNames, chaseTools } from "../voice/chase-prompt.js";
import { chaseActive, chaseApi, chaseCard, chaseOnCall, syncChaseFromStripe, type ChaseContext } from "./chase-routes.js";

/** Public pages that answer HEAD like GET. Everything else keeps HEAD off, so no GET handler with side effects runs. */
const HEAD_AS_GET = new Set(["/", "/signup", "/login", "/privacy", "/terms", "/support", "/robots.txt", "/sitemap.xml"]);
/** The www alias, sent on to SITE_URL. */
const WWW_HOST = "www.callotto.co";

/** Brock's founder-calendar connect: its own cookie on the shared Google redirect path, never the owner's. */
const FOUNDER_OAUTH_COOKIE = "afo_google_founder";
/** The signed link (k) the connect started with, carried to Google's return so it goes back with that same link (or FOUNDER_RETURN_ADMIN). */
const FOUNDER_RETURN_COOKIE = "afo_google_founder_k";
const FOUNDER_OAUTH_PATH = "/app/integrations/google";
/** The return cookie of a connect started with admin access: no link, just "go back to the admin page". */
const FOUNDER_RETURN_ADMIN = "admin";
/** The number the owner asked our team to call for a setup call (secret "founder" / this key), when theirs reaches Otto. */
const FOUNDER_CALL_NUMBER = "call_number";

/** Otto's AI setup helper's call to an owner, as the help endpoint and the call's webhooks write it. */
interface SetupCallRecord {
  startedAt?: string;
  callControlId?: string;
  device?: SetupCallFacts["device"];
  to?: string;
  answeredAt?: string;
  endedAt?: string;
  hangupCause?: string | null;
  /** How it ended, for the screen and the log. */
  outcome?: SetupCallOutcome;
  /** A time with our team was booked on this call. */
  bookedAt?: string;
  /** The setup helper emailed the forwarding steps on this call: once per call, however often the model asks. */
  stepsEmailedAt?: string;
  /**
   * What each helper tool answered on this call, in order (name and status only). A speech-to-speech helper's tools
   * are run by its delegation backend and never show in Telnyx's conversation history, so the support-call selftest
   * reads them here.
   */
  tools?: Array<{ name: string; status: string }>;
}

/** How many helper tool answers a support call's record keeps (a six-minute call makes far fewer). */
const SETUP_TOOL_LOG_LIMIT = 40;

/**
 * A support call's helper tool answers with one more, kept to SETUP_TOOL_LOG_LIMIT. Past the limit the oldest answer
 * that worked goes first, so a runaway call's later answers never push a failed one off the record.
 */
function withSetupTool(tools: SetupCallRecord["tools"], entry: { name: string; status: string }): NonNullable<SetupCallRecord["tools"]> {
  const next = [...(tools ?? []), entry];
  while (next.length > SETUP_TOOL_LOG_LIMIT) {
    const worked = next.findIndex((item) => !FAILED_TOOL_STATUSES.has(item.status));
    next.splice(worked < 0 ? 0 : worked, 1);
  }
  return next;
}

/** done: they talked; missed: never picked up; voicemail: a machine answered; looped: their phone sent it to Otto. */
type SetupCallOutcome = "done" | "missed" | "voicemail" | "looped" | "failed";
/**
 * A forwarding test as the setup helper reads it (from the same status the screen shows): passed, failed with one
 * plain reason, or still calling. `say` is what it reads to the owner.
 */
const SETUP_TEST_WORDS: Partial<Record<ReturnType<typeof forwardingCheckStatus>, SetupTestSummary & { say: string }>> = {
  idle: { status: "not_run", detail: "No test yet.", say: "There's no test yet." },
  calling: { status: "not_run", detail: "A test is calling their business phone now.", say: "The test is calling your business phone now." },
  passed: { status: "passed", detail: "Calls reach Call Otto.", say: "It worked. Calls to your business number reach Otto." },
  forwards_all: { status: "failed", detail: "Ring first is picked, but every call still goes to Otto with no ring: turn forwarding off first, then dial the ring-first code.", say: "Calls reach Otto, but your phone didn't ring first. Every call is still forwarded." },
  rings_first: { status: "failed", detail: "Every call is picked, but their phone rang first: the every-call setting isn't on yet.", say: "Your phone rang first, so every call isn't on yet." },
  phone_answers: { status: "failed", detail: "Their phone answered the test itself (Live Voicemail or call screening), so it never reached Otto.", say: "Your phone answered the test itself, so it never reached Otto." },
  voicemail: { status: "failed", detail: "The test went to their voicemail: forwarding isn't on.", say: "The test went to your voicemail, so forwarding isn't on yet." },
  you_answered: { status: "failed", detail: "Their phone answered the test itself (Live Voicemail or call screening), so it never reached Otto.", say: "Your phone answered the test itself, so it never reached Otto." },
  declined: { status: "failed", detail: "The test was declined and didn't reach Otto.", say: "The test was declined and didn't reach Otto." },
  not_reached: { status: "failed", detail: "The test didn't reach Otto: forwarding isn't on yet.", say: "The test didn't reach Otto, so forwarding isn't on yet." },
};

/** The helper's tools: callControlId -> tenantId, on the platform tenant. */
const SETUP_HELP_PROVIDER = "setup-help";

function parseTimes(value: string | null): string[] {
  try {
    const parsed = value ? JSON.parse(value) as unknown : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && Number.isFinite(Date.parse(item))) : [];
  } catch {
    return [];
  }
}

/** Unknown or expired /c/ codes one connection may try in an hour before every /c/ code is refused to it. */
const CALL_LINK_MISSES_PER_HOUR = 20;

/** Ringing or on the call: not ended, inside the ring window or (answered) the call's hard cap plus a minute. */
function setupCallLive(call: SetupCallRecord, nowMs: number): boolean {
  if (call.endedAt || typeof call.startedAt !== "string") return false;
  if (!call.answeredAt) return setupCallRinging(call, nowMs);
  return nowMs - Date.parse(call.answeredAt) < (SETUP_CALL_TIME_LIMIT_SECS + 60) * 1_000;
}

function readSetupCall(value: string | null): SetupCallRecord | null {
  try {
    const parsed = value ? JSON.parse(value) as unknown : null;
    return parsed && typeof parsed === "object" ? parsed as SetupCallRecord : null;
  } catch {
    return null;
  }
}

/** Still ringing: not picked up or ended, inside the 2 minutes the app shows "calling now" (it rings up to 30 s). */
function setupCallRinging(call: SetupCallRecord, nowMs: number): boolean {
  return !call.answeredAt && !call.endedAt && typeof call.startedAt === "string" && nowMs - Date.parse(call.startedAt) < 2 * 60_000;
}

/** Telnyx hang-up causes that mean the owner never picked up: rang out, busy, declined, or the number didn't ring. */
const SETUP_CALL_MISSED_CAUSES = new Set(["timeout", "no_answer", "user_busy", "call_rejected", "not_found"]);

const dateTime = z.string().datetime({ offset: true });
/** The voice pipeline's call ids are Telnyx call_control_ids. */
const pipelineCallId = z.string().min(1).max(MAX_PROVIDER_CALL_ID_LENGTH);
const pipelineStartSchema = z.object({
  call_id: pipelineCallId,
  to: z.string().min(3).max(40),
  from: z.string().min(1).max(40),
  started_at: dateTime.optional(),
}).strip();
const pipelineUtteranceSchema = z.object({
  call_id: pipelineCallId,
  role: z.enum(["user", "assistant"]),
  text: z.string().max(4_000),
  at: dateTime.optional(),
}).strip();
const pipelineEndedSchema = z.object({
  call_id: pipelineCallId,
  ended_at: dateTime,
  duration_sec: z.number().nonnegative().max(24 * 60 * 60),
  from: z.string().max(40).default(""),
  reason: z.string().max(200).nullable().optional(),
  // The voice recorded this call for the voice lab (LAB_RECORD), not for the shop's recordings add-on.
  lab_recorded: z.boolean().optional(),
  messages: z.array(z.object({
    role: z.enum(["user", "assistant", "tool", "system"]),
    content: z.string().max(20_000).optional(),
    timestamp: dateTime.optional(),
    tool_calls: z.array(z.object({ function: z.object({ name: z.string().max(100), arguments: z.string().max(20_000) }) }).passthrough()).max(50).optional(),
    tool_call_id: z.string().max(200).optional(),
  }).strip()).max(2_000).default([]),
}).strip();
/** The tool-ledger key that keeps the access a pipeline call was first given (a retried start gets the same). */
const PIPELINE_ACCESS_KEY = "pipeline:access";
/** How far the pipeline's started_at may be from our clock before it is ignored. */
const PIPELINE_START_SKEW_MS = 2 * 60_000;
/** Said, then the call ends: our own forwarding check reached the line. */
const FORWARDING_CHECK_GREETING = "Forwarding check complete. Goodbye.";
/** Said, then the call ends: this number already called REPEAT_CALLER_DAILY_LIMIT times today. */
const DAILY_LIMIT_GREETING = "Sorry, this automated line can't take another call from this number today. Please call the business directly. Goodbye.";
const baseToolSchema = z.object({
  provider_call_id: z.string().min(1),
});
/** The call record's value when the caller's number isn't known. */
const UNKNOWN_CALLER = "unknown";
/** Why the provider's caller number can't be used, or null when it can. A kind for the log, never the value. */
function fromNumberProblem(value: unknown): string | null {
  if (value === undefined) return "missing";
  if (isNotGiven(value)) return "null";
  if (typeof value !== "string") return typeof value;
  const text = value.trim();
  if (text.length < 3) return text ? "too_short" : "empty";
  if (text.length > 40) return "too_long";
  return text.includes("{{") ? "placeholder" : null;
}
/**
 * The provider fills this in, not the model. A missing, non-text or unresolved value must never fail a tool
 * (triage is the safety check): it reads as unknown, and the tool uses the number the call started with.
 */
const providerFromNumber = z.string().refine((value) => fromNumberProblem(value) === null).transform((value) => value.trim()).catch(UNKNOWN_CALLER);
/** An optional field the model got wrong is dropped, not fatal: the tool still runs on its required fields. */
const lenient = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);

/**
 * The voice model's triage_call severity. Routine, urgent and emergency pass as they are (any case or spacing); nothing
 * sent is nothing; anything else it sent fails toward urgent (Codex on #174): a garbled escalation must never vanish.
 */
export function voiceSeverity(value: unknown): "routine" | "urgent" | "emergency" | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const said = typeof value === "string" ? value.trim().toLowerCase() : "";
  return said === "routine" || said === "urgent" || said === "emergency" ? said : "urgent";
}
const FLAG_TEXT: ReadonlyMap<string, boolean> = new Map([["true", true], ["yes", true], ["false", false], ["no", false]]);
/**
 * A yes/no the caller's rights hang on (wants a person, objects to recording, accepts a fee). The model may
 * send it as text; it is read, never dropped: empty text means not given, and an unreadable value fails the
 * call instead of losing it.
 */
const flag = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const text = value.trim().toLowerCase();
  return text === "" ? undefined : FLAG_TEXT.get(text) ?? value;
}, z.boolean().optional()).optional();
/**
 * The model's own emergency score. It alone can tip triage to urgent, so it is read from text when sent that
 * way and never dropped: empty text means not given, and an unreadable or out-of-range score fails the call
 * (the model is then told triage is unavailable and to follow the safety rules itself).
 */
const emergencyScore = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const text = value.trim();
  return text === "" ? undefined : Number.isFinite(Number(text)) ? Number(text) : value;
}, z.number().min(0).max(1).optional()).optional();
const availabilitySchema = baseToolSchema.extend({
  window_start: dateTime,
  window_end: dateTime,
});
const serviceAreaSchema = baseToolSchema.extend({
  address: z.string().min(3).max(500),
});
const findAddressSchema = baseToolSchema.extend({
  place: z.string().trim().min(2).max(200),
  town: lenient(z.string().trim().max(80)),
});
const triageSchema = baseToolSchema.extend({
  from_number: providerFromNumber,
  caller_name: lenient(z.string().max(120)),
  problem_description: z.string().min(1).max(2_000),
  llm_score: emergencyScore,
  llm_reason: lenient(z.string().max(500)),
  urgent_requested: lenient(z.boolean()),
  // Any value is kept: an unknown one fails toward urgent in handleTriage (Codex on #174), never dropped.
  severity: z.unknown().optional(),
  reason: lenient(z.string().max(300)),
});
const bookingSchema = baseToolSchema.extend({
  slot_start: dateTime,
  caller_name: z.string().min(1).max(120),
  callback_number: z.string().min(3).max(40),
  // Required for every shop that takes an address (handleBooking); a shop that switched the address off sends none.
  address: z.string().min(3).max(500).optional(),
  service_category: z.string().min(1).max(120),
  problem_description: z.string().min(1).max(2_000),
  explicit_confirmation: z.boolean(),
  diagnostic_fee_accepted: z.boolean(),
});
const handoffSchema = baseToolSchema.extend({
  from_number: providerFromNumber,
  reason: z.enum(["explicit_request", "emergency"]),
  caller_quote: z.string().min(1).max(500),
  caller_name: lenient(z.string().max(120)),
  problem_description: lenient(z.string().max(2_000)),
});
const intakeSchema = baseToolSchema.extend({
  from_number: providerFromNumber,
  caller_name: lenient(z.string().max(120)),
  company_name: lenient(z.string().max(120)),
  callback_number: lenient(z.string().max(40)),
  service_address: lenient(z.string().max(500)),
  service_category: lenient(z.string().max(120)),
  service_category_confidence: lenient(z.number().min(0).max(1)),
  // A later save that adds one detail (an answer to the shop's own question, the address) often leaves the problem
  // out or empty, and refusing that save lost the detail on real calls (Nov 30). Absent or empty keeps the problem
  // already saved; one too long is still refused.
  problem_description: z.preprocess((value) => (value === "" ? undefined : value), z.string().min(1).max(2_000).optional()),
  equipment_details: lenient(z.string().max(1_000)),
  access_notes: lenient(z.string().max(1_000)),
  diagnostic_fee_accepted: flag,
  human_requested: flag,
  confidence: lenient(z.number().min(0).max(1)),
  recording_disclosure_given: lenient(z.boolean()),
  recording_disclosure_declined: flag,
  // "Ask every caller": the answer to the shop's first, second and third question (clipped when kept).
  extra_answer_1: lenient(z.string().max(2_000)),
  extra_answer_2: lenient(z.string().max(2_000)),
  extra_answer_3: lenient(z.string().max(2_000)),
});
const pilotSignupSchema = z.object({
  ownerName: z.string().trim().min(2).max(120),
  businessName: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email().max(254),
  phone: z.string().trim().min(7).max(30),
  website: z.string().trim().max(300).optional(),
  trade: z.enum(["hvac", "plumbing", "electrical", "other"]),
  serviceArea: z.string().trim().min(2).max(500),
  desiredMode: z.enum(["after_hours", "overflow", "always"]),
  missedCallsPerWeek: z.string().trim().max(4).optional(),
  calendarProvider: z.enum(["google", "none", "other"]),
  notes: z.string().trim().max(1_500).optional(),
  consent: z.literal("yes"),
});
const ownerSignupSchema = z.object({
  displayName: z.string().trim().min(2).max(120).default("Shop owner"),
  businessName: z.string().trim().min(2).max(120).default("Your service business"),
  email: z.string().trim().toLowerCase().email().max(254),
  // Required unless Google, Microsoft or an email link already verified the email (checked in the handler).
  password: z.string().min(PASSWORD_MIN_LENGTH).max(200).optional(),
  phone: z.string().trim().max(30).optional(),
  timezone: z.string().trim().max(100).optional(),
  serviceAreaTerms: z.string().trim().max(800).default(""),
  // New shops start on "Otto answers every call": nothing to change on the phone. "Ring my phone first" is one tap away.
  operationMode: z.enum(["after_hours", "overflow", "always"]).default("always"),
  greeting: z.string().trim().min(5).max(500).default("Thanks for calling. How can I help?"),
  weekdayStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("17:00"),
  weekdayEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("09:00"),
  bookableWeekdayStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("09:00"),
  bookableWeekdayEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("17:00"),
  serviceCategories: z.string().trim().min(2).max(800).default("HVAC repair, HVAC maintenance"),
  emergencyKeywords: z.string().trim().min(2).max(800).default("gas smell, carbon monoxide, no heat, frozen pipes"),
  // Sent by old links and forms; ignored. The shop name picks the starting services and urgent words.
  trade: z.string().trim().max(40).optional(),
  weekends: z.string().optional(),
  ownerSmsConsent: z.literal("yes").optional(),
  ownerCallConsent: z.literal("yes").optional(),
  founderSmsConsent: z.literal("yes").optional(),
  // Agreement to the terms is the notice beside the button; an old form may still send the box.
  consent: z.literal("yes").optional(),
});
const ownerLoginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(200),
});

export interface AppDependencies {
  env: Environment;
  store: Store;
  calendar: CalendarPort;
  clock: Clock;
  integrations: Record<string, boolean>;
  logger?: (entry: Record<string, unknown>) => void;
  /** Outbound HTTP for Stripe and Telnyx routing; tests inject a fake. */
  fetcher?: typeof fetch;
  /** The built React owner app (web/dist). When absent, /app and /demo stay server-rendered. */
  ownerWeb?: { dir: string };
  /** PostHog product analytics + error tracking; a no-op when POSTHOG_KEY is unset. */
  telemetry?: Telemetry;
  /** How long a voice tool may run before it is aborted and answers take-a-message (tests shorten it). */
  toolDeadlineMs?: number;
  /** Speech-to-text for "Say it" clips; tests inject a fake. Defaults to Telnyx when its key is set (never in demo or test mode). */
  transcriber?: Transcriber | null;
  /** Writes each call's short summary for the owner's text and email; tests inject a fake. Defaults to Telnyx when its key is set (never in demo or test mode). */
  callSummarizer?: CallSummarizer | null;
  /**
   * "Fill from your website": DNS, the page fetcher and the text model; tests and the walk harness inject fakes. The
   * model defaults to the call summary's Telnyx model (never in demo or test mode); null means not available.
   */
  websiteReader?: { resolve?: Resolver; fetchPage?: PageFetcher; model?: SuggestionModel | null };
}

/** An authenticated voice tool call whose budget is already charged, before its arguments are parsed. */
interface ToolRequest {
  name: VoiceToolName;
  rawBody: string;
  /** The provider call id the budget was charged to. */
  callId: string;
  /** Fires at the tool deadline; passed to provider HTTP calls and checked before every write. */
  signal: AbortSignal;
}

/** A voice tool must not run (budget spent, no call id, rate limit, deadline): answer 200 take-a-message. */
class ToolLimitError extends Error {
  constructor(readonly tool: VoiceToolName, readonly reason: ToolLimitReason) {
    super(`${tool} stopped: ${reason}`);
  }
}

function publicOwnerDemo(now: Date): {
  account: OwnerAccount;
  config: BusinessConfig;
  calls: CallRecord[];
  tasks: CallbackTask[];
  usage: UsageSummary;
  subscription: SubscriptionRecord;
} {
  const tenantId = "public-dashboard-demo";
  const stamp = (minutesAgo: number): string => new Date(now.getTime() - minutesAgo * 60_000).toISOString();
  const config: BusinessConfig = {
    ...createDemoConfig(tenantId),
    paused: false,
    businessName: "Suncoast Heating Demo",
    timezone: "America/New_York",
    serviceAreaTerms: ["Sarasota FL", "34236"],
    operationMode: "overflow",
  };
  const urgentCall: CallRecord = {
    id: "11111111-1111-4111-8111-111111111111",
    tenantId,
    providerCallId: "synthetic-urgent-demo",
    fromNumber: "+15555550111",
    fromNumberVerified: true,
    startedAt: stamp(18),
    endedAt: stamp(14),
    durationSeconds: 241,
    fields: {
      callerName: "Jamie R.", companyName: null, callbackNumber: "+15555550111",
      address: "100 Bay Street, Sarasota, FL 34236", serviceCategory: "HVAC repair",
      serviceCategoryConfidence: 0.96, problemDescription: "No cooling; elderly resident in the home",
      equipmentDetails: "Outdoor unit is not starting", accessNotes: null, requestedStart: null,
      explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: true, confidence: 0.93,
    },
    emergency: { emergency: true, severity: "urgent", score: 0.91, evidence: ["no cooling", "elderly resident"], immediateInstruction: null },
    outcome: "handoff_queued",
    transcript: "Otto: Thanks for calling Suncoast Heating. This is Otto. How can I help?\nCaller: Our AC stopped and my mom is home. She's 84 and it's getting hot.\nOtto: I'm sorry. Let's get someone to you fast. What's the address?\nCaller: 100 Bay Street, Sarasota.\nOtto: Is the outdoor unit running at all?\nCaller: No, it's silent.\nOtto: Got it. I'm marking this urgent, and the owner will call you right back at this number.",
    recordingUrl: null,
    consentState: "disclosed",
    billingDisposition: "billable",
    qualityFlags: [],
    createdAt: stamp(18),
    updatedAt: stamp(14),
  };
  const routineCall: CallRecord = {
    id: "22222222-2222-4222-8222-222222222222",
    tenantId,
    providerCallId: "synthetic-routine-demo",
    fromNumber: "+15555550122",
    fromNumberVerified: true,
    startedAt: stamp(126),
    endedAt: stamp(123),
    durationSeconds: 188,
    fields: {
      callerName: "Morgan L.", companyName: null, callbackNumber: "+15555550122",
      address: "200 Palm Avenue, Sarasota, FL 34236", serviceCategory: "HVAC maintenance",
      serviceCategoryConfidence: 0.98, problemDescription: "Seasonal maintenance before travel",
      equipmentDetails: null, accessNotes: "Gate code required", requestedStart: stamp(-1_440),
      explicitSlotConfirmation: false, diagnosticFeeAccepted: true, humanRequested: false, confidence: 0.95,
    },
    emergency: { emergency: false, severity: "routine", score: 0.08, evidence: [], immediateInstruction: null },
    outcome: "pending_confirmation",
    transcript: "Otto: Thanks for calling Suncoast Heating. This is Otto. How can I help?\nCaller: I'd like a maintenance visit before we leave on a trip.\nOtto: Happy to help. What's the address?\nCaller: 200 Palm Avenue. There's a gate code.\nOtto: When works for you?\nCaller: Tomorrow morning if you can.\nOtto: I've asked for tomorrow at that time. The owner will confirm it with you.",
    recordingUrl: null,
    consentState: "disclosed",
    billingDisposition: "billable",
    qualityFlags: [],
    createdAt: stamp(126),
    updatedAt: stamp(123),
  };
  const bookedCall: CallRecord = {
    id: "66666666-6666-4666-8666-666666666666",
    tenantId,
    providerCallId: "synthetic-booked-demo",
    fromNumber: "+15555550133",
    fromNumberVerified: true,
    startedAt: stamp(310),
    endedAt: stamp(306),
    durationSeconds: 226,
    fields: {
      callerName: "Taylor S.", companyName: null, callbackNumber: "+15555550133",
      address: "300 Orange Avenue, Sarasota, FL 34236", serviceCategory: "HVAC repair",
      serviceCategoryConfidence: 0.97, problemDescription: "Thermostat is blank",
      equipmentDetails: null, accessNotes: null, requestedStart: stamp(-1_500),
      explicitSlotConfirmation: true, diagnosticFeeAccepted: true, humanRequested: false, confidence: 0.96,
    },
    emergency: { emergency: false, severity: "routine", score: 0.05, evidence: [], immediateInstruction: null },
    outcome: "booked",
    transcript: "Otto: Thanks for calling Suncoast Heating. This is Otto. How can I help?\nCaller: My thermostat is blank and nothing's coming on.\nOtto: Sorry about that. What's the address?\nCaller: 300 Orange Avenue, Sarasota.\nOtto: I can book you for tomorrow afternoon. Our service call is $89. Does that work?\nCaller: Yes, that works.\nOtto: You're booked. You'll get a confirmation shortly.",
    recordingUrl: null,
    consentState: "disclosed",
    billingDisposition: "billable",
    qualityFlags: [],
    createdAt: stamp(310),
    updatedAt: stamp(306),
  };
  const tasks: CallbackTask[] = [
    {
      id: "33333333-3333-4333-8333-333333333333", tenantId, callId: urgentCall.id,
      ownerRef: "owner-primary", reason: "Urgent callback requested", priority: "high", status: "open",
      dueAt: stamp(9), completedAt: null, completionSource: null, createdAt: stamp(14), updatedAt: stamp(14),
    },
    {
      id: "44444444-4444-4444-8444-444444444444", tenantId, callId: routineCall.id,
      ownerRef: "owner-primary", reason: "Confirm the proposed maintenance window", priority: "normal", status: "open",
      dueAt: stamp(-45), completedAt: null, completionSource: null, createdAt: stamp(123), updatedAt: stamp(123),
    },
    {
      id: "77777777-7777-4777-8777-777777777777", tenantId, callId: bookedCall.id,
      ownerRef: "owner-primary", reason: "Confirm requested appointment", priority: "normal", status: "completed",
      dueAt: stamp(280), completedAt: stamp(306), completionSource: "verified_booking", createdAt: stamp(310), updatedAt: stamp(306),
    },
  ];
  const [periodStart, periodEnd] = currentBillingPeriod(now);
  return {
    account: {
      id: "55555555-5555-4555-8555-555555555555", tenantId, email: "owner@demo.invalid",
      displayName: "Demo Owner", passwordHash: "synthetic-read-only", status: "active",
      createdAt: stamp(43_200), updatedAt: stamp(14),
    },
    config,
    calls: [urgentCall, routineCall, bookedCall],
    tasks,
    usage: { periodStart, periodEnd, billableCalls: 22, excludedSpamCalls: 5, excludedShortCalls: 3, billedMinutes: 87 },
    subscription: {
      tenantId, providerCustomerId: null, providerSubscriptionId: null, status: "active",
      currentPeriodEnd: periodEnd, providerEventCreatedAt: stamp(43_200), createdAt: stamp(43_200), updatedAt: stamp(43_200),
    },
  };
}

/** Owner-app pages an owner who hasn't paid yet may open: the card step itself, and Settings. */
/** Owner API routes that email someone, place a call or spend our money: only for a shop on a plan (maySendAsShop). */
const SENDS_OR_SPENDS_PATH = /^\/api\/app\/(?:team\/(?:invite|confirm-email)|line\/(?:business-number|check|help|handoff\/email)|words\/clip|website-suggestions)$/;
/** "Fill from your website": tries per shop per hour (each reads up to four pages and asks the text model once). */
const WEBSITE_SUGGESTIONS_PER_HOUR = 5;
const WEBSITE_NOT_AVAILABLE = "Filling from your website isn’t available right now. Add your offerings below.";
const PLAN_NEEDED = "This turns on once your plan is active. Add or update your card in Plan and billing.";
/** Opt-in confirmation texts one shop may cause in any 24 hours (a new or changed mobile each sends one), counted in the database. */
const OPT_IN_TEXTS_PER_DAY = 3;
/** Forwarding test calls ring a number the owner typed from our shared line: capped per shop, in the database. */
const FORWARDING_CHECKS_PER_DAY = 20;
const FORWARDING_CHECK_NUMBERS_PER_DAY = 3;
const UNPAID_OPEN_PATH = /^\/app\/(?:start|settings|sheet)(?:\/|$)/i;
const OWNER_APP_PATH = /^\/app(?:\/(?:start|jobs|calendar|team|settings|settings\/[a-z-]{1,40}|sheet\/(?:billing|chase|recordings)|calls|calls\/[0-9a-f-]{36}))?\/?$/i;
const DEMO_APP_PATH = /^\/demo(?:\/(?:jobs|calendar|calls|calls\/[A-Za-z0-9-]{1,64}))?\/?$/;
function isOwnerAppPath(pathname: string): boolean { return OWNER_APP_PATH.test(pathname); }
/** Signed out on an owner-app page (say, a phone that scanned the setup QR code): sign in, then land back on it. */
function loginReturningTo(url: URL): string {
  const next = isOwnerAppPath(url.pathname) || url.pathname === "/app/confirm-email" ? safeNext(`${url.pathname}${url.search}`) : null;
  return next && next !== "/app" ? `/login?next=${encodeURIComponent(next)}` : "/login";
}
function isDemoAppPath(pathname: string): boolean { return DEMO_APP_PATH.test(pathname); }
/** Set by an account deletion in the phone app; its sign-in screen says "Your account was deleted." once. */
const ACCOUNT_DELETED_NOTICE = "afo_deleted";
function accountDeletedNoticeCookie(secure: boolean): string {
  return `${ACCOUNT_DELETED_NOTICE}=1; Path=/login; HttpOnly; SameSite=Lax; Max-Age=300${secure ? "; Secure" : ""}`;
}
function clearAccountDeletedNoticeCookie(secure: boolean): string {
  return `${ACCOUNT_DELETED_NOTICE}=; Path=/login; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

function ownerDashboardView(value: string | null): "today" | "pipeline" | "calendar" {
  return value === "pipeline" || value === "calendar" ? value : "today";
}

export type FrontOfficeHandler = RequestListener & {
  /** Background activation: waiting paid shops go live, and opted-in owners get the opt-in text once texting is approved. */
  runActivationJobs(): Promise<{ activated: number; blocked: number; optInConfirmations: number }>;
  /** Brock's follow-up email for shops whose forwarding still isn't confirmed 20 minutes after asking for setup help. */
  runFounderFollowups(): Promise<{ queued: number }>;
  /** Chase: every shop's call backs that are due (nothing while CHASE_ENABLED is off). */
  runChase(): Promise<{ dialed: number; stopped: number }>;
  /** Chase's hook for a call finished elsewhere (the worker's recovery); null while CHASE_ENABLED is off. */
  chaseAfterCall: ((call: CallRecord, how: "finished" | "repaired") => Promise<void>) | null;
  /** Free creator access, hourly: shops whose grant ended or was removed go to the paywall (a no-op with no grants). */
  runCreatorAccess(): Promise<{ ended: number; failed: number }>;
  /** Call recordings: pending assistant changes and the Stripe add-on kept in step with the switch. */

};

/** Telnyx's text model writes each call's summary when the key is set, never in demo or provider-test mode. */
function defaultCallSummarizer(dependencies: AppDependencies): CallSummarizer | null {
  const { env } = dependencies;
  if (!env.TELNYX_API_KEY || env.PROVIDER_TEST_MODE || env.DEMO_MODE) return null;
  return telnyxCallSummarizer({
    apiKey: env.TELNYX_API_KEY, store: dependencies.store, models: [env.CALL_SUMMARY_MODEL, env.TELNYX_S2S_BACKEND_MODEL],
    defaultTenantId: env.DEFAULT_TENANT_ID, defaultAssistantId: env.TELNYX_ASSISTANT_ID,
    ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}), ...(dependencies.logger ? { log: dependencies.logger } : {}),
  });
}

/** The call summary's Telnyx text model (same model choice), with room for a longer answer. */
function defaultWebsiteModel(dependencies: AppDependencies): SuggestionModel | null {
  const { env } = dependencies;
  if (!env.TELNYX_API_KEY || env.PROVIDER_TEST_MODE || env.DEMO_MODE) return null;
  return telnyxCallSummarizer({
    apiKey: env.TELNYX_API_KEY, store: dependencies.store, models: [env.CALL_SUMMARY_MODEL, env.TELNYX_S2S_BACKEND_MODEL],
    defaultTenantId: env.DEFAULT_TENANT_ID, defaultAssistantId: env.TELNYX_ASSISTANT_ID, maxTokens: 3_000, purpose: "website_suggestions",
    ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}), ...(dependencies.logger ? { log: dependencies.logger } : {}),
  });
}


export function createRequestHandler(dependencies: AppDependencies): FrontOfficeHandler {
  /** Chase lab shops (CHASE_LAB_TENANT_IDS): Chase runs for these with CHASE_ENABLED off. Empty: exactly as before. */
  const chaseLab = new Set(dependencies.env.CHASE_LAB_TENANT_IDS);
  /** Chase's engine (worker, webhooks, hooks) runs: sold to everyone, or for the lab shops only. */
  const chaseEngine = dependencies.env.CHASE_ENABLED || chaseLab.size > 0;
  /** Chase may act for this shop at all: every shop while it's sold, else only a lab shop. */
  const chaseFor = (tenantId: string): boolean => dependencies.env.CHASE_ENABLED || chaseLab.has(tenantId);
  const service = new CallService(dependencies.store, dependencies.calendar, dependencies.clock, dependencies.env.PUBLIC_BASE_URL, {
    ownerEmailAvailable: Boolean(dependencies.env.RESEND_API_KEY && dependencies.env.RESEND_FROM_EMAIL),
    pushAvailable: Boolean(dependencies.env.VAPID_PUBLIC_KEY && dependencies.env.VAPID_PRIVATE_KEY),
    nativePush: nativePushPlatforms(dependencies.env),
    urgentCallAvailable: urgentOwnerCallsConfigured(dependencies.env),
    // A speech-to-speech shop's tool answers follow its call plan; the standard voice's stay as they were.
    speechToSpeech: (tenantId) => isSpeechToSpeechTenant(speechToSpeechSettings(dependencies.env), tenantId),
    summarizeCall: dependencies.callSummarizer !== undefined ? dependencies.callSummarizer : defaultCallSummarizer(dependencies),
    // Chase (off unless CHASE_ENABLED): a finished call may be called back. Off: no hook at all.
    // Chase lab shops (CHASE_LAB_TENANT_IDS): the hook runs for those shops only.
    ...(dependencies.env.CHASE_ENABLED || chaseLab.size > 0 ? { afterCall: (call: CallRecord, how: "finished" | "repaired") => chase && chaseFor(call.tenantId) ? chase.afterCall(call, how) : Promise.resolve() } : {}),
    log: (entry) => log(entry),
  });
  /** Backup for emergencies: each emergency's wait, the backup's calls and who has it (application/emergency-backup.ts). */
  const emergencyBackup = new EmergencyBackup(dependencies.store, dependencies.clock, {
    publicBaseUrl: dependencies.env.PUBLIC_BASE_URL,
    emailAvailable: Boolean(dependencies.env.RESEND_API_KEY && dependencies.env.RESEND_FROM_EMAIL),
    pushAvailable: Boolean(dependencies.env.VAPID_PUBLIC_KEY && dependencies.env.VAPID_PRIVATE_KEY),
    nativePush: nativePushPlatforms(dependencies.env),
    log: (entry) => log(entry),
  });
  /** Live custom-voice-pipeline calls' conductors (/pipeline/calls/utterance); only with PIPELINE_TOKEN set. */
  const pipelineConductors = new PipelineConductors({
    store: dependencies.store, service, ownerName: (tenantId) => ownerNameFor(tenantId), ...(dependencies.logger ? { log: dependencies.logger } : {}),
    // Voice v6: the server's own lookups on a pipeline call, answered exactly as the tool routes answer them.
    lookups: {
      answer: async (tool, callId, result) => withGoals(callId, await withExpects(callId, await withPipelineSay(tool, callId, { ...result, wrap_up: await service.wrapUp(callId) }))),
      availability: async (tenantId, callId) => {
        const now = dependencies.clock.now();
        return { ...await service.checkAvailability({ tenantId, providerCallId: callId, windowStart: now.toISOString(), windowEnd: new Date(now.getTime() + 7 * 24 * 60 * 60_000).toISOString() }) };
      },
    },
  });
  const vapid = dependencies.env.VAPID_PUBLIC_KEY && dependencies.env.VAPID_PRIVATE_KEY ? { publicKey: dependencies.env.VAPID_PUBLIC_KEY } : null;
  /** The Call Otto phone app's pushes (PUSH_ENABLED, off by default): which platforms this server can reach. */
  const nativePush = nativePushPlatforms(dependencies.env);
  /** Every kind of phone a push can reach here: web push browsers and the app. */
  const pushReach: PushReach = { web: Boolean(vapid), ...nativePush };
  /** Automated emergency calls to the owner: offered when configured; on only with recorded consent. */
  const urgentCallsState = async (tenantId: string): Promise<{ available: boolean; on: boolean; disclosure: string; held: boolean }> => {
    const phone = await dependencies.store.getIntegrationSecret(tenantId, "notifications", "owner-primary");
    return {
      available: urgentOwnerCallsConfigured(dependencies.env),
      on: await hasOwnerCallConsent(dependencies.store, tenantId, phone),
      disclosure: OWNER_CALL_CONSENT_SETTINGS_DETAIL,
      // The urgent number is the business number and it may send every call to Otto: urgent calls are held (the
      // owner-call sender skips them), so Settings says so instead of a switch that looks on and does nothing.
      held: await dialsBackToOtto(dependencies.store, tenantId, phone),
    };
  };
  /** Settings › Call recordings: offered only while the add-on's Stripe price is set; on only after the owner turned it on. */
  const recordingsState = async (tenantId: string): Promise<{ available: boolean; on: boolean; priceCents: number; keepDays: number }> => ({
    available: Boolean(stripeClient?.recordingsPriceFor(await shopTier(tenantId))),
    on: callRecordingOn(await dependencies.store.getConfig(tenantId)),
    // The Stripe price's own amount (STRIPE_PRICE_ID_RECORDINGS), so the final price shows without a deploy.
    // At the shop's plan tier ($20 / $40 / $60 by default).
    priceCents: (stripeClient ? await stripeClient.recordingsPriceCents(await shopTier(tenantId)).catch(() => null) : null) ?? RECORDINGS_DEFAULT_CENTS[await shopTier(tenantId)],
    keepDays: RECORDING_KEEP_DAYS,
  });
  /**
   * Turn recording on or off for a shop and push it to the voice assistant (recording settings, the greeting). Read,
   * push and commit all happen under the shop's config lock, so a newer settings save is never overwritten by an
   * older snapshot. The change is first saved with callRecordingsSyncPending (the greeting keeps saying "calls are
   * recorded" until the assistant confirms); saveAssistantConfig pushes it and saves the confirmed config. A failed
   * push throws (the owner is told) and stays pending for the next save or settings load. A repeat with nothing
   * pending changes nothing.
   */
  async function setCallRecordings(tenantId: string, on: boolean): Promise<void> {
    await dependencies.store.withLock(`config:${tenantId}`, async () => {
      const current = await dependencies.store.getConfig(tenantId);
      if (callRecordingOn(current) === on && current.callRecordingsSyncPending !== true) return;
      const pending = { ...current, callRecordings: on, callRecordingsSyncPending: true };
      await dependencies.store.saveConfig(pending);
      await pushRecordingsLocked(pending);
    });
  }
  /** Push a pending recordings change to the voice assistant, under the config lock. Throws on failure. */
  async function syncRecordingAssistant(tenantId: string): Promise<void> {
    await dependencies.store.withLock(`config:${tenantId}`, async () => {
      const current = await dependencies.store.getConfig(tenantId);
      if (current.callRecordingsSyncPending === true) await pushRecordingsLocked(current);
    });
  }
  /** Caller holds config:<tenant>. On success saveAssistantConfig saves the config with the flag cleared. */
  async function pushRecordingsLocked(current: BusinessConfig): Promise<void> {
    await saveAssistantConfig(dependencies.store, dependencies.env, { ...current, callRecordingsSyncPending: false }, dependencies.fetcher, log).catch((error: unknown) => {
      log({ level: "error", event: "recordings_assistant_sync_failed", tenantId: current.tenantId, on: callRecordingOn(current), error: safeError(error) });
      throw error;
    });
  }
  const RECORDINGS_TOUCHED = { provider: "billing", key: "recordings_touched" } as const;
  const RECORDINGS_OP = { provider: "billing", key: "recordings_op" } as const;
  /**
   * The Stripe idempotency key for one owner action (or settle), persisted before any Stripe write: an action's own
   * retries reuse it (a settle that finishes an undone action of the same kind), a new action never does.
   */
  async function recordingsOp(tenantId: string, action: "on" | "off" | "settle", fresh: boolean, target: { subscriptionId: string; price: string | null }): Promise<{ key: string; done: () => Promise<void> }> {
    const raw = await dependencies.store.getIntegrationSecret(tenantId, RECORDINGS_OP.provider, RECORDINGS_OP.key);
    type SavedOp = { id: string; action: string; done: boolean; subscriptionId?: string; price?: string | null };
    let saved: SavedOp | null = null;
    try { saved = raw ? JSON.parse(raw) as SavedOp : null; } catch { saved = null; }
    // Reused only to finish the same change: same kind, same subscription, same target price. Anything else (an
    // outside move to another tier, a new subscription) is a new operation with new keys.
    const same = saved && !saved.done && saved.action === action && saved.subscriptionId === target.subscriptionId && (saved.price ?? null) === target.price;
    const op = !fresh && same ? saved! : { id: randomUUID(), action, subscriptionId: target.subscriptionId, price: target.price, at: dependencies.clock.now().toISOString(), done: false };
    await dependencies.store.saveIntegrationSecret(tenantId, RECORDINGS_OP.provider, RECORDINGS_OP.key, JSON.stringify(op));
    return {
      key: `${tenantId}:${op.id}`,
      done: () => dependencies.store.saveIntegrationSecret(tenantId, RECORDINGS_OP.provider, RECORDINGS_OP.key, JSON.stringify({ ...op, done: true })),
    };
  }
  /** The shop's plan tier, which sets the recordings add-on's price. */
  async function shopTier(tenantId: string): Promise<PlanId> {
    return currentPlan(known, (await dependencies.store.getConfig(tenantId)).planId).id;
  }
  const recordingsSettledAt = new Map<string, number>();
  /**
   * Bring the Stripe add-on in line with the switch, on a settings load or save and on Stripe's subscription webhook
   * (never a timer): off with an item, the item goes; on without one, recording goes off; at another tier or more
   * than one, it moves to the plan's tier and the extras go. Then push any pending assistant change. Best effort: the
   * caller logs a failure, and the next load, save or webhook tries again.
   */
  async function settleRecordings(tenantId: string, options: { throttle?: boolean } = {}): Promise<void> {
    const nowMs = dependencies.clock.now().getTime();
    if (options.throttle && nowMs - (recordingsSettledAt.get(tenantId) ?? 0) < 60_000) return;
    recordingsSettledAt.set(tenantId, nowMs);
    if (stripeClient && await dependencies.store.getIntegrationSecret(tenantId, RECORDINGS_TOUCHED.provider, RECORDINGS_TOUCHED.key)) {
      await dependencies.store.withLock(`billing:${tenantId}`, async () => {
        const subscriptionId = (await dependencies.store.getSubscription(tenantId))?.providerSubscriptionId;
        if (!subscriptionId) return;
        const on = callRecordingOn(await dependencies.store.getConfig(tenantId));
        const tier = await shopTier(tenantId);
        const items = await stripeClient.recordingsItems(subscriptionId);
        if (!on && items.length > 0) {
          const op = await recordingsOp(tenantId, "off", false, { subscriptionId, price: null });
          await stripeClient.setRecordingsAddOn(subscriptionId, false, op.key, tier);
          await op.done();
          log({ level: "warn", event: "recordings_addon_settled_off", tenantId, items: items.length });
        } else if (on && items.length === 0) {
          // Removed in Stripe (the billing portal, support): recording stops too. Stripe never turns it on by itself.
          await setCallRecordings(tenantId, false).catch(() => undefined);
          log({ level: "warn", event: "recordings_off_no_addon", tenantId });
        } else if (on && stripeClient.recordingsPriceFor(tier) && !StripeBillingClient.recordingsSettled(items, true, stripeClient.recordingsPriceFor(tier))) {
          // A plan that changed tier (the item moves to that tier's price), or two items that both landed.
          const op = await recordingsOp(tenantId, "settle", false, { subscriptionId, price: stripeClient.recordingsPriceFor(tier) ?? null });
          await stripeClient.setRecordingsAddOn(subscriptionId, true, op.key, tier);
          await op.done();
          log({ level: "info", event: "recordings_addon_settled", tenantId, tier, items: items.length });
        }
      });
    }
    await syncRecordingAssistant(tenantId);
  }
  /** Owner texts: live (carrier approval recorded), on (consent on file and a mobile), and the mobile they go to. */
  const textsState = async (tenantId: string, full = false): Promise<{ live: boolean; on: boolean; mobile: string | null }> => {
    const [config, consent, phone] = await Promise.all([
      dependencies.store.getConfig(tenantId),
      dependencies.store.getIntegrationSecret(tenantId, "notifications", "owner_sms_consent"),
      dependencies.store.getIntegrationSecret(tenantId, "notifications", "owner-primary"),
    ]);
    return { live: dependencies.env.TELNYX_MESSAGING_APPROVED, on: textsOn(config, Boolean(consent)) && Boolean(phone), mobile: phone ? ownerMobileShown(phone, full) : null };
  };
  const recordingClient = dependencies.env.TELNYX_API_KEY ? new TelnyxRecordingClient(dependencies.env.TELNYX_API_KEY, dependencies.fetcher ?? fetch) : null;
  const routingClient = dependencies.env.TELNYX_API_KEY && dependencies.env.TELNYX_FROM_NUMBER && dependencies.env.TELNYX_ASSISTANT_ID
    ? new TelnyxVoiceRoutingClient({ apiKey: dependencies.env.TELNYX_API_KEY, phoneNumber: dependencies.env.TELNYX_FROM_NUMBER, assistantId: dependencies.env.TELNYX_ASSISTANT_ID })
    : null;
  const stripeClient = createStripeClient(dependencies.env, dependencies.fetcher ?? fetch);
  /**
   * Chase (off unless CHASE_ENABLED): Otto calls back callers who didn't get handled (application/chase.ts), from the
   * shop's own number over the Call Control connection, on the shop's own lean voice assistant.
   */
  const chaseCaller = chaseEngine && dependencies.env.TELNYX_API_KEY && dependencies.env.TELNYX_CHECK_CONNECTION_ID
    ? new TelnyxChaseCaller({
        apiKey: dependencies.env.TELNYX_API_KEY, connectionId: dependencies.env.TELNYX_CHECK_CONNECTION_ID,
        webhookUrl: `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/webhooks/telnyx`, fetcher: dependencies.fetcher,
        allowedDestinations: dependencies.env.PROVIDER_TEST_MODE ? new Set(Object.values(parseOwnerDestinations(dependencies.env.OWNER_DESTINATIONS_JSON, false))) : undefined,
      })
    : null;
  const chase: Chase | null = chaseEngine
    ? new Chase(dependencies.store, dependencies.clock, {
        // A lab shop stands in for "sold, paying, switched on" and still needs the lean voice; everyone else as before.
        available: async (tenantId) => chaseLab.has(tenantId)
          ? isLeanVoiceTenant(leanVoiceSettings(dependencies.env), tenantId)
          : dependencies.env.CHASE_ENABLED && chaseContext !== null && chaseActive(chaseContext, tenantId),
        log: (entry) => log(entry),
        dial: chaseCaller ? (input) => chaseCaller.dial(input) : undefined,
        hangUp: chaseCaller ? (callControlId, commandId) => chaseCaller.hangUp(callControlId, commandId) : undefined,
        lab: (tenantId) => chaseLab.has(tenantId),
        ...(dependencies.env.CHASE_ENABLED ? {} : { onlyTenants: [...chaseLab] }),
        // Picked up, no verdict in time (the sweep's watchdog): Otto starts as for "not sure".
        onNoVerdict: (ref, callControlId) => startChaseAssistant({ tenantId: ref.tenantId, callId: ref.callId, attempt: ref.attempt, generation: ref.generation }, callControlId, true),
      })
    : null;
  const chaseCents: Partial<Record<PlanId, number>> = { solo: dependencies.env.PLAN_SOLO_CHASE_CENTS, team: dependencies.env.PLAN_TEAM_CHASE_CENTS, fleet: dependencies.env.PLAN_FLEET_CHASE_CENTS };
  // The Settings card, its routes and billing: only while Chase is sold (CHASE_ENABLED), never for the lab list.
  const chaseContext: ChaseContext | null = chase && dependencies.env.CHASE_ENABLED ? {
    store: dependencies.store, clock: dependencies.clock, chase, stripe: stripeClient,
    planOf: async (tenantId) => normalizePlanId((await dependencies.store.getConfig(tenantId)).planId) ?? "solo",
    priceCents: (plan) => (stripeClient?.chasePrice(plan) ? chaseCents[plan] ?? null : null),
    leanVoice: (tenantId) => isLeanVoiceTenant(leanVoiceSettings(dependencies.env), tenantId),
    log: (entry) => log(entry),
  } : null;
  // Review #173 (P1): checkout and plan changes only once Stripe charges exactly what the pages show (fail closed),
  // checked before the first one (server.ts also checks at boot, for the log), so a wrong or old price id in env is
  // logged and refused, never charged.
  const priceGate = stripeClient ? createPriceGate({ read: (priceId) => stripeClient.priceFacts(priceId), log: (entry) => (dependencies.logger ?? ((value) => console.log(JSON.stringify(value))))(entry) }) : null;
  /** Throws (nothing charged) unless every price this checkout or change adds matches Stripe. None: nothing to check. */
  const requireMatchingPrices = async (prices: ExpectedPrice[]): Promise<void> => {
    if (priceGate && prices.length > 0 && (await priceGate.problems(prices)).length > 0) throw new HttpError(503, PRICES_PAUSED);
  };
  const guarantee = new LeadGuaranteeService(dependencies.store, stripeClient, dependencies.clock, (entry) => (dependencies.logger ?? ((value) => console.log(JSON.stringify(value))))(entry));
  // Chase (only while CHASE_ENABLED): deleting a call from any route first stops (and hangs up) its call back.
  const deletionService = new DataDeletionService(dependencies.store, recordingClient, dependencies.clock, {
    ...(chaseEngine ? { beforeCallDeleted: async (tenantId: string, callId: string) => { if (chaseFor(tenantId)) await chase?.cancel({ callId }, "the call was deleted"); } } : {}),
  });
  const dummyOwnerPasswordHash = hashOwnerPassword(`unregistered:${randomUUID()}`);
  const limiter = new RateLimiter();
  const websiteModel = dependencies.websiteReader?.model !== undefined ? dependencies.websiteReader.model : defaultWebsiteModel(dependencies);
  /** Voice tool requests that passed provider auth and whose signed body names the call: request -> provider call id. */
  const signedToolCalls = new WeakMap<IncomingMessage, string>();
  /** Tool requests the voice pipeline made (its token): their answers also say what the next question expects. */
  const pipelineToolRequests = new WeakSet<IncomingMessage>();
  /** The owner's spoken first name per shop (owner-words.ts), for a few minutes: read on every pipeline tool answer. */
  const ownerNames = new Map<string, { name: string | null; at: number }>();
  const OWNER_NAME_TTL_MS = 5 * 60_000;
  /** Setup-helper tool requests running on a shop's live support call. */
  const liveSetupTools = new WeakMap<IncomingMessage, { tenantId: string; callId: string; tool: SetupHelpToolName }>();
  const transcriber: Transcriber | null = dependencies.transcriber !== undefined ? dependencies.transcriber
    : dependencies.env.TELNYX_API_KEY && dependencies.env.TELNYX_STT_MODEL && !dependencies.env.PROVIDER_TEST_MODE && !dependencies.env.DEMO_MODE
      ? new TelnyxTranscriber(dependencies.env.TELNYX_API_KEY, dependencies.env.TELNYX_STT_MODEL, dependencies.fetcher ?? fetch) : null;
  const log = dependencies.logger ?? ((entry) => console.log(JSON.stringify(entry)));
  const signIn = createOwnerSignIn({ env: dependencies.env, store: dependencies.store, clock: dependencies.clock, fetcher: (input, init) => (dependencies.fetcher ?? globalThis.fetch)(input, init), limiter, log,
    afterSignIn: async (account, method) => { await applyCreatorAccess(account, { method: proofMethod(method), at: "sign_in" }); } });
  /** The founder admin's "Email me a sign-in link" (off unless ADMIN_SIGN_IN_EMAIL and RESEND_* are set). */
  const appleSiwa = appleSiwaConfigFrom(dependencies.env);
  const appleSiwaProblem = appleSiwaConfigProblem(dependencies.env);
  if (appleSiwaProblem) log({ level: "error", event: "apple_siwa_config_invalid", problem: appleSiwaProblem });
  const adminSignIn = createAdminSignIn({ env: dependencies.env, store: dependencies.store, clock: dependencies.clock, limiter, log });
  /** What every admin page's header needs: whether the Creator access section exists on this server. */
  const adminChrome = (): AdminChrome => ({ creatorAccess: creatorAccess.enabled });
  /** A passwordless account re-confirms risky changes by having signed in within this long. */
  const RECENT_SIGN_IN_MS = 10 * 60_000;
  const signedInRecently = (session: OwnerSession): boolean => {
    const age = dependencies.clock.now().getTime() - ownerSessionIssuedAt(session);
    return age >= 0 && age <= RECENT_SIGN_IN_MS;
  };
  const telemetry = dependencies.telemetry ?? noopTelemetry;
  /** Brock's Google calendars and his personal follow-up when the AI setup helper can't finish. */
  const founderCalendars = new FounderCalendars({ store: dependencies.store, env: dependencies.env, clock: dependencies.clock, fetcher: dependencies.fetcher, log });
  const founder = new FounderFollowup({ store: dependencies.store, env: dependencies.env, clock: dependencies.clock, calendars: founderCalendars, log });
  const graceContext: GraceContext = { store: dependencies.store, env: dependencies.env, clock: dependencies.clock, fetcher: dependencies.fetcher, log };
  const analyticsPage = (html: string, loader = true): string => injectAnalytics(html, { key: dependencies.env.POSTHOG_KEY, ingestionHost: dependencies.env.POSTHOG_HOST, loader });
  /**
   * The Meta Pixel on a public page (home, sign-up): off without META_PIXEL_ID, under Global Privacy Control, and in the
   * iPhone app's web view (meta-conversions.ts).
   */
  const metaPage = (request: IncomingMessage, response: ServerResponse, html: string): string => {
    const pixelId = dependencies.env.META_PIXEL_ID;
    if (!pixelId || prefersNoTracking(request) || isOwnerAppRequest(request.headers["user-agent"])) return html;
    allowMetaPixel(response);
    return injectMetaPixel(html, pixelId);
  };
  let ownerWebIndex: Promise<string | null> | null = null;
  const WEB_TYPES: Record<string, string> = { js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", woff2: "font/woff2", woff: "font/woff", svg: "image/svg+xml", png: "image/png", mp3: "audio/mpeg" };
  const recordingUrls = new Map<string, { url: string | null; expiresAt: number }>();
  const trialDays = dependencies.env.STRIPE_TRIAL_DAYS;
  /** The plans for sale, Solo first; prices, labels and included calls come from config so they can change without a deploy. */
  const plans = planCatalog(dependencies.env);
  /** Plans for sale plus legacy Pro: what an existing subscription can be on. Never offered. */
  const known = knownPlans(dependencies.env);
  /**
   * Free creator access (off unless CREATOR_ACCESS_ENABLED): emails added on /admin/owners get a plan with no card until
   * an end date, claimed at sign-up or sign-in by the shop whose owner proves the email. Ending it is the normal lapse.
   */
  const creatorAccess = new CreatorAccess(dependencies.store, dependencies.clock, {
    enabled: dependencies.env.CREATOR_ACCESS_ENABLED, plans,
    lapse: (tenantId, status, eventId) => handleBillingLapse(tenantId, status, eventId),
    restore: (tenantId, eventId) => handleBillingRestored(tenantId, eventId),
    expireCheckout: async (tenantId) => {
      const saved = await dependencies.store.getIntegrationSecret(tenantId, "stripe", "open_checkout");
      if (!saved) return "none";
      const open = JSON.parse(saved) as { id?: string };
      // Expired at Stripe before it is forgotten, so it can't be paid later next to a new one.
      const state = open.id && stripeClient ? await stripeClient.expireCheckout(open.id) : "expired";
      if (state === "expired") await dependencies.store.deleteIntegrationSecret(tenantId, "stripe", "open_checkout");
      return state;
    },
    log,
  });
  /** The admin's Creator access section: every grant, where it stands, and the shop that has it. */
  async function creatorSection(result: string | null): Promise<CreatorAccessSection> {
    const now = dependencies.clock.now();
    const grants = await dependencies.store.listCreatorGrants(500);
    const shops = new Map<string, string | null>();
    for (const grant of grants) {
      if (grant.claimedTenantId && !shops.has(grant.claimedTenantId)) {
        shops.set(grant.claimedTenantId, await dependencies.store.getConfig(grant.claimedTenantId).then((config) => config.businessName, () => null));
      }
    }
    // A pending email whose account already has billing history never gets it: said on its row.
    const history = new Set<string>();
    for (const grant of grants) {
      if (grant.claimedTenantId || creatorGrantState(grant, now) !== "pending") continue;
      const account = await dependencies.store.getOwnerAccountByEmail(grant.email);
      if (account && await creatorAccess.billingHistory(account.tenantId)) history.add(grant.id);
    }
    const added = /^added_(\d+)_(\d+)$/.exec(result ?? "");
    const notice = added
      ? `Added ${added[1]}${Number(added[2]) > 0 ? `; ${added[2]} skipped (not an email)` : ""}. Each creator signs in with Google, Microsoft or an email link to start.`
      : result === "removed" ? "Removed. Its shop, if any, is on the normal paywall now."
      : result === "removed_pending" ? "Removed. The shop's line couldn't be moved just now; the hourly pass will finish it."
      : result === "not_a_date" ? "That date doesn't exist. Pick a real date."
      : result === "not_after_today" ? "Pick an end date after today." : null;
    return {
      grants: grants.map((grant) => ({ grant, state: creatorGrantState(grant, now), shop: grant.claimedTenantId ? shops.get(grant.claimedTenantId) ?? null : null, billingHistory: history.has(grant.id) })),
      defaultEnds: defaultCreatorEndDate(now),
      notice,
    };
  }
  /**
   * Apply a grant at a proof of the owner's email made right now (Google, Microsoft, an email link, our confirmation
   * link); never in the way of the sign-up or sign-in (a failure is logged, and the next proof retries).
   */
  async function applyCreatorAccess(account: OwnerAccount, proof: CreatorProof): Promise<boolean> {
    if (!creatorAccess.enabled) return false;
    try {
      return Boolean(await creatorAccess.apply(account, proof));
    } catch (error) {
      log({ level: "error", event: "creator_access_apply_failed", tenantId: account.tenantId, via: `${proof.at}:${proof.method}`, error: safeError(error) });
      return false;
    }
  }
  /** The proof a verified identity carries: Google, Microsoft, or the emailed link. */
  const proofMethod = (provider: "google" | "microsoft" | "apple" | "email"): CreatorProof["method"] => provider === "email" ? "email_link" : provider;
  /** The plans as a shop without the add-on sees them: the public site, sign-up, and that shop's own app. */
  const plansForSale = withoutAddOn(plans);
  const couponId = introCouponId(dependencies.env);
  /** The line under the card button, for a plan with or without the Unlimited add-on (the coupon covers both). */
  const planCharge = (plan: Plan, timezone?: string, unlimited = false): string => {
    const total = unlimited && plan.unlimited ? plan.unlimited : plan;
    return chargeSentence({ now: dependencies.clock.now(), trialDays, priceCents: total.priceCents, firstMonthCents: total.firstMonthCents, ...(timezone ? { timezone } : {}) });
  };
  /** The plans as the owner app shows them; empty without Stripe (nothing to buy). The add-on only for a shop that has it. */
  const apiPlans = (timezone: string | undefined, hasAddOn: boolean): ApiPlan[] => stripeClient ? (hasAddOn ? plans : plansForSale).map((plan) => ({
    id: plan.id, label: plan.label, priceCents: plan.priceCents, firstMonthCents: plan.firstMonthCents, includedCalls: plan.includedCalls,
    overageCentsPerCall: plan.overageCentsPerCall, blurb: plan.blurb, who: plan.who, chargeNote: planCharge(plan, timezone),
    quote: priceQuote({ plan, unlimited: false, now: dependencies.clock.now(), trialDays }),
    unlimited: plan.unlimited ? { addOnCents: plan.unlimited.addOnCents, priceCents: plan.unlimited.priceCents, firstMonthCents: plan.unlimited.firstMonthCents, fairUseCalls: plan.unlimited.fairUseCalls, chargeNote: planCharge(plan, timezone, true), quote: priceQuote({ plan, unlimited: true, now: dependencies.clock.now(), trialDays }) } : null,
  })) : [];
  const signupPage = (request: IncomingMessage, error = "", values: Record<string, string> = {}, identity: PendingSignup | null = null, fieldErrors: SignupFieldErrors = {}): string => renderOwnerSignup(error, values, {
    fieldErrors,
    supportEmail: dependencies.env.SUPPORT_EMAIL ?? null,
    providers: signIn.providersFor(request),
    emailLink: signIn.loginOptions(request).emailLink === true,
    verified: verifiedSignupEmail(identity),
    chargeNote: stripeClient ? planCharge(plans[0]!) : null,
    plans: stripeClient ? plansForSale.map((plan) => ({ ...plan, chargeNote: planCharge(plan), quote: priceQuote({ plan, unlimited: false, now: dependencies.clock.now(), trialDays }) })) : [],
  });
  /** The owner this browser is signed in as, if any (a live session for an account that still matches it). */
  const signedInOwner = async (request: IncomingMessage): Promise<OwnerAccount | null> => {
    const session = verifyOwnerSession(readCookie(request, "afo_owner"), dependencies.env.SESSION_SIGNING_KEY!, dependencies.clock.now().getTime());
    if (!session) return null;
    const account = await dependencies.store.getOwnerAccountById(session.accountId);
    return account && account.tenantId === session.tenantId && account.status !== "suspended" && sessionMatchesAccount(session, account) ? account : null;
  };
  /** True when a form or request asks for the add-on to be on, in any spelling a form or JSON body might use. */
  const asksForAddOn = (value: unknown): boolean => value === true || (typeof value === "string" && ["yes", "1", "on", "true"].includes(value.trim().toLowerCase()));
  /**
   * The add-on on or off as a request says it: true/false, or "yes"/"no", "1"/"0", "on"/"off", "true"/"false".
   * Left out, it means "keep what the shop has". Anything else is refused.
   */
  const addOnAsked = (value: unknown, keep: boolean): boolean => {
    if (value === undefined || value === null) return keep;
    if (typeof value === "boolean") return value;
    const word = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (["yes", "1", "on", "true"].includes(word)) return true;
    if (["no", "0", "off", "false"].includes(word)) return false;
    throw new HttpError(400, "Say on or off");
  };
  /** The add-on can be kept only where this plan's Unlimited price exists. */
  const wantsUnlimited = (plan: Plan, value: unknown): boolean => Boolean(plan.unlimited) && asksForAddOn(value);

  const listener: RequestListener = (request, response) => {
    void handle(request, response).catch((error: unknown) => {
      const requestId = response.getHeader("x-request-id") ?? request.headers["x-request-id"] ?? "unassigned";
      const tool = request.method === "POST" ? toolForPath(new URL(request.url ?? "/", "http://localhost").pathname) : null;
      if (tool) {
        void answerToolError(tool, error, response, String(requestId), request).catch(() => { if (!response.headersSent) sendJson(response, 200, toolFailure(tool)); });
        return;
      }
      const status = error instanceof HttpError ? error.status : error instanceof z.ZodError ? 400 : 500;
      const message = error instanceof HttpError || error instanceof z.ZodError ? error.message : "Internal server error";
      log({ level: status >= 500 ? "error" : "warn", event: "request_failed", requestId, status, error: safeError(error) });
      if (status >= 500) {
        const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
        telemetry.captureException(error, { route: routeKey(pathname), method: request.method ?? "GET", status, requestId: String(requestId) });
      }
      if (response.headersSent) response.end();
      else if (wantsPage(request)) sendHtml(response, status, errorPage(status, message, new URL(request.url ?? "/", "http://localhost").pathname));
      else sendJson(response, status, { error: message, request_id: requestId });
    });
  };
  return Object.assign(listener, { runActivationJobs, runFounderFollowups: () => founder.runOnce(), runChase: () => chase ? chase.runOnce() : Promise.resolve({ dialed: 0, stopped: 0 }),
    chaseAfterCall: chase ? (call: CallRecord, how: "finished" | "repaired") => chaseFor(call.tenantId) ? chase.afterCall(call, how) : Promise.resolve() : null,
    runCreatorAccess: () => creatorAccess.runOnce() });

  /**
   * The provider only hands a tool's body to the model on 2xx, so every voice tool failure answers 200 with
   * the fixed plain-English result; anything else reads as unreadable and the model retries. The real status
   * is logged here only. Error text (validation messages can quote the caller) never reaches the model.
   * The failure is also kept on the call's own record (recordToolFailure), after the answer has gone out.
   */
  async function answerToolError(tool: VoiceToolName, error: unknown, response: ServerResponse, requestId: string, request: IncomingMessage): Promise<void> {
    let reason: string;
    if (error instanceof ToolLimitError) {
      log({ level: "warn", event: "tool_call_limited", requestId, tool, reason: error.reason });
      reason = `limit_${error.reason}`;
    } else {
      const status = error instanceof HttpError ? error.status : error instanceof z.ZodError ? 400 : error instanceof ToolWriteInProgressError ? 409 : 500;
      log({ level: status >= 500 ? "error" : "warn", event: "tool_request_failed", requestId, tool, status, error: safeError(error), ...(error instanceof z.ZodError ? { fields: invalidFields(error) } : {}) });
      if (status >= 500) telemetry.captureException(error, { route: `tool:${tool}`, method: "POST", status, requestId });
      reason = `http_${status}`;
    }
    const callId = signedToolCalls.get(request);
    if (callId) void recordToolFailure(tool, callId, reason);
    if (response.headersSent) { response.end(); return; }
    // A speech-to-speech call's answer ends with the plan's next question, never on a bare acknowledgement. Both
    // reads run at once under one short budget (after a 4 s deadline the answer must still beat the provider's 5 s
    // webhook timeout), and the fixed answer goes without them when they are slow.
    const [next, ascii] = callId
      ? await Promise.all([withinMs(service.nextQuestionForCall(callId), TOOL_NEXT_QUESTION_MS), withinMs(speaksAscii(callId), TOOL_NEXT_QUESTION_MS)])
      : [undefined, false];
    const pipeline = Boolean(callId && pipelineToolRequests.has(request));
    const owner = pipeline && callId ? await withinMs(ownerNameForCall(callId), TOOL_NEXT_QUESTION_MS) ?? null : null;
    const voice = { speechToSpeech: ascii === true, owner, pipeline };
    const failure = error instanceof ToolLimitError ? toolLimitReached(tool, voice) : toolFailure(tool, voice);
    // A pipeline call's say line is only the failure's own words: its model asks what comes next, in its own words
    // (the question rides along as a hint, with the call's goals). Other voices get the question glued on as before.
    const plain = pipeline ? withNextQuestionHint(failure, next) : withNextQuestion(failure, next);
    // The pipeline voice speaks a failure's say line itself: a few wordings, so a second one doesn't sound canned.
    const variants = pipeline && !(error instanceof ToolLimitError) ? failureVariants(tool, owner) : undefined;
    const spoken = variants ? { ...plain, say_variants: variants } : plain;
    const answer = pipeline && callId ? await withGoals(callId, await withExpects(callId, spoken, TOOL_NEXT_QUESTION_MS), owner, TOOL_NEXT_QUESTION_MS) : plain;
    if (response.headersSent) response.end();
    else sendJson(response, 200, ascii ? asciiForVoice(answer) : answer);
  }

  /**
   * Keep a failed voice tool answer on its call: one tool_events row (TOOL_FAILED_EVENT, result "failed") naming the
   * tool and the reason code (never error text, which can quote the caller). Without it a tool the server refused
   * leaves no trace on the call, and a speech-to-speech call, whose tool calls never show in the provider's history,
   * would pass the post-deploy selftest with a broken tool. Only for a request Telnyx signed for that call, at most
   * 20 rows a minute per call, and never in the way of the answer: a write that fails is only logged.
   */
  async function recordToolFailure(tool: VoiceToolName, providerCallId: string, reason: string): Promise<void> {
    try {
      if (!limiter.allow(`tool-failure:${providerCallId}`, 20, 60_000)) return;
      const call = await dependencies.store.getCallByProviderId(providerCallId);
      if (!call) return;
      const at = dependencies.clock.now().toISOString();
      await dependencies.store.addToolEvent({ id: randomUUID(), tenantId: call.tenantId, callId: call.id, tool: TOOL_FAILED_EVENT, startedAt: at, completedAt: at, latencyMs: 0, result: "failed", metadata: { tool, reason }, redactedError: reason });
    } catch (error) {
      log({ level: "warn", event: "tool_failure_not_recorded", tool, error: safeError(error) });
    }
  }

  /**
   * Run a voice tool under a deadline just inside the provider's webhook timeout. When it fires, in-flight
   * provider HTTP calls are aborted, no further writes happen, and the model gets the terminal take-a-message
   * result (not an "unavailable" that invites a retry).
   */
  async function runTool(tool: VoiceToolName, request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        controller.abort(new ToolLimitError(tool, "deadline"));
        resolve("timeout");
      }, dependencies.toolDeadlineMs ?? TOOL_DEADLINE_MS);
    });
    const running = handleToolRoute(tool, request, response, url, controller.signal);
    try {
      if (await Promise.race([running.then(() => "done" as const), deadline]) === "done") return;
    } finally {
      clearTimeout(timer);
    }
    // The late handler can no longer answer; it stops at its next abort check.
    running.catch((error: unknown) => {
      if (!(error instanceof ToolLimitError)) log({ level: "warn", event: "tool_late_failure", tool, error: safeError(error) });
    });
    throw new ToolLimitError(tool, "deadline");
  }

  /**
   * The call id the budget is charged to, from the provider header (never the unparsed body) in production.
   * Demo bearer requests without the header fall back to the body's provider_call_id.
   */
  function toolCallId(request: IncomingMessage, rawBody: string): string | null {
    const usable = (value: unknown): string | null =>
      typeof value === "string" && value.trim().length > 0 && value.length <= MAX_PROVIDER_CALL_ID_LENGTH ? value : null;
    const header = singleHeader(request.headers["x-telnyx-call-control-id"]);
    if (header !== undefined) return usable(header);
    if (!(dependencies.env.DEMO_MODE && bearerMatches(request, dependencies.env.TOOL_TOKEN))) return null;
    try {
      const payload = unwrapToolPayload(JSON.parse(rawBody));
      return payload && typeof payload === "object" ? usable((payload as Record<string, unknown>).provider_call_id) : null;
    } catch {
      return null;
    }
  }

  /** The call id inside the signed tool body (the preset provider_call_id), or null when it can't be read. */
  function signedToolCallId(rawBody: string): string | null {
    try {
      const payload = unwrapToolPayload(JSON.parse(rawBody));
      const value = payload && typeof payload === "object" ? (payload as Record<string, unknown>).provider_call_id : null;
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  }

  /** Charge one call against the durable per-call budget. Fails closed: no count, no tool. */
  async function spendToolBudget(providerCallId: string, tool: VoiceToolName): Promise<void> {
    let count: number;
    try {
      count = await dependencies.store.incrementToolCallCount(providerCallId, tool, dependencies.clock.now().toISOString());
    } catch (error) {
      log({ level: "error", event: "tool_budget_unavailable", tool, error: safeError(error) });
      throw new ToolLimitError(tool, "budget_unavailable");
    }
    if (!withinToolBudget(tool, count)) throw new ToolLimitError(tool, "budget");
  }

  /**
   * An owner just opted in to texts: the next owner text carries the STOP line again, and once production
   * messaging is approved they get the registered opt-in confirmation (a failed enqueue is logged, not fatal).
   */
  async function queueOwnerOptInConfirmation(tenantId: string, phone: string | null, idempotencyKey: string): Promise<void> {
    // Not swallowed: a stale notice would leave every later text to this number without the STOP line.
    if (phone) await dependencies.store.resetSmsStopNotice(phone);
    if (!dependencies.env.TELNYX_MESSAGING_APPROVED) return;
    await dependencies.store.withLock(`optin-confirm:${tenantId}`, () => enqueueOptInConfirmation(tenantId, idempotencyKey))
      .catch((error) => log({ level: "warn", event: "owner_optin_confirmation_failed", tenantId, error: safeError(error) }));
  }

  /** Callers hold the optin-confirm lock for the shop, so the approval job and a fresh opt-in never both send it. */
  async function enqueueOptInConfirmation(tenantId: string, idempotencyKey: string): Promise<void> {
    try {
      const now = dependencies.clock.now().toISOString();
      await dependencies.store.enqueueNotification({
        id: randomUUID(), tenantId, callId: null, channel: "sms", destinationRef: "owner-primary",
        body: OWNER_SMS_OPT_IN_CONFIRMATION,
        priority: "normal", state: "pending", attempts: 0, nextAttemptAt: now,
        idempotencyKey, providerReceipt: null, lastError: null, createdAt: now, sentAt: null,
      });
      // The texting-approval job sends this to everyone who opted in before approval; this marks it done.
      await dependencies.store.saveIntegrationSecret(tenantId, "notifications", "optin_confirmation_queued_at", now);
    } catch (error) {
      log({ level: "warn", event: "owner_optin_confirmation_failed", tenantId, error: safeError(error) });
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    // Stripe's embedded card form only ever runs inside the owner app, and only once a publishable key is set.
    setSecurityHeaders(response, { stripeEmbed: Boolean(dependencies.env.STRIPE_PUBLISHABLE_KEY) && (url.pathname === "/app" || url.pathname.startsWith("/app/")) });
    const requestId = typeof request.headers["x-request-id"] === "string" ? request.headers["x-request-id"] : randomUUID();
    response.setHeader("x-request-id", requestId);
    const started = Date.now();
    // HEAD gets GET's answer on read-only public pages (Node sends no body), so crawlers and link checkers see 200, not 404.
    const method = request.method === "HEAD" && HEAD_AS_GET.has(url.pathname) ? "GET" : request.method ?? "GET";
    const route = routeKey(url.pathname);
    const ip = requestIp(request);
    // www is only an alias: send it to the one address search engines and AI answers should credit.
    if ((request.headers.host ?? "").toLowerCase() === WWW_HOST) {
      response.writeHead(301, { location: `${SITE_URL}${url.pathname}${url.search}` });
      response.end();
      return;
    }
    if (url.pathname.startsWith(`${POSTHOG_PROXY_PREFIX}/`)) {
      // Analytics traffic is chatty (replay chunks), so it skips the request log and has its own limit.
      if (!dependencies.env.POSTHOG_KEY) throw new HttpError(404, "Not found");
      if (!limiter.allow(`${ip}:ingest`, 600, 60_000)) throw new HttpError(429, "Too many requests");
      return proxyToPostHog(request, response, { ingestionHost: dependencies.env.POSTHOG_HOST, clientIp: ip, fetcher: dependencies.fetcher ?? fetch });
    }
    response.once("finish", () => {
      log({ level: "info", event: "request_completed", requestId, method: request.method ?? "GET", route, status: response.statusCode, latencyMs: Date.now() - started });
    });
    // The live call path polls every two seconds from every open call page, so several viewers behind one
    // office IP share this; its real limit is per account and call, in the handler.
    if (!route.startsWith("webhook") && !route.startsWith("tool:") && !limiter.allow(`${ip}:${route}`, route === "owner:call-path" ? 600 : 90, 60_000)) {
      throw new HttpError(429, "Too many requests");
    }

    if (method === "GET" && url.pathname === "/robots.txt") {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" });
      response.end(ROBOTS_TXT);
      return;
    }
    if (method === "GET" && url.pathname === "/sitemap.xml") {
      response.writeHead(200, { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=3600" });
      response.end(sitemapXml());
      return;
    }
    if (method === "GET" && url.pathname === "/app/sw.js") {
      // Allowed to cover /app itself (the Calls screen), not only /app/..., so a tap can move an open app window.
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "service-worker-allowed": "/app" });
      response.end(SERVICE_WORKER);
      return;
    }
    if (method === "GET" && url.pathname === "/app/call-path.js") {
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=300" });
      response.end(CALL_PATH_SCRIPT);
      return;
    }
    if (method === "GET" && url.pathname === "/app/manifest.webmanifest") {
      response.writeHead(200, { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=3600" });
      response.end(WEB_MANIFEST);
      return;
    }
    // Walk 12-02: the tab icon (the mascot's head on yellow). /favicon.ico is asked for by every browser.
    const icon = method === "GET" ? ICON_FILES[url.pathname] : undefined;
    if (icon) {
      const asset = await readFile(resolve(process.cwd(), "public", icon.file));
      response.statusCode = 200;
      response.setHeader("content-type", icon.type);
      response.setHeader("cache-control", "public, max-age=86400");
      response.end(asset);
      return;
    }
    if (method === "GET" && (url.pathname === "/assets/front-office-mascot-flat.png" || url.pathname === "/assets/stripe-product.png" || url.pathname === "/assets/icon-192.png" || url.pathname === "/assets/icon-512.png" || url.pathname === "/assets/apple-touch-icon.png" || url.pathname === "/assets/sms-opt-in.png")) {
      const asset = await readFile(resolve(process.cwd(), "public" + url.pathname));
      response.statusCode = 200;
      response.setHeader("content-type", "image/png");
      response.setHeader("cache-control", "public, max-age=86400");
      response.end(asset);
      return;
    }
    if (method === "GET" && url.pathname === EMAIL_LOGO_PATH) {
      // The logo in every email (src/domain/email-layout.ts). Inboxes and image proxies keep it a year; a new logo
      // gets a new file name, never new bytes under this one.
      const asset = await readFile(resolve(process.cwd(), "public" + EMAIL_LOGO_PATH));
      response.statusCode = 200;
      response.setHeader("content-type", "image/png");
      response.setHeader("cache-control", "public, max-age=31536000, immutable");
      response.end(asset);
      return;
    }
    if (method === "GET" && url.pathname === "/assets/analytics.js") {
      if (!dependencies.env.POSTHOG_KEY) throw new HttpError(404, "Not found");
      const asset = await readFile(resolve(process.cwd(), "public/assets/analytics.js"));
      response.statusCode = 200;
      response.setHeader("content-type", "text/javascript; charset=utf-8");
      response.setHeader("cache-control", "public, max-age=3600");
      response.end(asset);
      return;
    }
    if (method === "GET" && url.pathname === "/assets/meta-pixel.js") {
      if (!dependencies.env.META_PIXEL_ID) throw new HttpError(404, "Not found");
      const asset = await readFile(resolve(process.cwd(), "public/assets/meta-pixel.js"));
      response.statusCode = 200;
      response.setHeader("content-type", "text/javascript; charset=utf-8");
      response.setHeader("cache-control", "public, max-age=3600");
      response.end(asset);
      return;
    }
    if (method === "GET" && url.pathname === "/assets/copy-number.js") {
      const asset = await readFile(resolve(process.cwd(), "public/assets/copy-number.js"));
      response.setHeader("content-type", "text/javascript; charset=utf-8");
      response.setHeader("cache-control", "public, max-age=86400");
      response.end(asset);
      return;
    }
    if (method === "GET" && (url.pathname === "/assets/faq.js" || url.pathname === "/assets/handoff-return.js")) {
      const asset = await readFile(resolve(process.cwd(), `public/assets/${url.pathname === "/assets/faq.js" ? "faq.js" : "handoff-return.js"}`));
      response.setHeader("content-type", "text/javascript; charset=utf-8");
      response.setHeader("cache-control", "public, max-age=86400");
      response.end(asset);
      return;
    }
    if (method === "GET" && url.pathname === "/assets/signup-wizard.js") {
      const asset = await readFile(resolve(process.cwd(), "public/assets/signup-wizard.js"));
      response.statusCode = 200;
      response.setHeader("content-type", "text/javascript; charset=utf-8");
      response.setHeader("cache-control", "public, max-age=86400");
      response.end(asset);
      return;
    }
    // The phone app's links: an emailed sign-in link or call link opens in the app when it's installed.
    if (method === "GET" && url.pathname === "/.well-known/apple-app-site-association") {
      const files = appLinkFiles(dependencies.env);
      if (!files.apple) throw new HttpError(404, "Not found");
      response.setHeader("cache-control", "public, max-age=3600");
      return sendJson(response, 200, files.apple);
    }
    if (method === "GET" && url.pathname === "/.well-known/assetlinks.json") {
      const files = appLinkFiles(dependencies.env);
      if (!files.android) throw new HttpError(404, "Not found");
      response.setHeader("cache-control", "public, max-age=3600");
      return sendJson(response, 200, files.android);
    }
    if (method === "GET" && url.pathname === "/") {
      const config = await dependencies.store.getConfig(dependencies.env.DEFAULT_TENANT_ID);
      return sendHtml(response, 200, metaPage(request, response, analyticsPage(renderLanding(config, undefined, { supportEmail: dependencies.env.SUPPORT_EMAIL ?? null, trialDays: stripeClient ? trialDays : 0, plans: plansForSale, textsLive: dependencies.env.TELNYX_MESSAGING_APPROVED }))));
    }
    if (method === "GET" && url.pathname.startsWith("/web/assets/")) return serveWebAsset(response, url.pathname.slice("/web/assets/".length));
    // The demo account is closed to visitors (founder decision 2026-11-26): its pages send them to the homepage
    // and its data answers 404. Only a request with the admin bearer token still reaches the demo below.
    if (url.pathname === "/demo" || url.pathname.startsWith("/demo/") || url.pathname.startsWith("/api/demo/")) {
      const admin = bearerMatches(request, dependencies.env.ADMIN_TOKEN);
      if (!admin && url.pathname.startsWith("/api/demo/")) throw new HttpError(404, "Not found");
      if (!admin) return redirect(response, "/");
    }
    if (url.pathname.startsWith("/api/demo/")) return handleDemoApi(request, response, url);
    if (url.pathname.startsWith("/api/app/")) return handleOwnerApi(request, response, url);
    if (method === "GET" && isDemoAppPath(url.pathname) && await sendOwnerWeb(response)) return;
    if (method === "GET" && url.pathname === "/demo") {
      const demo = publicOwnerDemo(dependencies.clock.now());
      return sendHtml(response, 200, renderOwnerDashboard({
        ...demo,
        googleConnected: true,
        csrf: "",
        checkoutConfigured: false,
        checkoutUrl: null,
        now: dependencies.clock.now().toISOString(),
        selectedCallId: url.searchParams.get("call"),
        view: ownerDashboardView(url.searchParams.get("view")),
        preview: true,
      }));
    }
    // Paying and billing from the iPhone app (app-handoff.ts): spend the one-time handoff, then Stripe Checkout
    // (returning to /handoff/done with the app's state) or the billing page under a billing-only session. In Safari
    // (via=safari, build 3) every return is a page with one "Open Call Otto" button; build 2's sheet gets a redirect.
    // Whatever goes wrong here, the page says so and links nowhere (walk 12-03).
    if (method === "GET" && url.pathname === "/handoff") {
      response.setHeader("cache-control", "no-store");
      response.setHeader("referrer-policy", "no-referrer");
      const state = url.searchParams.get("state");
      const via = handoffVia(url.searchParams.get("via"));
      const now = dependencies.clock.now();
      if (!limiter.allow(`${ip}:handoff`, 30, 60 * 60_000)) return sendHtml(response, 429, renderHandoffPage(HANDOFF_TOO_MANY.title, HANDOFF_TOO_MANY.message));
      let next: HandoffNext | null = null;
      try {
        const handoff = isHandoffState(state) ? await spendHandoff(dependencies.store, url.searchParams.get("token") ?? "", now) : null;
        const owner = handoff ? await dependencies.store.getOwnerAccountById(handoff.accountId) : null;
        if (!handoff || !owner || owner.tenantId !== handoff.tenantId || owner.status === "suspended" || owner.role === "member" || !isHandoffState(state)) {
          return sendHtml(response, 410, renderHandoffExpired());
        }
        next = handoff.next;
        if (handoff.next === "checkout") {
          const base = dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "");
          // Nothing to pay here (checkout off, already paid, a payment still processing, no mobile yet): back to the
          // app, which goes to the page that says so.
          const back = (to: string) => {
            const link = handoffReturn({ kind: "checkout", status: "done", state, to: to.startsWith(base) ? to.slice(base.length) : to });
            return via === "safari" ? sendHtml(response, 200, renderHandoffReturn(handoffReturnWords("checkout", "done"), link)) : redirect(response, link);
          };
          if (!stripeClient || isCompStatus((await dependencies.store.getSubscription(owner.tenantId))?.status)) return back("/app/start");
          const requested = normalizePlanId(handoff.plan ?? null);
          const target = await startCheckout(owner, "start", requested && plans.some((plan) => plan.id === requested) ? requested : undefined, handoff.unlimited ?? undefined, {
            successUrl: handoffDoneUrl(base, "checkout", "success", state, via),
            cancelUrl: handoffDoneUrl(base, "checkout", "cancel", state, via),
          }).catch((error: unknown) => {
            if (error instanceof HttpError && error.message === CHECKOUT_PHONE_FIRST) return "/app/settings/alerts?mobile=required";
            throw error;
          });
          // Only Stripe's own pages are opened. One of our pages (already paid, a payment still processing) goes back to
          // the app: nobody is signed in here, so it would only show a sign-in page.
          const toStripe = target.startsWith("https://") && target !== base && !target.startsWith(`${base}/`);
          telemetry.capture("checkout_started", owner.id, owner.tenantId, { result: toStripe ? "stripe" : "not_needed", via: via === "safari" ? "app_safari" : "app_sheet" });
          return toStripe ? redirect(response, target) : back(target);
        }
        // Billing, Chase or call recordings: that one page, under a billing-only session (owner-auth.ts BillingSession):
        // its own cookie, so a callotto.co sign-in already in this browser is never replaced; recorded here, so Done
        // ends it; and held to that page and its routes (billingAllows).
        const page = handoff.next;
        const minted = mintBillingSession(owner, dependencies.env.SESSION_SIGNING_KEY!, now.getTime(), { page, state, via });
        await dependencies.store.saveIntegrationSecret(PLATFORM_TENANT_ID, "app-billing-session", billingSessionKey(minted.session.sid), JSON.stringify({ accountId: owner.id, expiresAt: minted.session.expiresAt }));
        response.setHeader("set-cookie", billingSessionCookie(minted.value, dependencies.env.NODE_ENV === "production"));
        return redirect(response, HANDOFF_PAGES[page]);
      } catch (error) {
        log({ level: "error", event: "app_handoff_failed", next, error: error instanceof Error ? error.message : String(error) });
        const failed = next === "checkout" ? HANDOFF_CHECKOUT_FAILED : HANDOFF_BILLING_FAILED;
        if (!response.headersSent) return sendHtml(response, error instanceof HttpError && error.status === 429 ? 429 : 502, renderHandoffPage(failed.title, failed.message));
        return;
      }
    }
    if (method === "GET" && url.pathname === "/handoff/done") {
      response.setHeader("cache-control", "no-store");
      response.setHeader("referrer-policy", "no-referrer");
      const kind = url.searchParams.get("kind");
      const status = url.searchParams.get("status");
      const state = url.searchParams.get("state");
      if ((kind !== "checkout" && kind !== "billing") || (status !== "success" && status !== "cancel" && status !== "done") || !isHandoffState(state)) {
        return sendHtml(response, 400, renderHandoffExpired());
      }
      let via = handoffVia(url.searchParams.get("via"));
      // Billing's Done ends that opening's billing session on the server, then hands back to the app.
      if (kind === "billing") {
        const billing = await billingAuth(request);
        if (billing && billing.billing.state === state) {
          via = billing.billing.via;
          await dependencies.store.deleteIntegrationSecret(PLATFORM_TENANT_ID, "app-billing-session", billingSessionKey(billing.billing.sid));
          response.setHeader("set-cookie", clearBillingSessionCookie(dependencies.env.NODE_ENV === "production"));
        }
      }
      const link = handoffReturn({ kind: kind as HandoffKind, status: status as HandoffStatus, state, sessionId: url.searchParams.get("session_id") });
      if (via === "safari") return sendHtml(response, 200, renderHandoffReturn(handoffReturnWords(kind as HandoffKind, status as HandoffStatus), link));
      return redirect(response, link);
    }
    // The call-back link from an owner text: a short stored code (or, from texts sent before 11-30, a token signed for
    // the call and its shop), one call, 7 days, no sign-in needed.
    const callbackLink = /^\/c\/([A-Za-z0-9_.-]{10,80})$/.exec(url.pathname);
    if (method === "GET" && callbackLink?.[1] && (isCallLinkCode(callbackLink[1]) || callbackLink[1].length >= 20)) {
      response.setHeader("cache-control", "private, no-store");
      response.setHeader("referrer-policy", "no-referrer");
      const token = callbackLink[1];
      const now = dependencies.clock.now();
      let call: CallRecord | null = null;
      if (isCallLinkCode(token)) {
        // Guessing codes gets nowhere (59 bits), and a connection that keeps missing is stopped for a while,
        // its good links too, so a hit can't be told from a miss.
        const misses = `${ip}:call-link-miss`;
        if (limiter.over(misses, CALL_LINK_MISSES_PER_HOUR)) throw new HttpError(429, "Too many requests");
        const link = await dependencies.store.getCallLink(token);
        const found = link && Date.parse(link.expiresAt) > now.getTime() ? await dependencies.store.getCall(link.callId) : null;
        call = found && found.tenantId === link?.tenantId ? found : null;
        if (!call) limiter.allow(misses, CALL_LINK_MISSES_PER_HOUR, 60 * 60_000);
      } else {
        const parsed = readCallbackLinkToken(token, now);
        const found = parsed ? await dependencies.store.getCall(parsed.callId) : null;
        call = parsed && found && dependencies.env.SESSION_SIGNING_KEY && callbackLinkMatches(parsed, found.tenantId, dependencies.env.SESSION_SIGNING_KEY) ? found : null;
      }
      if (!call) return sendHtml(response, 404, renderCallbackLink(null));
      const config = await dependencies.store.getConfig(call.tenantId);
      const phone = [call.fields.callbackNumber, call.fromNumber].find((value) => value && /^\+[1-9]\d{7,14}$/.test(value)) ?? null;
      // A shop without the owner app (the demo) reads its calls in the admin portal.
      const portal = await dependencies.store.getOwnerAccountByTenant(call.tenantId) ? "/app" : "/admin";
      return sendHtml(response, 200, renderCallbackLink({ shop: config.businessName, callerName: call.fields.callerName, problem: call.fields.problemDescription, address: call.fields.address, phone, urgent: call.emergency?.emergency === true, callId: call.id, portal }));
    }
    // The link in Brock's follow-up email: book a 10-minute setup call with him. Signed for this shop, 7 days.
    if (url.pathname === "/book-setup" && (method === "GET" || method === "POST")) return handleFounderBooking(request, response, url);
    if (method === "GET" && url.pathname.startsWith("/dial/")) return handleDialHandoff(request, response, url);
    if (method === "GET" && url.pathname.startsWith(SHORT_HANDOFF_PREFIX)) return handleDialHandoff(request, response, url);
    if (url.pathname === "/join" && (method === "GET" || method === "POST")) {
      if (!limiter.allow(`${ip}:team-join`, 12, 60 * 60_000)) throw new HttpError(429, "Too many invitation attempts");
      return joinTeam(request, response, url, dependencies);
    }
    if (method === "GET" && url.pathname === "/signup") {
      if (url.searchParams.get("fresh") === "1") {
        response.setHeader("set-cookie", signIn.clearPendingIdentity());
        return redirect(response, "/signup");
      }
      // Already in (Back after sign-up, or a second tab): their shop, never a second workspace.
      if (await signedInOwner(request)) return redirect(response, "/app");
      // The pricing page's pick carries over: ?plan=team preselects the form. ?trade= and an old ?unlimited=1 are ignored.
      const preset: Record<string, string> = {};
      const presetPlan = normalizePlanId(url.searchParams.get("plan"));
      if (presetPlan && plans.some((plan) => plan.id === presetPlan)) preset.plan = presetPlan;
      return sendHtml(response, 200, metaPage(request, response, analyticsPage(signupPage(request, "", preset, signIn.pendingIdentity(request)))));
    }
    if (method === "POST" && url.pathname === "/signup") {
      // Another site must not be able to start a sign-up in this browser (a planted pending account would collect the
      // owner's shop, mobile and consent under someone else's email and password).
      if (isCrossSiteFormPost(request, dependencies.env.PUBLIC_BASE_URL)) throw new HttpError(403, "Forbidden");
      const form = parseForm(await readBody(request, 48_000));
      // The account screen and the shop screen are counted apart, so a normal two-screen sign-up uses one of each.
      if (!limiter.allow(`${ip}:owner-signup${form.get("step") === "account" ? "-account" : ""}`, 5, 60 * 60_000)) throw new HttpError(429, "Too many signup attempts from this connection");
      // Sign-up's first screen (Google, Microsoft, an email link, or email and password) left this browser a pending
      // sign-up: its email is the account email. Google, Microsoft and the link verified it; a password sign-up did not.
      let identity = signIn.pendingIdentity(request);
      if (form.get("faxNumber")?.trim()) return sendHtml(response, 200, signupPage(request, "", {}, identity));
      const values = Object.fromEntries(form.entries());
      // The add-on is not sold to new shops: a sign-up asking for it is refused, never quietly dropped.
      if (asksForAddOn(form.get("unlimited"))) {
        delete values.unlimited;
        delete values.password;
        return sendHtml(response, 400, signupPage(request, ADDON_RETIRED, values, identity));
      }
      const keepPicks = (): Record<string, string> => (values.plan ? { plan: values.plan } : {});
      if (values.step === "account") {
        // Screen 1, email and password: nothing is stored yet. A good pair waits in a short-lived cookie while they
        // fill in the shop; leaving now leaves no account and no workspace behind.
        const account = ownerSignupSchema.pick({ email: true, password: true }).safeParse({ email: values.email ?? "", password: values.password ?? "" });
        const errors = signupFieldErrors(account.success ? [] : account.error.issues, { email: values.email ?? "", password: values.password ?? "" }, false, ["email", "password"]);
        // No usable email and no password typed: the password box was still closed, so only the email gets an error.
        if (errors.email && !values.password) delete errors.password;
        // A good email and no password yet: open the password box (the no-script path; the page reveals it as they type).
        if (!values.password && !errors.email) return sendHtml(response, 200, signupPage(request, "", { ...keepPicks(), email: account.success ? account.data.email : values.email ?? "" }));
        if (!account.success || Object.keys(errors).length > 0) return sendHtml(response, 400, signupPage(request, "", { ...keepPicks(), email: values.email ?? "" }, null, errors));
        if (await dependencies.store.getOwnerAccountByEmail(account.data.email)) return sendHtml(response, 409, signupPage(request, "", { ...keepPicks(), email: account.data.email }, null, { email: SIGNUP_EMAIL_TAKEN }));
        response.setHeader("set-cookie", signIn.startPasswordSignup(account.data.email, await hashOwnerPassword(account.data.password!)));
        const picks = new URLSearchParams(keepPicks().plan ? { plan: values.plan! } : {});
        return redirect(response, picks.toString() ? `/signup?${picks.toString()}` : "/signup");
      }
      if (identity) {
        values.email = identity.email;
        delete values.password;
      } else if (!values.email && !values.password && (values.businessName || values.phone)) {
        // The shop screen sent after the pending sign-up ran out: say so once, without errors for fields they never saw.
        return sendHtml(response, 400, signupPage(request, SIGNUP_TIMED_OUT, keepPicks(), null));
      }
      const parsed = ownerSignupSchema.safeParse(values);
      // Every problem at once, each under its own field and naming the fix.
      const fieldErrors = signupFieldErrors(parsed.success ? [] : parsed.error.issues, values, identity !== null);
      if (!parsed.success || Object.keys(fieldErrors).length > 0) {
        const message = Object.keys(fieldErrors).length > 0 ? "" : "Check the form and try again.";
        // A one-piece post (old form) with a good email and password but a shop problem: hold the account like screen 1
        // would, so the owner fixes the shop on the shop screen instead of retyping everything.
        if (!identity && !fieldErrors.email && !fieldErrors.password && values.email && values.password && !await dependencies.store.getOwnerAccountByEmail(values.email.trim().toLowerCase())) {
          const held = ownerSignupSchema.pick({ email: true, password: true }).safeParse({ email: values.email, password: values.password });
          if (held.success && held.data.password) {
            identity = { provider: "password", email: held.data.email, name: null, passwordHash: await hashOwnerPassword(held.data.password) };
            response.setHeader("set-cookie", signIn.startPasswordSignup(identity.email, identity.passwordHash));
          }
        }
        if (!identity) delete values.password;
        return sendHtml(response, 400, signupPage(request, message, values, identity, fieldErrors));
      }
      const phone = normalizeDialablePhone(parsed.data.phone?.trim() ?? "");
      // Never an account without a mobile (signupFieldErrors already said so under the field).
      if (!phone) return sendHtml(response, 400, signupPage(request, "", values, identity, { phone: SIGNUP_PHONE_MISSING }));
      // Defaults from the owner's mobile: their state is the starting service area and timezone.
      // The browser's timezone wins when the page sent one. Both are refined later in Settings.
      const homeState = stateForPhone(phone);
      let timezone = timezoneForState(homeState);
      if (parsed.data.timezone) {
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: parsed.data.timezone }).format();
          timezone = parsed.data.timezone;
        } catch {
          // An unknown browser zone falls back to the state's; the owner can change it in Settings.
        }
      }
      const now = dependencies.clock.now().toISOString();
      const tenantId = `shop_${randomUUID()}`;
      const account: OwnerAccount = {
        id: randomUUID(),
        tenantId,
        email: parsed.data.email,
        displayName: identity?.name && !form.has("displayName") ? identity.name : parsed.data.displayName,
        passwordHash: identity?.provider === "password" ? identity.passwordHash : identity || !parsed.data.password ? PASSWORDLESS_HASH : await hashOwnerPassword(parsed.data.password),
        // A password sign-up proves nothing about the email; the first Google, Microsoft, email or reset link does.
        emailVerifiedAt: identity && identity.provider !== "password" ? now : null,
        status: "pending_activation",
        createdAt: now,
        updatedAt: now,
      };
      const splitList = (value: string): string[] => value.split(",").map((item) => item.trim()).filter(Boolean).slice(0, 100);
      // The owner's own area from the mobile's area code ("Sarasota FL, Bradenton FL…"), else their state.
      const serviceArea = normalizeServiceAreaInput(parsed.data.serviceAreaTerms || areaForPhone(phone)?.join(", ") || homeState || "");
      if (serviceArea.errors.length > 0) return sendHtml(response, 400, signupPage(request, serviceAreaMessage(serviceArea.errors), values, identity));
      // The plan picked above the button; Solo when nothing was sent.
      const plan = pickPlan(plans, form.get("plan"));
      // No trade question: the shop name says it ("Gulf Plumbing"), else general home services. Changed in Settings.
      const trade = tradeForShopName(parsed.data.businessName);
      const config: BusinessConfig = {
        ...createDemoConfig(tenantId),
        paused: true,
        planId: plan.id,
        // The add-on is not sold to new shops (owner decision 2026-12-02).
        unlimitedCalls: false,
        includedCalls: plan.includedCalls,
        overageCentsPerCall: plan.overageCentsPerCall,
        flatMonthlyPriceCents: plan.priceCents,
        businessName: parsed.data.businessName,
        greeting: form.has("greeting") ? parsed.data.greeting : `Thanks for calling ${parsed.data.businessName}. How can I help?`,
        // In a state where recording a call needs everyone's OK (Florida, California...), the notice starts on.
        recordingDisclosure: ALL_PARTY_CONSENT_STATES.has(serviceAreaState(serviceArea.terms) ?? homeState ?? "") ? RECORDING_NOTICE : "",
        timezone,
        serviceAreaTerms: serviceArea.terms,
        // An explicit list wins; otherwise the trade's from the shop name.
        emergencyKeywords: form.has("emergencyKeywords") ? splitList(parsed.data.emergencyKeywords) : [...trade.urgentWords],
        serviceCategories: form.has("serviceCategories") ? splitList(parsed.data.serviceCategories) : [...trade.services],
        requireDiagnosticFeeAcceptance: false,
        operationMode: parsed.data.operationMode,
        ownerNotificationRefs: parsed.data.ownerSmsConsent === "yes" ? ["owner-primary"] : [],
        ownerTransferNumberRef: phone ? "owner-primary" : null,
        supportEmail: parsed.data.email,
        // Default Mon–Fri 9 AM–5 PM (no hours step in onboarding; changed in Settings). Outside that, weekends included, is after hours.
        afterHours: {
          weekdayStart: parsed.data.weekdayStart,
          weekdayEnd: parsed.data.weekdayEnd,
          weekends: form.has("weekends") ? parsed.data.weekends === "on" : true,
          holidayDates: [],
        },
        bookableHours: {
          weekdayStart: parsed.data.bookableWeekdayStart,
          weekdayEnd: parsed.data.bookableWeekdayEnd,
          weekends: parsed.data.weekends === "on",
        },
      };
      const created = await dependencies.store.createOwnerWorkspace({ account, config, ownerPhone: phone });
      if (!created) {
        // A second tap, a refresh or a retry of this same sign-up: the account it made is theirs, so sign them in to
        // it rather than show an error or make another. Anyone else's account with this email: sign in instead.
        const existing = await dependencies.store.getOwnerAccountByEmail(parsed.data.email);
        const sameSignup = existing && existing.status !== "suspended" && identity && dependencies.clock.now().getTime() - Date.parse(existing.createdAt) < 30 * 60_000
          && (identity.provider === "password" ? existing.passwordHash === identity.passwordHash : existing.emailVerifiedAt !== null && isPasswordless(existing.passwordHash));
        if (existing && sameSignup) {
          const again = mintOwnerSession(existing, dependencies.env.SESSION_SIGNING_KEY!, dependencies.clock.now().getTime());
          response.setHeader("set-cookie", [ownerSessionCookie(again, dependencies.env.NODE_ENV === "production"), signIn.clearPendingIdentity()]);
          // A double tap on the last button: land where the first tap did (the card), not past it.
          // The iPhone app pays in Safari from the card step (app-handoff.ts), never in this web view.
          if (stripeClient && existing.status === "pending_activation" && !isOwnerAppRequest(request.headers["user-agent"])) {
            const target = await startCheckout(existing, "start", plan.id).catch(() => null);
            if (target) return redirect(response, target);
          }
          return redirect(response, "/app/start");
        }
        if (identity) response.setHeader("set-cookie", signIn.clearPendingIdentity());
        delete values.password;
        return sendHtml(response, 409, signupPage(request, "", { ...keepPicks(), email: parsed.data.email }, null, { email: SIGNUP_EMAIL_TAKEN }));
      }
      if (parsed.data.founderSmsConsent === "yes") {
        const welcomeConfigured = dependencies.env.FOUNDER_WELCOME_ENABLED
          && dependencies.env.TELNYX_MESSAGING_APPROVED
          && dependencies.env.FOUNDER_WELCOME_FROM_NUMBER
          && dependencies.env.FOUNDER_WELCOME_NAME;
        if (welcomeConfigured) {
          try {
            const queued = await dependencies.store.enqueueNotification({
              id: randomUUID(), tenantId, callId: null, channel: "sms", senderRef: "founder", destinationRef: "owner-primary",
              body: renderFounderWelcome(dependencies.env.FOUNDER_WELCOME_TEMPLATE, dependencies.env.FOUNDER_WELCOME_NAME!, config.businessName),
              priority: "normal", state: "pending", attempts: 0, nextAttemptAt: now,
              idempotencyKey: `founder-welcome:${tenantId}`,
              providerReceipt: null, lastError: null, createdAt: now, sentAt: null,
            });
            log({ level: "info", event: queued ? "founder_welcome_queued" : "founder_welcome_duplicate", tenantId });
          } catch (error) {
            log({ level: "warn", event: "founder_welcome_queue_failed", tenantId, error: safeError(error) });
          }
        } else {
          log({ level: "info", event: "founder_welcome_unconfigured", tenantId });
        }
      }
      if (parsed.data.ownerCallConsent === "yes" && phone) {
        // TCPA: prior express consent to automated emergency calls, with the exact wording version shown.
        await grantOwnerCallConsent(dependencies.store, tenantId, { at: now, source: "signup", ip, phone });
      }
      if (parsed.data.ownerSmsConsent === "yes") {
        // Proof of opt-in for the carrier: when, from where, and the exact wording version shown.
        await dependencies.store.saveIntegrationSecret(tenantId, "notifications", "owner_sms_consent", JSON.stringify({ at: now, source: "signup", wording: SMS_CONSENT_VERSION, ip }));
        await queueOwnerOptInConfirmation(tenantId, phone!, `owner-optin:${tenantId}:signup`);
      }
      const session = mintOwnerSession(account, dependencies.env.SESSION_SIGNING_KEY!, dependencies.clock.now().getTime());
      const sessionCookie = ownerSessionCookie(session, dependencies.env.NODE_ENV === "production");
      response.setHeader("set-cookie", identity ? [sessionCookie, signIn.clearPendingIdentity()] : sessionCookie);
      log({ level: "info", event: "owner_workspace_created", accountId: account.id, tenantId, ...(identity ? { signInMethod: identity.provider } : {}) });
      telemetry.capture("owner_signed_up", account.id, tenantId, { operation_mode: config.operationMode });
      await recordMetaAttribution(request, form, tenantId, ip);
      // Free creator access (off unless CREATOR_ACCESS_ENABLED): a proven email with a grant skips the card entirely,
      // no Checkout and no Stripe customer, straight to setup. A password sign-up proves nothing about the email, so its
      // grant waits for the emailed confirmation link (opened signed in, it claims it).
      if (creatorAccess.enabled) {
        // The identity proven on sign-up's first screen (Google, Microsoft or the emailed link) is this sign-up's proof.
        const proven = identity && identity.provider !== "password" ? identity.provider : null;
        if (proven && await applyCreatorAccess(account, { method: proofMethod(proven), at: "sign_up" })) return redirect(response, "/app/start");
        if (!proven && dependencies.env.RESEND_API_KEY && dependencies.env.RESEND_FROM_EMAIL && await creatorAccess.hasUsableGrant(account.email, tenantId)) {
          await queueEmailConfirmation(dependencies.store, dependencies.env, dependencies.clock, account);
          log({ level: "info", event: "creator_access_confirm_sent", tenantId });
          return sendHtml(response, 200, renderCreatorConfirmSent(account.email));
        }
      }
      // Straight to the card: one tap from "Continue" to Stripe. If Stripe is slow, the next screen has the button.
      // In the iPhone app, the card step is that next screen: it opens Checkout in Safari (app-handoff.ts).
      if (stripeClient && !isOwnerAppRequest(request.headers["user-agent"])) {
        const target = await startCheckout(account, "start", plan.id).catch((error) => {
          log({ level: "warn", event: "signup_checkout_failed", tenantId, error: safeError(error) });
          return null;
        });
        if (target) return redirect(response, target);
      }
      return redirect(response, "/app/start");
    }
    if (method === "GET" && url.pathname === "/login") {
      // Just deleted in the phone app: one line saying so, once (a cookie set by the delete, never a link anyone can send).
      const deleted = readCookie(request, ACCOUNT_DELETED_NOTICE) === "1";
      if (deleted) response.setHeader("set-cookie", clearAccountDeletedNoticeCookie(dependencies.env.NODE_ENV === "production"));
      // Back from the app's Google or Apple sign-in window with a problem (fixed words only: app-sign-in.ts).
      const appError = signIn.appError(url);
      return sendHtml(response, appError ? 400 : 200, renderOwnerLogin(appError ?? "", signIn.loginOptions(request, { next: safeNext(url.searchParams.get("next")), ...(deleted ? { notice: "Your account was deleted." } : {}) })));
    }
    if (method === "POST" && url.pathname === "/login") {
      // Another site can't post its own email and password here to sign this browser into its shop.
      if (isCrossSiteFormPost(request, dependencies.env.PUBLIC_BASE_URL)) throw new HttpError(403, "Forbidden");
      if (!limiter.allow(`${ip}:owner-login`, 10, 15 * 60_000)) throw new HttpError(429, "Too many sign-in attempts");
      const form = parseForm(await readBody(request, 16_000));
      const next = safeNext(form.get("next"));
      const parsed = ownerLoginSchema.safeParse({ email: form.get("email") ?? "", password: form.get("password") ?? "" });
      // A good email and no password yet: open the password box with the cursor in it (the no-script path).
      if (!form.get("password") && z.string().trim().email().safeParse(form.get("email") ?? "").success) {
        return sendHtml(response, 200, renderOwnerLogin("", signIn.loginOptions(request, { passwordOpen: true, email: (form.get("email") ?? "").trim(), next })));
      }
      if (!parsed.success) {
        // A malformed email the browser let through points at the email, not the password.
        const badEmail = parsed.error.issues.some((issue) => issue.path[0] === "email");
        return sendHtml(response, 400, renderOwnerLogin(badEmail ? "Enter an email like you@yourshop.com." : "Enter your password.", signIn.loginOptions(request, { errorField: badEmail ? "passwordEmail" : "password", email: form.get("email") ?? "", next })));
      }
      // Per-account limit so guesses spread across many addresses still stop.
      if (!limiter.allow(`owner-login-email:${parsed.data.email}`, 10, 15 * 60_000)) throw new HttpError(429, "Too many sign-in attempts");
      const account = await dependencies.store.getOwnerAccountByEmail(parsed.data.email);
      // An account made with Google, Microsoft or an email link has no password: no password ever matches it,
      // and it takes as long to say so as for a wrong password.
      const passwordHash = account && hasUsablePassword(account.passwordHash) ? account.passwordHash : null;
      const valid = await verifyOwnerPassword(parsed.data.password, passwordHash ?? await dummyOwnerPasswordHash) && passwordHash !== null;
      if (!account || !valid || account.status === "suspended") return sendHtml(response, 401, renderOwnerLogin("Email or password is incorrect.", signIn.loginOptions(request, { errorField: "password", email: parsed.data.email, next })));
      const session = mintOwnerSession(account, dependencies.env.SESSION_SIGNING_KEY!, dependencies.clock.now().getTime());
      response.setHeader("set-cookie", ownerSessionCookie(session, dependencies.env.NODE_ENV === "production"));
      return redirect(response, next ?? "/app");
    }
    if (await signIn.route(request, response, url, method, ip)) return;
    if (url.pathname === "/forgot" && (method === "GET" || method === "POST")) {
      const emailEnabled = Boolean(dependencies.env.RESEND_API_KEY && dependencies.env.RESEND_FROM_EMAIL);
      if (method === "GET") return sendHtml(response, 200, renderForgotPassword({ emailEnabled, supportEmail: dependencies.env.SUPPORT_EMAIL ?? null }));
      if (!emailEnabled) return sendHtml(response, 200, renderForgotPassword({ emailEnabled, supportEmail: dependencies.env.SUPPORT_EMAIL ?? null }));
      if (!limiter.allow(`${ip}:forgot`, 5, 60 * 60_000)) throw new HttpError(429, "Too many reset requests");
      const typed = parseForm(await readBody(request, 4_000)).get("email") ?? "";
      const parsed = z.object({ email: z.string().trim().toLowerCase().email().max(254) }).safeParse({ email: typed });
      if (!parsed.success) return sendHtml(response, 400, renderForgotPassword({ emailEnabled, supportEmail: dependencies.env.SUPPORT_EMAIL ?? null, error: "Enter the email on your account, like you@yourshop.com.", email: typed.slice(0, 254) }));
      const resetAccount = limiter.allow(`forgot-email:${parsed.data.email}`, 3, 60 * 60_000) ? await dependencies.store.getOwnerAccountByEmail(parsed.data.email) : null;
      if (resetAccount && resetAccount.status !== "suspended") {
        const { token, tokenHash } = createPasswordResetToken();
        const now = dependencies.clock.now();
        await dependencies.store.createPasswordReset(resetAccount.id, tokenHash, new Date(now.getTime() + 30 * 60_000).toISOString());
        const link = `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/reset?token=${encodeURIComponent(token)}`;
        await dependencies.store.enqueueNotification({
          id: randomUUID(), tenantId: resetAccount.tenantId, callId: null, channel: "email", destinationRef: `email:${resetAccount.email}`,
          body: formatBrandedEmailBody("password_reset", "Reset your Call Otto password", `Use this link within 30 minutes to choose a new password:\n\n${link}\n\nIf you didn't ask for this, ignore this email. Your password has not changed.`, { baseUrl: dependencies.env.PUBLIC_BASE_URL }),
          priority: "high", state: "pending", attempts: 0, nextAttemptAt: now.toISOString(),
          idempotencyKey: `password-reset:${tokenHash}`, providerReceipt: null, lastError: null, createdAt: now.toISOString(), sentAt: null,
        });
      }
      // Same answer whether or not the account exists.
      return sendHtml(response, 200, renderForgotPassword({ emailEnabled, sent: true, supportEmail: dependencies.env.SUPPORT_EMAIL ?? null }));
    }
    if (url.pathname === "/reset" && method === "GET") return sendHtml(response, 200, renderResetPassword(url.searchParams.get("token") ?? "", "", dependencies.env.SUPPORT_EMAIL ?? null));
    if (url.pathname === "/reset" && method === "POST") {
      if (!limiter.allow(`${ip}:reset`, 10, 60 * 60_000)) throw new HttpError(429, "Too many attempts");
      const form = parseForm(await readBody(request, 4_000));
      const token = form.get("token") ?? "";
      const password = form.get("password") ?? "";
      if (password.length < PASSWORD_MIN_LENGTH || password.length > 200) return sendHtml(response, 400, renderResetPassword(token, `Make your password at least ${PASSWORD_MIN_LENGTH} characters.`, dependencies.env.SUPPORT_EMAIL ?? null, "password"));
      if (password !== form.get("confirm")) return sendHtml(response, 400, renderResetPassword(token, "The two passwords don’t match. Type the same one twice.", dependencies.env.SUPPORT_EMAIL ?? null, "confirm"));
      const accountId = token ? await dependencies.store.consumePasswordReset(hashPasswordResetToken(token), dependencies.clock.now().toISOString()) : null;
      if (!accountId) return sendHtml(response, 400, renderForgotPassword({ emailEnabled: Boolean(dependencies.env.RESEND_API_KEY && dependencies.env.RESEND_FROM_EMAIL), supportEmail: dependencies.env.SUPPORT_EMAIL ?? null, error: "That reset link is expired or already used. Ask for a new one." }));
      const before = await dependencies.store.getOwnerAccountById(accountId);
      // The first proof: whoever signed up with this email before loses the teammates and invitations they made.
      // Before the email counts as proved, so a failure here leaves it unproved and the next proof runs it again.
      if (before && !before.emailVerifiedAt && before.role !== "member") {
        log({ level: "info", event: "owner_unproven_team_revoked", method: "reset", accountId, removed: await new TeamService(dependencies.store, dependencies.clock).reclaim(before.tenantId) });
      }
      await dependencies.store.updateOwnerPassword(accountId, await hashOwnerPassword(password), dependencies.clock.now().toISOString());
      // The reset link reached the account email, so the owner controls it: this password stays when they later use Google.
      await dependencies.store.markOwnerEmailVerified(accountId, dependencies.clock.now().toISOString(), null);
      log({ level: "info", event: "owner_password_reset", accountId });
      response.setHeader("set-cookie", clearOwnerSessionCookie(dependencies.env.NODE_ENV === "production"));
      return redirect(response, "/login");
    }
    if (method === "GET" && url.pathname === "/logout") {
      // The phone app: this phone's alerts end with the session, in this same request (no second call to lose).
      // The revoke is committed first (retried, else a durable "revoked at" every send checks); only then do the
      // cookies go. If neither can be written, the sign-out doesn't happen and the owner is asked to try again.
      const appDevice = readCookie(request, APP_DEVICE_COOKIE);
      // This sign-in is marked signed out first, so a phone registration still in flight under it can't switch the
      // phone back on after the revoke below (registerNativeDevice checks it under the phone's lock).
      const ending = verifyOwnerSession(readCookie(request, "afo_owner"), dependencies.env.SESSION_SIGNING_KEY!, dependencies.clock.now().getTime());
      if (ending) {
        try {
          await markSessionSignedOut(dependencies.store, ending, dependencies.clock.now().toISOString());
        } catch (error) {
          log({ level: "error", event: "push_native_signout_failed", error: safeError(error) });
          // The phone app can't sign out without it; a browser (no app pushes to stop) signs out all the same.
          if (appDevice || isOwnerAppRequest(request.headers["user-agent"])) throw new HttpError(503, "We couldn’t sign this phone out. Check your connection and try again.");
        }
      }
      if (appDevice && !await signOutPhone(dependencies.store, appDevice, dependencies.clock.now().toISOString())) {
        log({ level: "error", event: "push_native_signout_failed" });
        throw new HttpError(503, "We couldn’t sign this phone out. Check your connection and try again.");
      }
      response.setHeader("set-cookie", appDevice
        ? [clearOwnerSessionCookie(dependencies.env.NODE_ENV === "production"), clearAppDeviceCookie(dependencies.env.NODE_ENV === "production")]
        : clearOwnerSessionCookie(dependencies.env.NODE_ENV === "production"));
      // The phone app has no homepage to show: back to its sign-in screen.
      return redirect(response, isOwnerAppRequest(request.headers["user-agent"]) ? "/login" : "/");
    }
    // Google sign-in returns to the calendar-connect callback (its one registered redirect URI); its signed state routes it here.
    if (method === "GET" && url.pathname === GOOGLE_SIGN_IN_CALLBACK && isSignInState(url.searchParams.get("state"))) return signIn.googleCallback(request, response, url);
    // Founder calendar connect returns to the one registered Google redirect URI. Handled here, before the owner
    // session gate, only with its own cookie and a founder-signed state; anything else falls through unchanged.
    if (method === "GET" && url.pathname === "/app/integrations/google/callback" && readCookie(request, FOUNDER_OAUTH_COOKIE) && await finishFounderConnect(request, response, url)) return;
    if (url.pathname.startsWith("/app")) return handleOwner(request, response, url);
    // Retire the old qualification form without breaking saved links.
    if (url.pathname === "/start") return redirect(response, "/signup");
    if (method === "GET" && url.pathname === "/healthz") return sendJson(response, 200, { status: "ok" });
    if (method === "GET" && url.pathname === "/readyz") {
      await dependencies.store.ping();
      return sendJson(response, 200, { status: "ready" });
    }
    if (method === "GET" && url.pathname === "/activationz") {
      const report = await getActivationReport();
      return sendJson(response, report.go ? 200 : 503, { status: report.go ? "go" : "no_go", mode: report.mode, blocking_count: report.blocking.length });
    }
    if (method === "GET" && url.pathname === "/privacy") {
      return sendHtml(response, 200, renderPrivacy(await dependencies.store.getConfig(dependencies.env.DEFAULT_TENANT_ID)));
    }
    if (method === "GET" && url.pathname === "/support") {
      return sendHtml(response, 200, renderSupport(await dependencies.store.getConfig(dependencies.env.DEFAULT_TENANT_ID)));
    }
    if (method === "GET" && url.pathname === "/terms") {
      return sendHtml(response, 200, renderTerms(await dependencies.store.getConfig(dependencies.env.DEFAULT_TENANT_ID), plans));
    }
    if (method === "POST" && url.pathname === "/webhooks/telnyx") return handleTelnyx(request, response);
    if (url.pathname.startsWith("/texml/voicemail")) return handleVoicemail(request, response, url);
    if (url.pathname === "/texml/pipeline-fallback" && dependencies.env.PIPELINE_TOKEN) return handlePipelineFallback(request, response);
    if (method === "POST" && url.pathname === "/webhooks/stripe") return handleStripe(request, response);
    if (method === "POST" && url.pathname.startsWith(SETUP_HELP_TOOL_PREFIX)) {
      return handleSetupHelpTool(request, response, url.pathname.slice(SETUP_HELP_TOOL_PREFIX.length)).catch(async (error: unknown) => {
        // A helper tool that threw on a live support call is kept on that call's record, like every other answer.
        const live = liveSetupTools.get(request);
        if (live) await noteSetupTool(live.tenantId, live.callId, live.tool, "error");
        throw error;
      });
    }
    if (url.pathname.startsWith("/pipeline/") && dependencies.env.PIPELINE_TOKEN) return handlePipeline(request, response, url, dependencies.env.PIPELINE_TOKEN);
    const tool = method === "POST" ? toolForPath(url.pathname) : null;
    if (tool) return runTool(tool, request, response, url);
    if (url.pathname.startsWith("/admin")) return handleAdmin(request, response, url);
    throw new HttpError(404, "Not found");
  }

  /**
   * Order matters: authenticate, take the call id from the provider header, rate-limit and charge the durable
   * per-call budget, and only then parse. Invalid arguments therefore count toward the cap, and a call with no
   * id never runs a tool or shares a bucket with other shops.
   */
  async function handleToolRoute(tool: VoiceToolName, request: IncomingMessage, response: ServerResponse, url: URL, signal: AbortSignal): Promise<void> {
    const rawBody = await readBody(request);
    // The voice pipeline's token, only here and on /pipeline/*: its call id comes from x-otto-call-id, which must name
    // the body's provider_call_id and a call the pipeline itself started.
    const pipeline = pipelineBearer(request);
    if (!pipeline) requireProviderAuth(request, rawBody);
    const callId = pipeline ? pipelineToolCallId(request) : toolCallId(request, rawBody);
    if (!callId) throw new ToolLimitError(tool, "missing_call_id");
    if (pipeline) {
      await requirePipelineToolCall(callId, rawBody);
      pipelineToolRequests.add(request);
    }
    // The call a failed answer is recorded on (answerToolError): only one the signed body names too, since the
    // header alone is unsigned.
    if (signedToolCallId(rawBody) === callId) signedToolCalls.set(request, callId);
    // Per call, never per IP: Telnyx sends every shop's tool calls from the same addresses.
    if (!limiter.allow(`provider:${callId}:${tool}`, 240, 60_000)) throw new ToolLimitError(tool, "rate_limited");
    await spendToolBudget(callId, tool);
    signal.throwIfAborted();
    // A speech-to-speech shop's voice reads ASCII only: owner answers, prices, say lines and questions are folded.
    // Read while the tool runs, so a finished tool never waits on it past the deadline (the call record exists by now:
    // a tool on an unrecorded call is refused).
    const asciiRead = speaksAscii(callId).catch(() => false);
    const context: ToolRequest = { name: tool, rawBody, callId, signal };
    const answered = await toolResult(url.pathname, context);
    signal.throwIfAborted();
    const result = pipeline ? await withGoals(callId, await withExpects(callId, await withPipelineSay(tool, callId, answered))) : answered;
    signal.throwIfAborted();
    const ascii = await asciiRead;
    // The deadline may have fired during that read: its answer (the error path) owns the response then.
    signal.throwIfAborted();
    if (!response.headersSent) sendJson(response, 200, ascii ? asciiForVoice(result) : result);
  }

  async function toolResult(pathname: string, tool: ToolRequest): Promise<unknown> {
    if (pathname === "/tools/save-intake") return handleIntake(tool);
    if (pathname === "/tools/approved-answer") {
      const input = parseTool(tool, baseToolSchema.extend({ kind: z.enum(["price", "answer"]), key: z.string().max(120) }).strict());
      requireToolCallId(tool, input.provider_call_id);
      const tenantId = await tenantForCall(input.provider_call_id);
      await requireOperational(tenantId);
      const off = await switchedOff(tenantId, tool.name, input.provider_call_id, input.kind);
      if (off) return off;
      const answer = approvedAnswer(await dependencies.store.getConfig(tenantId), input.kind, input.key);
      await service.recordAnswerLookup({ tenantId, providerCallId: input.provider_call_id, kind: input.kind, approved: answer.status === "approved" });
      // Back to the plan after the answer: its next question rides along.
      const next = await service.nextQuestionForCall(input.provider_call_id);
      return { ...answer, wrap_up: await service.wrapUp(input.provider_call_id), ...(next ? { next_question: next } : {}) };
    }
    if (pathname === "/tools/check-service-area") return handleServiceArea(tool);
    if (pathname === FIND_ADDRESS_PATH) return handleFindAddress(tool);
    if (pathname === "/tools/check-availability") return handleAvailability(tool);
    if (pathname === "/tools/triage") return handleTriage(tool);
    if (pathname === "/tools/book") return handleBooking(tool);
    if (pathname === "/tools/request-human") return handleHandoff(tool);
    if (pathname === "/tools/mark-spam") {
      const input = parseTool(tool, baseToolSchema.extend({ from_number: providerFromNumber, category: z.enum(SPAM_CATEGORIES), caller_quote: z.string().min(1).max(500) }));
      requireToolCallId(tool, input.provider_call_id);
      const tenantId = await tenantForCall(input.provider_call_id);
      await requireOperational(tenantId);
      const off = await switchedOff(tenantId, tool.name, input.provider_call_id);
      if (off) return off;
      return service.markSpam({ tenantId, providerCallId: input.provider_call_id, fromNumber: await callerNumber(input.provider_call_id, input.from_number), category: input.category, callerQuote: input.caller_quote });
    }
    throw new HttpError(404, "Not found");
  }

  /**
   * "What Otto does on a call": a tool whose step this shop switched off is not in its assistant's tool list. If it
   * is called anyway (a call that started before the save, a model that makes one up), it does nothing and answers
   * the usual ok=false result with a line to say. Logged, never recorded as a failed tool: nothing broke.
   */
  async function switchedOff(tenantId: string, tool: VoiceToolName, providerCallId: string, kind?: "price" | "answer"): Promise<(ToolFailure & { wrap_up: boolean }) | null> {
    const step = switchedOffStep(await dependencies.store.getConfig(tenantId), tool, kind);
    if (!step) return null;
    log({ level: "warn", event: "tool_switched_off", tenantId, tool, step });
    const pipelineCall = Boolean(dependencies.env.PIPELINE_TOKEN) && isPipelineCall(await dependencies.store.getCallByProviderId(providerCallId).catch(() => null));
    const speechToSpeech = isSpeechToSpeechTenant(speechToSpeechSettings(dependencies.env), tenantId) || pipelineCall;
    const owner = pipelineCall ? await ownerNameFor(tenantId).catch(() => null) : null;
    const off = toolSwitchedOff(step, { speechToSpeech, owner, pipeline: pipelineCall });
    const next = await service.nextQuestionForCall(providerCallId);
    // A pipeline call's say line stays the switch's own words (its model words the next question); others as before.
    return { ...(pipelineCall ? withNextQuestionHint(off, next) : withNextQuestion(off, next)), wrap_up: await service.wrapUp(providerCallId) };
  }

  /**
   * Validate a tool body. Whatever had to be tolerated to get there (nulls, a dropped optional field, an
   * unusable caller number) is logged by kind and field name, so a broken provider preset never hides.
   */
  function parseTool<S extends z.ZodObject>(tool: ToolRequest, schema: S): z.infer<S> {
    const sent = unwrapToolPayload(parseJson<unknown>(tool.rawBody));
    const input = schema.parse(withoutNullFields(sent));
    const repairs = inputRepairs(schema, sent, input);
    if (repairs) log({ level: "warn", event: "tool_input_repaired", tool: tool.name, ...repairs });
    return input;
  }

  /** The caller's number for a tool: the provider's value when usable, otherwise the number the call started with. */
  async function callerNumber(providerCallId: string, provided: string): Promise<string> {
    if (provided !== UNKNOWN_CALLER) return provided;
    return (await dependencies.store.getCallByProviderId(providerCallId))?.fromNumber ?? UNKNOWN_CALLER;
  }

  /** The signed payload must name the call the budget was charged to. */
  function requireToolCallId(tool: ToolRequest, providerCallId: string): void {
    if (providerCallId !== tool.callId) throw new HttpError(401, "Telnyx call identifier does not match the signed tool payload");
  }

  // ---- React owner app (web/dist) ----------------------------------------------
  function loadOwnerWebIndex(): Promise<string | null> {
    if (!dependencies.ownerWeb) return Promise.resolve(null);
    ownerWebIndex ??= readFile(resolve(dependencies.ownerWeb.dir, "index.html"), "utf8").then((html) => analyticsPage(html, false)).catch(() => null);
    return ownerWebIndex;
  }
  async function sendOwnerWeb(response: ServerResponse, microphone = false, subscribe?: MetaSubscribe): Promise<boolean> {
    const html = await loadOwnerWebIndex();
    if (!html) return false;
    // Only the signed-in owner app may use the microphone ("Say it" in Names and words); every other page sends microphone=().
    if (microphone) response.setHeader("permissions-policy", "camera=(), microphone=(self), geolocation=()");
    // The web card step's success page alone carries the Meta Pixel (checkoutPixel decides).
    if (subscribe && dependencies.env.META_PIXEL_ID) allowMetaPixel(response);
    sendHtml(response, 200, subscribe && dependencies.env.META_PIXEL_ID ? injectMetaPixel(html, dependencies.env.META_PIXEL_ID, subscribe) : html);
    return true;
  }
  async function serveWebAsset(response: ServerResponse, name: string): Promise<void> {
    const extension = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.([a-z0-9]+)$/.exec(name)?.[1];
    if (!dependencies.ownerWeb || !extension || !WEB_TYPES[extension]) throw new HttpError(404, "Not found");
    const body = await readFile(resolve(dependencies.ownerWeb.dir, "assets", name)).catch(() => null);
    if (!body) throw new HttpError(404, "Not found");
    response.writeHead(200, { "content-type": WEB_TYPES[extension]!, "content-length": body.length, "cache-control": "public, max-age=31536000, immutable" });
    response.end(body);
  }

  // ---- Recordings: look up once, then stream from our origin so playback starts at once ----
  async function recordingDownloadUrl(providerCallId: string): Promise<string | null> {
    const now = Date.now();
    const cached = recordingUrls.get(providerCallId);
    if (cached && cached.expiresAt > now) return cached.url;
    const url = await recordingClient!.getDownloadUrl(providerCallId);
    // A miss is remembered too (5 minutes), so a call with no recording never waits on Telnyx at every view.
    if (recordingUrls.size > 500) recordingUrls.delete(recordingUrls.keys().next().value!);
    recordingUrls.set(providerCallId, { url, expiresAt: now + (url ? 4 : 5) * 60_000 });
    return url;
  }
  /**
   * Whether the owner app can play this call's recording. Telnyx is asked (cached, see recordingDownloadUrl), never the
   * link saved with the call: a link saved for a call with no audio (a shop that records transcript only) showed the
   * owner an error (walk 12). A caller who said no never gets a player, even if deleting the audio failed.
   */
  async function callRecordingState(call: CallRecord, config: BusinessConfig): Promise<ApiRecordingState> {
    if (call.consentState === "declined") return "declined";
    // Recordings off: say so (an older recording from before still plays while it's kept).
    const none: ApiRecordingState = callRecordingOn(config) ? "none" : "transcript_only";
    if (call.outcome === "in_progress") return "none";
    if (!recordingClient) return call.recordingUrl?.startsWith("https://") ? "unavailable" : none;
    const found = await recordingDownloadUrl(call.providerCallId).then((url) => Boolean(url), () => null);
    if (found === null) return "unavailable";
    return found ? "available" : none;
  }
  async function streamRecording(request: IncomingMessage, response: ServerResponse, providerCallId: string, downloadUrl: string): Promise<void> {
    const range = typeof request.headers.range === "string" && /^bytes=\d*-\d*$/.test(request.headers.range) ? request.headers.range : null;
    // Abort the download if Telnyx's storage is slow or the listener leaves.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    request.once("close", () => controller.abort());
    const upstream = await (dependencies.fetcher ?? fetch)(downloadUrl, { signal: controller.signal, ...(range ? { headers: { range } } : {}) })
      .catch(() => null)
      .finally(() => clearTimeout(timer));
    const contentType = upstream?.headers.get("content-type") ?? "";
    const audioLike = contentType.startsWith("audio/") || contentType.startsWith("application/octet-stream") || contentType === "";
    if (upstream?.status === 416) {
      await upstream.body?.cancel().catch(() => undefined);
      response.writeHead(416, { "content-range": upstream.headers.get("content-range") ?? "bytes */*", "cache-control": "no-store" });
      response.end();
      return;
    }
    if (!upstream || (upstream.status !== 200 && upstream.status !== 206) || !upstream.body || (upstream.url !== "" && !upstream.url.startsWith("https://")) || !audioLike) {
      await upstream?.body?.cancel().catch(() => undefined);
      // An expired or revoked link is looked up again next time.
      if (!upstream || [401, 403, 404].includes(upstream.status)) recordingUrls.delete(providerCallId);
      throw new HttpError(502, "The recording could not be loaded. Please try again.");
    }
    const headers: Record<string, string> = {
      "content-type": contentType.startsWith("audio/") ? contentType : "audio/mpeg",
      "accept-ranges": "bytes",
      // Signed-in audio: never kept in any cache, not even this browser's.
      "cache-control": "private, no-store",
    };
    for (const name of ["content-length", "content-range"]) {
      const value = upstream.headers.get(name);
      if (value) headers[name] = value;
    }
    response.writeHead(upstream.status, headers);
    await pipeline(Readable.fromWeb(upstream.body as never), response).catch(() => controller.abort());
  }

  // ---- Owner JSON API ------------------------------------------------------------
  /**
   * Everything a billing session ever gets about the shop (Codex round 1 on #194): whose billing it is, the plan, its
   * prices, the month's call count, the lead guarantee's state and the billing status. Picked field by field from the
   * dashboard model, so nothing new added there can reach a billing page by accident: no calls, transcripts, callers,
   * tasks, greeting, hours, forwarding or setup links.
   */
  async function billingSheetModel(account: OwnerAccount, billing: BillingSession, csrf: string) {
    const full = await ownerDashboardModel(account, csrf);
    return {
      csrf,
      sheet: { page: billing.page, state: billing.state, via: billing.via, email: account.email },
      viewer: { role: "owner" as const, status: full.viewer.status },
      shop: { businessName: full.shop.businessName, timezone: full.shop.timezone },
      paid: full.paid,
      checkoutConfigured: full.checkoutConfigured,
      billing: full.billing,
      guarantee: full.guarantee,
      usage: full.usage,
    };
  }
  /** Settings › Plan and billing's plan block (the settings answer and the billing page's own). */
  function settingsPlan(config: BusinessConfig, subscription: SubscriptionRecord | null) {
    const current = currentPlan(known, config.planId);
    // Already on Unlimited at a legacy price (Team at $179.99): its total is what Stripe charges, not today's.
    const offer = config.unlimitedCalls === true ? billedPlan(known, config, { live: liveSubscription(subscription) }) : current;
    return {
      id: current.id, label: current.label, flatMonthlyPriceCents: config.flatMonthlyPriceCents, includedCalls: config.includedCalls, overageCentsPerCall: config.overageCentsPerCall,
      paid: hasPlanAccess(subscription?.status), plans: apiPlans(config.timezone, config.unlimitedCalls === true),
      // Legacy Pro keeps working but is no longer sold: the owner sees it as current and can move to Solo, Team or Fleet.
      sold: current.sold,
      unlimited: config.unlimitedCalls === true,
      unlimitedOffer: config.unlimitedCalls === true && offer.unlimited ? { addOnCents: offer.unlimited.addOnCents, priceCents: offer.unlimited.priceCents, fairUseCalls: offer.unlimited.fairUseCalls } : null,
    };
  }
  async function authenticateOwner(request: IncomingMessage): Promise<{ session: OwnerSession; account: OwnerAccount } | null> {
    const session = verifyOwnerSession(readCookie(request, "afo_owner"), dependencies.env.SESSION_SIGNING_KEY!, dependencies.clock.now().getTime());
    if (!session) return null;
    const account = await dependencies.store.getOwnerAccountById(session.accountId);
    if (!account || account.tenantId !== session.tenantId || account.status === "suspended" || !sessionMatchesAccount(session, account)) return null;
    return { session, account };
  }
  /**
   * The iPhone app's billing-only session (owner-auth.ts BillingSession): a good signature, still on record (Done
   * deletes it), an owner account that still matches it. Its `session` is the plain fields the routes use (csrf).
   */
  async function billingAuth(request: IncomingMessage): Promise<{ session: OwnerSession; account: OwnerAccount; billing: BillingSession } | null> {
    const billing = verifyBillingSession(readCookie(request, BILLING_SESSION_COOKIE), dependencies.env.SESSION_SIGNING_KEY!, dependencies.clock.now().getTime());
    if (!billing) return null;
    const record = await dependencies.store.getIntegrationSecret(PLATFORM_TENANT_ID, "app-billing-session", billingSessionKey(billing.sid));
    if (!record) return null;
    const account = await dependencies.store.getOwnerAccountById(billing.accountId);
    if (!account || account.tenantId !== billing.tenantId || account.status === "suspended" || account.role === "member" || (account.sessionVersion ?? 0) !== billing.sv) return null;
    return { session: { accountId: billing.accountId, tenantId: billing.tenantId, csrf: billing.csrf, expiresAt: billing.expiresAt, sv: billing.sv }, account, billing };
  }
  /**
   * Which sign-in a request is under. The sheet page and the calls it makes (the X-CallOtto-Billing header, or ?as=billing
   * on its forms) use only the billing session. Anywhere else a normal callotto.co sign-in wins; a browser with only a
   * billing session (Stripe coming back to a plan page) is under it, and held to its page.
   */
  async function ownerAuth(request: IncomingMessage, url: URL): Promise<{ session: OwnerSession; account: OwnerAccount; billing: BillingSession | null } | null> {
    const asked = request.headers["x-callotto-billing"] === "1" || url.searchParams.get("as") === "billing";
    if (asked) return billingAuth(request);
    if (sheetPageOf(url.pathname)) {
      const billing = await billingAuth(request);
      if (billing) return billing;
    }
    const normal = await authenticateOwner(request);
    if (normal) return { ...normal, billing: null };
    return billingAuth(request);
  }
  /**
   * What a billing session may call (phase 3): its page's own data (/api/app/sheet), everything Plan and billing does
   * (quote, change, card, bills, cancel), and on an add-on's page that add-on alone. Never the dashboard or anything
   * about calls, settings, the team, exports or the account (Codex round 1 on #194: the dashboard carried them).
   */
  function billingAllowsApi(billing: BillingSession, method: string, pathname: string): boolean {
    if (method === "GET" && pathname === "/api/app/sheet") return true;
    if (billing.page === "chase") return pathname === "/api/app/chase";
    if (billing.page === "recordings") return pathname === "/api/app/recordings";
    if (method === "GET") return pathname === "/api/app/billing/summary" || pathname === "/api/app/billing/details";
    return method === "POST" && /^\/api\/app\/billing\/(?:preview|card|card\/complete|card\/sync|cancel|keep|change|plan|unlimited)$/.test(pathname);
  }
  async function readApiJson(request: IncomingMessage, session: OwnerSession, limit: number): Promise<unknown> {
    // JSON plus a header token: a cross-site form can send neither.
    if (!String(request.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "Send JSON");
    const token = request.headers["x-csrf-token"];
    if (!verifyOwnerCsrf(session, typeof token === "string" ? token : null)) throw new HttpError(403, "Invalid CSRF token");
    const raw = await readBody(request, limit);
    return raw.trim() ? parseJson<unknown>(raw) : {};
  }
  async function ownerDashboardModel(account: OwnerAccount, csrf: string) {
    const subscription = await dependencies.store.getSubscription(account.tenantId);
    const [config, calls, tasks, usage, googleConnected, lineNumber, ownerMobile, hoursSetAt, completedAt, smsConsent, helpTeamAt, helpAskedAt] = await Promise.all([
      dependencies.store.getConfig(account.tenantId),
      dependencies.store.listCalls(account.tenantId, 50),
      dependencies.store.listCallbackTasks(account.tenantId, 100),
      dependencies.store.getUsageSummary(account.tenantId, ...currentBillingPeriod(dependencies.clock.now(), subscription?.currentPeriodEnd)),
      isGoogleConnected(dependencies.env, dependencies.store, account.tenantId),
      dependencies.store.getIntegrationSecret(account.tenantId, "telnyx", "inbound_number"),
      dependencies.store.getIntegrationSecret(account.tenantId, "notifications", "owner-primary"),
      dependencies.store.getIntegrationSecret(account.tenantId, "onboarding", "hours_set_at"),
      dependencies.store.getIntegrationSecret(account.tenantId, "onboarding", "completed_at"),
      dependencies.store.getIntegrationSecret(account.tenantId, "notifications", "owner_sms_consent"),
      dependencies.store.getIntegrationSecret(account.tenantId, "forwarding", "help_team_at"),
      dependencies.store.getIntegrationSecret(account.tenantId, "forwarding", "help_requested_at"),
    ]);
    // Every caller still waiting on the owner (Needs reply or Waiting) has their call in the list, however many newer
    // calls came in, so Calls, the menu's count and Jobs count the same jobs (walk 12). Older ones go at the end.
    const listed = new Set(calls.map((call) => call.id));
    const waitingOn = tasks.filter((task) => (task.status === "open" || task.status === "snoozed") && !listed.has(task.callId)).slice(0, 50);
    const older = (await Promise.all(waitingOn.map((task) => dependencies.store.getCall(task.callId))))
      .filter((call): call is CallRecord => call !== null && call.tenantId === account.tenantId)
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
    const model = apiDashboard({
      account, config, calls: [...calls, ...older], tasks, usage, googleConnected, subscription, csrf, lineNumber, ownerMobile,
      smsConsent: Boolean(smsConsent), textsLive: dependencies.env.TELNYX_MESSAGING_APPROVED, helpTeam: Boolean(helpTeamAt && helpAskedAt && helpTeamAt >= helpAskedAt),
      // "Didn't ring? Book a time": the same signed booking page our team's email links to. Only while booking is
      // open (a team calendar is connected); otherwise the app offers our team's email instead (walk 12: the link
      // opened "Online booking isn't open yet" and asked for a reply to an email the owner never got).
      helpBookUrl: dependencies.env.SESSION_SIGNING_KEY && await founderCalendars.connected().catch(() => false) ? `/book-setup?t=${encodeURIComponent(founderBookingToken(dependencies.env.SESSION_SIGNING_KEY, account.tenantId, dependencies.clock.now()))}` : null,
      googleAvailable: anyGoogleClient(dependencies.env),
      chargeNote: stripeClient ? planCharge(currentPlan(known, config.planId), config.timezone, config.unlimitedCalls === true) : null,
      plans: apiPlans(config.timezone, config.unlimitedCalls === true),
      guarantee: await guarantee.status(account.tenantId),
      onboarding: { hoursSet: Boolean(hoursSetAt), completed: Boolean(completedAt) },
      forwarding: await readForwarding(account.tenantId),
      checkCallerId: dependencies.env.TELNYX_CHECK_CONNECTION_ID && !dependencies.env.PROVIDER_TEST_MODE ? dependencies.env.TELNYX_FROM_NUMBER ?? null : null,
      checkoutConfigured: Boolean(stripeClient || dependencies.env.FOUNDING_CHECKOUT_URL),
      now: dependencies.clock.now().toISOString(),
      preview: false,
    });
    // Opaque ids only, so the browser can identify the owner and group by shop without email or phone.
    // The app's own alerts (native) only when this server can send them; the shape is unchanged otherwise.
    const push = nativePush.ios || nativePush.android
      ? { publicKey: vapid?.publicKey ?? null, devices: await pushDeviceCount(dependencies.store, account.tenantId, pushReach, dependencies.clock.now()), native: nativePush }
      : { publicKey: vapid?.publicKey ?? null, devices: vapid ? (await listPushSubscriptions(dependencies.store, account.tenantId)).length : 0 };
    // Backup for emergencies: the listed calls' follow-ups (their timelines), plus any still open on an older call.
    const followups = new Map((await dependencies.store.listEmergencyFollowupsForCalls(account.tenantId, model.calls.map((call) => call.id))).map((item) => [item.callId, item]));
    for (const open of await dependencies.store.listOpenEmergencyFollowups(account.tenantId, 20)) followups.set(open.callId, open);
    const emergencies = [...followups.values()].map(apiFollowup);
    return telemetry.enabled ? { ...model, push, emergencies, analytics: { distinctId: account.id, tenantId: account.tenantId } } : { ...model, push, emergencies };
  }
  /**
   * Settings > Names and words, "Say it" (walk 11-26, SET-05). POST saves the owner's clip of one word and turns it
   * into that word's "sounds like" text; GET plays it back (this shop's owner only); DELETE removes the clip.
   */
  async function wordClipApi(request: IncomingMessage, response: ServerResponse, url: URL, account: OwnerAccount, session: OwnerSession): Promise<void> {
    const method = request.method ?? "GET";
    const tenantId = account.tenantId;
    if (method === "GET") {
      const clip = await dependencies.store.getWordClip(tenantId, url.searchParams.get("term") ?? "");
      // Another shop's word is simply not found.
      if (!clip) throw new HttpError(404, "Not found");
      return sendClip(request, response, clip.audio, clip.mimeType);
    }
    if (method === "DELETE") {
      const body = await readApiJson(request, session, 2_000) as { term?: unknown };
      if (typeof body.term !== "string" || !body.term.trim()) throw new HttpError(400, "Which word?");
      await dependencies.store.deleteWordClip(tenantId, body.term);
      return sendJson(response, 200, { removed: true });
    }
    if (method !== "POST") throw new HttpError(405, "Method not allowed");
    if (!limiter.allow(`word-clip:${tenantId}`, 30, 60 * 60_000)) throw new HttpError(429, "Too many recordings. Try again in a bit.");
    // base64 grows the clip by a third.
    const upload = parseClipUpload(await readApiJson(request, session, Math.ceil(WORD_CLIP_MAX_BYTES * 4 / 3) + 2_000));
    if ("error" in upload) throw new HttpError(upload.status, upload.error);
    // Recorded before the word was typed (walk 11-30): only speech-to-text can say which word it is.
    if (!upload.term && !transcriber) throw new HttpError(400, "Type the word first, then record it.");
    let heard: string | null = null;
    if (transcriber) {
      try {
        heard = cleanHeard(await transcriber.transcribe(upload.audio, upload.mimeType));
      } catch (error) {
        // The clip and its check stay; the typed "sounds like" is left alone.
        log({ level: "warn", event: "word_clip_transcribe_failed", tenantId, error: safeError(error) });
      }
    }
    const term = upload.term || wordFromHeard(heard);
    if (!term) throw new HttpError(400, "We didn’t catch the word. Type it, then record again.");
    // What Otto reads is what was heard, as before. The syllable respelling ("my-AK-ka") is only a suggestion
    // the owner can take and edit: the rule gets ordinary words wrong (Lakewood, Venice), so it is never written
    // to the live line here. It goes live only when the owner saves it.
    const soundsLike = heard;
    const respelled = respell(heard);
    const suggestion = respelled && respelled !== heard ? respelled : null;
    const now = dependencies.clock.now().toISOString();
    const saved = await dependencies.store.withLock(`config:${tenantId}`, async () => {
      await dependencies.store.saveWordClip({ tenantId, term, mimeType: upload.mimeType, audio: upload.audio, heard, createdAt: now });
      if (!soundsLike) return null;
      const config = await dependencies.store.getConfig(tenantId);
      const updated = { ...config, pronunciations: withPronunciation(config.pronunciations, term, soundsLike) };
      // Same path as Save: the live assistant gets the new "sounds like" before it shows as saved.
      try {
        await saveAssistantConfig(dependencies.store, dependencies.env, updated, dependencies.fetcher, log);
        return updated;
      } catch (error) {
        // The clip stays; the app puts what was heard in the field as an unsaved edit, and Save retries.
        log({ level: "warn", event: "word_clip_assistant_sync_failed", tenantId, error: safeError(error) });
        return null;
      }
    });
    log({ level: "info", event: "word_clip_saved", tenantId, heard: Boolean(heard) });
    return sendJson(response, 200, {
      term, heard, suggestion, savedAt: now,
      // The saved "Word: sounds like" lines, so the page shows the new text as saved.
      pronunciations: saved ? apiSettings(saved, dependencies.clock.now()).pronunciations : null,
    });
  }

  /** One clip, with byte ranges: iPhone Safari won't play audio from a server that ignores Range. */
  function sendClip(request: IncomingMessage, response: ServerResponse, audio: Buffer, mimeType: string): void {
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.range ?? ""));
    const headers = { "content-type": mimeType, "accept-ranges": "bytes", "cache-control": "private, no-store" };
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, audio.length - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), audio.length - 1) : audio.length - 1;
      if (start >= audio.length || start > end) {
        response.writeHead(416, { ...headers, "content-range": `bytes */${audio.length}` });
        response.end();
        return;
      }
      response.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${audio.length}`, "content-length": end - start + 1 });
      response.end(audio.subarray(start, end + 1));
      return;
    }
    response.writeHead(200, { ...headers, "content-length": audio.length });
    response.end(audio);
  }

  async function handleOwnerApi(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const auth = await ownerAuth(request, url);
    if (!auth) return sendJson(response, 401, { error: "Sign in again", login: "/login" });
    const { session, account, billing } = auth;
    const method = request.method ?? "GET";
    const owner = account.role !== "member";
    // A billing session reaches its page's routes and nothing else (billingAllowsApi).
    if (billing && !billingAllowsApi(billing, method, url.pathname)) throw new HttpError(403, "This page can only change billing.");
    if (method === "GET" && url.pathname === "/api/app/line/call-otto.vcf") {
      // "Save Call Otto as a contact": the number our test call comes from, as a contact card, so an iPhone that
      // screens unknown callers lets the test ring (saved contacts always ring). Only that one number of ours.
      const from = dependencies.env.TELNYX_FROM_NUMBER;
      if (!from || !/^\+1[2-9]\d{9}$/.test(from)) throw new HttpError(404, "No test call number yet");
      response.writeHead(200, { "content-type": "text/vcard; charset=utf-8", "content-disposition": 'attachment; filename="Call Otto.vcf"', "cache-control": "no-store" });
      response.end(["BEGIN:VCARD", "VERSION:3.0", "N:;Call Otto;;;", "FN:Call Otto", "ORG:Call Otto", `TEL;TYPE=WORK,VOICE:${from}`, "NOTE:Call Otto test calls and help calls come from this number.", "END:VCARD", ""].join("\r\n"));
      return;
    }
    if (method === "GET" && url.pathname === "/api/app/dashboard") {
      // The phone app keeps the owner signed in while they use it (see renewedAppSession); the web is unchanged.
      const renewed = isOwnerAppRequest(request.headers["user-agent"]) ? renewedAppSession(session, account, dependencies.env.SESSION_SIGNING_KEY!, dependencies.clock.now().getTime()) : null;
      if (renewed) response.setHeader("set-cookie", ownerSessionCookie(renewed, dependencies.env.NODE_ENV === "production", OWNER_APP_SESSION_TTL_SECONDS));
      // A billing session never gets here (billingAllowsApi): its page reads /api/app/sheet.
      return sendJson(response, 200, { ...await ownerDashboardModel(account, session.csrf), sheet: null });
    }
    // The billing page's own data: the plan and the add-ons, never the shop's settings (a billing session can't read
    // /api/app/settings).
    if (method === "GET" && url.pathname === "/api/app/sheet") {
      if (!billing) throw new HttpError(403, "This is the billing page’s own data.");
      await settleRecordings(account.tenantId, { throttle: true }).catch((error: unknown) => log({ level: "error", event: "recordings_settle_failed", tenantId: account.tenantId, error: safeError(error) }));
      const [config, subscription] = await Promise.all([dependencies.store.getConfig(account.tenantId), dependencies.store.getSubscription(account.tenantId)]);
      return sendJson(response, 200, {
        csrf: session.csrf, version: "sheet", values: {}, businessName: config.businessName, shopId: account.tenantId,
        plan: settingsPlan(config, subscription),
        recordings: await recordingsState(account.tenantId),
        ...(chaseContext ? { chase: await chaseCard(chaseContext, account.tenantId) } : {}),
        dashboard: await billingSheetModel(account, billing, session.csrf),
      });
    }
    // Review 11-30: anything here that emails someone, places a call or spends our money (invitations, the
    // confirm-email link, emailed setup steps, a carrier lookup, a test call, the setup-help call, speech-to-text)
    // needs a shop on a plan. A signup that has not paid, or a lapsed shop, gets one plain line instead.
    if (method === "POST" && stripeClient && SENDS_OR_SPENDS_PATH.test(url.pathname)
      && !maySendAsShop(account.status, (await dependencies.store.getSubscription(account.tenantId))?.status)) {
      throw new HttpError(402, PLAN_NEEDED);
    }
    if (await backupApi(request, response, url, account, (limit) => readApiJson(request, session, limit), {
      store: dependencies.store, clock: dependencies.clock, publicBaseUrl: dependencies.env.PUBLIC_BASE_URL,
      callsAvailable: urgentOwnerCallsConfigured(dependencies.env), normalizePhone: normalizeDialablePhone, planNeeded: PLAN_NEEDED,
      maySend: async () => !stripeClient || maySendAsShop(account.status, (await dependencies.store.getSubscription(account.tenantId))?.status),
      log: (entry) => log(entry),
    })) return;
    if (chaseContext && await chaseApi(request, response, url, account, (limit) => readApiJson(request, session, limit), chaseContext)) return;
    if (url.pathname === "/api/app/team" || url.pathname.startsWith("/api/app/team/")) {
      if (method === "POST" && url.pathname === "/api/app/team/invite" && !limiter.allow(`invite:${account.id}`, 10, 60 * 60_000)) throw new HttpError(429, "Too many invitations. Please try again later.");
      if (method === "POST" && url.pathname === "/api/app/team/confirm-email" && !limiter.allow(`email-confirm:${account.id}`, 3, 60 * 60_000)) throw new HttpError(429, "We just sent one. Check your email, or try again in an hour.");
      return teamApi(request, response, url, dependencies, account, session, (limit) => readApiJson(request, session, limit));
    }
    // The review account has no line: no number, carrier lookup, test call or setup-helper call, ever.
    if (method === "POST" && /^\/api\/app\/line\/(?:business-number|check|help|go-live)$/.test(url.pathname) && isCompStatus((await dependencies.store.getSubscription(account.tenantId))?.status)) {
      throw new HttpError(409, REVIEW_NO_LINE);
    }
    if (method === "POST" && url.pathname === "/api/app/website-suggestions") {
      // "Fill from your website" (Settings › Your offerings and prices): suggestions only. Nothing saves until the
      // owner adds each one through the usual settings save.
      if (!owner) throw new HttpError(403, "Only the owner can change shop settings");
      const body = await readApiJson(request, session, 2_000) as { url?: unknown };
      let start: URL;
      try { start = websiteUrl(typeof body.url === "string" ? body.url : ""); } catch (error) {
        if (error instanceof WebsiteError) throw new HttpError(error.status, error.message);
        throw error;
      }
      if (!websiteModel) return sendJson(response, 200, { available: false, message: WEBSITE_NOT_AVAILABLE });
      if (!limiter.allow(`website-suggestions:${account.tenantId}`, WEBSITE_SUGGESTIONS_PER_HOUR, 60 * 60_000)) throw new HttpError(429, "You’ve read your website a few times this hour. Try again later.");
      try {
        const result = await websiteSuggestions(start, {
          tenantId: account.tenantId, model: websiteModel,
          resolve: dependencies.websiteReader?.resolve ?? systemResolver, fetchPage: dependencies.websiteReader?.fetchPage ?? nodePageFetcher,
        });
        if (!result) return sendJson(response, 200, { available: false, message: WEBSITE_NOT_AVAILABLE });
        log({ level: "info", event: "website_suggestions", tenantId: account.tenantId, pages: result.pages, offerings: result.offerings.length, answers: result.answers.length });
        return sendJson(response, 200, { available: true, ...result });
      } catch (error) {
        if (error instanceof WebsiteError) throw new HttpError(error.status, error.message);
        log({ level: "warn", event: "website_suggestions_failed", tenantId: account.tenantId, error: error instanceof Error ? error.message.slice(0, 200) : "unknown" });
        throw new HttpError(502, "We couldn’t read suggestions from that website. Try again, or add them below.");
      }
    }
    if (method === "POST" && url.pathname === "/api/app/push/subscribe") {
      if (!vapid) throw new HttpError(404, "Call alerts on this phone aren’t available yet.");
      const subscription = parsePushSubscription(await readApiJson(request, session, 4_000));
      if (!subscription) throw new HttpError(400, "This browser can’t get call alerts. Try Safari on iPhone (added to your Home Screen) or Chrome on Android.");
      if (!limiter.allow(`push-subscribe:${account.tenantId}`, 20, 60 * 60_000)) throw new HttpError(429, "Too many tries. Please try again in a bit.");
      const now = dependencies.clock.now().toISOString();
      await savePushSubscription(dependencies.store, account.tenantId, { ...subscription, accountId: account.id }, now);
      const device = deviceId(subscription.endpoint);
      // A first alert right away, to this phone only, so the owner sees it work.
      await dependencies.store.enqueueNotification(ownerPushNotification({
        tenantId: account.tenantId, callId: null, destinationRef: `device:${device}`, now,
        keyBase: `push-welcome:${account.tenantId}:${device}:${now}`,
        message: { title: "Call alerts are on", body: "You’ll get an alert like this for every new call.", url: "/app", tag: "push-welcome" },
      }));
      log({ level: "info", event: "push_subscribed", tenantId: account.tenantId, device });
      telemetry.capture("push_alerts_on", account.id, account.tenantId);
      return sendJson(response, 200, { on: true, devices: (await listPushSubscriptions(dependencies.store, account.tenantId)).length });
    }
    if (method === "POST" && url.pathname === "/api/app/integrations/google/disconnect") {
      if (!owner) throw new HttpError(403, "Only the owner can disconnect the shop calendar");
      await readApiJson(request, session, 1_000);
      // Forget the grant here; never revoke it at Google. Google revokes per Google account and app, not per
      // token: revoking this shop's token would also end every other shop's (and teammate's) connection made with
      // the same Google account. Without the token Otto can no longer read or write this calendar. The owner can
      // remove Call Otto from their Google account themselves (the app and the privacy page say where). Booked
      // jobs already on the calendar stay there.
      for (const key of ["refresh_token", GOOGLE_ACCOUNT_KEY, GOOGLE_REVOKED_KEY]) await dependencies.store.deleteIntegrationSecret(account.tenantId, "google", key);
      // The operator's own shop can run on a calendar set on the server (GOOGLE_REFRESH_TOKEN): never claim it's off.
      if (await isGoogleConnected(dependencies.env, dependencies.store, account.tenantId)) throw new HttpError(409, "This calendar is set up on our side. Email us to disconnect it.");
      log({ level: "info", event: "owner_google_disconnected", tenantId: account.tenantId });
      return sendJson(response, 200, { googleConnected: false });
    }
    // The bell: the alerts we sent about recent calls (texts, pushes, emails, urgent calls), from the same outbox
    // the call page lists. Read when the bell needs it, never with the dashboard.
    if (method === "GET" && url.pathname === "/api/app/alerts") {
      const calls = (await dependencies.store.listCalls(account.tenantId, 40)).filter((call) => call.tenantId === account.tenantId && call.billingDisposition !== "spam_excluded");
      const notifications = (await Promise.all(calls.map((call) => dependencies.store.listNotifications(call.id)))).flat();
      return sendJson(response, 200, { alerts: sentAlerts(calls, notifications) });
    }
    if (method === "POST" && url.pathname === "/api/app/alerts/urgent-calls") {
      if (!owner) throw new HttpError(403, "Only the owner can change emergency calls");
      const body = await readApiJson(request, session, 1_000) as { on?: unknown };
      if (typeof body.on !== "boolean") throw new HttpError(400, "Say on or off");
      const now = dependencies.clock.now().toISOString();
      if (body.on) {
        const mobile = await dependencies.store.getIntegrationSecret(account.tenantId, "notifications", "owner-primary");
        if (!mobile) throw new HttpError(400, "Add your mobile number first.");
        await grantOwnerCallConsent(dependencies.store, account.tenantId, { at: now, source: "settings", ip: requestIp(request), phone: mobile, wording: OWNER_CALL_CONSENT_SETTINGS_VERSION });
      } else {
        await revokeOwnerCallConsent(dependencies.store, account.tenantId, { at: now, source: "settings" });
      }
      log({ level: "info", event: body.on ? "owner_calls_opted_in" : "owner_calls_opted_out", tenantId: account.tenantId, source: "settings" });
      return sendJson(response, 200, { urgentCalls: await urgentCallsState(account.tenantId) });
    }
    if (method === "POST" && url.pathname === "/api/app/recordings") {
      // Settings › Call recordings: a $20 a month add-on. On: added to the Stripe subscription first, then recording
      // starts. Off: recording stops first, then the add-on comes off the subscription.
      if (!owner) throw new HttpError(403, "Only the owner can change call recordings");
      const body = await readApiJson(request, session, 1_000) as { on?: unknown };
      if (typeof body.on !== "boolean") throw new HttpError(400, "Say on or off");
      const on = body.on;
      // Free creator access has no Stripe subscription to add it to: it isn't included (nothing written, no Stripe call).
      if (on && isCreatorStatus((await dependencies.store.getSubscription(account.tenantId))?.status)) throw new HttpError(409, CREATOR_ADDON_NOTE);
      const tier = await shopTier(account.tenantId);
      // Only On needs a price for the shop's tier; Off always works (it removes any recordings item Stripe has).
      if (on && !stripeClient?.recordingsPriceFor(tier)) throw new HttpError(409, "Call recordings aren’t available yet.");
      // From now on the add-on is kept in step with the switch (settings loads and saves, Stripe's webhook).
      await dependencies.store.saveIntegrationSecret(account.tenantId, RECORDINGS_TOUCHED.provider, RECORDINGS_TOUCHED.key, dependencies.clock.now().toISOString());
      // A fresh, persisted operation for this one owner action (its Stripe idempotency keys come from it).
      const opSubscription = (await dependencies.store.getSubscription(account.tenantId))?.providerSubscriptionId ?? null;
      const op = stripeClient && opSubscription ? await recordingsOp(account.tenantId, on ? "on" : "off", true, { subscriptionId: opSubscription, price: on ? stripeClient.recordingsPriceFor(tier) ?? null : null }) : null;
      let syncError: unknown = null;
      await dependencies.store.withLock(`billing:${account.tenantId}`, async () => {
        const subscription = await dependencies.store.getSubscription(account.tenantId);
        const subscriptionId = subscription?.providerSubscriptionId ?? null;
        if (on) {
          if (!subscriptionId || !hasPlanAccess(subscription?.status)) throw new HttpError(402, "Add your card in Plan and billing first, then turn this on.");
          await stripeClient!.setRecordingsAddOn(subscriptionId, true, op!.key, tier).catch((error: unknown) => {
            log({ level: "error", event: "recordings_addon_failed", tenantId: account.tenantId, error: safeError(error) });
            throw new HttpError(502, "That didn’t go through. Nothing was added. Try again.");
          });
          await op!.done();
          await setCallRecordings(account.tenantId, true).catch((error: unknown) => { syncError = error; });
        } else {
          // Off first (the greeting keeps saying it until the assistant confirms), then off the bill.
          await setCallRecordings(account.tenantId, false).catch((error: unknown) => { syncError = error; });
          if (subscriptionId && stripeClient && op) {
            await stripeClient.setRecordingsAddOn(subscriptionId, false, op.key, tier).catch((error: unknown) => {
              log({ level: "error", event: "recordings_addon_removal_failed", tenantId: account.tenantId, error: safeError(error) });
              throw new HttpError(502, "Recording is off. Taking it off your bill didn’t go through. Try again.");
            });
            await op.done();
          }
        }
      });
      if (syncError) throw new HttpError(502, on ? "Saved, but your phone line didn’t update yet. Try again in a minute." : "Saved, but your phone line didn’t update yet. Until it does, callers still hear that calls are recorded. Try again in a minute.");
      log({ level: "info", event: on ? "recordings_on" : "recordings_off", tenantId: account.tenantId });
      return sendJson(response, 200, { recordings: await recordingsState(account.tenantId) });
    }
    if (method === "POST" && url.pathname === "/api/app/alerts/texts") {
      // The text-alert consent box in Settings › Alerts. Records consent exactly as the old setup page did: the
      // number, owner_sms_consent evidence (time, wording version, IP) and one confirmation text for a new opt-in.
      // Nothing else about the shop changes.
      if (!owner) throw new HttpError(403, "Only the owner can change text alerts");
      const body = await readApiJson(request, session, 1_000) as { on?: unknown; phone?: unknown };
      if (typeof body.on !== "boolean") throw new HttpError(400, "Say on or off");
      const phoneInput = typeof body.phone === "string" ? body.phone.trim() : "";
      const phone = phoneInput ? normalizeDialablePhone(phoneInput) : null;
      if (phoneInput && !phone) throw new HttpError(400, "Enter a valid US mobile number, like (941) 555-0123");
      let optedInPhone: string | null = null;
      await dependencies.store.withLock(`config:${account.tenantId}`, async () => {
        const current = await dependencies.store.getConfig(account.tenantId);
        const previousPhone = await dependencies.store.getIntegrationSecret(account.tenantId, "notifications", "owner-primary");
        if (body.on && !phone && !previousPhone) throw new HttpError(400, "Add your mobile number for text alerts");
        // A new opt-in (texts were off, or a different number): confirm it by text once.
        if (body.on && (current.ownerNotificationRefs.length === 0 || (phone && phone !== previousPhone))) optedInPhone = phone ?? previousPhone;
        // Each new opt-in texts that number once. Capped per shop per day in the database, before anything is saved,
        // so Settings can't be used to text a list of numbers (review 11-30).
        // A new opt-in sends a text to a number the owner typed, so it needs a shop on a plan, like everything else
        // that reaches someone (review 11-30). Turning texts off never does: opting out always works.
        if (optedInPhone && stripeClient && !maySendAsShop(account.status, (await dependencies.store.getSubscription(account.tenantId))?.status)) throw new HttpError(402, PLAN_NEEDED);
        if (optedInPhone && dependencies.env.TELNYX_MESSAGING_APPROVED && !await claimDailyAllowance(dependencies.store, dependencies.clock, account.tenantId, "optin-text", OPT_IN_TEXTS_PER_DAY)) {
          throw new HttpError(429, "You’ve changed this a few times today. Try again tomorrow.");
        }
        if (phone) await dependencies.store.saveIntegrationSecret(account.tenantId, "notifications", "owner-primary", phone);
        await dependencies.store.saveConfig({ ...current, ownerNotificationRefs: body.on ? ["owner-primary"] : [], ownerTransferNumberRef: "owner-primary" });
      });
      if (body.on) {
        await dependencies.store.saveIntegrationSecret(account.tenantId, "notifications", "owner_sms_consent", JSON.stringify({ at: dependencies.clock.now().toISOString(), source: "settings", wording: SMS_CONSENT_VERSION, ip: requestIp(request) }));
      }
      if (optedInPhone) await queueOwnerOptInConfirmation(account.tenantId, optedInPhone, `owner-optin:${account.tenantId}:${dependencies.clock.now().toISOString()}`);
      log({ level: "info", event: body.on ? "owner_texts_opted_in" : "owner_texts_opted_out", tenantId: account.tenantId, source: "settings" });
      return sendJson(response, 200, { texts: await textsState(account.tenantId, owner) });
    }
    // The iPhone app's checkout and billing sheet: a one-time handoff address for it to open (app-handoff.ts).
    if (method === "POST" && url.pathname === "/api/app/handoff") {
      // Owners only: a teammate can't buy or change the plan (app-handoff.ts).
      if (account.role === "member") throw new HttpError(403, "Only the owner manages the plan.");
      const body = await readApiJson(request, session, 2_000) as { next?: unknown; plan?: unknown; unlimited?: unknown };
      const next = typeof body.next === "string" && HANDOFF_NEXTS.has(body.next as HandoffNext) ? body.next as HandoffNext : null;
      if (!next) throw new HttpError(400, "Unknown page");
      if (!limiter.allow(`handoff:${account.tenantId}`, 20, 15 * 60_000)) throw new HttpError(429, "Too many tries. Please wait a minute.");
      const token = await createHandoff(dependencies.store, {
        accountId: account.id, tenantId: account.tenantId, next, now: dependencies.clock.now(),
        plan: next === "checkout" && typeof body.plan === "string" ? body.plan : null,
        unlimited: next === "checkout" && typeof body.unlimited === "boolean" ? body.unlimited : null,
      });
      return sendJson(response, 200, { url: `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/handoff?token=${token}` });
    }
    // The Call Otto phone app (APNs on iPhone, FCM on Android): the same alerts as web push, to the app.
    if (method === "POST" && url.pathname === "/api/app/push/native/register") {
      const body = await readApiJson(request, session, 4_000) as { environment?: unknown };
      const device = parseNativeDevice(body);
      if (!device) throw new HttpError(400, "This phone couldn’t turn on alerts. Close the app and try again.");
      if (!nativePush[device.platform]) throw new HttpError(404, "Alerts in the app aren’t available yet. Texts and emails still work.");
      if (!limiter.allow(`push-native:${account.tenantId}`, 20, 60 * 60_000)) throw new HttpError(429, "Too many tries. Please try again in a bit.");
      const now = dependencies.clock.now().toISOString();
      // The phone now belongs to this account and shop only: whoever was signed in on it before stops getting pushes.
      // The app reopening re-sends its token and keeps what sending already learned (a development build's sandbox).
      const { known, signedOut } = await registerNativeDevice(dependencies.store, {
        tenantId: account.tenantId, accountId: account.id, sessionVersion: account.sessionVersion ?? 0, now,
        keepEnvironment: body.environment === undefined, device, session,
      });
      // This session signed out while the registration was on its way: the phone stays off.
      if (signedOut) return sendJson(response, 401, { error: "Sign in again", login: "/login" });
      const id = nativeDeviceId(device.token);
      // Signing out on this phone (GET /logout) revokes it in the same request that clears the session.
      response.setHeader("set-cookie", appDeviceCookie(id, dependencies.env.NODE_ENV === "production"));
      // A first alert right away, to this phone only, so the owner sees it work. Not again each time the app opens.
      if (!known) {
        await dependencies.store.enqueueNotification(ownerPushNotification({
          tenantId: account.tenantId, callId: null, destinationRef: `device:${id}`, now,
          keyBase: `push-native-welcome:${account.tenantId}:${account.id}:${id}`,
          message: { title: "Call alerts are on", body: "You’ll get an alert like this for every new call.", url: "/app", tag: "push-welcome" },
        }));
        log({ level: "info", event: "push_native_registered", tenantId: account.tenantId, device: id, platform: device.platform });
        telemetry.capture("push_alerts_on", account.id, account.tenantId);
      }
      return sendJson(response, 200, { on: true, devices: await pushDeviceCount(dependencies.store, account.tenantId, pushReach, dependencies.clock.now()) });
    }
    if (method === "POST" && url.pathname === "/api/app/push/native/unregister") {
      const body = await readApiJson(request, session, 4_000) as { token?: unknown };
      if (typeof body.token === "string") {
        for (const token of new Set([body.token.toLowerCase(), body.token])) {
          // Only this shop's phone: another shop's binding for the same token is left alone.
          const binding = await readNativeBinding(dependencies.store, nativeDeviceId(token));
          if (binding?.tenantId === account.tenantId) await revokeNativeDevice(dependencies.store, nativeDeviceId(token));
        }
        await removeNativeDevices(dependencies.store, account.tenantId, [body.token.toLowerCase(), body.token]);
      }
      response.setHeader("set-cookie", clearAppDeviceCookie(dependencies.env.NODE_ENV === "production"));
      return sendJson(response, 200, { on: false, devices: await pushDeviceCount(dependencies.store, account.tenantId, pushReach, dependencies.clock.now()) });
    }
    if (method === "POST" && url.pathname === "/api/app/push/unsubscribe") {
      const body = await readApiJson(request, session, 4_000) as { endpoint?: unknown };
      if (typeof body.endpoint === "string") await removePushSubscriptions(dependencies.store, account.tenantId, [body.endpoint]);
      return sendJson(response, 200, { on: false, devices: (await listPushSubscriptions(dependencies.store, account.tenantId)).length });
    }
    if (method === "POST" && url.pathname === "/api/app/line/business-number") {
      if (!owner) throw new HttpError(403, "Only the owner can set up call forwarding");
      const body = await readApiJson(request, session, 1_000) as { number?: unknown; family?: unknown; network?: unknown };
      if (!limiter.allow(`business-number:${account.tenantId}`, 30, 60 * 60_000)) throw new HttpError(429, "Too many tries. Please try again in a bit.");
      const typedNumber = typeof body.number === "string" ? normalizeUsPhone(body.number) : null;
      if (typedNumber && !isUsDialable(typedNumber)) throw new HttpError(400, NOT_DIALABLE);
      const number = typedNumber;
      if (!number) throw new HttpError(400, "Enter your business phone number, like (941) 555-0123");
      const lineNumber = await dependencies.store.getIntegrationSecret(account.tenantId, "telnyx", "inbound_number");
      if (lineNumber && number === lineNumber) throw new HttpError(400, "That’s your Call Otto number. Enter the number your customers call today.");
      const chosen = body.family === "verizon" || body.family === "gsm" || body.family === "office" ? body.family as CarrierFamily : null;
      const previous = await readForwarding(account.tenantId);
      let carrier: CarrierInfo;
      if (chosen) {
        // AT&T or T-Mobile picked by hand: kept as the carrier's name, so the plan knows the network (gsmNetwork).
        const picked = chosen === "gsm" && body.network === "att" ? "AT&T" : chosen === "gsm" && body.network === "tmobile" ? "T-Mobile" : chosen === "office" && body.network === "fi" ? "Google Fi" : null;
        carrier = { name: picked ?? (previous.businessNumber === number ? previous.carrier?.name ?? null : null), lineType: previous.businessNumber === number ? previous.carrier?.lineType ?? null : null, family: chosen, chosen: true };
      } else if (previous.businessNumber === number && previous.carrier) {
        carrier = previous.carrier;
      } else {
        if (!limiter.allow(`carrier-lookup:${account.tenantId}`, 10, 60 * 60_000)) throw new HttpError(429, "Too many tries. Please try again in a bit.");
        const found = dependencies.env.TELNYX_API_KEY
          ? await new TelnyxForwardingClient({ apiKey: dependencies.env.TELNYX_API_KEY, ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}) })
            .lookupCarrier(number).catch((error) => { log({ level: "warn", event: "carrier_lookup_failed", tenantId: account.tenantId, error: safeError(error) }); return { name: null, lineType: null }; })
          : { name: null, lineType: null };
        carrier = { ...found, family: carrierFamily(found.name, found.lineType), chosen: false };
      }
      // A different phone: what worked on the old one says nothing about this one, so it gets the setup steps again.
      if (previous.businessNumber && previous.businessNumber !== number) {
        // A test still ringing the old phone could forward and "prove" the new number: end it first.
        await hangUpLiveCheck(account.tenantId);
        for (const key of ["confirmed_at", "check", "previous_check", "tested_for"]) await dependencies.store.deleteIntegrationSecret(account.tenantId, "forwarding", key);
      }
      // Another phone or another carrier: the ring-first codes start over from the first one.
      if (previous.businessNumber !== number || previous.carrier?.family !== carrier.family || previous.carrier?.name !== carrier.name) {
        await dependencies.store.deleteIntegrationSecret(account.tenantId, "forwarding", "ring_first_misses");
      }
      await dependencies.store.saveIntegrationSecret(account.tenantId, "forwarding", "business_number", number);
      await dependencies.store.saveIntegrationSecret(account.tenantId, "forwarding", "carrier", JSON.stringify(carrier));
      return sendJson(response, 200, await ownerDashboardModel(account, session.csrf));
    }
    if (method === "POST" && url.pathname === "/api/app/line/check") {
      if (!owner) throw new HttpError(403, "Only the owner can check call forwarding");
      await readApiJson(request, session, 1_000);
      await startForwardingCheck(account.tenantId);
      return sendJson(response, 200, await ownerDashboardModel(account, session.csrf));
    }
    if (method === "POST" && url.pathname === "/api/app/line/handoff") {
      // The computer's QR: a fresh 15-minute short link (/d/<8 letters>) that shows the code on a phone that isn't
      // signed in. Short, so the QR stays small and sparse enough for a phone camera to read off a laptop screen.
      if (!owner) throw new HttpError(403, "Only the owner can set up call forwarding");
      await readApiJson(request, session, 1_000);
      if (!limiter.allow(`handoff:${account.tenantId}`, 60, 60 * 60_000)) throw new HttpError(429, "Too many tries. Please try again in a bit.");
      return sendJson(response, 200, { url: await newHandoffLink(account.tenantId) });
    }
    if (method === "POST" && url.pathname === "/api/app/line/handoff/email") {
      // "Email me these steps": the same link to the owner's own email, lasting a day. Texting waits for carrier approval.
      if (!owner) throw new HttpError(403, "Only the owner can set up call forwarding");
      await readApiJson(request, session, 1_000);
      if (!limiter.allow(`handoff-email:${account.tenantId}`, 5, 24 * 60 * 60_000)) throw new HttpError(429, "We’ve sent a few already. Check your inbox and spam folder.");
      if (!dependencies.env.RESEND_API_KEY || !dependencies.env.RESEND_FROM_EMAIL) throw new HttpError(503, "Email isn’t switched on yet. Scan the code instead.");
      if (!await emailForwardingSteps(account.tenantId, account.email)) throw new HttpError(502, "That didn’t send. Please try again.");
      log({ level: "info", event: "handoff_emailed", tenantId: account.tenantId });
      return sendJson(response, 200, { sentTo: account.email });
    }
    if (method === "POST" && url.pathname === "/api/app/line/check/cancel") {
      // Cancel on a running test: hang up our call (if it's still ringing) and forget the test. The card goes back to
      // the last finished test (never "Forwarding works" over a later failure), or idle if there was none.
      if (!owner) throw new HttpError(403, "Only the owner can check call forwarding");
      await readApiJson(request, session, 1_000);
      await hangUpLiveCheck(account.tenantId);
      await dependencies.store.withLock(`forwarding-check:${account.tenantId}`, async () => {
        const previous = await dependencies.store.getIntegrationSecret(account.tenantId, "forwarding", "previous_check");
        if (previous) await dependencies.store.saveIntegrationSecret(account.tenantId, "forwarding", "check", previous);
        else await dependencies.store.deleteIntegrationSecret(account.tenantId, "forwarding", "check");
        await dependencies.store.deleteIntegrationSecret(account.tenantId, "forwarding", "previous_check");
      });
      log({ level: "info", event: "forwarding_check_cancelled", tenantId: account.tenantId });
      return sendJson(response, 200, await ownerDashboardModel(account, session.csrf));
    }
    if (method === "POST" && url.pathname === "/api/app/line/mode") {
      // After a test the phone answered itself: "Let Otto answer every call" (forward-all, no phone settings) or
      // "Keep my phone ringing first" (back to missed calls only). Shows the matching code to dial.
      if (!owner) throw new HttpError(403, "Only the owner can change call forwarding");
      const body = await readApiJson(request, session, 1_000) as { mode?: unknown; dialed?: unknown };
      if (body.mode !== "always" && body.mode !== "overflow") throw new HttpError(400, "Pick every call or missed calls only");
      const mode = body.mode;
      // The app saw the every-call code dialed on this visit (copied, then back from the Phone app). Only dialing or a
      // test counts as evidence of forward-all; a tap on the choice never does (walk 12).
      const dialedEveryCall = body.dialed === "every-call";
      if (!limiter.allow(`forwarding-mode:${account.tenantId}`, 20, 60 * 60_000)) throw new HttpError(429, "Too many tries. Please try again in a bit.");
      const changed = await dependencies.store.withLock(`config:${account.tenantId}`, async () => {
        const current = await dependencies.store.getConfig(account.tenantId);
        // "Ring me first" is any mode but every call: only leaving every call changes it, back to what it was
        // (after hours stays after hours).
        if (mode === "overflow" ? current.operationMode !== "always" : current.operationMode === "always") return null;
        const before = await dependencies.store.getIntegrationSecret(account.tenantId, "forwarding", "mode_before_every_call");
        const next = mode === "always" ? "always" : before === "after_hours" ? "after_hours" : "overflow";
        // Same as saving settings: the live assistant's coverage changes with the mode, not just the stored config.
        await saveAssistantConfig(dependencies.store, dependencies.env, { ...current, operationMode: next }, dependencies.fetcher, log).catch((error: unknown) => {
          log({ level: "error", event: "forwarding_mode_save_failed", tenantId: account.tenantId, error: safeError(error) });
          throw new HttpError(502, "We couldn’t change that just now. Nothing was changed. Try again in a minute.");
        });
        await rememberLegacyTestedFor(account.tenantId, current, next, { dialedEveryCall });
        await keepRingFirstMisses(account.tenantId);
        if (mode === "always") await dependencies.store.saveIntegrationSecret(account.tenantId, "forwarding", "mode_before_every_call", current.operationMode);
        return next;
      });
      if (changed) log({ level: "info", event: "forwarding_mode_changed", tenantId: account.tenantId, mode: changed });
      return sendJson(response, 200, await ownerDashboardModel(account, session.csrf));
    }
    if (method === "POST" && url.pathname === "/api/app/line/help") {
      // "Call me now": Otto's setup helper calls the shop's saved owner mobile, and only that number.
      if (!owner) throw new HttpError(403, "Only the owner can ask for setup help");
      const helpRequest = await readApiJson(request, session, 1_000) as { device?: unknown; dialed?: unknown };
      // Taps (a slow connection, two devices) are cheap to refuse; the real cap is the durable 3 calls a day below.
      if (!limiter.allow(`forwarding-help:${account.tenantId}`, 10, 24 * 60 * 60_000)) throw new HttpError(429, "Too many tries. Please try again tomorrow.");
      const [config, state, ownerPhone, lineNumber] = await Promise.all([
        dependencies.store.getConfig(account.tenantId),
        readForwarding(account.tenantId),
        dependencies.store.getIntegrationSecret(account.tenantId, "notifications", "owner-primary"),
        dependencies.store.getIntegrationSecret(account.tenantId, "telnyx", "inbound_number"),
      ]);
      const now = dependencies.clock.now().toISOString();
      const nowMs = Date.parse(now);
      await dependencies.store.saveIntegrationSecret(account.tenantId, "forwarding", "help_requested_at", now);
      // Otto's AI setup helper calls right away. If it can't, our team emails the owner a link to book a call; the
      // support email below tells us the request came in.
      const device = helpRequest.device === "iphone" || helpRequest.device === "android" ? helpRequest.device : "other";
      const callTo = ownerPhone && /^\+1[2-9]\d{9}$/.test(ownerPhone) && isUsDialable(ownerPhone) ? ownerPhone : null;
      // Never ring a mobile that a test proved sends every call to Otto (Otto would call Otto). Only a test counts:
      // never the saved choice, never a code the app saw copied (iPhone walk 12-03: iOS blocked the pasted code, the
      // test failed, and this still refused): see everyCallLikelyOn. A clear or ring-first code the app saw dialed
      // since comes with the tap. If our call comes back to the Otto line anyway, endLoopedSetupCall ends it as looped.
      // Our own numbers saved as the mobile (the shop's Otto line or the number we call from) are a loop too.
      const ownNumber = Boolean(callTo) && (callTo === lineNumber || callTo === dependencies.env.TELNYX_FROM_NUMBER);
      const dialed = helpRequest.dialed === "away" || helpRequest.dialed === "every-call" ? helpRequest.dialed : null;
      const latestCheck = state.check ? { startedAt: state.check.startedAt, choice: state.check.choice ?? null, status: forwardingCheckStatus(state.check, state.confirmedAt, now) } : null;
      const loops = ownNumber || (Boolean(callTo) && callTo === state.businessNumber && everyCallLikelyOn({ mode: config.operationMode, testedFor: currentTestedFor(state, now), latest: latestCheck, dialed }));
      if (loops) log({ level: "info", event: "setup_call_skipped_forwards_to_otto", tenantId: account.tenantId });
      // One setup call per shop at a time, written only under this lock (here and by the call's webhooks).
      const calling = await dependencies.store.withLock(`setup-call:${account.tenantId}`, async (): Promise<string | "limit" | "looped" | null> => {
        const current = readSetupCall(await dependencies.store.getIntegrationSecret(account.tenantId, "forwarding", "setup_call"));
        // Already ringing or on the call (a double tap, another device): that call carries it. Never dial over it.
        if (current?.to && setupCallLive(current, nowMs)) return current.to;
        if (loops) {
          await dependencies.store.saveIntegrationSecret(account.tenantId, "forwarding", "setup_call", JSON.stringify({ startedAt: now, to: callTo!, endedAt: now, outcome: "looped" } satisfies SetupCallRecord));
          return "looped";
        }
        // At most SETUP_CALLS_PER_DAY placed calls a day per shop, counted durably (restarts and replicas included).
        const placed = parseTimes(await dependencies.store.getIntegrationSecret(account.tenantId, "forwarding", "setup_calls_placed")).filter((at) => nowMs - Date.parse(at) < 24 * 60 * 60_000);
        if (placed.length >= SETUP_CALLS_PER_DAY) return "limit";
        if (setupCallsConfigured() && callTo && lineNumber && account.status !== "suspended") {
          // Counted before the dial: a dial that times out may still ring, so it never frees a call for today.
          await dependencies.store.saveIntegrationSecret(account.tenantId, "forwarding", "setup_calls_placed", JSON.stringify([...placed, now]));
          const callControlId = await setupCaller()!
            .dial({ connectionId: dependencies.env.TELNYX_CHECK_CONNECTION_ID!, from: dependencies.env.TELNYX_FROM_NUMBER!, to: callTo, tenantId: account.tenantId, webhookUrl: `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/webhooks/telnyx` })
            .catch((error) => { log({ level: "error", event: "setup_call_dial_failed", tenantId: account.tenantId, error: safeError(error) }); return null; });
          if (callControlId) {
            await dependencies.store.saveIntegrationSecret(account.tenantId, "forwarding", "setup_call", JSON.stringify({ startedAt: now, callControlId, device, to: callTo } satisfies SetupCallRecord));
            // The helper's tools find this shop by the call they're on (signed by Telnyx), never by anything said.
            await dependencies.store.saveIntegrationSecret(PLATFORM_TENANT_ID, SETUP_HELP_PROVIDER, callControlId, account.tenantId);
            log({ level: "info", event: "setup_call_placed", tenantId: account.tenantId, callsToday: placed.length + 1 });
            return callTo;
          }
        }
        // No call is coming (not set up, no mobile, or the dial failed): clear the older, finished call so the app
        // shows our team's email.
        await dependencies.store.deleteIntegrationSecret(account.tenantId, "forwarding", "setup_call");
        return null;
      });
      if (calling === "limit") {
        // Our team's email (at most one a day) carries it from here.
        await founder.queueSafely(account.tenantId, "limit");
        const sent = await founder.lastEmail(account.tenantId).catch(() => null);
        log({ level: "info", event: "setup_call_limited", tenantId: account.tenantId });
        throw new HttpError(429, `Otto has called you a few times today. ${!sent ? "Book a time with our team instead." : sent.link ? "Our team emailed you a link to book a 10-minute call." : "Our team emailed you to set up a quick call."}`);
      }
      if (!calling) await founder.queueSafely(account.tenantId, "call_unavailable");
      if (dependencies.env.SUPPORT_EMAIL) {
        // The app says "we got it" only once this email is really in the outbox for this request.
        const queuedForTeam = await dependencies.store.enqueueNotification({
          id: randomUUID(), tenantId: account.tenantId, callId: null, channel: "email", destinationRef: `email:${dependencies.env.SUPPORT_EMAIL}`,
          body: ((email) => formatEmailBody(email.subject, email.text, [], { html: email.html }))(forwardingHelpEmail({
            baseUrl: dependencies.env.PUBLIC_BASE_URL, shop: config.businessName, ownerName: account.displayName, ownerEmail: account.email,
            mobile: ownerPhone && /^\+[1-9]\d{7,14}$/.test(ownerPhone) ? ownerPhone : null, businessNumber: state.businessNumber, ottoNumber: lineNumber,
            carrier: state.carrier, device, mode: config.operationMode, timeZone: config.timezone,
            lastTest: state.check ? { result: forwardingCheckStatus(state.check, state.confirmedAt, now), at: state.check.startedAt } : null,
            setupCall: calling === "looped" ? "looped" : calling ? "calling" : callTo ? "unavailable" : "no_mobile",
          })),
          priority: "high", state: "pending", attempts: 0, nextAttemptAt: now,
          idempotencyKey: `forwarding-help:${account.tenantId}:${now.slice(0, 13)}`,
          providerReceipt: null, lastError: null, createdAt: now, sentAt: null,
        });
        // A repeat in the same hour is the same email (idempotency key): it was already queued for this shop this
        // hour. An older request (another hour) never counts for this one.
        const earlier = await dependencies.store.getIntegrationSecret(account.tenantId, "forwarding", "help_team_at");
        const sameEmail = Boolean(earlier) && earlier!.slice(0, 13) === now.slice(0, 13);
        await dependencies.store.saveIntegrationSecret(account.tenantId, "forwarding", "help_team_at", queuedForTeam || sameEmail ? now : "");
      }
      log({ level: "warn", event: "forwarding_help_requested", tenantId: account.tenantId, emailed: Boolean(dependencies.env.SUPPORT_EMAIL), calling: Boolean(calling) && calling !== "looped", looped: calling === "looped" });
      return sendJson(response, 200, await ownerDashboardModel(account, session.csrf));
    }
    if (method === "POST" && url.pathname === "/api/app/line/go-live") {
      if (!owner) throw new HttpError(403, "Only the owner can turn on the line");
      await readApiJson(request, session, 1_000);
      if (!limiter.allow(`go-live:${account.tenantId}`, 6, 60 * 60_000)) throw new HttpError(429, "Too many attempts. Please try again later.");
      try {
        await goLive(account, null);
      } catch (error) {
        if (error instanceof HttpError && error.message.startsWith("Live provider prerequisites")) {
          throw new HttpError(409, "New lines are waiting on carrier approval. Your setup is saved; turn your line on here once it clears.");
        }
        if (error instanceof HttpError && error.message === ASSISTANT_TAKEN) throw new HttpError(409, OWNER_SETUP_STUCK);
        throw error;
      }
      const refreshed = await dependencies.store.getOwnerAccountById(account.id) ?? account;
      return sendJson(response, 200, await ownerDashboardModel(refreshed, session.csrf));
    }
    if (method === "POST" && url.pathname === "/api/app/onboarding/activate") {
      if (!owner) throw new HttpError(403, "Only the owner can turn on the line");
      const body = await readApiJson(request, session, 1_000) as { sessionId?: unknown };
      // The Stripe session the return link named; else (phase 3: the owner switched back from Safari by hand, with no
      // link) the shop's own open checkout, so a paid one is confirmed without waiting for the webhook.
      const named = typeof body.sessionId === "string" && /^cs_[A-Za-z0-9_]{6,200}$/.test(body.sessionId) ? body.sessionId : null;
      const sessionId = named ?? await openCheckoutId(account.tenantId);
      if (sessionId && /^cs_[A-Za-z0-9_]{6,200}$/.test(sessionId)) await confirmCheckout(account, sessionId);
      const activation = await activateLine(account);
      const refreshed = await dependencies.store.getOwnerAccountById(account.id) ?? account;
      return sendJson(response, 200, { ...(await ownerDashboardModel(refreshed, session.csrf)), activation });
    }
    if (method === "POST" && url.pathname === "/api/app/onboarding/hours") {
      if (!owner) throw new HttpError(403, "Only the owner can set the shop’s hours");
      const body = await readApiJson(request, session, 1_000) as Record<string, unknown>;
      let choice: ReturnType<typeof hoursFromChoice>;
      try { choice = hoursFromChoice(body); } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : "Pick when you take jobs"); }
      await dependencies.store.withLock(`config:${account.tenantId}`, async () => {
        const current = await dependencies.store.getConfig(account.tenantId);
        await saveAssistantConfig(dependencies.store, dependencies.env, {
          ...current,
          bookableHours: choice.bookableHours,
          afterHours: { ...current.afterHours, ...choice.afterHours },
        }, dependencies.fetcher ?? fetch, log);
      });
      await dependencies.store.saveIntegrationSecret(account.tenantId, "onboarding", "hours_set_at", dependencies.clock.now().toISOString());
      return sendJson(response, 200, await ownerDashboardModel(account, session.csrf));
    }
    if (method === "POST" && url.pathname === "/api/app/onboarding/done") {
      if (!owner) throw new HttpError(403, "Only the owner can finish setup");
      await readApiJson(request, session, 1_000);
      await dependencies.store.saveIntegrationSecret(account.tenantId, "onboarding", "completed_at", dependencies.clock.now().toISOString());
      telemetry.capture("onboarding_completed", account.id, account.tenantId);
      return sendJson(response, 200, await ownerDashboardModel(account, session.csrf));
    }
    // Billing changes never charge on a tap: the owner app asks for a quote (Stripe's own preview, nothing written),
    // shows the exact amount, and only a confirmed change carrying that quote reaches Stripe.
    if (method === "POST" && url.pathname === "/api/app/billing/preview") {
      if (!owner) throw new HttpError(403, "Only the owner can change the plan");
      const body = await readApiJson(request, session, 1_000) as { plan?: unknown; unlimited?: unknown };
      const saved = await dependencies.store.getConfig(account.tenantId);
      const unlimited = addOnAsked(body.unlimited, saved.unlimitedCalls === true);
      // A plan for sale, or the shop's own (legacy-only) plan when it is just taking the add-on off (round 5).
      const plan = planForChange(plans, known, saved, normalizePlanId(body.plan), unlimited);
      if (!plan) throw new HttpError(400, "Pick a plan");
      if (!limiter.allow(`plan-preview:${account.tenantId}`, 120, 60 * 60_000)) throw new HttpError(429, "Please try again in a bit.");
      return sendJson(response, 200, await quoteChange(account, plan, unlimited));
    }
    if (method === "GET" && url.pathname === "/api/app/billing/summary") {
      if (!owner) throw new HttpError(403, "Only the owner can see billing");
      return sendJson(response, 200, await billingSummary(account));
    }
    // Card, bills and cancel all live on Plan and billing: nothing here sends the owner to Stripe unless the
    // embedded card form can't run, and then Stripe's own card page sends them back by itself.
    if (method === "GET" && url.pathname === "/api/app/billing/details") {
      if (!owner) throw new HttpError(403, "Only the owner can see billing");
      return sendJson(response, 200, await billingDetails(account));
    }
    if (method === "POST" && url.pathname === "/api/app/billing/card") {
      if (!owner) throw new HttpError(403, "Only the owner can change the card");
      const body = await readApiJson(request, session, 1_000) as { hosted?: unknown };
      if (!limiter.allow(`card-change:${account.tenantId}`, 20, 60 * 60_000)) throw new HttpError(429, "Please try again in a bit.");
      return sendJson(response, 200, await startCardChange(account, body.hosted === true, billing ? "/app/sheet/billing" : "/app/settings/plan"));
    }
    if (method === "POST" && url.pathname === "/api/app/billing/card/complete") {
      if (!owner) throw new HttpError(403, "Only the owner can change the card");
      const body = await readApiJson(request, session, 1_000) as { sessionId?: unknown };
      const sessionId = typeof body.sessionId === "string" && /^cs_[A-Za-z0-9_]{6,200}$/.test(body.sessionId) ? body.sessionId : null;
      if (!sessionId) throw new HttpError(400, "Missing card session");
      await finishCardChange(account, sessionId);
      return sendJson(response, 200, await billingDetails(account));
    }
    if (method === "POST" && url.pathname === "/api/app/billing/card/sync") {
      if (!owner) throw new HttpError(403, "Only the owner can change the card");
      await readApiJson(request, session, 1_000);
      if (!limiter.allow(`card-change:${account.tenantId}`, 20, 60 * 60_000)) throw new HttpError(429, "Please try again in a bit.");
      await syncHostedCard(account);
      return sendJson(response, 200, await billingDetails(account));
    }
    if (method === "POST" && (url.pathname === "/api/app/billing/cancel" || url.pathname === "/api/app/billing/keep")) {
      if (!owner) throw new HttpError(403, "Only the owner can cancel the plan");
      await readApiJson(request, session, 1_000);
      if (!limiter.allow(`plan-cancel:${account.tenantId}`, 20, 60 * 60_000)) throw new HttpError(429, "Please try again in a bit.");
      await setCancel(account, url.pathname.endsWith("/cancel"));
      return sendJson(response, 200, await billingSummary(account));
    }
    if (method === "POST" && (url.pathname === "/api/app/billing/change" || url.pathname === "/api/app/billing/plan" || url.pathname === "/api/app/billing/unlimited")) {
      if (!owner) throw new HttpError(403, url.pathname.endsWith("/unlimited") ? `Only the owner can change ${ADDON_NAME}` : "Only the owner can change the plan");
      const body = await readApiJson(request, session, 2_000) as { plan?: unknown; unlimited?: unknown; on?: unknown; confirm?: unknown };
      // Free creator access is on the plan its grant names; it changes only on the admin page.
      if (isCreatorStatus((await dependencies.store.getSubscription(account.tenantId))?.status)) throw new HttpError(409, "You’re on free creator access. Your plan stays as it is until it ends.");
      const config = await dependencies.store.getConfig(account.tenantId);
      // /plan and /unlimited are the older one-field forms; /change names both. All three need the confirmed quote once paying.
      // Left out, the add-on stays as it is; only an explicit off removes it.
      const keep = config.unlimitedCalls === true;
      if (url.pathname.endsWith("/unlimited") && body.on === undefined) throw new HttpError(400, "Say on or off");
      const unlimited = url.pathname.endsWith("/unlimited") ? addOnAsked(body.on, keep) : url.pathname.endsWith("/plan") ? keep : addOnAsked(body.unlimited, keep);
      // A plan for sale, or the shop's own (legacy-only) plan when it is just taking the add-on off (round 5).
      const plan = url.pathname.endsWith("/unlimited") ? currentPlan(known, config.planId) : planForChange(plans, known, config, normalizePlanId(body.plan), unlimited);
      if (!plan) throw new HttpError(400, "Pick a plan");
      if (!limiter.allow(`plan-change:${account.tenantId}`, 10, 60 * 60_000)) throw new HttpError(429, "That’s a lot of plan changes. Please try again in a bit.");
      await applyChange(account, plan, unlimited, parseConfirm(body.confirm));
      // The billing page gets its own small model, never the owner dashboard (calls, transcripts, setup).
      return sendJson(response, 200, billing ? await billingSheetModel(account, billing, session.csrf) : await ownerDashboardModel(account, session.csrf));
    }
    if (method === "POST" && url.pathname === "/api/app/billing/lead-refund") {
      if (!owner) throw new HttpError(403, "Only the owner can request the refund");
      await readApiJson(request, session, 1_000);
      if (!limiter.allow(`lead-refund:${account.tenantId}`, 5, 60 * 60_000)) throw new HttpError(429, "Please try again in a bit.");
      try {
        await guarantee.refund(account.tenantId, "owner");
      } catch (error) {
        if (error instanceof GuaranteeError) throw new HttpError(error.status, error.message);
        log({ level: "error", event: "lead_guarantee_refund_failed", tenantId: account.tenantId, error: safeError(error) });
        throw new HttpError(502, "We couldn’t reach our payment processor. Reply to your receipt and we’ll refund you.");
      }
      telemetry.capture("lead_guarantee_refunded", account.id, account.tenantId, { by: "owner" });
      return sendJson(response, 200, await ownerDashboardModel(account, session.csrf));
    }
    if (url.pathname === "/api/app/words/clip") {
      if (!owner) throw new HttpError(403, "Only the owner can change shop settings");
      return wordClipApi(request, response, url, account, session);
    }
    if (url.pathname === "/api/app/settings") {
      if (!owner) throw new HttpError(403, "Only the owner can change shop settings");
      if (method === "PUT") {
        const body = await readApiJson(request, session, 64_000);
        let update: SettingsUpdate;
        try { update = settingsUpdate(body); } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : "Invalid settings"); }
        // A partial update: only what the owner changed, on top of what is saved now (never a stale page's whole form).
        await saveOwnerSettings(account, (current) => mergedSettingsForm(apiSettings(current, dependencies.clock.now()), update), requestIp(request));
      } else if (method !== "GET") throw new HttpError(405, "Method not allowed");
      // The recordings add-on and any pending assistant change are brought in step on every load or save.
      await settleRecordings(account.tenantId, { throttle: method === "GET" }).catch((error: unknown) => log({ level: "error", event: "recordings_settle_failed", tenantId: account.tenantId, error: safeError(error) }));
      const [config, googleConnected, ownerPhone, subscription, revision] = await Promise.all([
        dependencies.store.getConfig(account.tenantId),
        isGoogleConnected(dependencies.env, dependencies.store, account.tenantId),
        dependencies.store.getIntegrationSecret(account.tenantId, "notifications", "owner-primary"),
        dependencies.store.getSubscription(account.tenantId),
        dependencies.store.getConfigRevision(account.tenantId),
      ]);
      return sendJson(response, 200, {
        csrf: session.csrf,
        // Changes on every save, from anywhere: a draft kept for a reload is used only while it still matches.
        version: revision ?? createHash("sha256").update(JSON.stringify(config)).digest("hex").slice(0, 24),
        urgentCalls: await urgentCallsState(account.tenantId),
        recordings: await recordingsState(account.tenantId),
        backup: await backupSettings(dependencies.store, account.tenantId, urgentOwnerCallsConfigured(dependencies.env), owner),
        texts: await textsState(account.tenantId, owner),
        // Chase: only while CHASE_ENABLED (off: the settings answer is exactly as before).
        ...(chaseContext ? { chase: await chaseCard(chaseContext, account.tenantId) } : {}),
        values: apiSettings(config, dependencies.clock.now()),
        // Names and words: the words the owner said ("Say it"), for the green check and Play.
        wordClips: (await dependencies.store.listWordClips(account.tenantId)).map((clip) => ({ term: clip.term, heard: clip.heard, savedAt: clip.createdAt })),
        // The tick boxes for "What you fix" and "What counts as an emergency" (the stored lists stay plain words).
        catalog: {
          // Walk 11-26 (SET-04): the same trade names as the website.
          trades: TRADES.filter((trade) => trade.key !== "other").map((trade) => ({ key: trade.key, label: tradeShortLabel(trade), services: trade.services })),
          emergencies: EMERGENCY_CHOICES.map((choice) => ({ key: choice.key, label: choice.label, trades: choice.trades, words: choice.words })),
          alwaysOnWords: ALWAYS_ON_WORDS,
          alwaysOnLine: ALWAYS_ON_LINE,
        },
        // A shop that only has a whole state ("FL") gets its own area offered, from the mobile's area code.
        areaSuggestion: (() => {
          const area = areaForPhone(ownerPhone);
          // One whole state, and the area code's cities are in it; several states would lose the others.
          const [only] = config.serviceAreaTerms;
          const oneState = config.serviceAreaTerms.length === 1 && /^[A-Z]{2}$/.test(only ?? "");
          return area && oneState && area.every((city) => city.endsWith(` ${only}`)) ? area.join(", ") : null;
        })(),
        status: account.status,
        // No password (Google, Microsoft or email link): deleting needs a sign-in from the last 10 minutes instead.
        signIn: { hasPassword: !isPasswordless(account.passwordHash), recent: signedInRecently(session) },
        businessName: config.businessName,
        shopId: account.tenantId,
        plan: settingsPlan(config, subscription),
        integrations: {
          googleAvailable: anyGoogleClient(dependencies.env),
          googleConnected,
          // Connected: which account (when Google told us). Not connected because Google stopped accepting the
          // connection (revoked or expired): say it needs connecting again.
          googleAccount: googleConnected ? await dependencies.store.getIntegrationSecret(account.tenantId, "google", GOOGLE_ACCOUNT_KEY) : null,
          googleNeedsReconnect: !googleConnected && Boolean(await dependencies.store.getIntegrationSecret(account.tenantId, "google", GOOGLE_REVOKED_KEY)),
          ownerPhoneConfigured: Boolean(ownerPhone),
          // In full for the owner (their own number); a teammate sees it masked.
          ownerPhoneMasked: ownerPhone ? ownerMobileShown(ownerPhone, owner) : null,
          weeklyEmailAvailable: Boolean(dependencies.env.RESEND_API_KEY && dependencies.env.RESEND_FROM_EMAIL),
          directBookingAvailable: dependencies.env.DIRECT_BOOKING_BETA,
          // "Put the caller through to me" shows only where live transfer is turned on for this deployment.
          warmTransferAvailable: dependencies.env.WARM_TRANSFER_BETA,
          // "Otto's voice" shows only for a shop on the lean voice, where the pick is what callers hear.
          voiceChoiceAvailable: isLeanVoiceTenant(leanVoiceSettings(dependencies.env), account.tenantId),
          // What a shop with no pick hears (LEAN_VOICE, else Tessa), so the card shows that one; null: not one of ours.
          defaultVoice: ottoVoiceKeyFor(leanVoiceSettings(dependencies.env).voice),
        },
        // "What Otto does on a call": the limits the card shows next to "Ask every caller".
        callSteps: { maxQuestions: MAX_CUSTOM_QUESTIONS, maxQuestionLength: MAX_CUSTOM_QUESTION_LENGTH },
      });
    }
    const exportMatch = /^\/api\/app\/shops\/([A-Za-z0-9_-]{1,80})\/calls\.csv$/.exec(url.pathname);
    if (method === "GET" && exportMatch?.[1]) {
      // Another shop's id is simply not found: never confirm that it exists.
      if (exportMatch[1] !== account.tenantId) throw new HttpError(404, "Not found");
      if (!owner) throw new HttpError(403, "Only the owner can export the shop's calls");
      // Walk 12: a calls spreadsheet only, for the range the owner picked (today, 7 or 30 days, every call), counted in
      // the shop's own days. No range: every call (the link the app always had).
      const range = callsCsvRange(url.searchParams.get("range"));
      if (!range) throw new HttpError(400, "Pick today, the last 7 days, the last 30 days or all calls.");
      const [config, calls, tasks] = await Promise.all([
        dependencies.store.getConfig(account.tenantId),
        dependencies.store.listCalls(account.tenantId, 100_000),
        dependencies.store.listCallbackTasks(account.tenantId, 100_000),
      ]);
      const now = dependencies.clock.now();
      // A call the owner marked Booked reads Booked, at the time they picked, as it does in the app.
      const body = callsCsv(withOwnerBookings(callsInRange(calls, range, now, config.timezone), tasks), config.timezone, now, tasks);
      response.writeHead(200, {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${callsCsvFileName(now, range, config.timezone)}"`,
        "cache-control": "no-store",
        "content-length": Buffer.byteLength(body),
      });
      response.end(body);
      return;
    }
    const taskMatch = /^\/api\/app\/calls\/([0-9a-f-]{36})\/task$/i.exec(url.pathname);
    if (method === "POST" && taskMatch?.[1]) {
      const body = await readApiJson(request, session, 4_000) as { action?: unknown; minutes?: unknown; outcome?: unknown; bookedFor?: unknown; until?: unknown };
      const action = body.action === "complete" || body.action === "reopen" || body.action === "snooze" ? body.action : null;
      if (!action) throw new HttpError(400, "Choose complete, reopen or snooze");
      const choice = taskChoice(body, action, dependencies.clock.now());
      if ("error" in choice) throw new HttpError(400, choice.error);
      const task = await ownerTaskAction(account, taskMatch[1], action, typeof body.minutes === "number" ? body.minutes : undefined, choice);
      // Done or Later on an emergency shows someone at the shop has it: the backup isn't called.
      if (action !== "reopen") await emergencyBackup.acknowledge(account.tenantId, task.callId, { how: "done", by: ackBy(account) });
      return sendJson(response, 200, { task: apiTask(task) });
    }
    const callMatch = /^\/api\/app\/calls\/([0-9a-f-]{36})$/i.exec(url.pathname);
    if (callMatch?.[1] && method === "DELETE") {
      if (!owner) throw new HttpError(403, "Only the owner can delete call records");
      const body = await readApiJson(request, session, 1_000) as { confirm?: unknown };
      if (body.confirm !== "delete") throw new HttpError(400, "Deletion confirmation is required");
      const deleted = await deletionService.deleteCall(account.tenantId, callMatch[1])
        .catch(() => { throw new HttpError(502, "Provider deletion failed. The local record was retained so deletion can be retried."); });
      if (!deleted) throw new HttpError(404, "Call not found");
      return sendJson(response, 200, { deleted: true });
    }
    if (callMatch?.[1] && method === "GET") {
      const call = await dependencies.store.getCall(callMatch[1]);
      if (!call || call.tenantId !== account.tenantId) throw new HttpError(404, "Call not found");
      // Opening the call (from the list or an alert's tap) shows someone has seen the emergency.
      const followup = await acknowledgeOpened(dependencies.store, dependencies.clock, account, call.id);
      const [booking, task, notifications, events] = await Promise.all([
        dependencies.store.getBookingForCall(call.id),
        dependencies.store.getCallbackTaskForCall(call.id),
        dependencies.store.listNotifications(call.id),
        dependencies.store.listToolEvents(call.id),
      ]);
      const config = await dependencies.store.getConfig(account.tenantId);
      const recordingState = await callRecordingState(call, config);
      // "Text them": drafted here so the words live in one place; the owner's own phone sends it, never us.
      const textDraft = ownerTextDraft({
        shop: config.businessName, timeZone: config.timezone, now: dependencies.clock.now(), phone: apiCall(call, config).phone, call,
        booking, task: task && task.tenantId === account.tenantId ? task : null,
      });
      const detail: ApiCallDetail = {
        call: { ...apiCall(call, config), textDraft },
        recordingUrl: recordingState === "available" ? `/app/provider/telnyx/recordings/${encodeURIComponent(call.providerCallId)}?stream=1` : null,
        recordingState,
        booking: booking ? { status: booking.status, requestedStart: booking.requestedStart } : null,
        task: task && task.tenantId === account.tenantId ? apiTask(task) : null,
        alerts: notifications.filter((item) => item.channel === "sms" && item.tenantId === account.tenantId).map((item) => ({ priority: item.priority, state: item.state })),
        canDelete: owner,
        path: buildCallPath({ call, events, booking, callbackTask: task?.tenantId === account.tenantId ? task : null, notifications: notifications.filter((item) => item.tenantId === account.tenantId), now: dependencies.clock.now(), off: hiddenCallPathSteps(config) }),
        textDraft,
      };
      return sendJson(response, 200, { ...detail, emergency: followup ? apiFollowup(followup) : null, ...(chaseContext ? await chaseOnCall(chaseContext, call) : {}) });
    }
    const callPathMatch = /^\/api\/app\/calls\/([0-9a-f-]{36})\/path$/i.exec(url.pathname);
    if (callPathMatch?.[1] && method === "GET") {
      if (!limiter.allow(`call-path:${account.id}:${callPathMatch[1]}`, 90, 60_000)) throw new HttpError(429, "Too many requests");
      const call = await dependencies.store.getCall(callPathMatch[1]);
      if (!call || call.tenantId !== account.tenantId) throw new HttpError(404, "Call not found");
      response.setHeader("cache-control", "no-store");
      // The call too, so the header, safety note and facts tick along with the path.
      return sendJson(response, 200, { path: await callPathFor(call), call: apiCall(call, await dependencies.store.getConfig(account.tenantId)) });
    }
    throw new HttpError(404, "Not found");
  }

  /** A fresh short link (/d/<id>) to this shop's code, stored with its expiry. */
  async function newHandoffLink(tenantId: string, ttlMs?: number): Promise<string> {
    const id = shortHandoffId(randomBytes(8));
    await dependencies.store.saveIntegrationSecret(PLATFORM_TENANT_ID, HANDOFF_PROVIDER, id, shortHandoffRecord(tenantId, dependencies.clock.now(), ttlMs));
    // Each shop's links are listed, and the expired ones deleted whenever a new one is made, so QR refreshes never
    // pile up. A link still open on the phone keeps working until it expires.
    let ids: string[] = [];
    try { ids = JSON.parse(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "handoff_ids") ?? "[]") as string[]; } catch { ids = []; }
    const live: string[] = [];
    for (const old of Array.isArray(ids) ? ids : []) {
      if (typeof old !== "string" || !isShortHandoffId(old)) continue;
      if (readShortHandoff(await dependencies.store.getIntegrationSecret(PLATFORM_TENANT_ID, HANDOFF_PROVIDER, old), dependencies.clock.now())) live.push(old);
      else await dependencies.store.deleteIntegrationSecret(PLATFORM_TENANT_ID, HANDOFF_PROVIDER, old);
    }
    await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "handoff_ids", JSON.stringify([...live, id]));
    return `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}${SHORT_HANDOFF_PREFIX}${id}`;
  }

  /** The phone side of the forwarding QR: this shop's code, no sign-in, for 15 minutes. Expired or forged: a page that says so. */
  async function handleDialHandoff(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    response.setHeader("cache-control", "no-store");
    response.setHeader("referrer-policy", "no-referrer");
    const short = url.pathname.startsWith(SHORT_HANDOFF_PREFIX) ? url.pathname.slice(SHORT_HANDOFF_PREFIX.length) : null;
    const handoff = short !== null
      ? (isShortHandoffId(short) ? readShortHandoff(await dependencies.store.getIntegrationSecret(PLATFORM_TENANT_ID, HANDOFF_PROVIDER, short), dependencies.clock.now()) : null)
      : readDialHandoffToken(dependencies.env.SESSION_SIGNING_KEY!, decodeURIComponent(url.pathname.slice("/dial/".length)), dependencies.clock.now());
    if (!handoff) return sendHtml(response, 410, renderErrorPage({ status: 410, title: "This code link expired", message: "Open the setup page on your computer for a new one.", back: { href: "/login", label: "Sign in instead" } }));
    const { config, state, lineNumber, plan } = await handoffPlan(handoff.tenantId);
    if (!plan || !state.businessNumber || !lineNumber) return sendHtml(response, 409, renderErrorPage({ status: 409, title: "No code yet", message: "Finish the forwarding step on your computer first, then scan again.", back: { href: "/login", label: "Sign in instead" } }));
    const agent = String(request.headers["user-agent"] ?? "");
    const device = /iPhone|iPad|iPod/i.test(agent) ? "iphone" : /Android/i.test(agent) && !/Firefox/i.test(agent) ? "android" : "other";
    // The same steps the computer shows, one code per screen: when our last test found every call still forwarded,
    // the clear code first, then (Next) the shop's code. An office line does it in the phone company's website.
    // Always the code. On a GSM-family iPhone the Settings switch for every call (and to clear it) is the other way,
    // closed behind "Code didn't work?".
    const nowIso = dependencies.clock.now().toISOString();
    const testedFor = currentTestedFor(state, nowIso);
    const update = forwardingUpdateNow(plan, config.operationMode, state, nowIso);
    const status = forwardingCheckStatus(state.check, state.confirmedAt, nowIso);
    const forwardsAll = status === "forwards_all";
    const steps = forwardingSteps({ device: device === "other" ? "phone" : device, family: plan.family, everyCall: plan.forwardsAll, leavingProvenEveryCall: Boolean(update?.leavingEveryCall) && Boolean(state.confirmedAt) && everyCallProven(testedFor) });
    // Ring first that never rang (or whose combined code never took): the next step from ringFirstTry. "instead" and
    // "help" clear nothing; "clear_again" is the all-forwarding code alone (no switch behind a link).
    const next = ringFirstNext({ retry: plan.retry, neverRang: forwardsAll, everyCall: plan.forwardsAll, wentToVoicemail: status === "voicemail" });
    const retry = next.retry;
    // What clears it, the same code the computer shows (forwardingClear): leaving every call, the code that turns every
    // call off, before any ring-first test once a test proved it on and after a test found every call still forwarded.
    // Otherwise ring first's own clear code for this try.
    const clear = forwardingClear({ neverRang: forwardsAll, leavingEveryCall: Boolean(update?.leavingEveryCall), plan });
    // A voicemail miss clears and retries like one that never rang.
    const voicemailClear = status === "voicemail" && retry === "clear";
    const clearFirst = (forwardsAll || voicemailClear || steps.clearFirst) && clear && next.mayClear && url.searchParams.get("step") !== "code" ? clear : null;
    const settings = (clearFirst ? !next.clearByCode && !voicemailClear && steps.iphoneSwitch.clear : steps.iphoneSwitch.on) ? { ottoNumber: prettyPhone(lineNumber) ?? lineNumber, digits: forwardToDigits(lineNumber) } : null;
    // Never for a line with no ring first at all (Google Fi): its plain refusal stays, whatever was on before.
    const what = (forwardsAll || update?.leavingEveryCall) && !plan.on && plan.family === "office" && !plan.ringFirstUnsupported
      ? `In your phone company’s website or app, turn off forward all calls. Then forward calls you don’t answer to ${prettyPhone(lineNumber) ?? lineNumber}.`
      : plan.what;
    return sendHtml(response, 200, renderDialHandoff({ businessNumber: prettyPhone(state.businessNumber) ?? state.businessNumber, code: plan.on, what, dialLink: plan.dialLink, device, family: plan.family, clearFirst, nextHref: clearFirst ? `${url.pathname}?step=code` : null, settings, retry, voicemail: voicemailClear, moreCodes: plan.forwardsAll ? [] : plan.extras ?? [] }));
  }

  /** This shop's forwarding plan for the phone page and the emailed steps (null until the carrier is known). */
  async function handoffPlan(tenantId: string) {
    const [config, state, lineNumber] = await Promise.all([
      dependencies.store.getConfig(tenantId),
      readForwarding(tenantId),
      dependencies.store.getIntegrationSecret(tenantId, "telnyx", "inbound_number"),
    ]);
    const plan = lineNumber && state.businessNumber && state.carrier && state.carrier.family !== "unknown" ? shopForwardingPlan(state.carrier, lineNumber, config.operationMode, config.answerAfterRings, state.ringFirstMisses) : null;
    return { config, state, lineNumber, plan };
  }

  /** Otto's path for one call, from everything the server recorded about it. The caller checks the tenant. */
  async function callPathFor(call: CallRecord): Promise<CallPath | null> {
    const [booking, callbackTask, notifications, events] = await Promise.all([
      dependencies.store.getBookingForCall(call.id),
      dependencies.store.getCallbackTaskForCall(call.id),
      dependencies.store.listNotifications(call.id),
      dependencies.store.listToolEvents(call.id),
    ]);
    return buildCallPath({
      call,
      events: events.filter((item) => item.tenantId === call.tenantId),
      booking: booking?.tenantId === call.tenantId ? booking : null,
      callbackTask: callbackTask?.tenantId === call.tenantId ? callbackTask : null,
      notifications: notifications.filter((item) => item.tenantId === call.tenantId),
      now: dependencies.clock.now(),
      off: hiddenCallPathSteps(await dependencies.store.getConfig(call.tenantId)),
    });
  }
  async function handleDemoApi(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if ((request.method ?? "GET") !== "GET") throw new HttpError(405, "The demo is read-only");
    const demo = publicOwnerDemo(dependencies.clock.now());
    if (url.pathname === "/api/demo/dashboard") {
      return sendJson(response, 200, apiDashboard({ ...demo, googleConnected: true, csrf: "", checkoutConfigured: false, now: dependencies.clock.now().toISOString(), preview: true }));
    }
    const callMatch = /^\/api\/demo\/calls\/([^/]+)$/.exec(url.pathname);
    const call = callMatch?.[1] ? demo.calls.find((item) => item.id === callMatch[1]) : undefined;
    if (!call) throw new HttpError(404, "Not found");
    const task = demo.tasks.find((item) => item.callId === call.id);
    const detail: ApiCallDetail = { call: apiCall(call), recordingUrl: null, recordingState: "none", booking: null, task: task ? apiTask(task) : null, alerts: [], canDelete: false, path: null };
    return sendJson(response, 200, detail);
  }

  /** One path for the settings form and the JSON API, so validation and side effects stay identical. */
  /** Billing lock first (same order as Stripe events and the grace sweep): an unpause can reconnect a grace-period line. */
  /** form: the whole form (the HTML page), or built from what is saved now, under the lock (the app's partial save). */
  async function saveOwnerSettings(account: OwnerAccount, form: URLSearchParams | ((current: BusinessConfig) => URLSearchParams), ip: string | null): Promise<void> {
    await dependencies.store.withLock(`billing:${account.tenantId}`, () => saveOwnerSettingsLocked(account, form, ip));
  }

  async function saveOwnerSettingsLocked(account: OwnerAccount, input: URLSearchParams | ((current: BusinessConfig) => URLSearchParams), ip: string | null): Promise<void> {
    await dependencies.store.withLock(`config:${account.tenantId}`, async () => {
    const current = await dependencies.store.getConfig(account.tenantId);
    let form: URLSearchParams;
    try { form = typeof input === "function" ? input(current) : input; } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : "Invalid settings"); }
    const updated = configFromForm(current, form, "owner", dependencies.clock.now());
    if (!dependencies.env.DIRECT_BOOKING_BETA) updated.bookingMode = "confirm";
    if (!dependencies.env.WARM_TRANSFER_BETA) updated.warmTransferEnabled = false;
    // Before anything is written. The speaking voice reads its own short prompt (voice/s2s-prompt.ts: the steps and
    // a few rules; prices and answers go to its backend), which stays inside S2S_INSTRUCTION_LIMIT_CHARS for any shop
    // (tests/s2s-prompt.test.ts), so this refusal is a backstop that should never fire. Only a save that changes
    // "What Otto does on a call" (a switch or a question) could be refused, and only when the shop really is on the
    // speaking voice and its prompt fits today but would not after. Every other save goes as it always has.
    const savedSteps = normalizeCallSteps(current.callSteps);
    const newSteps = normalizeCallSteps(updated.callSteps);
    const newQuestions = normalizeCustomQuestions(updated.customQuestions);
    const callStepsChanged = CALL_STEP_KEYS.some((key) => savedSteps[key] !== newSteps[key])
      || normalizeCustomQuestions(current.customQuestions).join("\n") !== newQuestions.join("\n");
    if (callStepsChanged
      && speechToSpeechInstructionsFit(buildSpeechToSpeechPrompt(current)) && !speechToSpeechInstructionsFit(buildSpeechToSpeechPrompt(updated))
      && await resolvesToSpeechToSpeech(dependencies.store, dependencies.env, account.tenantId, dependencies.fetcher)) {
      throw new HttpError(400, newQuestions.length > 0 ? TOO_MUCH_FOR_A_CALL : TOO_MUCH_WITHOUT_QUESTIONS);
    }
    if (updated.operationMode !== current.operationMode || updated.answerAfterRings !== current.answerAfterRings) await rememberLegacyTestedFor(account.tenantId, current, updated.operationMode);
    // So "Keep my phone ringing first" can put back what they had (after hours stays after hours).
    if (updated.operationMode === "always" && current.operationMode !== "always") await dependencies.store.saveIntegrationSecret(account.tenantId, "forwarding", "mode_before_every_call", current.operationMode);
    updated.flatMonthlyPriceCents = current.flatMonthlyPriceCents;
    updated.planId = current.planId ?? "solo";
    updated.includedCalls = current.includedCalls;
    updated.overageCentsPerCall = current.overageCentsPerCall;
    updated.unlimitedCalls = current.unlimitedCalls === true;
    // Call recordings follow their own switch (and the Stripe add-on), never a settings save.
    updated.callRecordings = current.callRecordings === true;
    updated.callRecordingsSyncPending = current.callRecordingsSyncPending === true;
    updated.customerSmsEnabled = current.customerSmsEnabled;
    // Only turning it on is refused without email: it is on by default, and saving another setting must still work.
    if (updated.ownerWeeklyEmailEnabled && !current.ownerWeeklyEmailEnabled && !(dependencies.env.RESEND_API_KEY && dependencies.env.RESEND_FROM_EMAIL)) {
      throw new HttpError(503, "Weekly email delivery is not configured yet");
    }
    // Owner call texts and the daily recap are included in every plan: on/off is the owner's choice, never billed.
    if (account.status !== "active") updated.paused = true;
    if (updated.paused !== current.paused) updated.pausedForBilling = false;
    const ownerPhoneInput = form.get("ownerPhone")?.trim();
    // A new mobile is just the number: texts to it need the owner's own yes (Settings › Alerts records it). A
    // different number while texts are on (with the yes on file, the box checked on the same page) is recorded the
    // way the box records an opt-in (time, wording version, IP) and gets the one confirmation text.
    let newTextNumber: string | null = null;
    if (ownerPhoneInput) {
      const ownerPhone = /^\+[1-9]\d{7,14}$/.test(ownerPhoneInput) ? ownerPhoneInput : normalizeUsPhone(ownerPhoneInput);
      if (!ownerPhone) throw new HttpError(400, "Enter your mobile number, like (941) 555-0123");
      const [previousPhone, consent] = await Promise.all([
        dependencies.store.getIntegrationSecret(account.tenantId, "notifications", "owner-primary"),
        dependencies.store.getIntegrationSecret(account.tenantId, "notifications", "owner_sms_consent"),
      ]);
      // A number already saved stays saveable (the form sends it back); a new number must be a US one we can dial.
      if (ownerPhone !== previousPhone && !isUsDialable(ownerPhone)) throw new HttpError(400, NOT_DIALABLE);
      const textsNewNumber = textsOn(current, Boolean(consent)) && ownerPhone !== previousPhone;
      // The same per-shop daily cap as Settings › Alerts, before the number is saved: each new number is texted once.
      // A different mobile while texts are on gets a confirmation text, which needs a shop on a plan (same rule as Alerts).
      if (textsNewNumber && stripeClient && !maySendAsShop(account.status, (await dependencies.store.getSubscription(account.tenantId))?.status)) {
        throw new HttpError(402, "You can change the mobile for texts once your plan is active. Add or update your card in Plan and billing.");
      }
      if (textsNewNumber && dependencies.env.TELNYX_MESSAGING_APPROVED && !await claimDailyAllowance(dependencies.store, dependencies.clock, account.tenantId, "optin-text", OPT_IN_TEXTS_PER_DAY)) {
        throw new HttpError(429, "You’ve changed your mobile a few times today. Try again tomorrow.");
      }
      await dependencies.store.saveIntegrationSecret(account.tenantId, "notifications", "owner-primary", ownerPhone);
      updated.ownerTransferNumberRef = "owner-primary";
      if (textsNewNumber) {
        newTextNumber = ownerPhone;
        await dependencies.store.saveIntegrationSecret(account.tenantId, "notifications", "owner_sms_consent", JSON.stringify({ at: dependencies.clock.now().toISOString(), source: "settings", wording: SMS_CONSENT_VERSION, ip }));
      }
    }
    let liveRouteChange: TelnyxVoiceRoutingClient | null = null;
    if (account.status === "active" && updated.paused !== current.paused) {
      const [route, inboundNumber] = await Promise.all([
        dependencies.store.getProviderRouteForTenant("telnyx", account.tenantId),
        dependencies.store.getIntegrationSecret(account.tenantId, "telnyx", "inbound_number"),
      ]);
      if (!dependencies.env.TELNYX_API_KEY || !route || !inboundNumber) throw new HttpError(409, "Your line isn’t set up yet, so it can’t be paused or turned on here.");
      liveRouteChange = voiceRouting(inboundNumber, route.externalId);
      await liveRouteChange.setPaused(updated.paused)
        .catch((error) => {
          log({ level: "error", event: "owner_route_change_failed", tenantId: account.tenantId, paused: updated.paused, error: safeError(error) });
          throw new HttpError(502, "We couldn’t change your line just now. Nothing was changed. Try again in a minute.");
        });
    }
    try {
      await saveAssistantConfig(dependencies.store, dependencies.env, updated, dependencies.fetcher, log);
    } catch (error) {
      if (liveRouteChange) await liveRouteChange.setPaused(current.paused).catch((rollbackError) => log({ level: "error", event: "owner_route_rollback_failed", tenantId: account.tenantId, error: safeError(rollbackError) }));
      throw error;
    }
    if (newTextNumber) await queueOwnerOptInConfirmation(account.tenantId, newTextNumber, `owner-optin:${account.tenantId}:${dependencies.clock.now().toISOString()}`);
    });
  }

  /** Owner follow-up actions, shared by the form posts and the JSON API. Another shop's call is a 404. */
  async function ownerTaskAction(account: OwnerAccount, callId: string, action: "complete" | "reopen" | "snooze", minutes?: number, choice: TaskChoice = {}): Promise<CallbackTask> {
    // The same lock the snooze reminders take (application/snooze-reminders.ts): a due "Later" coming back never
    // overwrites the owner's Done or a new time.
    return dependencies.store.withLock(`callback-task:${callId}`, () => ownerTaskActionLocked(account, callId, action, minutes, choice));
  }

  async function ownerTaskActionLocked(account: OwnerAccount, callId: string, action: "complete" | "reopen" | "snooze", minutes: number | undefined, choice: TaskChoice): Promise<CallbackTask> {
    const found = await dependencies.store.getCallbackTaskForCall(callId);
    const now = dependencies.clock.now();
    if (!found) return ottoBookingAction(account, callId, action, choice, now);
    const task = found;
    if (task.tenantId !== account.tenantId) throw new HttpError(404, "Task not found");
    let next: CallbackTask;
    if (action === "complete") {
      // A second Done for the same call (a double-click, a second tab) changes nothing: the first completion stands.
      // The one change allowed: "Change time" on a booked job (one the owner marked Booked, or a visit Otto booked
      // that closed its follow-up) sets a new visit time (or none).
      const bookedJob = task.ownerOutcome === "booked" || task.completionSource === "verified_booking";
      const newTime = task.status === "completed" && bookedJob && choice.outcome === "booked" && (task.ownerOutcome !== "booked" || (choice.bookedFor ?? null) !== (task.bookedFor ?? null));
      if (task.status === "completed" && !newTime) return task;
      if (newTime) {
        next = { ...task, ownerOutcome: "booked", bookedFor: choice.bookedFor ?? null, updatedAt: now.toISOString() };
        await dependencies.store.saveCallbackTask(next);
        return next;
      }
      // What happened (walk 11-30): Booked (maybe with a time), handled with no job, not a fit, or spam. None: a plain Done.
      next = { ...task, status: "completed", completedAt: now.toISOString(), completionSource: "owner", ownerOutcome: choice.outcome ?? null, bookedFor: choice.outcome === "booked" ? choice.bookedFor ?? null : null, updatedAt: now.toISOString() };
    } else if (action === "reopen") {
      if (task.status !== "completed") throw new HttpError(404, "Completed task not found");
      // Undo puts the follow-up back exactly as it was: Complete never touches dueAt, so its "Call back by" time returns.
      next = { ...task, status: "open", completedAt: null, completionSource: null, ownerOutcome: null, bookedFor: null, updatedAt: now.toISOString() };
    } else {
      if (task.status === "completed" || task.status === "cancelled") throw new HttpError(404, "Task not found");
      // Call back later: a quick pick (1 hour, 4 hours, tomorrow) or a time the owner chose.
      const dueAt = choice.until ?? (minutes !== undefined && [60, 240, 1_440].includes(minutes) ? new Date(now.getTime() + minutes * 60_000).toISOString() : null);
      if (!dueAt) throw new HttpError(400, "Choose a valid reminder time");
      next = { ...task, status: "snoozed", dueAt, completedAt: null, completionSource: null, ownerOutcome: "callback_later", bookedFor: null, updatedAt: now.toISOString() };
    }
    await dependencies.store.saveCallbackTask(next);
    return next;
  }

  /**
   * A visit Otto booked itself has no follow-up (walk 12: the call page offered only "Delete this call record"). Its
   * Change time and Reopen make one: Change time a closed booked job at the new time (Otto's booking still closed it),
   * Reopen an open call back, due now. Anything else on a call with no follow-up is not found, as before.
   */
  async function ottoBookingAction(account: OwnerAccount, callId: string, action: "complete" | "reopen" | "snooze", choice: TaskChoice, now: Date): Promise<CallbackTask> {
    const call = await dependencies.store.getCall(callId);
    const changeTime = action === "complete" && choice.outcome === "booked";
    if (!call || call.tenantId !== account.tenantId || call.outcome !== "booked" || (!changeTime && action !== "reopen")) throw new HttpError(404, "Task not found");
    const config = await dependencies.store.getConfig(account.tenantId);
    const at = now.toISOString();
    const task: CallbackTask = {
      id: randomUUID(), tenantId: call.tenantId, callId: call.id, ownerRef: config.ownerNotificationRefs[0] ?? "shop-owner",
      reason: "Call back about their visit", priority: "normal",
      ...(changeTime
        ? { status: "completed" as const, dueAt: at, completedAt: at, completionSource: "verified_booking" as const, ownerOutcome: "booked" as const, bookedFor: choice.bookedFor ?? null }
        : { status: "open" as const, dueAt: at, completedAt: null, completionSource: null, ownerOutcome: null, bookedFor: null }),
      createdAt: at, updatedAt: at,
    };
    await dependencies.store.saveCallbackTask(task);
    return task;
  }

  async function handleOwner(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const auth = await ownerAuth(request, url);
    if (!auth) {
      // A billing page or one of its forms whose billing session is gone (Done, 30 minutes): only that cookie goes, and
      // the page says to close it. A callotto.co sign-in in the same browser is never touched (Codex round 1 on #194).
      if (url.searchParams.get("as") === "billing" || sheetPageOf(url.pathname)) {
        response.setHeader("cache-control", "no-store");
        if (readCookie(request, BILLING_SESSION_COOKIE)) response.setHeader("set-cookie", clearBillingSessionCookie(dependencies.env.NODE_ENV === "production"));
        return sendHtml(response, 410, renderHandoffExpired());
      }
      // A sign-in cookie that no longer matches its account is cleared; nothing else is touched.
      if (readCookie(request, "afo_owner")) response.setHeader("set-cookie", clearOwnerSessionCookie(dependencies.env.NODE_ENV === "production"));
      return redirect(response, request.method === "GET" ? loginReturningTo(url) : "/login");
    }
    const { session, account, billing } = auth;
    const method = request.method ?? "GET";
    const member = account.role === "member";
    // The iPhone app's billing session (owner-auth.ts BillingSession): its one page, and the two forms that page posts
    // (Stripe's billing page, starting a plan). Any other page goes back to its page, Stripe's ?billing=, ?card= and
    // ?checkout= kept; anything else is refused. A plan paid from here comes back to the page: confirmed right here,
    // the Stripe session named or the shop's own open checkout, so a late webhook can't leave it saying "Start your plan".
    if (billing) {
      const own = HANDOFF_PAGES[billing.page];
      const allowedForm = method === "POST" && (url.pathname === "/app/billing/portal" || url.pathname === "/app/billing/checkout") && billing.page === "billing";
      if (!allowedForm) {
        if (method !== "GET" || !isOwnerAppPath(url.pathname)) throw new HttpError(403, "This page can only change billing.");
        if (url.searchParams.get("checkout") === "success") {
          try {
            const sessionId = url.searchParams.get("session_id") ?? await openCheckoutId(account.tenantId);
            if (sessionId && /^cs_[A-Za-z0-9_]{6,200}$/.test(sessionId)) await confirmCheckout(account, sessionId);
          } catch (error) {
            log({ level: "warn", event: "billing_checkout_confirm_failed", tenantId: account.tenantId, error: safeError(error) });
          }
        }
        if (sheetPageOf(url.pathname) !== billing.page) return redirect(response, `${own}${url.search}`);
        if (await sendOwnerWeb(response)) return;
        throw new HttpError(503, "Billing isn’t available right now.");
      }
    }
    // The old all-in-one setup page. Its one job left (text-alert consent) lives in Settings › Alerts now.
    if (url.pathname === "/app/setup") {
      if (method !== "GET") throw member ? new HttpError(403, "Only the owner can change the shop’s call setup") : new HttpError(405, "Method not allowed");
      return redirect(response, member ? "/app" : "/app/settings");
    }
    if (member && (url.pathname.startsWith("/app/billing") || url.pathname === "/app/config" || /\/delete$/.test(url.pathname))) throw new HttpError(403, "Only the owner can change billing, shop rules, or delete call records");
    if (member && url.pathname === "/app/settings") return redirect(response, "/app/team");
    // The Team page's "Confirm my email" link. It counts only when it is opened signed in as that same account,
    // so having the inbox and the account are both proved; it changes nothing else (no new password).
    if (method === "GET" && url.pathname === "/app/confirm-email") {
      const token = url.searchParams.get("token") ?? "";
      const accountId = token ? await dependencies.store.consumePasswordReset(hashPasswordResetToken(token), dependencies.clock.now().toISOString()) : null;
      if (accountId !== account.id) return redirect(response, "/app/team?confirm=expired");
      // Same first proof as a reset link: teammates and invitations made before the email was proved are revoked.
      if (!account.emailVerifiedAt && !member) {
        log({ level: "info", event: "owner_unproven_team_revoked", method: "confirm_email", accountId, removed: await new TeamService(dependencies.store, dependencies.clock).reclaim(account.tenantId) });
      }
      await dependencies.store.markOwnerEmailVerified(account.id, dependencies.clock.now().toISOString(), null);
      log({ level: "info", event: "owner_email_confirmed", accountId });
      // A creator's password sign-up: the proven email claims its free access, and setup opens with no card step.
      if (creatorAccess.enabled && await applyCreatorAccess(account, { method: "confirmation", at: "sign_in" })) return redirect(response, "/app/start");
      return redirect(response, "/app/team?confirm=done");
    }
    // /app/team is the owner app's Team screen (below); its data and changes are /api/app/team.
    // Walk 11-30: a brand-new signup that hasn't paid goes to the card step, never the dashboard. Settings stays open
    // (the mobile lives there); a teammate never pays, so is never sent there. A lapsed shop (past due, unpaid,
    // canceled) and a live shop set up by hand are not new signups: they reach the dashboard, where "Paused for
    // billing" says what to do.
    // A billing page asked for without the billing session (handled above): the normal page, with the app around it.
    // Billing mode is the session's, never the address's.
    if (method === "GET" && sheetPageOf(url.pathname)) return redirect(response, SHEET_FALLBACK_PAGES[sheetPageOf(url.pathname)!]);
    if (method === "GET" && !member && stripeClient && isOwnerAppPath(url.pathname) && !UNPAID_OPEN_PATH.test(url.pathname)
      && isUnpaidSignup(account.status, (await dependencies.store.getSubscription(account.tenantId))?.status) && await loadOwnerWebIndex()) {
      return redirect(response, "/app/start");
    }
    if (method === "GET" && !member && /^\/app\/start\/?$/.test(url.pathname) && url.searchParams.get("checkout") === "success") {
      const subscribe = await checkoutPixel(request, account, url.searchParams.get("session_id"));
      if (subscribe && await sendOwnerWeb(response, true, subscribe)) return;
    }
    if (method === "GET" && isOwnerAppPath(url.pathname) && await sendOwnerWeb(response, true)) return;
    // Setup steps live in the React app; without it, the server-rendered dashboard has the same buttons.
    if (method === "GET" && /^\/app\/start\/?$/.test(url.pathname)) return redirect(response, "/app");
    if (method === "POST" && url.pathname === "/app/line/go-live") {
      if (member) throw new HttpError(403, "Only the owner can turn on the line");
      const form = parseForm(await readBody(request, 4_000));
      if (!verifyOwnerCsrf(session, form.get("csrf"))) throw new HttpError(403, "Invalid CSRF token");
      if (!limiter.allow(`go-live:${account.tenantId}`, 6, 60 * 60_000)) throw new HttpError(429, "Too many attempts. Please try again later.");
      try {
        await goLive(account, null);
      } catch (error) {
        if (!(error instanceof HttpError) || error.status >= 500 && error.status !== 502) throw error;
        // Show the reason on the dashboard instead of a bare error page.
        const reason = error.message.startsWith("Live provider prerequisites")
          ? "New lines are waiting on carrier approval. Your setup is saved; turn your line on here once it clears."
          : error.message === ASSISTANT_TAKEN ? OWNER_SETUP_STUCK : error.message;
        return redirect(response, `/app?line_error=${encodeURIComponent(reason.slice(0, 200))}`);
      }
      return redirect(response, "/app?line=live");
    }
    if (method === "GET" && url.pathname === "/app") {
      const subscription = await dependencies.store.getSubscription(account.tenantId);
      const [config, calls, tasks, usage, googleConnected, lineNumber] = await Promise.all([
        dependencies.store.getConfig(account.tenantId),
        dependencies.store.listCalls(account.tenantId, 50),
        dependencies.store.listCallbackTasks(account.tenantId, 100),
        dependencies.store.getUsageSummary(account.tenantId, ...currentBillingPeriod(dependencies.clock.now(), subscription?.currentPeriodEnd)),
        isGoogleConnected(dependencies.env, dependencies.store, account.tenantId),
        dependencies.store.getIntegrationSecret(account.tenantId, "telnyx", "inbound_number"),
      ]);
      return sendHtml(response, 200, renderOwnerDashboard({
        lineNumber,
        lineError: url.searchParams.get("line_error"),
        account,
        config,
        calls,
        tasks,
        usage,
        googleConnected,
        subscription,
        csrf: session.csrf,
        checkoutConfigured: Boolean(stripeClient || dependencies.env.FOUNDING_CHECKOUT_URL),
        checkoutUrl: dependencies.env.FOUNDING_CHECKOUT_URL ?? null,
        now: dependencies.clock.now().toISOString(),
        selectedCallId: url.searchParams.get("call"),
        recentlyCompletedCallId: url.searchParams.get("completed"),
        view: ownerDashboardView(url.searchParams.get("view")),
      }));
    }
    if (method === "POST" && url.pathname === "/app/billing/portal") {
      const form = parseForm(await readBody(request, 8_000));
      if (!verifyOwnerCsrf(session, form.get("csrf"))) throw new HttpError(403, "Invalid CSRF token");
      const subscription = await dependencies.store.getSubscription(account.tenantId);
      // A browser goes back to Plan and billing, which says what happened in one line; other clients get the JSON error.
      if (isCompStatus(subscription?.status)) {
        if (wantsPage(request)) return redirect(response, "/app/settings/plan?billing=comp");
        throw new HttpError(409, "This is a complimentary review account. There’s no billing to manage.");
      }
      if (isCreatorStatus(subscription?.status)) {
        if (wantsPage(request)) return redirect(response, "/app/settings/plan");
        throw new HttpError(409, "You’re on free creator access. There’s no billing to manage.");
      }
      if (!stripeClient || !subscription?.providerCustomerId) {
        if (wantsPage(request)) return redirect(response, "/app/settings/plan?billing=none");
        throw new HttpError(409, "No paid subscription to manage yet");
      }
      const portalUrl = await stripeClient.createPortal(subscription.providerCustomerId, `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}${billing ? "/app/sheet/billing" : "/app/settings/plan"}?billing=back`).catch(() => null);
      if (!portalUrl) {
        if (wantsPage(request)) return redirect(response, "/app/settings/plan?billing=unavailable");
        throw new HttpError(502, "Billing could not be opened. Please retry; your subscription has not changed.");
      }
      return redirect(response, portalUrl);
    }
    if (method === "POST" && url.pathname === "/app/billing/checkout") {
      const form = parseForm(await readBody(request, 8_000));
      if (!verifyOwnerCsrf(session, form.get("csrf"))) throw new HttpError(403, "Invalid CSRF token");
      // Complimentary: nothing to pay, and never a Stripe session or the founding link.
      if (isCompStatus((await dependencies.store.getSubscription(account.tenantId))?.status)) return redirect(response, "/app");
      if (!stripeClient) {
        if (dependencies.env.FOUNDING_CHECKOUT_URL) {
          telemetry.capture("checkout_started", account.id, account.tenantId, { result: "founding_link" });
          return redirect(response, dependencies.env.FOUNDING_CHECKOUT_URL);
        }
        throw new HttpError(503, "Checkout is not configured yet");
      }
      const returnTo = form.get("from") === "start" ? "start" : "app";
      const requested = normalizePlanId(form.get("plan"));
      const unlimitedField = form.get("unlimited");
      // From the billing page (a billing session): Stripe comes back to that page, which confirms the payment.
      const sheetBase = `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/app/sheet/billing`;
      const returns = billing ? { successUrl: `${sheetBase}?checkout=success&session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${sheetBase}?checkout=cancelled` } : undefined;
      const target = await startCheckout(account, returnTo, requested && plans.some((plan) => plan.id === requested) ? requested : undefined, unlimitedField === null ? undefined : asksForAddOn(unlimitedField), returns).catch((error: unknown) => {
        // No mobile yet: to the one place it's added, then back to the card.
        if (error instanceof HttpError && error.message === CHECKOUT_PHONE_FIRST) return "/app/settings/alerts?mobile=required";
        throw error;
      });
      const appUrl = `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/app`;
      telemetry.capture("checkout_started", account.id, account.tenantId, {
        result: target.startsWith("/app/settings/alerts") ? "needs_mobile" : target === appUrl || target.endsWith("/app/start") ? "already_active" : target.endsWith("checkout=processing") ? "processing" : target.startsWith("https://checkout.stripe.com") ? "stripe_session" : "billing_portal",
      });
      return redirect(response, target);
    }
    if (method === "GET" && (url.pathname === "/app/settings" || url.pathname === "/app/config")) {
      const [config, googleConnected, ownerPhone] = await Promise.all([
        dependencies.store.getConfig(account.tenantId),
        isGoogleConnected(dependencies.env, dependencies.store, account.tenantId),
        dependencies.store.getIntegrationSecret(account.tenantId, "notifications", "owner-primary"),
      ]);
      return sendHtml(response, 200, renderOwnerSettings({
        account,
        config,
        subscription: await dependencies.store.getSubscription(account.tenantId),
        csrf: session.csrf,
        saved: url.searchParams.get("saved") === "1",
        recentSignIn: signedInRecently(session),
        integrations: {
          googleAvailable: anyGoogleClient(dependencies.env),
          googleConnected,
          ownerPhoneConfigured: Boolean(ownerPhone),
          weeklyEmailAvailable: Boolean(dependencies.env.RESEND_API_KEY && dependencies.env.RESEND_FROM_EMAIL),
          directBookingAvailable: dependencies.env.DIRECT_BOOKING_BETA,
        },
      }));
    }
    if (method === "POST" && url.pathname === "/app/config") {
      const form = parseForm(await readBody(request, 64_000));
      if (!verifyOwnerCsrf(session, form.get("csrf"))) throw new HttpError(403, "Invalid CSRF token");
      await saveOwnerSettings(account, form, requestIp(request));
      return redirect(response, "/app/settings?saved=1");
    }
    if (method === "GET" && url.pathname === "/app/account/export") {
      if (member) throw new HttpError(403, "Only the owner can export the shop's data");
      const [config, calls, tasks, subscription] = await Promise.all([
        dependencies.store.getConfig(account.tenantId),
        dependencies.store.listCalls(account.tenantId, 100_000),
        dependencies.store.listCallbackTasks(account.tenantId, 100_000),
        dependencies.store.getSubscription(account.tenantId),
      ]);
      const bookings = await dependencies.store.listBookingsForTenant(account.tenantId);
      const body = JSON.stringify({
        exportedAt: dependencies.clock.now().toISOString(),
        account: { email: account.email, displayName: account.displayName, createdAt: account.createdAt },
        settings: config,
        subscription: subscription ? { status: subscription.status, currentPeriodEnd: subscription.currentPeriodEnd } : null,
        calls: calls.map((call) => ({ id: call.id, startedAt: call.startedAt, endedAt: call.endedAt, durationSeconds: call.durationSeconds, callerNumber: call.fromNumber, details: call.fields, emergency: call.emergency, outcome: call.outcome, transcript: call.transcript, consent: call.consentState })),
        callbackTasks: tasks,
        bookings,
      }, null, 2);
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="front-office-export-${dependencies.clock.now().toISOString().slice(0, 10)}.json"`,
        "content-length": Buffer.byteLength(body),
      });
      response.end(body);
      return;
    }
    if (method === "POST" && url.pathname === "/app/account/sign-out-everywhere") {
      const form = parseForm(await readBody(request, 4_000));
      if (!verifyOwnerCsrf(session, form.get("csrf"))) throw new HttpError(403, "Invalid CSRF token");
      await dependencies.store.revokeOwnerSessions(account.id, dependencies.clock.now().toISOString());
      response.setHeader("set-cookie", clearOwnerSessionCookie(dependencies.env.NODE_ENV === "production"));
      return redirect(response, "/login");
    }
    if (method === "POST" && url.pathname === "/app/account/delete") {
      if (member) throw new HttpError(403, "Only the owner can delete the shop");
      const form = parseForm(await readBody(request, 8_000));
      if (!verifyOwnerCsrf(session, form.get("csrf"))) throw new HttpError(403, "Invalid CSRF token");
      // A browser goes back to the delete card with the problem next to the field; the JSON client (and the plain
      // server-rendered settings, which has no such card) gets the status.
      const backToCard = wantsPage(request) && Boolean(await loadOwnerWebIndex());
      const refuse = (status: number, reason: string, message: string): void => {
        if (backToCard) return redirect(response, `/app/settings/data?delete=${reason}`);
        throw new HttpError(status, message);
      };
      if (form.get("confirm")?.trim().toLowerCase() !== "delete") return refuse(400, "confirm", "Type DELETE to confirm");
      // Proof it's the owner: a sign-in in the last 10 minutes (Google, Microsoft, email link or password), or the
      // account's password. An account with no password (Google, Microsoft or email link) has only the first.
      const typed = form.get("password") ?? "";
      if (isPasswordless(account.passwordHash)) {
        if (!signedInRecently(session)) return refuse(403, "signin", "For your safety, sign in again, then delete within 10 minutes.");
      } else if (typed || !signedInRecently(session)) {
        // The page showed no password box (fresh sign-in) but the 10 minutes ran out before the tap.
        if (!typed) return refuse(403, "signin", "For your safety, enter your password or sign in again.");
        if (!limiter.allow(`delete-password:${account.id}`, 10, 15 * 60_000)) return refuse(429, "slow", "Too many tries. Wait 15 minutes or sign in again.");
        if (!await verifyOwnerPassword(typed, account.passwordHash)) return refuse(403, "password", "That password isn’t right");
      }
      const subscription = await dependencies.store.getSubscription(account.tenantId);
      // Deleting cancels the plan itself, at once, before anything is deleted (walk 12-02, App Review 5.1.1(v): never
      // "cancel first", which only the browser could do). If Stripe won't cancel, nothing is deleted.
      if (subscription?.providerSubscriptionId && subscription.status !== "canceled" && !isCompStatus(subscription.status)) {
        if (!stripeClient) return refuse(503, "plan", "We couldn’t cancel your plan just now. Nothing was deleted; please try again.");
        try {
          await stripeClient.cancelNow(subscription.providerSubscriptionId);
        } catch (error) {
          log({ level: "error", event: "account_delete_cancel_failed", tenantId: account.tenantId, error: withoutNumbers(safeError(error)) });
          return refuse(502, "plan", "We couldn’t cancel your plan. Nothing was deleted; please try again.");
        }
        await dependencies.store.saveSubscription({ ...subscription, status: "canceled", updatedAt: dependencies.clock.now().toISOString() });
        log({ level: "info", event: "account_delete_cancelled_plan", tenantId: account.tenantId });
      }
      try { await pauseLiveRoute(account.tenantId); } catch (error) {
        log({ level: "error", event: "account_delete_pause_failed", tenantId: account.tenantId, error: withoutNumbers(safeError(error)) });
        return refuse(502, "line", "We couldn't disconnect your Call Otto line. Nothing was deleted; please retry.");
      }
      // Recordings before the line: a failed one leaves the number and assistant in place, so a retry starts clean.
      try { await deletionService.deleteRecordings(account.tenantId); } catch (error) {
        log({ level: "error", event: "account_delete_recordings_failed", tenantId: account.tenantId, error: withoutNumbers(safeError(error)) });
        return refuse(502, "recording", "A call recording couldn't be deleted. Your line is paused and nothing else was removed; please retry.");
      }
      // Never throws; a release that fails is logged and the number is retried by hand. It runs before the store
      // delete because that removes the record of which number to give back.
      await releaseProvisionedLine(account.tenantId);
      // Chase: any call back in flight for the shop is stopped and hung up first.
      if (chase && chaseFor(account.tenantId)) await chase.cancel({ tenantId: account.tenantId }, "the shop was deleted").catch((error) => log({ level: "error", event: "chase_cancel_failed", tenantId: account.tenantId, error: safeError(error) }));
      // Sign in with Apple (App Review 5.1.1(v)): revoke each Apple sign-in of the people this deletes, then forget the
      // tokens. Never throws; a revoke Apple refuses is logged and the deletion goes on. Unconfigured, no Apple call.
      const teamAccounts = await dependencies.store.listTeamAccounts(account.tenantId).catch(() => {
        // Teammates' Apple sign-ins can't be found; logged so support can revoke them by hand. The owner's still is.
        log({ level: "error", event: "apple_siwa_revoke_failed", tenantId: account.tenantId, step: "list_team" });
        return [];
      });
      await revokeAppleSignIns({
        store: dependencies.store, fetcher: dependencies.fetcher ?? fetch, config: appleSiwa, now: () => dependencies.clock.now(), log, tenantId: account.tenantId,
        emails: [account.email, ...teamAccounts.map((person) => person.email)],
      });
      // Google Calendar: hand the owner's and each teammate's grant back to Google too, so Call Otto leaves their
      // connected apps. Never throws; a revoke that fails is logged and the deletion goes on.
      await revokeGoogleGrants({
        store: dependencies.store, fetcher: dependencies.fetcher ?? fetch, log, tenantId: account.tenantId,
        accountIds: teamAccounts.map((person) => person.id),
      });
      await dependencies.store.deleteWorkspace(account.tenantId);
      log({ level: "warn", event: "owner_workspace_deleted", tenantId: account.tenantId });
      // The phone app lands on its own sign-in screen, saying so once (walk 12-03: the website opened in a browser
      // sheet over it). A browser keeps going to the website's goodbye.
      const secure = dependencies.env.NODE_ENV === "production";
      if (isOwnerAppRequest(request.headers["user-agent"])) {
        response.setHeader("set-cookie", [clearOwnerSessionCookie(secure), accountDeletedNoticeCookie(secure)]);
        return redirect(response, "/login");
      }
      response.setHeader("set-cookie", clearOwnerSessionCookie(secure));
      return redirect(response, "/?deleted=1");
    }
    if (method === "GET" && url.pathname === "/app/integrations/google/start") {
      const googleOAuth = clientForNewConnections(dependencies.env);
      if (!googleOAuth) throw new HttpError(503, "Google OAuth is not configured on the server");
      const cookiePath = "/app/integrations/google";
      const attempt = createGoogleOAuthAttempt(oauthAttemptKey(`${dependencies.env.SESSION_SIGNING_KEY!}:${account.id}`, googleOAuth.name), dependencies.env.NODE_ENV === "production", dependencies.clock.now().getTime(), cookiePath);
      const callback = `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/app/integrations/google/callback`;
      const authorization = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      authorization.search = new URLSearchParams({
        client_id: googleOAuth.id,
        redirect_uri: callback,
        response_type: "code",
        access_type: "offline",
        prompt: "consent",
        scope: GOOGLE_CALENDAR_SCOPES.join(" "),
        state: attempt.state,
        code_challenge: attempt.challenge,
        code_challenge_method: "S256",
      }).toString();
      response.setHeader("set-cookie", attempt.cookie);
      return redirect(response, authorization.toString());
    }
    if (method === "GET" && url.pathname === "/app/integrations/google/callback") {
      const cookiePath = "/app/integrations/google";
      const attempt = clientForAttempt(dependencies.env, `${dependencies.env.SESSION_SIGNING_KEY!}:${account.id}`, (key) => verifyGoogleOAuthAttempt(url.searchParams.get("state"), readCookie(request, "afo_google_pkce"), key, dependencies.clock.now().getTime()));
      if (!attempt) throw new HttpError(400, "Google authorization state is invalid or expired");
      const code = url.searchParams.get("code");
      if (!code) throw new HttpError(400, "Google did not return an authorization code");
      const { refreshToken, accessToken } = await exchangeGoogleCode(dependencies.env, attempt.client, code, attempt.result, "/app/integrations/google/callback");
      await dependencies.store.saveIntegrationSecret(account.tenantId, "google", member ? `refresh_token:${account.id}` : "refresh_token", encodeGoogleConnection(refreshToken, attempt.client));
      if (!member) {
        // A fresh connection: the "needs reconnecting" note goes, and Settings names the account when Google says it.
        await dependencies.store.deleteIntegrationSecret(account.tenantId, "google", GOOGLE_REVOKED_KEY);
        const label = await googleAccountLabel(accessToken);
        if (label) await dependencies.store.saveIntegrationSecret(account.tenantId, "google", GOOGLE_ACCOUNT_KEY, label);
        else await dependencies.store.deleteIntegrationSecret(account.tenantId, "google", GOOGLE_ACCOUNT_KEY);
      }
      response.setHeader("set-cookie", clearGoogleOAuthCookie(dependencies.env.NODE_ENV === "production", cookiePath));
      return redirect(response, "/app/settings");
    }
    const recordingMatch = /^\/app\/provider\/telnyx\/recordings\/(.+)$/.exec(url.pathname);
    if (method === "GET" && recordingMatch?.[1]) {
      if (!recordingClient) throw new HttpError(503, "Recordings aren’t available right now.");
      let providerCallId: string;
      try {
        providerCallId = decodeURIComponent(recordingMatch[1]);
      } catch {
        throw new HttpError(400, "Invalid recording identifier");
      }
      const call = await dependencies.store.getCallByProviderId(providerCallId);
      if (!call || call.tenantId !== account.tenantId || call.consentState === "declined") throw new HttpError(404, "Recording not found");
      // The webhook saved a recording after a remembered miss: look again.
      if (call.recordingUrl && recordingUrls.get(providerCallId)?.url === null) recordingUrls.delete(providerCallId);
      const downloadUrl = await recordingDownloadUrl(providerCallId);
      if (!downloadUrl) throw new HttpError(404, "Recording is not available yet");
      if (url.searchParams.get("stream") === "1") return streamRecording(request, response, providerCallId, downloadUrl);
      response.writeHead(302, { location: downloadUrl, "cache-control": "no-store" });
      response.end();
      return;
    }
    const deleteCallMatch = /^\/app\/calls\/([0-9a-f-]+)\/delete$/i.exec(url.pathname);
    if (method === "POST" && deleteCallMatch?.[1]) {
      const form = parseForm(await readBody(request, 16_000));
      if (!verifyOwnerCsrf(session, form.get("csrf"))) throw new HttpError(403, "Invalid CSRF token");
      if (form.get("confirm") !== "delete") throw new HttpError(400, "Deletion confirmation is required");
      const deleted = await deletionService.deleteCall(account.tenantId, deleteCallMatch[1])
        .catch(() => { throw new HttpError(502, "Provider deletion failed. The local record was retained so deletion can be retried."); });
      if (!deleted) throw new HttpError(404, "Call not found");
      return redirect(response, "/app");
    }
    const completeTaskMatch = /^\/app\/calls\/([0-9a-f-]+)\/task\/complete$/i.exec(url.pathname);
    if (method === "POST" && completeTaskMatch?.[1]) {
      const form = parseForm(await readBody(request, 8_000));
      if (!verifyOwnerCsrf(session, form.get("csrf"))) throw new HttpError(403, "Invalid CSRF token");
      const task = await ownerTaskAction(account, completeTaskMatch[1], "complete");
      return redirect(response, `/app?completed=${encodeURIComponent(task.callId)}#inbox`);
    }
    const reopenTaskMatch = /^\/app\/calls\/([0-9a-f-]+)\/task\/reopen$/i.exec(url.pathname);
    if (method === "POST" && reopenTaskMatch?.[1]) {
      const form = parseForm(await readBody(request, 8_000));
      if (!verifyOwnerCsrf(session, form.get("csrf"))) throw new HttpError(403, "Invalid CSRF token");
      const task = await ownerTaskAction(account, reopenTaskMatch[1], "reopen");
      return redirect(response, `/app?call=${encodeURIComponent(task.callId)}#inbox`);
    }
    const snoozeTaskMatch = /^\/app\/calls\/([0-9a-f-]+)\/task\/snooze$/i.exec(url.pathname);
    if (method === "POST" && snoozeTaskMatch?.[1]) {
      const form = parseForm(await readBody(request, 8_000));
      if (!verifyOwnerCsrf(session, form.get("csrf"))) throw new HttpError(403, "Invalid CSRF token");
      await ownerTaskAction(account, snoozeTaskMatch[1], "snooze", Number(form.get("minutes")));
      return redirect(response, "/app#inbox");
    }
    const callMatch = /^\/app\/calls\/([0-9a-f-]+)$/i.exec(url.pathname);
    if (method === "GET" && callMatch?.[1]) {
      const call = await dependencies.store.getCall(callMatch[1]);
      if (!call || call.tenantId !== account.tenantId) throw new HttpError(404, "Call not found");
      const [config, booking, callbackTask, events, notifications] = await Promise.all([
        dependencies.store.getConfig(call.tenantId),
        dependencies.store.getBookingForCall(call.id),
        dependencies.store.getCallbackTaskForCall(call.id),
        dependencies.store.listToolEvents(call.id),
        dependencies.store.listNotifications(call.id),
      ]);
      const recordingUrl = call.recordingUrl?.startsWith("https://") ? call.recordingUrl.replace("/admin/provider/", "/app/provider/") : null;
      const path = buildCallPath({ call, events, booking, callbackTask, notifications, now: dependencies.clock.now(), off: hiddenCallPathSteps(config) });
      return sendHtml(response, 200, renderOwnerCallRecord({ account, config, call, booking, callbackTask, notifications, recordingUrl, csrf: session.csrf, canDelete: !member, path }));
    }
    const callPathMatch = /^\/app\/calls\/([0-9a-f-]+)\/path$/i.exec(url.pathname);
    if (method === "GET" && callPathMatch?.[1]) {
      if (!limiter.allow(`call-path:${account.id}:${callPathMatch[1]}`, 90, 60_000)) throw new HttpError(429, "Too many requests");
      const call = await dependencies.store.getCall(callPathMatch[1]);
      if (!call || call.tenantId !== account.tenantId) throw new HttpError(404, "Call not found");
      const path = await callPathFor(call);
      response.setHeader("cache-control", "no-store");
      return sendJson(response, 200, path ? { live: path.live, done: path.done, html: renderCallPath(call.id, path) } : { live: false, done: 0, html: "" });
    }
    throw new HttpError(404, "Not found");
  }

  // ---- Meta ad conversions (meta-conversions.ts) -----------------------------------------------------------------
  /**
   * Where a new shop signed up, for Meta: an app sign-up is only marked "app" (never sent), a web sign-up keeps Meta's
   * browser ids, IP and user agent for the server event. Under Global Privacy Control nothing is stored at all, so
   * nothing is ever sent. Off without META_PIXEL_ID. A failure here never stops a sign-up.
   */
  async function recordMetaAttribution(request: IncomingMessage, form: URLSearchParams, tenantId: string, ip: string): Promise<void> {
    if (!dependencies.env.META_PIXEL_ID || prefersNoTracking(request, form)) return;
    const at = dependencies.clock.now().toISOString();
    const userAgent = String(request.headers["user-agent"] ?? "").slice(0, 500);
    const record: MetaAttribution = isOwnerAppRequest(userAgent)
      ? { origin: "app", at }
      : { origin: "web", at, ...metaBrowserIds(request), ...(ip !== "unknown" ? { ip } : {}), ...(userAgent ? { userAgent } : {}) };
    await dependencies.store.saveIntegrationSecret(tenantId, META_PROVIDER, META_ATTRIBUTION_KEY, JSON.stringify(record))
      .catch((error) => log({ level: "warn", event: "meta_attribution_save_failed", tenantId, error: safeError(error) }));
  }

  async function metaAttribution(tenantId: string): Promise<MetaAttribution | null> {
    return parseAttribution(await dependencies.store.getIntegrationSecret(tenantId, META_PROVIDER, META_ATTRIBUTION_KEY).catch(() => null));
  }

  /** What the plan is worth to Meta: its monthly price. */
  async function planValue(tenantId: string): Promise<{ value: number; currency: string }> {
    const config = await dependencies.store.getConfig(tenantId);
    return { value: Math.round(config.flatMonthlyPriceCents) / 100, currency: "USD" };
  }

  /**
   * The web card step's success page: the Subscribe for the browser pixel, or null. Only a web sign-up (never the app,
   * never under GPC), only in a browser, and only for a Checkout Session Stripe says is this shop's and complete.
   */
  async function checkoutPixel(request: IncomingMessage, account: OwnerAccount, sessionId: string | null): Promise<MetaSubscribe | null> {
    if (!dependencies.env.META_PIXEL_ID || prefersNoTracking(request) || isOwnerAppRequest(request.headers["user-agent"])) return null;
    if (!sessionId || !/^cs_[A-Za-z0-9_]{6,200}$/.test(sessionId)) return null;
    if ((await metaAttribution(account.tenantId))?.origin !== "web") return null;
    const status = (await dependencies.store.getSubscription(account.tenantId))?.status;
    if (!stripeClient || status === "creator" || isCompStatus(status)) return null;
    const checkout = await stripeClient.retrieveCheckoutSession(sessionId).catch(() => null);
    if (!checkout || checkout.tenantId !== account.tenantId || checkout.status !== "complete") return null;
    // Counted once per shop: after the server's Subscribe went (a day's grace for this same return), no second one.
    const sentAt = await dependencies.store.getIntegrationSecret(account.tenantId, META_PROVIDER, META_SUBSCRIBE_SENT_KEY);
    if (sentAt && dependencies.clock.now().getTime() - Date.parse(sentAt) > 24 * 60 * 60_000) return null;
    return { ...await planValue(account.tenantId), eventId: metaEventId(account.tenantId) };
  }

  /**
   * The server half of the Subscribe: once per shop, on a completed plan checkout from a web sign-up that left its
   * attribution (so never an app sign-up, a checkout paid through the app's Safari handoff, or a GPC browser). The event
   * is saved as pending first, then sent (flushMetaSubscribe), so a failure or a restart never loses it. Never awaited
   * by the webhook; logs carry no email, phone or token.
   */
  async function queueMetaSubscribe(event: StripeEvent): Promise<void> {
    if (!dependencies.env.META_PIXEL_ID || !dependencies.env.META_CAPI_TOKEN || event.type !== "checkout.session.completed") return;
    const session = event.data.object as { id?: unknown; mode?: unknown; status?: unknown; client_reference_id?: unknown; success_url?: unknown };
    const tenantId = typeof session.client_reference_id === "string" ? session.client_reference_id : null;
    if (!tenantId || typeof session.id !== "string" || session.mode !== "subscription" || session.status !== "complete") return;
    const skip = (reason: string) => log({ level: "info", event: "meta_conversion_skipped", tenantId, reason });
    if (typeof session.success_url === "string" && new URL(session.success_url, "https://x.invalid").pathname.startsWith("/handoff")) return skip("app_checkout");
    const attribution = await metaAttribution(tenantId);
    if (!attribution) return skip("no_attribution");
    if (attribution.origin !== "web") return skip("app_signup");
    const status = (await dependencies.store.getSubscription(tenantId))?.status;
    if (status !== "active" && status !== "trialing") return skip("not_paying");
    const account = await dependencies.store.getOwnerAccountByTenant(tenantId);
    if (!account) return skip("no_account");
    await dependencies.store.withLock(`meta-subscribe:${tenantId}`, async () => {
      // One per shop: a shop already sent, or with one waiting, gets no second.
      if (await dependencies.store.getIntegrationSecret(tenantId, META_PROVIDER, META_SUBSCRIBE_SENT_KEY)) return skip("already_sent");
      if (await dependencies.store.getIntegrationSecret(tenantId, META_PROVIDER, META_SUBSCRIBE_PENDING_KEY)) return;
      const metaEvent = subscribeEvent({
        eventId: metaEventId(tenantId),
        eventTime: typeof event.created === "number" ? event.created : Math.floor(dependencies.clock.now().getTime() / 1_000),
        sourceUrl: `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/signup`,
        email: account.email,
        tenantId,
        ...await planValue(tenantId),
        attribution,
      });
      await dependencies.store.saveIntegrationSecret(tenantId, META_PROVIDER, META_SUBSCRIBE_PENDING_KEY, JSON.stringify({ event: metaEvent, tries: 0 }));
    });
  }

  /**
   * Sends the shop's pending Subscribe, if any: after the checkout that queued it, and again on each later Stripe event
   * for the shop (Stripe sends several around a sign-up, then one a month) until Meta takes it or it has been tried
   * META_MAX_SEND_ROUNDS times. Marked sent only once Meta answered 2xx; a 4xx other than 429 is final. The lock is held
   * only to read and to record, never across Meta's answer, so an outage never ties up the store; two sends that overlap
   * carry the same event_id, which Meta keeps once.
   */
  async function flushMetaSubscribe(tenantId: string): Promise<void> {
    const pixelId = dependencies.env.META_PIXEL_ID;
    const token = dependencies.env.META_CAPI_TOKEN;
    if (!pixelId || !token) return;
    const lock = `meta-subscribe:${tenantId}`;
    const pending = await dependencies.store.withLock(lock, async () => {
      const saved = await dependencies.store.getIntegrationSecret(tenantId, META_PROVIDER, META_SUBSCRIBE_PENDING_KEY);
      if (!saved) return null;
      if (await dependencies.store.getIntegrationSecret(tenantId, META_PROVIDER, META_SUBSCRIBE_SENT_KEY)) {
        await dependencies.store.deleteIntegrationSecret(tenantId, META_PROVIDER, META_SUBSCRIBE_PENDING_KEY);
        return null;
      }
      try { return JSON.parse(saved) as { event: Record<string, unknown>; tries: number }; } catch {
        await dependencies.store.deleteIntegrationSecret(tenantId, META_PROVIDER, META_SUBSCRIBE_PENDING_KEY);
        return null;
      }
    });
    if (!pending) return;
    let metaStatus = 0;
    for (const wait of META_RETRY_WAITS_MS) {
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait).unref());
      metaStatus = await sendMetaEvent({ fetcher: dependencies.fetcher ?? fetch, pixelId, token, version: dependencies.env.META_GRAPH_API_VERSION, event: pending.event }).catch(() => 0);
      if ((metaStatus >= 200 && metaStatus < 300) || !(metaStatus === 0 || metaStatus === 429 || metaStatus >= 500)) break;
    }
    await dependencies.store.withLock(lock, async () => {
      // Another send finished first: it recorded the outcome.
      if (await dependencies.store.getIntegrationSecret(tenantId, META_PROVIDER, META_SUBSCRIBE_SENT_KEY)) return;
      const tries = pending.tries + 1;
      if (metaStatus >= 200 && metaStatus < 300) {
        await dependencies.store.saveIntegrationSecret(tenantId, META_PROVIDER, META_SUBSCRIBE_SENT_KEY, dependencies.clock.now().toISOString());
        await dependencies.store.deleteIntegrationSecret(tenantId, META_PROVIDER, META_SUBSCRIBE_PENDING_KEY);
        log({ level: "info", event: "meta_conversion_sent", tenantId, status: metaStatus, tries });
      } else if ((metaStatus !== 0 && metaStatus !== 429 && metaStatus < 500) || tries >= META_MAX_SEND_ROUNDS) {
        await dependencies.store.deleteIntegrationSecret(tenantId, META_PROVIDER, META_SUBSCRIBE_PENDING_KEY);
        log({ level: "warn", event: "meta_conversion_dropped", tenantId, status: metaStatus, tries });
      } else {
        await dependencies.store.saveIntegrationSecret(tenantId, META_PROVIDER, META_SUBSCRIBE_PENDING_KEY, JSON.stringify({ ...pending, tries }));
        log({ level: "warn", event: "meta_conversion_failed", tenantId, status: metaStatus, tries });
      }
    });
  }

  /** Stripe Checkout for this shop, or where to go instead (already paid, payment processing, fix billing). */
  async function startCheckout(account: OwnerAccount, returnTo: "start" | "app", planChoice?: PlanId, unlimitedChoice?: boolean, returns?: { successUrl: string; cancelUrl: string }): Promise<string> {
    if (!stripeClient) throw new HttpError(503, "Checkout is not configured yet");
    // Same lock as the billing webhook, so a payment cannot land between this read and a new session.
    return dependencies.store.withLock(`billing:${account.tenantId}`, async () => {
      const subscription = await dependencies.store.getSubscription(account.tenantId);
      const app = `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/app${returnTo === "start" ? "/start" : ""}`;
      if (hasPlanAccess(subscription?.status)) return app;
      if (subscription?.providerCustomerId && (subscription.status === "past_due" || subscription.status === "unpaid")) {
        // Fix payment on the existing subscription instead of starting a second one.
        return stripeClient.createPortal(subscription.providerCustomerId, `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/app/settings/plan?billing=back`)
          .catch(() => { throw new HttpError(502, "Billing could not be opened. Please retry; your subscription has not changed."); });
      }
      // Any other live subscription (e.g. a first payment still processing) blocks a second one.
      if (subscription?.providerSubscriptionId && subscription.status !== "canceled") return `${app}?checkout=processing`;
      // No card step for a shop with no mobile on file (an account made before the mobile was required).
      if (!await dependencies.store.getIntegrationSecret(account.tenantId, "notifications", "owner-primary")) throw new HttpError(409, CHECKOUT_PHONE_FIRST);
      let config = await dependencies.store.getConfig(account.tenantId);
      // Only a shop that already has the add-on can keep it through checkout; nobody can add it.
      if (unlimitedChoice === true && config.unlimitedCalls !== true) throw new HttpError(409, ADDON_RETIRED);
      const plan = pickPlan(plans, planChoice ?? config.planId);
      const unlimited = wantsUnlimited(plan, unlimitedChoice ?? config.unlimitedCalls === true);
      if (!isOnPlan(config, plan, unlimited)) {
        // Remember the pick, so the card screen shows it again and the dashboard shows the right price.
        config = await dependencies.store.withLock(`config:${account.tenantId}`, async () => {
          const next = onPlan(await dependencies.store.getConfig(account.tenantId), plan, unlimited);
          await dependencies.store.saveConfig(next);
          return next;
        });
      }
      // Review #173: a new purchase only once Stripe charges what the page shows (paying, past-due and processing
      // shops were sent on above, ungated, so nobody is kept from paying a bill they already have).
      await requireMatchingPrices(chargedPrices(plan, unlimited));
      // The open session is reused only for the same plan and Unlimited choice, at the same Stripe prices, coupon and
      // trial (round 2: a session made before a price change was handed back after the new price was checked).
      const addOns = `${plan.id}${unlimited ? "+unlimited" : ""}`;
      // The app's opening returns to its own pages (with that opening's state), so its session is never handed to the web
      // card step or another opening, nor theirs to it.
      const charges = [plan.priceId ?? "", unlimited ? plan.unlimited?.priceId ?? "" : "", couponId ?? "", String(trialDays), ...(returns ? [`${returns.successUrl}|${returns.cancelUrl}`] : [])].join("|");
      const now = dependencies.clock.now();
      const savedOpen = await dependencies.store.getIntegrationSecret(account.tenantId, "stripe", "open_checkout");
      const open = savedOpen ? JSON.parse(savedOpen) as { id: string; url: string; expiresAt: string; addOns: string; charges?: string } : null;
      if (open) {
        // One payable Checkout Session per shop. The 60 s margin only decides whether a matching one is reused; any
        // other earlier session is expired before a new one is made, however little time it has left (round 3: one
        // with under a minute to go could still be paid at its old price while the new one was open).
        if (open.addOns === addOns && open.charges === charges && Date.parse(open.expiresAt) > now.getTime() + 60_000) return open.url;
        const expired = await stripeClient.expireCheckout(open.id).catch(() => { throw new HttpError(502, "Checkout could not be updated. Please retry."); });
        if (expired === "complete") return `${app}?checkout=processing`;
      }
      const base = dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "");
      const request = {
        tenantId: account.tenantId,
        email: account.email,
        customerId: subscription?.providerCustomerId ?? null,
        // Stripe fills in the session id, so the return page can confirm payment without waiting for the webhook.
        successUrl: returns?.successUrl ?? (returnTo === "start" ? `${base}/app/start?checkout=success&session_id={CHECKOUT_SESSION_ID}` : `${base}/app?checkout=success`),
        cancelUrl: returns?.cancelUrl ?? (returnTo === "start" ? `${base}/app/start?checkout=cancelled` : `${base}/app?checkout=cancelled`),
        trialDays,
        plan: plan.id,
        unlimited,
        couponId,
        submitMessage: planCharge(plan, config.timezone, unlimited),
      };
      // Each checkout attempt has its own idempotency key, stored with exactly what it sends (round 4: Solo, Team, then
      // Solo again in one half hour reused the first key with another expires_at, and Stripe refused it). Only a retry
      // that sends exactly the same request, before that attempt's session would expire, reuses the key; any change, or
      // an attempt too close to its expiry, gets a new one.
      const sent = createHash("sha256").update(JSON.stringify({ ...request, addOns, charges })).digest("hex");
      const savedAttempt = await dependencies.store.getIntegrationSecret(account.tenantId, "stripe", "checkout_attempt");
      const previous = savedAttempt ? JSON.parse(savedAttempt) as { id?: string; sent?: string; createdAt?: number; expiresAt?: number; done?: boolean } : null;
      // Round 5: an attempt expires 35 minutes after it is made (Stripe's minimum is 30), and is retried under its key
      // only within a minute of being made, so a retry never sends an expires_at under Stripe's minimum. An attempt that
      // already made its session is spent: that session was reused above, or expired.
      const freshAttempt = () => ({ id: randomUUID(), sent, createdAt: now.getTime(), expiresAt: Math.floor(now.getTime() / 1_000) + 35 * 60 });
      let attempt = previous?.id && previous.done !== true && previous.sent === sent && typeof previous.createdAt === "number" && typeof previous.expiresAt === "number" && now.getTime() - previous.createdAt <= 60_000
        ? { id: previous.id, sent, createdAt: previous.createdAt, expiresAt: previous.expiresAt }
        : freshAttempt();
      await dependencies.store.saveIntegrationSecret(account.tenantId, "stripe", "checkout_attempt", JSON.stringify(attempt));
      const send = (current: typeof attempt) => stripeClient.createCheckout({ ...request, idempotencyKey: `checkout:${account.tenantId}:${current.id}`, now, expiresAt: current.expiresAt });
      const created = await send(attempt).catch(async (error: unknown) => {
        // Stripe refused the expires_at (too soon, or a clock that drifted): a fresh attempt, once.
        if (!(error instanceof Error && /HTTP 400/.test(error.message) && /expires_at/i.test(error.message))) throw error;
        attempt = freshAttempt();
        await dependencies.store.saveIntegrationSecret(account.tenantId, "stripe", "checkout_attempt", JSON.stringify(attempt));
        return send(attempt);
      });
      await dependencies.store.saveIntegrationSecret(account.tenantId, "stripe", "open_checkout", JSON.stringify({ ...created, addOns, charges, attempt: attempt.id }));
      await dependencies.store.saveIntegrationSecret(account.tenantId, "stripe", "checkout_attempt", JSON.stringify({ ...attempt, done: true }));
      return created.url;
    });
  }

  /**
   * The owner is back from Stripe: read the finished session and its subscription straight from
   * the API, so the line can turn on now instead of waiting for the webhook. The webhook still
   * lands later and reconciles the same record.
   */
  /** The shop's open Stripe Checkout Session id, if one is on file. */
  async function openCheckoutId(tenantId: string): Promise<string | null> {
    const saved = await dependencies.store.getIntegrationSecret(tenantId, "stripe", "open_checkout");
    if (!saved) return null;
    try { const id = (JSON.parse(saved) as { id?: unknown }).id; return typeof id === "string" ? id : null; } catch { return null; }
  }

  async function confirmCheckout(account: OwnerAccount, sessionId: string): Promise<void> {
    if (!stripeClient) return;
    // Paid already, or complimentary (never read from or written by Stripe).
    if (hasPlanAccess((await dependencies.store.getSubscription(account.tenantId))?.status)) return;
    const checkout = await stripeClient.retrieveCheckoutSession(sessionId).catch((error) => {
      log({ level: "warn", event: "checkout_return_lookup_failed", tenantId: account.tenantId, error: safeError(error) });
      return null;
    });
    if (!checkout) return;
    if (checkout.tenantId !== account.tenantId) throw new HttpError(400, "That checkout belongs to a different account");
    if (checkout.status !== "complete" || !checkout.subscriptionId) return;
    const subscriptionId = checkout.subscriptionId;
    await dependencies.store.withLock(`billing:${account.tenantId}`, async () => {
      const existing = await dependencies.store.getSubscription(account.tenantId);
      if (hasPlanAccess(existing?.status)) return;
      const live = await stripeClient.retrieveSubscription(subscriptionId)
        .catch(() => { throw new HttpError(502, "We couldn’t confirm your card with Stripe just now. Try again in a moment."); });
      if (live.tenantId && live.tenantId !== account.tenantId) throw new HttpError(400, "That subscription belongs to a different account");
      if (!stripeClient.hasPlanPrice(live.priceIds)) return;
      await syncPlan(account.tenantId, live);
      const now = dependencies.clock.now().toISOString();
      await dependencies.store.saveSubscription({
        tenantId: account.tenantId,
        providerCustomerId: live.customer ?? existing?.providerCustomerId ?? null,
        providerSubscriptionId: live.id,
        status: live.status,
        currentPeriodEnd: live.currentPeriodEnd ?? existing?.currentPeriodEnd ?? null,
        providerEventCreatedAt: now,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      if (isPaidStatus(live.status)) {
        await dependencies.store.deleteIntegrationSecret(account.tenantId, "stripe", "open_checkout");
        // The card was charged in this checkout (no trial): that is the first successful charge.
        if (checkout.paymentStatus === "paid") await recordFirstPaid(dependencies.store, account.tenantId, now);
        telemetry.capture("checkout_completed", account.tenantId, account.tenantId, { source: "return" });
      }
    });
  }

  /** A paying subscription that a plan change would bill in Stripe now. */
  function liveSubscription(subscription: SubscriptionRecord | null): subscription is SubscriptionRecord & { providerSubscriptionId: string } {
    return Boolean(subscription?.providerSubscriptionId && subscription.status !== "canceled");
  }

  /**
   * What moving to this plan (Unlimited on or off) costs: the new monthly price and what is charged, or credited,
   * today. A paying shop's amount is Stripe's own invoice preview at prorationDate; if Stripe refuses the preview,
   * a local estimate stands in and is marked estimated (the app says "about"). Nothing is written anywhere.
   */
  async function quoteChange(account: OwnerAccount, plan: Plan, unlimitedAsked: boolean, prorationDate?: number): Promise<BillingQuote> {
    const [subscription, config] = await Promise.all([dependencies.store.getSubscription(account.tenantId), dependencies.store.getConfig(account.tenantId)]);
    if (unlimitedAsked && config.unlimitedCalls !== true) throw new HttpError(409, ADDON_RETIRED);
    if (unlimitedAsked && !plan.unlimited) throw new HttpError(409, plan.sold ? `${ADDON_NAME} isn’t available on this plan yet.` : `${ADDON_NAME} isn’t available on ${plan.label}. Switch to Solo, Team or Fleet to add it.`);
    const unlimited = wantsUnlimited(plan, unlimitedAsked);
    const current = billedPlan(known, config, { live: liveSubscription(subscription) });
    // Taking the add-on off on the same plan keeps the plan item and its price (round 4): priced and charged that way.
    const keepPlan = isAddOnRemoval(config, plan, unlimited);
    const base = { plan: plan.id, unlimited, monthlyCents: keepPlan ? monthlyCents(current, false) : monthlyCents(plan, unlimited), renewsAt: subscription?.currentPeriodEnd ?? null };
    const noChange = isOnPlan(config, plan, unlimited);
    if (noChange || !liveSubscription(subscription) || !stripeClient) return { ...base, live: liveSubscription(subscription), noChange, todayCents: 0, creditCents: 0, estimated: false, prorationDate: null };
    const date = prorationDate ?? Math.floor(dependencies.clock.now().getTime() / 1_000);
    try {
      const preview = await stripeClient.previewChange(subscription.providerSubscriptionId, plan.id, { unlimited, prorationDate: date, keepPlan });
      return { ...base, live: true, noChange: preview.noChange, todayCents: preview.chargeCents, creditCents: preview.creditCents, estimated: false, prorationDate: date };
    } catch (error) {
      log({ level: "warn", event: "plan_preview_failed", tenantId: account.tenantId, error: safeError(error) });
      // The estimate covers the plan and the boost only: with call recordings on, the recordings item moves to the new
      // tier too, so nothing is priced (or charged) without Stripe's own preview.
      if (callRecordingOn(config)) throw new HttpError(503, "We couldn’t price this change just now. Nothing was charged. Try again in a minute.");
      const periodEnd = subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd) : addOneMonth(dependencies.clock.now());
      const periodStart = oneMonthBefore(periodEnd);
      const change = prorationEstimateCents({ fromMonthlyCents: monthlyCents(current, config.unlimitedCalls === true), toMonthlyCents: base.monthlyCents, periodStart, periodEnd, at: new Date(date * 1_000) });
      return { ...base, live: true, noChange: false, todayCents: Math.max(0, change), creditCents: Math.max(0, -change), estimated: true, prorationDate: date };
    }
  }

  /**
   * The owner confirmed a plan or Unlimited change. Before paying it is just remembered. A paying shop must send
   * the quote it was shown: the server previews again at the same proration date and writes to Stripe only if
   * the amount still matches, so the card is charged exactly what the owner agreed to, once.
   */
  async function applyChange(account: OwnerAccount, plan: Plan, unlimitedAsked: boolean, confirm: ConfirmedQuote | null): Promise<void> {
    await dependencies.store.withLock(`billing:${account.tenantId}`, async () => {
      const [subscription, config] = await Promise.all([dependencies.store.getSubscription(account.tenantId), dependencies.store.getConfig(account.tenantId)]);
      if (unlimitedAsked && config.unlimitedCalls !== true) throw new HttpError(409, ADDON_RETIRED);
      if (unlimitedAsked && !plan.unlimited) throw new HttpError(409, plan.sold ? `${ADDON_NAME} isn’t available on this plan yet.` : `${ADDON_NAME} isn’t available on ${plan.label}. Switch to Solo, Team or Fleet to add it.`);
      const unlimited = wantsUnlimited(plan, unlimitedAsked);
      if (isOnPlan(config, plan, unlimited)) return;
      // Turning the add-on off also voids an unpaid checkout that still includes it, so an old tab can't buy it back.
      if (config.unlimitedCalls === true && !unlimited) await expireAddOnCheckout(account.tenantId);
      const live = liveSubscription(subscription);
      let addOnItems: UnlimitedItem[] | null = null;
      if (live) {
        if (!stripeClient) throw new HttpError(503, "Plan changes aren’t available yet");
        if (!confirm) throw new HttpError(409, "Check the price first. Nothing was charged.");
        // Only the prices this change adds or replaces (round 3): taking the add-on off checks nothing.
        await requireMatchingPrices(changedPrices(config, plan, unlimited));
        const nowSeconds = Math.floor(dependencies.clock.now().getTime() / 1_000);
        if (confirm.prorationDate > nowSeconds + 60 || confirm.prorationDate < nowSeconds - 20 * 60) throw new HttpError(409, "That price is out of date. Check the new price. Nothing was charged.");
        const fresh = await quoteChange(account, plan, unlimitedAsked, confirm.prorationDate);
        if (fresh.estimated !== confirm.estimated || fresh.todayCents !== confirm.todayCents || fresh.creditCents !== confirm.creditCents) {
          throw new HttpError(409, "The price changed. Check the new price. Nothing was charged.");
        }
        addOnItems = (await stripeClient.changePlan(subscription.providerSubscriptionId, plan.id, { unlimited, prorationDate: confirm.prorationDate, keepPlan: isAddOnRemoval(config, plan, unlimited) }).catch((error) => {
          log({ level: "error", event: "plan_change_failed", tenantId: account.tenantId, plan: plan.id, unlimited, error: safeError(error) });
          throw new HttpError(502, "Your plan couldn’t be changed just now. Nothing was changed; please try again.");
        })).addOnItems;
      }
      await dependencies.store.withLock(`config:${account.tenantId}`, async () => {
        const fresh = await dependencies.store.getConfig(account.tenantId);
        // Taking the add-on off keeps the saved amount: the plan item stayed on its price (a $49.99 shop stays $49.99).
        const next = onPlan(fresh, plan, unlimited);
        await dependencies.store.saveConfig(isAddOnRemoval(config, plan, unlimited) ? { ...next, flatMonthlyPriceCents: fresh.flatMonthlyPriceCents } : next);
      });
      if (live) await observeOwnChange(account.tenantId, unlimited, addOnItems);
      // A plan in another tier: the recordings add-on moves to that tier's price.
      // Taking the add-on off on the same plan touches nothing but the add-on item (round 5): no recordings settlement.
      if (live && !isAddOnRemoval(config, plan, unlimited)) await settleRecordings(account.tenantId).catch((error: unknown) => log({ level: "error", event: "recordings_settle_failed", tenantId: account.tenantId, error: safeError(error) }));
      log({ level: "info", event: "plan_changed", tenantId: account.tenantId, from: config.planId ?? "solo", to: plan.id, unlimited });
      telemetry.capture("plan_changed", account.id, account.tenantId, { from: config.planId ?? "solo", to: plan.id, unlimited });
    });
  }

  /** The top line of Plan and billing: what was last paid and what the next bill is, from Stripe. Read only. */
  async function billingSummary(account: OwnerAccount): Promise<{ lastPaid: { amountCents: number; paidAt: string } | null; next: { amountCents: number; at: string } | null; endsAt: string | null; monthlyCents: number }> {
    const [subscription, config] = await Promise.all([dependencies.store.getSubscription(account.tenantId), dependencies.store.getConfig(account.tenantId)]);
    const monthly = monthlyCents(billedPlan(known, config, { live: liveSubscription(subscription) }), config.unlimitedCalls === true);
    if (!stripeClient || !liveSubscription(subscription) || isCompStatus(subscription.status)) return { lastPaid: null, next: null, endsAt: null, monthlyCents: monthly };
    const read = await stripeClient.billingSummary(subscription.providerSubscriptionId).catch((error) => {
      log({ level: "warn", event: "billing_summary_failed", tenantId: account.tenantId, error: safeError(error) });
      return { lastPaid: null, next: null, endsAt: null };
    });
    // Only Stripe's own preview names a next bill; never invent one (a cancelling plan has none).
    const at = read.next ? read.next.at ?? subscription.currentPeriodEnd : null;
    return { lastPaid: read.lastPaid, next: read.next && at ? { amountCents: read.next.amountCents, at } : null, endsAt: read.endsAt, monthlyCents: monthly };
  }

  /** The Stripe subscription a card or cancel change applies to, or the one-line reason there is none. */
  async function billedSubscription(account: OwnerAccount): Promise<{ client: StripeBillingClient; subscriptionId: string; customerId: string }> {
    const subscription = await dependencies.store.getSubscription(account.tenantId);
    if (isCompStatus(subscription?.status)) throw new HttpError(409, "This is a complimentary account. There’s no billing to manage.");
    if (!stripeClient || !liveSubscription(subscription) || !subscription.providerCustomerId) throw new HttpError(409, "There’s no paid plan to manage yet.");
    return { client: stripeClient, subscriptionId: subscription.providerSubscriptionId, customerId: subscription.providerCustomerId };
  }

  /** Card on file and past bills, for Plan and billing. Read only; a refused read shows nothing. */
  /** cardUnknown: Stripe refused a card read, so "No card on file" would be a guess; the page says it couldn't load instead. */
  async function billingDetails(account: OwnerAccount): Promise<{ card: CardOnFile | null; invoices: BillLine[]; cardChange: "embedded" | "hosted" | null; cardUnknown?: true }> {
    const subscription = await dependencies.store.getSubscription(account.tenantId);
    if (!stripeClient || isCompStatus(subscription?.status) || !liveSubscription(subscription) || !subscription.providerCustomerId) return { card: null, invoices: [], cardChange: null };
    const read = await stripeClient.paymentDetails(subscription.providerCustomerId, subscription.providerSubscriptionId).catch((error) => {
      log({ level: "warn", event: "billing_details_failed", tenantId: account.tenantId, error: safeError(error) });
      return { card: null, invoices: [], cardReadErrors: [safeError(error)] };
    });
    // A refused read names Stripe's reason (a restricted key missing "PaymentMethods: Read" shows up here).
    if (read.cardReadErrors.length) log({ level: "warn", event: "billing_card_read_failed", tenantId: account.tenantId, errors: read.cardReadErrors.slice(0, 4).map((message) => message.slice(0, 240)) });
    return { card: read.card, invoices: read.invoices, cardChange: dependencies.env.STRIPE_PUBLISHABLE_KEY ? "embedded" : "hosted", ...(!read.card && read.cardReadErrors.length ? { cardUnknown: true as const } : {}) };
  }

  /**
   * Start a card change: Stripe's embedded form on our page when a publishable key is set and Stripe agrees,
   * otherwise Stripe's own card page, which sends the owner back to Plan and billing by itself. Charges nothing.
   */
  async function startCardChange(account: OwnerAccount, hosted: boolean, planPage: "/app/settings/plan" | "/app/sheet/billing"): Promise<{ mode: "embedded"; clientSecret: string; publishableKey: string; uiMode: "embedded" | "embedded_page" } | { mode: "hosted"; url: string }> {
    const { client, customerId } = await billedSubscription(account);
    const base = dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "");
    const publishableKey = dependencies.env.STRIPE_PUBLISHABLE_KEY;
    if (publishableKey && !hosted) {
      const embedded = await client.createCardSetup({ customerId, tenantId: account.tenantId, returnUrl: `${base}${planPage}?card=done&session_id={CHECKOUT_SESSION_ID}` }).catch((error) => {
        log({ level: "warn", event: "card_setup_embedded_failed", tenantId: account.tenantId, error: safeError(error) });
        return null;
      });
      if (embedded) return { mode: "embedded", clientSecret: embedded.clientSecret, publishableKey, uiMode: embedded.uiMode };
    }
    const url = await client.createCardUpdatePortal(customerId, `${base}${planPage}`, `${base}${planPage}?card=back`).catch((error) => {
      log({ level: "warn", event: "card_update_page_failed", tenantId: account.tenantId, error: safeError(error) });
      return null;
    });
    if (!url) throw new HttpError(502, "We couldn’t open the card form. Nothing changed. Try again in a minute.");
    return { mode: "hosted", url };
  }

  /** The card a finished setup session saved becomes the one the subscription and the customer pay with. */
  async function finishCardChange(account: OwnerAccount, sessionId: string): Promise<void> {
    const { client, subscriptionId, customerId } = await billedSubscription(account);
    const setup = await client.retrieveCardSetup(sessionId).catch((error) => {
      log({ level: "warn", event: "card_setup_lookup_failed", tenantId: account.tenantId, error: safeError(error) });
      throw new HttpError(502, "We couldn’t check the new card. Try again in a minute.");
    });
    if (!setup.isCardUpdate || setup.tenantId !== account.tenantId || (setup.customerId && setup.customerId !== customerId)) throw new HttpError(403, "That card form belongs to another account.");
    if (!setup.paymentMethodId) throw new HttpError(409, "The new card isn’t saved yet. Finish the form, then try again.");
    await dependencies.store.withLock(`billing:${account.tenantId}`, async () => {
      // A late or repeated completion (the webhook after the page, or an older form after a newer one) never puts back
      // an older card: a card saved after this one already paying wins.
      const current = await client.currentDefaultCards(customerId, subscriptionId).catch(() => null);
      const paying = current?.subscription ?? null;
      if (paying && paying.id !== setup.paymentMethodId && setup.paymentMethodCreated !== null && paying.created > setup.paymentMethodCreated) {
        log({ level: "info", event: "card_change_superseded", tenantId: account.tenantId });
        return;
      }
      const result = await client.setDefaultCard({ customerId, subscriptionId, paymentMethodId: setup.paymentMethodId! }).catch((error) => {
        log({ level: "error", event: "card_default_update_failed", tenantId: account.tenantId, error: safeError(error) });
        throw new HttpError(502, "Your new card is saved, but we couldn’t switch to it. Try again in a minute.");
      });
      if (!result.customerUpdated) log({ level: "warn", event: "card_customer_default_failed", tenantId: account.tenantId });
    });
  }

  /**
   * Back from Stripe's own card page: it saves the new card as the customer's default only, so the subscription (which
   * may carry its own older default) is switched to it here. Only ever moves to a card saved later than the one paying.
   */
  async function syncHostedCard(account: OwnerAccount): Promise<void> {
    const { client, subscriptionId, customerId } = await billedSubscription(account);
    await dependencies.store.withLock(`billing:${account.tenantId}`, async () => {
      const current = await client.currentDefaultCards(customerId, subscriptionId);
      const saved = current.customer;
      if (!saved || saved.id === current.subscription?.id) return;
      if (current.subscription && current.subscription.created > saved.created) return;
      await client.setSubscriptionCard(subscriptionId, saved.id);
      log({ level: "info", event: "card_hosted_synced", tenantId: account.tenantId });
    }).catch((error) => {
      if (error instanceof HttpError) throw error;
      log({ level: "error", event: "card_hosted_sync_failed", tenantId: account.tenantId, error: safeError(error) });
      throw new HttpError(502, "Your new card is saved, but we couldn’t switch to it. Try again in a minute.");
    });
  }

  /** Cancel at the end of the paid period, or keep the plan. What happens when it ends is the webhook's job, as before. */
  async function setCancel(account: OwnerAccount, cancel: boolean): Promise<void> {
    const { client, subscriptionId } = await billedSubscription(account);
    await dependencies.store.withLock(`billing:${account.tenantId}`, () => client.setCancelAtPeriodEnd(subscriptionId, cancel)).catch((error) => {
      if (error instanceof HttpError) throw error;
      log({ level: "error", event: cancel ? "plan_cancel_failed" : "plan_keep_failed", tenantId: account.tenantId, error: safeError(error) });
      throw new HttpError(502, "We couldn’t reach our payment processor. Nothing changed. Try again in a minute.");
    });
    log({ level: "info", event: cancel ? "plan_cancel_scheduled" : "plan_cancel_undone", tenantId: account.tenantId });
  }

  /** Keep the shop's plan and price in step with what Stripe says it is paying for (e.g. a switch in the billing portal). */
  async function syncPlan(tenantId: string, live: { id?: string; priceIds: string[]; priceAmounts?: Record<string, number>; addOnItems: UnlimitedItem[] }): Promise<void> {
    const { priceIds } = live;
    // On a legacy price, the amount Stripe charges for it is saved (round 3: a separate legacy STRIPE_PRICE_ID has none
    // configured, so a $49.99 subscriber was recorded at $49).
    const plan = planForPriceIds(known, priceIds, live.priceAmounts);
    if (!plan) return;
    // Stripe is the truth for the add-on too: its item on the subscription means Unlimited is on...
    let unlimited = hasUnlimitedPrice(known, priceIds);
    let addOnItems = live.addOnItems;
    // ...except one this shop never had or already turned off (an old checkout tab paid late, or a change made
    // outside the app): the add-on isn't sold any more. It is removed from the subscription, never turned on, and
    // recorded for a hand refund. Only an item Stripe dates before the retirement is kept, as it always was.
    const unsold = unlimited && (await dependencies.store.getConfig(tenantId)).unlimitedCalls !== true
      && live.addOnItems.some((item) => item.createdAt === null || Date.parse(item.createdAt) >= Date.parse(ADDON_RETIRED_AT));
    if (unsold) {
      unlimited = false;
      let removed = false;
      if (stripeClient && live.id) {
        // Only the add-on's own item is deleted: the plan item keeps whatever price it is on (round 2: a plan change
        // here moved a legacy-price shop onto today's price, ungated).
        const result = await stripeClient.removeAddOn(live.id).catch((error: unknown) => {
          log({ level: "error", event: "addon_drop_failed", tenantId, error: safeError(error) });
          return null;
        });
        if (result) { removed = true; addOnItems = result.addOnItems ?? []; }
      }
      const raw = await dependencies.store.getIntegrationSecret(tenantId, "billing", "addon_refund_due");
      const due = raw ? JSON.parse(raw) as unknown[] : [];
      await dependencies.store.saveIntegrationSecret(tenantId, "billing", "addon_refund_due", JSON.stringify([...due, { at: dependencies.clock.now().toISOString(), subscriptionId: live.id ?? null, items: live.addOnItems, removed }]));
      log({ level: "error", event: "addon_dropped_refund_due", tenantId, subscriptionId: live.id ?? null, removed });
    }
    await dependencies.store.withLock(`config:${tenantId}`, async () => {
      const current = await dependencies.store.getConfig(tenantId);
      if (isOnPlan(current, plan, unlimited)) return;
      await dependencies.store.saveConfig(onPlan(current, plan, unlimited));
    });
    // The recordings add-on follows the plan's tier, and stops when Stripe dropped it (settleRecordings).
    await settleRecordings(tenantId).catch((error: unknown) => log({ level: "error", event: "recordings_settle_failed", tenantId, error: safeError(error) }));
    await recordUnlimitedObservation(dependencies.store, tenantId, { at: dependencies.clock.now().toISOString(), items: addOnItems, live: true });
    // Chase off when Stripe no longer bills it (Stripe never turns it on).
    if (chaseContext) await syncChaseFromStripe(chaseContext, tenantId, priceIds, live.id ?? null);
  }

  /** Void the shop's unpaid checkout if it includes the add-on (the same expiry path a changed pick uses). */
  async function expireAddOnCheckout(tenantId: string): Promise<void> {
    const saved = await dependencies.store.getIntegrationSecret(tenantId, "stripe", "open_checkout");
    const open = saved ? JSON.parse(saved) as { id: string; addOns?: string } : null;
    if (!open || !open.addOns?.endsWith("+unlimited")) return;
    // Paid already: syncPlan drops the add-on and records it for a refund. Otherwise it can never be paid now.
    if (stripeClient) await stripeClient.expireCheckout(open.id).catch(() => { throw new HttpError(502, "Checkout could not be updated. Please retry; nothing was changed."); });
    await dependencies.store.deleteIntegrationSecret(tenantId, "stripe", "open_checkout");
  }

  /**
   * After we changed the add-on in Stripe ourselves: Stripe's reply lists the add-on items (with creation times).
   * If it didn't, a placeholder item stands in from now until the next read of Stripe shows the real one.
   */
  async function observeOwnChange(tenantId: string, on: boolean, items: UnlimitedItem[] | null): Promise<void> {
    const at = dependencies.clock.now().toISOString();
    await recordUnlimitedObservation(dependencies.store, tenantId, { at, items: items ?? (on ? [{ id: `owner:${at}`, createdAt: at }] : []), live: true });
  }

  /** Turn the line on with no button, and say calmly what happens next if it can't be yet. */
  async function activateLine(account: OwnerAccount): Promise<{ status: "live" | "waiting" | "blocked" | "failed"; message: string | null }> {
    const lineNumber = await dependencies.store.getIntegrationSecret(account.tenantId, "telnyx", "inbound_number");
    if (account.status === "active" && lineNumber) return { status: "live", message: null };
    const status = (await dependencies.store.getSubscription(account.tenantId))?.status;
    if (isCompStatus(status)) return { status: "blocked", message: REVIEW_NO_LINE };
    if (!isPaidStatus(status)) {
      return { status: "blocked", message: "We haven’t seen your card yet. Add it to turn your line on." };
    }
    if (!limiter.allow(`go-live:${account.tenantId}`, 6, 60 * 60_000)) {
      return { status: "failed", message: "That’s a lot of tries. Give it a few minutes, then reopen this page." };
    }
    try {
      await goLive(account, null);
      return { status: "live", message: null };
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      if (error.message.startsWith("Live provider prerequisites")) {
        return { status: "waiting", message: "Your Call Otto number is on its way. Phone carriers approve new business lines, which usually takes 1 to 3 business days. Everything else is saved, so keep going. We’ll turn it on the moment it clears." };
      }
      if (error.message === ASSISTANT_TAKEN) return { status: "failed", message: OWNER_SETUP_STUCK };
      if (error.status === 409) return { status: "blocked", message: `${error.message.replace(/^This shop is missing: /, "Add your ")}. You can do that in Settings.` };
      return { status: "failed", message: error.message };
    }
  }

  function liveProviderBlockers(): string[] {
    return [
      !dependencies.env.TELNYX_API_KEY && "Telnyx API key",
      !dependencies.env.TELNYX_PUBLIC_KEY && "Telnyx webhook verification",
      !dependencies.env.TELNYX_FROM_NUMBER && "Telnyx SMS sender",
      !dependencies.env.TELNYX_MESSAGING_PROFILE_ID && "Telnyx messaging profile",
      !dependencies.env.LIVE_PROVIDER_PROOF_AT && "recorded live-provider proof",
      dependencies.env.PROVIDER_TEST_MODE && "provider test mode must be disabled",
    ].filter(Boolean) as string[];
  }

  /**
   * Turn a paid, set-up shop on. Without explicit ids it provisions the shop's own number and
   * assistant (Rosie/Goodcall model). Each provider id is saved the moment it exists, so a retry
   * after a crash reuses it instead of buying a second number.
   */
  async function goLive(account: OwnerAccount, existing: { assistantId: string; inboundNumber: string } | null): Promise<string> {
    telemetry.capture("go_live_attempted", account.tenantId, account.tenantId);
    // The billing lock keeps go-live from racing a payment change or the day-30 grace release.
    return trackGoLive(account.tenantId, dependencies.store.withLock(`go-live:${account.tenantId}`, () => dependencies.store.withLock(`billing:${account.tenantId}`, async () => {
      const providerBlockers = liveProviderBlockers();
      if (providerBlockers.length > 0) throw new HttpError(409, `Live provider prerequisites are missing: ${providerBlockers.join(", ")}`);
      const config = await dependencies.store.getConfig(account.tenantId);
      const [ownerPhone, googleConnected, subscription] = await Promise.all([
        dependencies.store.getIntegrationSecret(account.tenantId, "notifications", "owner-primary"),
        isGoogleConnected(dependencies.env, dependencies.store, account.tenantId),
        dependencies.store.getSubscription(account.tenantId),
      ]);
      // Never a number for the review account, whatever else is set up.
      if (isCompStatus(subscription?.status)) throw new HttpError(409, REVIEW_NO_LINE);
      const shopBlockers = shopActivationBlockers({
        ownerPhoneConfigured: Boolean(ownerPhone),
        googleConnected,
        bookingMode: config.bookingMode,
        // A shop that switched the service-area check off needs no cities to go live.
        serviceAreaConfigured: config.serviceAreaTerms.length > 0 || !callSteps(config).checkServiceArea,
      });
      if (shopBlockers.length > 0) throw new HttpError(409, `This shop is missing: ${shopBlockers.join(", ")}`);
      if (!stripeClient || !isPaidStatus(subscription?.status)) throw new HttpError(409, "An active paid subscription is required before activation");

      let assistantId = existing?.assistantId ?? null;
      let inboundNumber = existing?.inboundNumber ?? null;
      if (!assistantId || !inboundNumber) {
        const templateAssistantId = dependencies.env.TELNYX_TEMPLATE_ASSISTANT_ID ?? dependencies.env.TELNYX_ASSISTANT_ID;
        if (!templateAssistantId) throw new HttpError(409, "Live provider prerequisites are missing: Telnyx template assistant");
        const provisioner = new TelnyxProvisioner({
          apiKey: dependencies.env.TELNYX_API_KEY!, templateAssistantId,
          messagingProfileId: dependencies.env.TELNYX_MESSAGING_PROFILE_ID!, campaignId: dependencies.env.TELNYX_CAMPAIGN_ID,
          ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}),
        });
        try {
          assistantId = await dependencies.store.getIntegrationSecret(account.tenantId, "telnyx", "provisioned_assistant_id");
          if (!assistantId) {
            assistantId = await provisioner.createAssistant({
              tenantId: account.tenantId, businessName: config.businessName, assistantUpdate: buildTelnyxAssistantUpdate(config, dependencies.env.PUBLIC_BASE_URL, { voice: dependencies.env.TELNYX_VOICE }), speechToSpeech: speechToSpeechSettings(dependencies.env), speech: speechToSpeechPrompts(config),
              // Which voice the new shop got: a shop the default can't make speech-to-speech is standard, with the reason
              // (heard a second time, with what Telnyx answered, when it refuses the speech-to-speech assistant).
              onVoice: (voice) => { if (voice.mode !== "standard" || voice.fallback || voice.rollback) log({ level: voice.fallback ? "warn" : "info", event: "assistant_voice_mode", tenantId: account.tenantId, mode: voice.mode, fallback: voice.fallback ?? null, rollback: voice.rollback, cut: voice.cut, ...(voice.providerError ? { providerError: voice.providerError } : {}) }); },
            });
            await dependencies.store.saveIntegrationSecret(account.tenantId, "telnyx", "provisioned_assistant_id", assistantId);
          }
          inboundNumber = await dependencies.store.getIntegrationSecret(account.tenantId, "telnyx", "inbound_number");
          if (!inboundNumber) {
            const pending = await dependencies.store.getIntegrationSecret(account.tenantId, "telnyx", "pending_number");
            const candidate = pending ?? await provisioner.findNumber({ areaCodes: [areaCode(ownerPhone)].filter((code): code is string => Boolean(code)), state: serviceAreaState(config.serviceAreaTerms) });
            if (!pending) await dependencies.store.saveIntegrationSecret(account.tenantId, "telnyx", "pending_number", candidate);
            await provisioner.orderNumber({ tenantId: account.tenantId, phoneNumber: candidate }).catch(async (error) => {
              if (error instanceof NumberUnavailableError) await dependencies.store.deleteIntegrationSecret(account.tenantId, "telnyx", "pending_number");
              throw error;
            });
            inboundNumber = candidate;
            await dependencies.store.saveIntegrationSecret(account.tenantId, "telnyx", "inbound_number", inboundNumber);
            await provisioner.attachCampaign(inboundNumber).catch((error) => log({ level: "error", event: "number_campaign_attach_failed", tenantId: account.tenantId, error: safeError(error) }));
          }
        } catch (error) {
          if (error instanceof HttpError) throw error;
          log({ level: "error", event: "line_provisioning_failed", tenantId: account.tenantId, error: safeError(error) });
          throw new HttpError(502, "We couldn't set up your Call Otto number just now. Try again in a minute.");
        }
      }

      const existingRoute = await dependencies.store.getProviderRoute("telnyx", assistantId);
      if (existingRoute && existingRoute.tenantId !== account.tenantId) {
        log({ level: "error", event: "go_live_assistant_owned_elsewhere", tenantId: account.tenantId, otherTenantId: existingRoute.tenantId });
        throw new HttpError(409, ASSISTANT_TAKEN);
      }
      const liveRoute = voiceRouting(inboundNumber, assistantId);
      // The assistant's own TeXML app must post its end-of-call callback here, or this shop's calls never get a
      // transcript, summary, usage count or callback task. Idempotent on every activation; a line never goes live without it.
      await ensureCallEndCallback({ apiKey: dependencies.env.TELNYX_API_KEY!, assistantId, publicBaseUrl: dependencies.env.PUBLIC_BASE_URL, apply: true, fetcher: dependencies.fetcher })
        .then((result) => { if (result.action === "set") log({ level: "info", event: "call_end_callback_set", tenantId: account.tenantId }); })
        .catch((error) => {
          log({ level: "error", event: "go_live_call_end_callback_failed", tenantId: account.tenantId, error: safeError(error) });
          throw new HttpError(502, "We couldn’t connect your Call Otto number just now. Try again in a minute.");
        });
      // Carrier spam screening: flag by default (the assistant checks intent sooner), reject only with
      // CALL_SCREENING_MODE=reject. Idempotent on every activation; a failure is logged and never blocks
      // the line (scripts/enable-call-screening.ts backfills).
      await ensureInboundCallScreening({ apiKey: dependencies.env.TELNYX_API_KEY!, phoneNumber: inboundNumber, setting: callScreeningSetting(dependencies.env.CALL_SCREENING_MODE), apply: true, fetcher: dependencies.fetcher })
        .catch((error) => log({ level: "error", event: "call_screening_enable_failed", tenantId: account.tenantId, error: safeError(error) }));
      const now = dependencies.clock.now().toISOString();
      // Map first: a call that arrives the instant the number connects must already resolve to this shop.
      await dependencies.store.saveIntegrationSecret(account.tenantId, "telnyx", "inbound_number", inboundNumber);
      await dependencies.store.saveProviderRoute({ provider: "telnyx", externalId: assistantId, tenantId: account.tenantId, createdAt: existingRoute?.createdAt ?? now, updatedAt: now });
      try {
        await liveRoute.setPaused(false)
          .catch((error) => {
            log({ level: "error", event: "go_live_connect_failed", tenantId: account.tenantId, error: safeError(error) });
            throw new HttpError(502, "We couldn’t connect your Call Otto number just now. Try again in a minute.");
          });
        // Re-read under the config lock and change only `paused`: the owner may have picked how calls work (or saved
        // settings) while the number was being bought, and writing back the copy read above would undo it. If the
        // assistant was just created from that older copy, bring it up to date too.
        await dependencies.store.withLock(`config:${account.tenantId}`, async () => {
          const fresh = await dependencies.store.getConfig(account.tenantId);
          const builtFrom = JSON.stringify(buildTelnyxAssistantUpdate(config, dependencies.env.PUBLIC_BASE_URL, { voice: dependencies.env.TELNYX_VOICE }));
          const wanted = JSON.stringify(buildTelnyxAssistantUpdate(fresh, dependencies.env.PUBLIC_BASE_URL, { voice: dependencies.env.TELNYX_VOICE }));
          if (builtFrom !== wanted) {
            await saveAssistantConfig(dependencies.store, dependencies.env, { ...fresh, paused: false }, dependencies.fetcher ?? fetch, log).catch(async (error: unknown) => {
              log({ level: "error", event: "go_live_assistant_resync_failed", tenantId: account.tenantId, error: safeError(error) });
              await dependencies.store.saveConfig({ ...fresh, paused: false });
            });
          } else {
            await dependencies.store.saveConfig({ ...fresh, paused: false });
          }
        });
        // The moment the line turns on: the daily recap's first day starts here (application/owner-summary-service.ts).
        // Stamped before the account reads as active, both under the recap's lock, so the recap never sees a live
        // shop without its stamp (and never backfills over one).
        await dependencies.store.withLock(liveSinceLock(account.tenantId), async () => {
          if (account.status !== "active") await dependencies.store.saveIntegrationSecret(account.tenantId, "owner-summary", "live_since", now);
          await dependencies.store.updateOwnerAccountStatus(account.id, "active", now);
        });
        if (account.status !== "active") await announceLineLive(account, config.businessName, config.ownerNotificationRefs, inboundNumber, now);
      } catch (error) {
        await liveRoute.setPaused(true).catch((rollbackError) => log({ level: "error", event: "owner_activation_rollback_failed", tenantId: account.tenantId, error: safeError(rollbackError) }));
        throw error;
      }
      return inboundNumber;
    })));
  }

  /** Tell the owner their line just went live (push, email, and text once texting is approved). Never blocks go-live. */
  async function announceLineLive(account: OwnerAccount, businessName: string, smsRefs: string[], inboundNumber: string, now: string): Promise<void> {
    try {
      const email = dependencies.env.RESEND_API_KEY && dependencies.env.RESEND_FROM_EMAIL ? account.email : null;
      const pushOn = await pushDeviceCount(dependencies.store, account.tenantId, pushReach, dependencies.clock.now()) > 0;
      for (const notification of lineLiveNotifications({ tenantId: account.tenantId, businessName, inboundNumber, baseUrl: dependencies.env.PUBLIC_BASE_URL, email, pushOn, smsRefs, now })) {
        await dependencies.store.enqueueNotification(notification);
      }
    } catch (error) {
      log({ level: "warn", event: "line_live_notice_failed", tenantId: account.tenantId, error: safeError(error) });
    }
  }

  /**
   * Background, every few minutes on every replica (locked per shop inside goLive):
   * 1. A paid shop still waiting for its line (carrier approval, provider test mode) goes live the moment the
   *    prerequisites clear, and the owner hears "Your line is live". No owner tap needed.
   * 2. Once texting is approved (TELNYX_MESSAGING_APPROVED), every owner who opted in before approval gets the
   *    carrier-registered opt-in confirmation once; their texts then flow because the sender stops holding them.
   */
  async function runActivationJobs(): Promise<{ activated: number; blocked: number; optInConfirmations: number }> {
    const result = { activated: 0, blocked: 0, optInConfirmations: 0 };
    const providerReady = liveProviderBlockers().length === 0 && Boolean(stripeClient);
    for (const tenantId of await dependencies.store.listTenantIds()) {
      try {
        await activationJobsForShop(tenantId, providerReady, result);
      } catch (error) {
        // One bad shop never stops the scan for the rest.
        log({ level: "error", event: "activation_job_shop_failed", tenantId, error: safeError(error) });
      }
    }
    return result;
  }

  async function activationJobsForShop(tenantId: string, providerReady: boolean, result: { activated: number; blocked: number; optInConfirmations: number }): Promise<void> {
    {
      const account = await dependencies.store.getOwnerAccountByTenant(tenantId);
      if (!account) return;
      if (providerReady && account.status === "pending_activation" && isPaidStatus((await dependencies.store.getSubscription(tenantId))?.status)) {
        try {
          await goLive(account, null);
          result.activated += 1;
          log({ level: "info", event: "line_auto_activated", tenantId });
        } catch (error) {
          result.blocked += 1;
          log({ level: error instanceof HttpError && error.status < 500 ? "info" : "error", event: "line_auto_activation_blocked", tenantId, status: error instanceof HttpError ? error.status : 500, error: safeError(error) });
        }
      }
      if (dependencies.env.TELNYX_MESSAGING_APPROVED) {
        const config = await dependencies.store.getConfig(tenantId);
        if (config.ownerNotificationRefs.length > 0 && await dependencies.store.getIntegrationSecret(tenantId, "notifications", "owner_sms_consent")) {
          const queued = await dependencies.store.withLock(`optin-confirm:${tenantId}`, async () => {
            if (await dependencies.store.getIntegrationSecret(tenantId, "notifications", "optin_confirmation_queued_at")) return false;
            await enqueueOptInConfirmation(tenantId, `owner-optin:${tenantId}:approved`);
            return true;
          });
          if (queued) result.optInConfirmations += 1;
        }
      }
    }
  }

  /** Records how a go-live ended: live, blocked (4xx: a prerequisite is missing) or failed (5xx: provider or server). */
  function trackGoLive(tenantId: string, attempt: Promise<string>): Promise<string> {
    return attempt.then(
      (inboundNumber) => {
        telemetry.capture("go_live_result", tenantId, tenantId, { result: "live", http_status: 200 });
        return inboundNumber;
      },
      (error: unknown) => {
        const httpStatus = error instanceof HttpError ? error.status : 500;
        telemetry.capture("go_live_result", tenantId, tenantId, { result: httpStatus < 500 ? "blocked" : "failed", http_status: httpStatus });
        throw error;
      },
    );
  }

  /** Numbers and assistants we bought for a shop go back to Telnyx when the shop is deleted. Best effort: logged, never blocks deletion. */
  async function releaseProvisionedLine(tenantId: string): Promise<void> {
    await releaseLine(graceContext, tenantId);
  }

  /** Every voice-routing change knows the shared voicemail app, so a number in its billing grace period is still ours to move. */
  function voiceRouting(phoneNumber: string, assistantId: string): TelnyxVoiceRoutingClient {
    return new TelnyxVoiceRoutingClient({
      apiKey: dependencies.env.TELNYX_API_KEY!, phoneNumber, assistantId,
      voicemailConnectionId: dependencies.env.TELNYX_VOICEMAIL_APP_ID,
      ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}),
    });
  }

  /** Detach the shop's number from the assistant so callers do not reach an AI that can save nothing. */
  async function pauseLiveRoute(tenantId: string): Promise<void> {
    const [route, inboundNumber] = await Promise.all([
      dependencies.store.getProviderRouteForTenant("telnyx", tenantId),
      dependencies.store.getIntegrationSecret(tenantId, "telnyx", "inbound_number"),
    ]);
    if (!route || !inboundNumber || !dependencies.env.TELNYX_API_KEY) return;
    await voiceRouting(inboundNumber, route.externalId).setPaused(true);
  }

  /**
   * Billing grace line: point the shop's number at the shared voicemail app instead of
   * disconnecting it. Returns false (and changes nothing) when there is no voicemail app or no line.
   */
  async function startGraceLine(tenantId: string): Promise<boolean> {
    if (!dependencies.env.TELNYX_VOICEMAIL_APP_ID || !dependencies.env.TELNYX_API_KEY) return false;
    const [route, inboundNumber] = await Promise.all([
      dependencies.store.getProviderRouteForTenant("telnyx", tenantId),
      dependencies.store.getIntegrationSecret(tenantId, "telnyx", "inbound_number"),
    ]);
    if (!route || !inboundNumber) return false;
    // Re-save so shops provisioned before the number lookup existed can be found by the number callers dial.
    await dependencies.store.saveIntegrationSecret(tenantId, "telnyx", "inbound_number", inboundNumber);
    await voiceRouting(inboundNumber, route.externalId).setVoicemail();
    if (!await graceStartedAt(dependencies.store, tenantId)) {
      await dependencies.store.saveIntegrationSecret(tenantId, GRACE_PROVIDER, GRACE_STARTED_KEY, dependencies.clock.now().toISOString());
    }
    return true;
  }

  async function readForwarding(tenantId: string): Promise<ForwardingState> {
    const [businessNumber, carrierJson, confirmedAt, checkJson, helpRequestedAt, setupCallJson, testedForJson, missesValue, founderEmail] = await Promise.all([
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "business_number"),
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "carrier"),
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "confirmed_at"),
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "check"),
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "help_requested_at"),
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "setup_call"),
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "tested_for"),
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "ring_first_misses"),
      founder.lastEmail(tenantId),
    ]);
    const parse = <T>(value: string | null): T | null => { try { return value ? JSON.parse(value) as T : null; } catch { return null; } };
    const check = parse<ForwardingCheckRecord>(checkJson);
    // A lookup-derived carrier is placed again with today's names (a legacy name stored as unknown becomes GSM);
    // a carrier the owner picked stays as picked.
    const stored = parse<CarrierInfo>(carrierJson);
    const carrier = stored && !stored.chosen ? { ...stored, family: carrierFamily(stored.name, stored.lineType) } : stored;
    return {
      businessNumber, carrier, confirmedAt, testedFor: parseTestedFor(testedForJson), ringFirstMisses: parseRingFirstMisses(missesValue),
      check: check ? { startedAt: check.startedAt, method: check.method, answeredAt: check.answeredAt ?? null, endedAt: check.endedAt ?? null, hangupCause: check.hangupCause ?? null, hangupSource: check.hangupSource ?? null, screenedAt: check.screenedAt ?? null, amdResult: check.amdResult ?? null, code: check.code ?? null, choice: check.choice ?? null, autoFailed: check.autoFailed === true, capped: check.capped === true, forwardedAfterMs: typeof check.forwardedAfterMs === "number" ? check.forwardedAfterMs : null, atOnce: check.atOnce === true, rangFirst: check.rangFirst === true } : null,
      helpRequestedAt,
      helpCall: ((call) => call?.to && call.startedAt ? { to: call.to, startedAt: call.startedAt, answeredAt: call.answeredAt ?? null, endedAt: call.endedAt ?? null, outcome: call.outcome ?? null, booked: Boolean(call.bookedAt) } : null)(readSetupCall(setupCallJson)),
      founderEmail,
    };
  }

  /**
   * Steps of our check call. Answered: unless the forwarded call already reached Call Otto (then we
   * hung this leg up), say what this call is, so a person or a call screener never hears dead air,
   * and note when it was picked up. Done speaking: hang up. Hung up: note how it ended. How fast it was
   * picked up tells the owner what went wrong (their phone or a screener vs. their voicemail).
   */
  function setupCallsConfigured(): boolean {
    const env = dependencies.env;
    return Boolean(env.TELNYX_API_KEY && env.TELNYX_CHECK_CONNECTION_ID && env.TELNYX_FROM_NUMBER && !env.PROVIDER_TEST_MODE && !env.DEMO_MODE);
  }

  function setupCaller(): TelnyxSetupCaller | null {
    if (!dependencies.env.TELNYX_API_KEY) return null;
    return new TelnyxSetupCaller({
      apiKey: dependencies.env.TELNYX_API_KEY,
      templateAssistantId: dependencies.env.TELNYX_TEMPLATE_ASSISTANT_ID ?? dependencies.env.TELNYX_ASSISTANT_ID ?? null,
      setupAssistantId: dependencies.env.TELNYX_SETUP_ASSISTANT_ID ?? null,
      publicBaseUrl: dependencies.env.PUBLIC_BASE_URL,
      voice: dependencies.env.TELNYX_VOICE,
      speechToSpeech: speechToSpeechSettings(dependencies.env),
      getSecret: (tenantId, provider, key) => dependencies.store.getIntegrationSecret(tenantId, provider, key),
      saveSecret: (tenantId, provider, key, value) => dependencies.store.saveIntegrationSecret(tenantId, provider, key, value),
      ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}),
    });
  }

  /**
   * Start a forwarding test: our call to the business phone (or a manual test from another phone). The owner app's
   * Test it and the setup helper's start_forwarding_test both come here. Throws HttpError with the owner's words.
   */
  async function startForwardingCheck(tenantId: string): Promise<void> {
    const [lineNumber, state] = await Promise.all([
      dependencies.store.getIntegrationSecret(tenantId, "telnyx", "inbound_number"),
      readForwarding(tenantId),
    ]);
    if (!lineNumber) throw new HttpError(409, "Turn on your Call Otto line first.");
    if (!state.businessNumber) throw new HttpError(409, "Add your business phone number first.");
    if (!limiter.allow(`forwarding-check:${tenantId}`, 6, 60 * 60_000)) throw new HttpError(429, "That’s a lot of checks. Please wait a few minutes and try again.");
    // Our test call rings the number the owner typed from the shared line, so it is capped in the database (a restart or
    // a second replica never resets it): 20 a day, and 3 different numbers a day, per shop (red-team P2-6). Past the cap
    // we place no call and the test becomes a call-from-another-phone one: the owner can always still test.
    let capped = false;
    // The tested-numbers entry written with this claim, so a call that never went out can take both back.
    let claimedAt: number | null = null;
    let claimedNumberAt = 0;
    if (dependencies.env.TELNYX_CHECK_CONNECTION_ID && dependencies.env.TELNYX_FROM_NUMBER && dependencies.env.TELNYX_API_KEY && !dependencies.env.PROVIDER_TEST_MODE) {
      capped = await dependencies.store.withLock(`forwarding-check-cap:${tenantId}`, async () => {
        const nowMs = dependencies.clock.now().getTime();
        let recent: Array<{ number: string; at: number }> = [];
        // A database error stops the test (fails closed); only a malformed stored list starts over.
        const stored = await dependencies.store.getIntegrationSecret(tenantId, "allowance", "forwarding-check-numbers");
        try {
          const parsed = JSON.parse(stored ?? "[]") as unknown;
          if (Array.isArray(parsed)) recent = parsed.filter((entry): entry is { number: string; at: number } => typeof entry?.number === "string" && typeof entry?.at === "number" && nowMs - entry.at < 24 * 60 * 60_000 && entry.at <= nowMs);
        } catch { recent = []; }
        const numbers = new Set(recent.map((entry) => entry.number));
        if (!numbers.has(state.businessNumber!) && numbers.size >= FORWARDING_CHECK_NUMBERS_PER_DAY) {
          return true;
        }
        const stamp = await claimDailyAllowanceAt(dependencies.store, dependencies.clock, tenantId, "forwarding-check", FORWARDING_CHECKS_PER_DAY);
        if (stamp === null) return true;
        await dependencies.store.saveIntegrationSecret(tenantId, "allowance", "forwarding-check-numbers", JSON.stringify([...recent, { number: state.businessNumber!, at: nowMs }]));
        claimedAt = stamp;
        claimedNumberAt = nowMs;
        return false;
      });
      if (capped) log({ level: "warn", event: "forwarding_check_capped", tenantId });
    }
    // What the owner is set up for right now (their choice and the code on screen): a pass records it.
    const config = await dependencies.store.getConfig(tenantId);
    const code = state.carrier ? shopForwardingPlan(state.carrier, lineNumber, config.operationMode, config.answerAfterRings, state.ringFirstMisses).on : null;
    const choice = forwardingChoice(config.operationMode);
    await hangUpLiveCheck(tenantId);
    const startedAt = dependencies.clock.now().toISOString();
    const connectionId = dependencies.env.TELNYX_CHECK_CONNECTION_ID;
    const from = dependencies.env.TELNYX_FROM_NUMBER;
    let method: "auto" | "manual" = "manual";
    let callControlId: string | null = null;
    let refused = false;
    const autoConfigured = Boolean(connectionId && from && dependencies.env.TELNYX_API_KEY && !dependencies.env.PROVIDER_TEST_MODE);
    if (connectionId && from && dependencies.env.TELNYX_API_KEY && !dependencies.env.PROVIDER_TEST_MODE && !capped) {
      callControlId = await new TelnyxForwardingClient({ apiKey: dependencies.env.TELNYX_API_KEY, ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}) })
        .placeCheckCall({ connectionId, from, to: state.businessNumber, tenantId: tenantId, startedAt, webhookUrl: `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/webhooks/telnyx` })
        .catch((error) => { log({ level: "error", event: "forwarding_check_call_failed", tenantId: tenantId, error: safeError(error) }); refused = error instanceof TelnyxRequestError && error.status >= 400 && error.status < 500; return null; });
      if (callControlId) method = "auto";
      else if (claimedAt !== null && refused) {
        // Telnyx refused the request outright (a 4xx): the call was not placed, so it must not use up one of the day's 20 or one of the 3
        // numbers. Only that: a timeout, a dropped connection or a 5xx leaves it unknown whether the call went out, so those
        // keep their allowance. Exactly this request's two claims are returned (a request that overlapped keeps its
        // own). Best effort; a database error here only costs the shop that one allowance (the claim itself fails closed).
        const at = claimedAt;
        const numberAt = claimedNumberAt;
        await dependencies.store.withLock(`forwarding-check-cap:${tenantId}`, async () => {
          await returnDailyAllowanceAt(dependencies.store, tenantId, "forwarding-check", at);
          const saved = await dependencies.store.getIntegrationSecret(tenantId, "allowance", "forwarding-check-numbers");
          const parsed = JSON.parse(saved ?? "[]") as unknown;
          if (Array.isArray(parsed)) {
            const index = parsed.findIndex((entry) => entry?.number === state.businessNumber && entry?.at === numberAt);
            if (index >= 0) await dependencies.store.saveIntegrationSecret(tenantId, "allowance", "forwarding-check-numbers", JSON.stringify(parsed.filter((_, position) => position !== index)));
          }
        }).catch((error) => log({ level: "error", event: "forwarding_check_allowance_return_failed", tenantId, error: safeError(error) }));
      }
    }
    // autoFailed: we meant to call their phone and couldn't, so the app says why and asks for a call from another phone.
    const autoFailed = autoConfigured && method === "manual" && !capped;
    await dependencies.store.withLock(`forwarding-check:${tenantId}`, async () => {
      // The last finished test is kept, so Cancel on this one brings back what the card said before (a failure
      // stays a failure). A test still running when this one replaced it was never a result: the older one stays.
      const prior = await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "check");
      if (prior && state.check && forwardingCheckStatus(state.check, state.confirmedAt, startedAt) !== "calling") {
        await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "previous_check", prior);
      }
      await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "check", JSON.stringify({ startedAt, method, callControlId, code, choice, ...(autoFailed ? { autoFailed: true } : {}), ...(capped ? { capped: true } : {}) }));
    });
    log({ level: "info", event: "forwarding_check_started", tenantId: tenantId, method, autoFailed, capped });
  }

  /** "Email me these steps" (the owner app and the setup helper): the same steps the computer shows. True once queued. */
  async function emailForwardingSteps(tenantId: string, email: string, onceKey?: string): Promise<boolean> {
    const link = await newHandoffLink(tenantId, EMAILED_HANDOFF_TTL_MS);
    const now = dependencies.clock.now().toISOString();
    // The same steps the computer shows, for every carrier and choice: the page with this shop's code. Never phone
    // Settings steps in the email; the iPhone switch stays behind "Code didn't work?" on that page.
    const shop = (await dependencies.store.getConfig(tenantId).catch(() => null))?.businessName ?? null;
    const body = formatBrandedEmailBody("forwarding_code", "Your Call Otto forwarding code", `Open this on the phone your customers call. It shows your code and how to dial it:\n\n${link}\n\nThe link works for 24 hours.`, { baseUrl: dependencies.env.PUBLIC_BASE_URL, shop });
    const queued = await dependencies.store.enqueueNotification({
      id: randomUUID(), tenantId: tenantId, callId: null, channel: "email", destinationRef: `email:${email}`,
      body,
      priority: "high", state: "pending", attempts: 0, nextAttemptAt: now,
      idempotencyKey: onceKey ?? `handoff-email:${tenantId}:${now}`, providerReceipt: null, lastError: null, createdAt: now, sentAt: null,
    });
    return queued;
  }

  /** What the setup helper is told about this shop: only what we stored. Null until the line has a number. */
  async function setupCallFacts(tenantId: string, device: SetupCallFacts["device"]): Promise<{ facts: SetupCallFacts; state: ForwardingState } | null> {
    const [config, state, lineNumber] = await Promise.all([
      dependencies.store.getConfig(tenantId),
      readForwarding(tenantId),
      dependencies.store.getIntegrationSecret(tenantId, "telnyx", "inbound_number"),
    ]);
    if (!lineNumber) return null;
    const family = state.carrier?.family ?? null;
    const carrier = state.carrier;
    const plan = carrier ? shopForwardingPlan(carrier, lineNumber, config.operationMode, config.answerAfterRings, state.ringFirstMisses) : null;
    const everyCall = carrier ? shopForwardingPlan(carrier, lineNumber, "always", null) : null;
    const ringFirst = carrier ? shopForwardingPlan(carrier, lineNumber, "overflow", config.answerAfterRings, state.ringFirstMisses) : null;
    const nowIso = dependencies.clock.now().toISOString();
    const testStatus = forwardingCheckStatus(state.check, state.confirmedAt, nowIso);
    // The last pass as it counts today: a later test that rang the phone means every call isn't on.
    const testedFor = currentTestedFor(state, nowIso);
    const facts: SetupCallFacts = {
      businessName: config.businessName,
      businessNumber: state.businessNumber,
      carrierName: state.carrier?.name ?? null,
      family,
      code: plan?.on ?? null,
      offCode: plan?.off ?? null,
      confirm: plan?.confirm ?? null,
      ottoNumber: lineNumber,
      device,
      ringSeconds: plan?.ringSeconds ?? null,
      forwardsAll: plan?.forwardsAll ?? false,
      everyCallCode: everyCall?.on ?? null,
      ringFirstCode: ringFirst?.on ?? null,
      ringFirstSeconds: ringFirst?.ringSeconds ?? null,
      // Only while ring first is picked: after switching to every call, the screen asks for the new code instead.
      phoneAnswersTest: !plan?.forwardsAll && (testStatus === "phone_answers" || testStatus === "you_answered"),
      // Leaving every call (forward-all wins over the ring-first code). Proven on by our own timed test: the screen
      // clears it first, so the helper says so too. Unproven: the ring-first code alone, like the screen, and the
      // clear code only if a test then finds every call still forwarded.
      everyCallOn: testedFor?.mode === "every-call",
      everyCallProven: Boolean(state.confirmedAt) && everyCallProven(testedFor),
      everyCallOffCode: plan?.everyCallOff ?? null,
      // The same next step the screen shows after a ring-first test that never rang, or whose combined code never
      // took (ringFirstTry, ringFirstNext).
      ringFirstRetry: plan?.forwardsAll ? null : ringFirstNext({ retry: plan?.retry, neverRang: testStatus === "forwards_all", everyCall: false, wentToVoicemail: testStatus === "voicemail" }).retry,
      ringFirstExtras: ringFirst?.extras ?? [],
    };
    return { facts, state };
  }

  /** The last forwarding test, in one plain line for the helper. */
  function setupTestSummary(state: ForwardingState): SetupTestSummary {
    const status = forwardingCheckStatus(state.check, state.confirmedAt, dependencies.clock.now().toISOString());
    // A test the owner runs from another phone (no call of ours went out) waits on them; it is never "calling".
    if (status === "calling" && state.check?.method !== "auto") return { status: "not_run", detail: "A test is waiting for the owner to call their business number from another phone." };
    return SETUP_TEST_WORDS[status] ?? { status: "not_run", detail: "No test yet." };
  }

  /** Answered: start the setup helper with this shop's exact numbers and code. Only the latest setup call. */
  async function continueSetupCall(tenantId: string, phase: "help" | "sorry", envelope: ReturnType<typeof parseTelnyxEnvelope>): Promise<void> {
    const callControlId = envelope.data.payload.call_control_id;
    if (typeof callControlId !== "string") return;
    const caller = setupCaller();
    if (!caller) return;
    const clientState = typeof envelope.data.payload.client_state === "string" ? envelope.data.payload.client_state : "";
    // Only our apology ends in a hang-up; nothing the helper itself says ever does.
    if (phase === "sorry") { if (envelope.data.event_type === "call.speak.ended") await caller.hangUp(callControlId); return; }
    const type = envelope.data.event_type;
    if (type !== "call.answered" && type !== "call.hangup" && type !== AMD_ENDED_EVENT) return;
    const at = dependencies.clock.now().toISOString();
    // Read and write the call record under the same lock as the help endpoint, so an answer and a hang-up that
    // arrive together (or out of order) never both act on a stale record.
    const lockedCall = (task: (call: SetupCallRecord) => Promise<SetupCallRecord | null>) => dependencies.store.withLock(`setup-call:${tenantId}`, async () => {
      const call = readSetupCall(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "setup_call"));
      return call && call.callControlId === callControlId ? task(call) : null;
    });
    if (type === AMD_ENDED_EVENT) {
      // Voicemail picked up: hang up (never leave a message) and the screen offers a time with our team instead.
      const result = typeof envelope.data.payload.result === "string" ? envelope.data.payload.result : null;
      if (result !== "machine") return;
      // A retried event (the hang-up failed) hangs up again until the call has really ended.
      const machine = await lockedCall(async (call) => {
        if (call.endedAt) return null;
        if (call.outcome !== "voicemail") await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "setup_call", JSON.stringify({ ...call, outcome: "voicemail" } satisfies SetupCallRecord));
        return call;
      });
      if (machine) {
        log({ level: "info", event: "setup_call_voicemail", tenantId });
        await caller.hangUp(callControlId);
      }
      return;
    }
    if (type === "call.hangup") {
      const cause = typeof envelope.data.payload.hangup_cause === "string" ? envelope.data.payload.hangup_cause.slice(0, 40) : null;
      const ended = await lockedCall(async (call) => {
        if (call.endedAt) return null;
        const outcome: SetupCallOutcome = call.outcome ?? (call.answeredAt ? "done" : "missed");
        await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "setup_call", JSON.stringify({ ...call, endedAt: at, hangupCause: cause, outcome } satisfies SetupCallRecord));
        return { ...call, outcome };
      });
      if (ended) {
        // Every support call is logged with how it ended (never the number or anything said).
        const talkedSec = ended.answeredAt ? Math.max(0, Math.round((Date.parse(at) - Date.parse(ended.answeredAt)) / 1_000)) : 0;
        log({ level: "info", event: "setup_call_ended", tenantId, outcome: ended.outcome, cause, talkedSec, booked: Boolean(ended.bookedAt) });
        await dependencies.store.deleteIntegrationSecret(PLATFORM_TENANT_ID, SETUP_HELP_PROVIDER, callControlId).catch(() => undefined);
      }
      // Rang out, busy or declined: the helper never got to talk, so our team emails now. Any other ending without a
      // recorded answer (a normal hang-up whose answer we haven't seen yet) is left to the 20-minute check.
      if (ended && !ended.answeredAt && cause && SETUP_CALL_MISSED_CAUSES.has(cause)) await founder.queueSafely(tenantId, "no_answer");
      return;
    }
    const call = await lockedCall(async (current) => {
      // The hang-up already came in (or voicemail did): there's no one to start the helper for.
      if (current.endedAt || current.outcome === "voicemail") return null;
      if (!current.answeredAt) await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "setup_call", JSON.stringify({ ...current, answeredAt: at }));
      return current;
    });
    if (!call) return;
    const built = await setupCallFacts(tenantId, call.device ?? "other");
    if (!built) return;
    await caller.start({
      callControlId,
      commandId: `setup-start:${envelope.data.id}`,
      clientState,
      test: setupTestSummary(built.state),
      facts: built.facts,
    }).then(() => log({ level: "info", event: "setup_call_started", tenantId }), async (error: unknown) => {
      // Never leave the owner on a silent line: queue Brock's email first, so the apology can say he just sent it,
      // then apologize and hang up when that's said.
      log({ level: "error", event: "setup_call_start_failed", tenantId, error: safeError(error) });
      await founder.queueSafely(tenantId, "helper_failed");
      const sent = await founder.lastEmail(tenantId).catch(() => null);
      const fresh = sent ? dependencies.clock.now().getTime() - Date.parse(sent.sentAt) < 10 * 60_000 : false;
      await caller.apologize(callControlId, `setup-sorry:${envelope.data.id}`, tenantId, setupSorrySpeech(sent ? { fresh, link: sent.link } : null));
    });
  }

  /**
   * The setup helper's tools. Signed by Telnyx; the shop comes from the call the tool runs on (our own record of the
   * call we placed), never from anything in the conversation, and only while that call is live.
   */
  async function handleSetupHelpTool(request: IncomingMessage, response: ServerResponse, name: string): Promise<void> {
    if (!(SETUP_HELP_TOOL_NAMES as readonly string[]).includes(name)) throw new HttpError(404, "Not found");
    const tool = name as SetupHelpToolName;
    const rawBody = await readBody(request, 8_000);
    requireProviderAuth(request, rawBody);
    let payload: Record<string, unknown> = {};
    try {
      const parsed = unwrapToolPayload(JSON.parse(rawBody));
      payload = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      payload = {};
    }
    // The call id only from the signed body (the preset {{call_control_id}}): an unsigned header never picks the shop.
    const callId = typeof payload.provider_call_id === "string" ? payload.provider_call_id : null;
    if (!callId || callId.length > MAX_PROVIDER_CALL_ID_LENGTH) return sendJson(response, 200, { status: "unavailable", say: "Sorry, I can't do that on this call." });
    if (!limiter.allow(`setup-help:${callId}`, 60, 60_000)) {
      // Kept on the call's record too (once a minute at most, so a flood still costs nothing more).
      if (limiter.allow(`setup-help-limited:${callId}`, 1, 60_000)) {
        const limitedTenantId = await dependencies.store.getIntegrationSecret(PLATFORM_TENANT_ID, SETUP_HELP_PROVIDER, callId).catch(() => null);
        if (limitedTenantId) await noteSetupTool(limitedTenantId, callId, tool, "unavailable");
      }
      return sendJson(response, 200, { status: "unavailable", say: "One moment, then try again." });
    }
    const tenantId = await dependencies.store.getIntegrationSecret(PLATFORM_TENANT_ID, SETUP_HELP_PROVIDER, callId);
    const call = tenantId ? readSetupCall(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "setup_call")) : null;
    if (!tenantId || !call || call.callControlId !== callId || call.endedAt || !call.answeredAt || call.outcome === "voicemail" || call.outcome === "looped") {
      log({ level: "warn", event: "setup_help_tool_refused", tool });
      // This shop's call, still up (not yet answered, or a machine answered): the refusal is kept on its record.
      if (tenantId) await noteSetupTool(tenantId, callId, tool, "unavailable");
      return sendJson(response, 200, { status: "unavailable", say: "Sorry, I can't do that on this call." });
    }
    // From here the call is this shop's live support call: an error thrown below is kept on its record (see the route).
    liveSetupTools.set(request, { tenantId, callId, tool });
    const account = await dependencies.store.getOwnerAccountByTenant(tenantId);
    if (!account || account.status === "suspended") {
      await noteSetupTool(tenantId, callId, tool, "unavailable");
      return sendJson(response, 200, { status: "unavailable", say: "Sorry, I can't do that on this call." });
    }
    const now = dependencies.clock.now();
    const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(call.answeredAt)) / 6_000) / 10);
    // About two minutes in and not solved: the helper offers a time with our team.
    const timing = { minutes_on_call: minutes, offer_team_time: minutes >= 2 };
    const reply = async (body: Record<string, unknown>) => {
      log({ level: "info", event: "setup_help_tool", tenantId, tool, status: body.status });
      // Kept on the call's record for the selftest. A write that fails never changes the answer the helper gets.
      await dependencies.store.withLock(`setup-call:${tenantId}`, async () => {
        const latest = readSetupCall(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "setup_call"));
        if (latest?.callControlId === callId) await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "setup_call", JSON.stringify({ ...latest, tools: withSetupTool(latest.tools, { name: tool, status: typeof body.status === "string" ? body.status : "ok" }) } satisfies SetupCallRecord));
      }).catch(() => undefined);
      return sendJson(response, 200, { ...body, ...timing });
    };
    const config = await dependencies.store.getConfig(tenantId);
    if (tool === "start_forwarding_test") {
      // Asked again while our test call is still ringing their phone: never hang it up and dial a second one.
      // Read and start under one lock, so two at once still place one test call.
      const started = await dependencies.store.withLock(`setup-test:${tenantId}`, async (): Promise<Record<string, unknown>> => {
        const running = await readForwarding(tenantId);
        if (running.check?.method === "auto" && forwardingCheckStatus(running.check, running.confirmedAt, dependencies.clock.now().toISOString()) === "calling") {
          return { status: "already_calling", say: "The test is already calling. Wait for it." };
        }
        try {
          await startForwardingCheck(tenantId);
        } catch (error) {
          if (error instanceof HttpError) return { status: "not_started", say: error.message };
          throw error;
        }
        // No call went out (the shop's daily test-call cap, or the provider refused it): the test is one they run by
        // calling their business number from another phone, never "the test is calling".
        if ((await readForwarding(tenantId)).check?.method !== "auto") return { status: "manual", say: "I can't place a test call right now. Call your business number from another phone and let it ring. Don't answer it. I'll tell you what happened." };
        return { status: "calling", say: "The test is calling your business phone now. Don't answer it. I'll tell you in a few seconds." };
      });
      return reply(started);
    }
    if (tool === "get_test_result") {
      const state = await readForwarding(tenantId);
      const status = forwardingCheckStatus(state.check, state.confirmedAt, now.toISOString());
      const words = SETUP_TEST_WORDS[status];
      // A test the owner runs from another phone (no call of ours went out) is waiting on them, not "calling".
      if (status === "calling" && state.check?.method !== "auto") return reply({ status, say: "I'm waiting for your call. Call your business number from another phone and let it ring." });
      return reply({ status, say: words?.say ?? "There's no test yet." });
    }
    if (tool === "email_steps") {
      // Once per support call: a repeat (the model asking again) sends nothing and says so, short and final.
      const alreadySent = { status: "already_sent", say: "It's already in your email." };
      if (call.stepsEmailedAt) return reply(alreadySent);
      if (!dependencies.env.RESEND_API_KEY || !dependencies.env.RESEND_FROM_EMAIL) return reply({ status: "unavailable", say: "I can't email right now. The steps are on your Call Otto screen." });
      const sent = await dependencies.store.withLock(`setup-steps:${callId}`, async (): Promise<"sent" | "repeat" | "limit" | "failed"> => {
        const latest = readSetupCall(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "setup_call"));
        if (latest?.stepsEmailedAt) return "repeat";
        if (!limiter.allow(`handoff-email:${tenantId}`, 5, 24 * 60 * 60_000)) return "limit";
        // Keyed to this call, so even two at once queue one email.
        const queued = await emailForwardingSteps(tenantId, account.email, `handoff-email:${tenantId}:call:${callId}`);
        await dependencies.store.withLock(`setup-call:${tenantId}`, async () => {
          const current = readSetupCall(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "setup_call"));
          if (current?.callControlId === callId && !current.stepsEmailedAt) await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "setup_call", JSON.stringify({ ...current, stepsEmailedAt: now.toISOString() } satisfies SetupCallRecord));
        });
        return queued ? "sent" : "repeat";
      }).catch((error: unknown) => {
        log({ level: "error", event: "setup_help_email_failed", tenantId, error: safeError(error) });
        return "failed" as const;
      });
      if (sent === "repeat") return reply(alreadySent);
      if (sent === "limit") return reply({ status: "already_sent", say: "We've emailed these a few times today. Check your inbox and spam folder." });
      return reply(sent === "sent" ? { status: "sent", say: "Done. The steps are in your email." } : { status: "failed", say: "That didn't send. The steps are on your Call Otto screen." });
    }
    if (tool === "get_open_times") {
      const existing = await founder.existingBooking(tenantId);
      if (existing) return reply({ status: "already_booked", say: `You're already booked with our team for ${slotFullLabel(existing.start, config.timezone)}.` });
      if (!await founderCalendars.connected().catch(() => false)) {
        await founder.queueSafely(tenantId, "asked_for_team");
        return reply({ status: "no_calendar", say: "I can't see our team's times right now. Our team will email you to set one up." });
      }
      const slots = await founder.openSlots().catch(() => null);
      if (!slots || slots.length === 0) {
        await founder.queueSafely(tenantId, "asked_for_team");
        return reply({ status: "nothing_open", say: "Nothing's open in the next few days. Our team will email you to set a time." });
      }
      // Three choices, the soonest on different days where possible.
      const picked: typeof slots = [];
      for (const slot of slots) if (picked.length < 3 && !picked.some((item) => slotFullLabel(item.start, config.timezone).split(" at ")[0] === slotFullLabel(slot.start, config.timezone).split(" at ")[0])) picked.push(slot);
      for (const slot of slots) if (picked.length < 3 && !picked.includes(slot)) picked.push(slot);
      return reply({ status: "open", times: picked.map((slot) => ({ slot_start: slot.start, label: slotFullLabel(slot.start, config.timezone) })) });
    }
    // book_time
    // Already booked on this call: one short, final line, never a second event or email.
    // Both emails are keyed to the booking, so this only sends one that never got queued.
    if (call.bookedAt) {
      const facts = await founderBookingFacts(account);
      const existing = await founder.bookedCall(tenantId, facts);
      if (existing) {
        await queueTeamBookingEmail(tenantId, existing, facts);
        return reply({ status: "already_booked", when: slotFullLabel(existing.start, config.timezone), say: "You're already booked. That's all set." });
      }
    }
    const start = typeof payload.slot_start === "string" ? payload.slot_start : "";
    if (payload.explicit_confirmation !== true) return reply({ status: "needs_confirmation", say: "Ask them to say yes to that exact time first." });
    const facts = await founderBookingFacts(account);
    let result: Awaited<ReturnType<typeof founder.book>>;
    try {
      result = await founder.book(tenantId, start, facts);
    } catch (error) {
      log({ level: "error", event: "setup_help_booking_failed", tenantId, error: safeError(error) });
      await founder.queueSafely(tenantId, "asked_for_team");
      return reply({ status: "failed", say: "I couldn't book that just now. Our team will email you to set a time." });
    }
    if (result.status === "taken") return reply({ status: "taken", say: "That time just got taken. Let me get the open times again." });
    if (result.status === "invalid") return reply({ status: "invalid", say: "That time isn't open. Let me get the open times again." });
    if (result.status === "no_calendar") {
      await founder.queueSafely(tenantId, "asked_for_team");
      return reply({ status: "no_calendar", say: "I can't book right now. Our team will email you to set a time." });
    }
    const when = slotFullLabel(result.slot.start, config.timezone);
    await dependencies.store.withLock(`setup-call:${tenantId}`, async () => {
      const latest = readSetupCall(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "setup_call"));
      if (latest?.callControlId === callId && !latest.bookedAt) await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "setup_call", JSON.stringify({ ...latest, bookedAt: now.toISOString() } satisfies SetupCallRecord));
    });
    await queueTeamBookingEmail(tenantId, result.slot, facts);
    const last4 = facts.callNumber ? facts.callNumber.slice(-4) : null;
    return reply({ status: "booked", when, say: `You're booked for ${when}. Our team will call you${last4 ? ` at the number ending in ${spokenDigits(last4)}` : ""}. A confirmation email is on its way.` });
  }

  /**
   * Keep a helper tool answer that never reached reply() (refused, rate limited, or the tool threw) on the support
   * call's record, name and status only, so the selftest sees it. Only on the shop's current call while it is still
   * up; a write that fails never changes what the helper is answered.
   */
  async function noteSetupTool(tenantId: string, callId: string, tool: SetupHelpToolName, status: "unavailable" | "error"): Promise<void> {
    await dependencies.store.withLock(`setup-call:${tenantId}`, async () => {
      const latest = readSetupCall(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "setup_call"));
      if (latest?.callControlId === callId && !latest.endedAt) await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "setup_call", JSON.stringify({ ...latest, tools: withSetupTool(latest.tools, { name: tool, status }) } satisfies SetupCallRecord));
    }).catch(() => undefined);
  }

  /** The support inbox's copy of a booking, with a calendar invite so it lands on the team calendar. Never throws. */
  async function queueTeamBookingEmail(tenantId: string, slot: { start: string; end: string }, facts: FounderBookingFacts): Promise<void> {
    if (!dependencies.env.SUPPORT_EMAIL) return;
    try {
      const at = dependencies.clock.now().toISOString();
      const details = [
        `Business: ${facts.businessName}`,
        `Call them at: ${prettyPhone(facts.callNumber) ?? "no number on file"}`,
        `Business number: ${prettyPhone(facts.businessNumber) ?? "not entered"}`,
        `Carrier: ${readableCarrier(facts.carrier) ?? "unknown"}`,
        `Forwarding code: ${facts.forwardingCode ?? "none yet"}`,
        `Call Otto number: ${prettyPhone(facts.ottoNumber) ?? "line not on yet"}`,
        `Account email: ${facts.email}`,
      ].join("\n");
      const ics = founderCallIcs({
        uid: `setup-help-${tenantId}-${slot.start}`.replace(/[^\w-]/g, "-"), start: slot.start, end: slot.end, now: dependencies.clock.now(),
        summary: `Call Otto setup: ${facts.businessName} (10 min)`, description: details,
      });
      await dependencies.store.enqueueNotification({
        id: randomUUID(), tenantId, callId: null, channel: "email", senderRef: "founder", destinationRef: `email:${dependencies.env.SUPPORT_EMAIL}`,
        body: formatEmailBody(`Setup call booked: ${facts.businessName}, ${slotFullLabel(slot.start, dependencies.env.FOUNDER_TIMEZONE)}`, `Booked by Otto's setup helper on a support call.\n\n${details}`, [{ filename: "call-otto-setup.ics", content: ics }]),
        priority: "high", state: "pending", attempts: 0, nextAttemptAt: at,
        idempotencyKey: `setup-help-booking:${tenantId}:${slot.start}:team`, providerReceipt: null, lastError: null, createdAt: at, sentAt: null,
      });
    } catch (error) {
      log({ level: "error", event: "setup_help_team_email_failed", tenantId, error: safeError(error) });
    }
  }

  /**
   * What the team's calendar event and confirmation need about the shop. The number our team calls: the one the
   * owner gave on the booking page (FOUNDER_CALL_NUMBER, when their own forwards every call to Otto), else their
   * mobile, else the business number.
   */
  async function founderBookingFacts(account: OwnerAccount): Promise<FounderBookingFacts> {
    const [config, state, ownerPhone, lineNumber, callAt] = await Promise.all([
      dependencies.store.getConfig(account.tenantId),
      readForwarding(account.tenantId),
      dependencies.store.getIntegrationSecret(account.tenantId, "notifications", "owner-primary"),
      dependencies.store.getIntegrationSecret(account.tenantId, "telnyx", "inbound_number"),
      dependencies.store.getIntegrationSecret(account.tenantId, "founder", FOUNDER_CALL_NUMBER),
    ]);
    const family = state.carrier?.family ?? null;
    const plan = family && lineNumber && state.carrier ? shopForwardingPlan(state.carrier, lineNumber, config.operationMode, config.answerAfterRings, state.ringFirstMisses) : null;
    return {
      ownerName: ownerFirstName(account.displayName) ? account.displayName : null,
      email: account.email,
      businessName: config.businessName,
      timezone: config.timezone,
      callNumber: callAt ?? ownerPhone ?? state.businessNumber,
      businessNumber: state.businessNumber,
      carrier: state.carrier?.name ?? null,
      forwardingCode: plan?.on ?? null,
      ottoNumber: lineNumber,
    };
  }

  /** /book-setup: the owner picks a 10-minute call with Brock (GET), or books the time they tapped (POST). */
  async function handleFounderBooking(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const method = request.method ?? "GET";
    response.setHeader("cache-control", "private, no-store");
    const form = method === "POST" ? parseForm(await readBody(request, 4_000)) : null;
    const key = dependencies.env.SESSION_SIGNING_KEY;
    const parsed = key ? readFounderBookingToken(key, form ? form.get("t") : url.searchParams.get("t"), dependencies.clock.now()) : null;
    const account = parsed ? await dependencies.store.getOwnerAccountByTenant(parsed.tenantId) : null;
    if (!parsed || !account || account.status === "suspended") return sendHtml(response, 404, renderFounderBooking({ state: "expired" }));
    const token = (form ? form.get("t") : url.searchParams.get("t"))!;
    const facts = await founderBookingFacts(account);
    // Signed in to Call Otto: the header links back into the app, never "Sign in" (walk 11-30). Setup not finished
    // yet: back to setup.
    const viewer = await signedInOwner(request);
    const back = viewer ? ((await dependencies.store.getIntegrationSecret(viewer.tenantId, "onboarding", "completed_at")) ? "/app" : "/app/start") : null;
    const view = (input: FounderBookingView) => renderFounderBooking({ ...input, back });
    // A picked time is posted, then shown at its own address (POST, redirect, GET): Back and reload never ask to
    // "Confirm Form Resubmission" (walk 11-30). The signed token stays the only key.
    const here = (flag: "booked" | "taken") => `/book-setup?t=${encodeURIComponent(token)}&${flag}=1`;
    // Our call would reach Otto (walk 12: a one-phone shop on every call booked a call to the number that forwards
    // every call to Otto): the booked page says to switch to Ring my phone first before the call.
    const booked = async (slot: { start: string; end: string }, justBooked: boolean) => view({
      state: "booked", slot, timeZone: facts.timezone, callNumber: prettyPhone(facts.callNumber), justBooked,
      reachesOtto: await teamCallReachesOtto(account.tenantId, facts.callNumber) ? { href: "/app/start?step=forward" } : null,
    });
    // An existing booking also gets its confirmation queued here, if a failure skipped it (queued once).
    const existing = await founder.bookedCall(account.tenantId, facts);
    if (existing) return form ? redirect(response, here("booked")) : sendHtml(response, 200, await booked(existing, url.searchParams.get("booked") === "1"));
    /** The open times, and (when the number we'd call reaches Otto) the box for another number. */
    const pick = async (input: { taken: boolean; callAt?: { typed: string; error: string } }): Promise<{ status: number; html: string }> => {
      if (!await founderCalendars.connected()) {
        log({ level: "warn", event: "founder_calendar_not_connected", tenantId: account.tenantId });
        return { status: 200, html: view({ state: "reply", reason: "no_calendar" }) };
      }
      let slots;
      try {
        slots = await founder.openSlots();
      } catch (error) {
        log({ level: "error", event: "founder_slots_failed", tenantId: account.tenantId, error: safeError(error) });
        return { status: 503, html: view({ state: "reply", reason: "unavailable" }) };
      }
      if (slots.length === 0) return { status: 200, html: view({ state: "reply", reason: "nothing_open" }) };
      const loops = await teamCallReachesOtto(account.tenantId, facts.callNumber);
      return {
        status: input.callAt ? 400 : 200,
        html: view({ state: "pick", token, businessName: facts.businessName, timeZone: facts.timezone, slots, taken: input.taken, reachesOtto: loops ? { number: prettyPhone(facts.callNumber) ?? "your number" } : null, callAt: input.callAt ?? null }),
      };
    };
    if (form) {
      if (!limiter.allow(`${requestIp(request)}:book-setup`, 20, 10 * 60_000)) throw new HttpError(429, "Too many tries. Please wait a few minutes.");
      // Another number to call, given because the one on file forwards every call to Otto. Kept for this shop's
      // setup calls; a number that would reach Otto too is refused with the fix.
      let bookFacts = facts;
      const typed = (form.get("callAt") ?? "").trim().slice(0, 40);
      if (typed) {
        const number = normalizeDialablePhone(typed);
        const problem = !number ? "Enter a 10-digit US number, like (941) 555-0123."
          : await teamCallReachesOtto(account.tenantId, number) ? "Otto answers every call to that number too. Give us another one, or leave it blank." : null;
        if (problem) {
          const page = await pick({ taken: false, callAt: { typed, error: problem } });
          return sendHtml(response, page.status, page.html);
        }
        await dependencies.store.saveIntegrationSecret(account.tenantId, "founder", FOUNDER_CALL_NUMBER, number!);
        bookFacts = { ...facts, callNumber: number };
      }
      try {
        const result = await founder.book(account.tenantId, form.get("start") ?? "", bookFacts);
        if (result.status === "booked") return redirect(response, here("booked"));
        if (result.status === "no_calendar") return sendHtml(response, 200, view({ state: "reply", reason: "no_calendar" }));
        return redirect(response, here("taken"));
      } catch (error) {
        log({ level: "error", event: "founder_booking_failed", tenantId: account.tenantId, error: safeError(error) });
        return sendHtml(response, 503, view({ state: "reply", reason: "unavailable" }));
      }
    }
    const page = await pick({ taken: url.searchParams.get("taken") === "1" });
    return sendHtml(response, page.status, page.html);
  }

  /**
   * Our team ringing `number` would reach Otto, not the owner: the shop's own Otto line, or the business number while
   * the latest evidence says it sends every call to Otto (everyCallLikelyOn, the rule Call me now uses).
   */
  async function teamCallReachesOtto(tenantId: string, number: string | null): Promise<boolean> {
    if (!number) return false;
    const [config, state, lineNumber] = await Promise.all([
      dependencies.store.getConfig(tenantId),
      readForwarding(tenantId),
      dependencies.store.getIntegrationSecret(tenantId, "telnyx", "inbound_number"),
    ]);
    if (number === lineNumber) return true;
    if (number !== state.businessNumber) return false;
    const now = dependencies.clock.now().toISOString();
    const latest = state.check ? { startedAt: state.check.startedAt, choice: state.check.choice ?? null, status: forwardingCheckStatus(state.check, state.confirmedAt, now) } : null;
    return everyCallLikelyOn({ mode: config.operationMode, testedFor: currentTestedFor(state, now), latest });
  }

  /**
   * /admin/review-account?k=...: makes the Google OAuth review account (or gives it a new password) and shows the
   * password once. Only a signed link (purpose "review-account", at most 24 hours) opens it; no admin session.
   */
  async function handleReviewAccount(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (request.method !== "GET") throw new HttpError(405, "Method not allowed");
    const signingKey = dependencies.env.SESSION_SIGNING_KEY!;
    const k = url.searchParams.get("k");
    // Never indexed, cached or sent on as a referrer: the page carries a password.
    response.setHeader("x-robots-tag", "noindex, nofollow, noarchive");
    response.setHeader("cache-control", "no-store");
    response.setHeader("referrer-policy", "no-referrer");
    if (!reviewAccountTokenValid(signingKey, k, dependencies.clock.now())) {
      if (k && !limiter.allow(`${requestIp(request)}:review-link`, 20, 15 * 60_000)) throw new HttpError(429, "Too many requests");
      return sendHtml(response, 401, renderLogin("", { emailLink: adminSignIn.enabled }));
    }
    // A chat app's link preview must not reset the password Brock just copied: it gets a page that changes nothing.
    if (isLinkPreview(request.headers["user-agent"])) {
      return sendHtml(response, 200, renderReviewAccount({ state: "error", message: "Open this link in a browser to see the review account." }));
    }
    try {
      const result = await ensureReviewAccount(dependencies.store, dependencies.clock);
      // The password is never logged.
      log({ level: "warn", event: result.created ? "review_account_created" : "review_account_password_reset", tenantId: result.tenantId });
      return sendHtml(response, 200, renderReviewAccount({ state: "ready", email: result.email, password: result.password, loginUrl: `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/login`, created: result.created }));
    } catch (error) {
      if (!(error instanceof ReviewAccountError)) throw error;
      log({ level: "error", event: "review_account_refused", error: safeError(error) });
      return sendHtml(response, 409, renderReviewAccount({ state: "error", message: error.message }));
    }
  }

  /**
   * /admin/founder-calendars: connect Brock's Google accounts, pick which one takes bookings, see his windows.
   * Open with the admin session, or with a signed link (k) that lasts at most 24 hours; on a form, k is the CSRF proof.
   */
  async function handleFounderCalendars(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const method = request.method ?? "GET";
    const signingKey = dependencies.env.SESSION_SIGNING_KEY!;
    const now = dependencies.clock.now();
    const session = readCookie(request, "afo_admin");
    const bearer = bearerMatches(request, dependencies.env.ADMIN_TOKEN);
    const adminSession = verifyAdminSession(session, signingKey);
    const form = method === "POST" ? parseForm(await readBody(request, 4_000)) : null;
    const k = form ? form.get("k") : url.searchParams.get("k");
    const linked = founderConnectTokenValid(signingKey, k, now);
    if (!bearer && !adminSession && !linked) {
      if (k && !limiter.allow(`${requestIp(request)}:founder-link`, 20, 15 * 60_000)) throw new HttpError(429, "Too many requests");
      return sendHtml(response, 401, renderLogin("", { emailLink: adminSignIn.enabled }));
    }
    const viaLink = linked && !bearer && !adminSession;
    const back = (query: string): string => `/admin/founder-calendars?${viaLink ? `k=${encodeURIComponent(k!)}&` : ""}${query}`;
    if (method === "GET" && url.pathname === "/admin/founder-calendars/connect") {
      const client = clientForNewConnections(dependencies.env);
      if (!client) throw new HttpError(503, "Google OAuth is not configured on the server");
      const secure = dependencies.env.NODE_ENV === "production";
      const attempt = createGoogleOAuthAttempt(oauthAttemptKey(`${signingKey}:founder-calendar`, client.name), secure, now.getTime(), FOUNDER_OAUTH_PATH);
      const value = attempt.cookie.slice(attempt.cookie.indexOf("=") + 1, attempt.cookie.indexOf(";"));
      const authorization = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      authorization.search = new URLSearchParams({
        client_id: client.id,
        redirect_uri: `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/app/integrations/google/callback`,
        response_type: "code",
        access_type: "offline",
        prompt: "consent",
        scope: FOUNDER_GOOGLE_SCOPES.join(" "),
        state: attempt.state,
        code_challenge: attempt.challenge,
        code_challenge_method: "S256",
      }).toString();
      // The way back: the link this connect started with, never a fresh one. A connect with admin access mints no
      // link at all (one in the address would sit in history and logs and work without the session).
      const returnLink = viaLink ? k! : FOUNDER_RETURN_ADMIN;
      response.setHeader("set-cookie", [
        `${FOUNDER_OAUTH_COOKIE}=${value}; Path=${FOUNDER_OAUTH_PATH}; HttpOnly; SameSite=Lax; Max-Age=600${secure ? "; Secure" : ""}`,
        `${FOUNDER_RETURN_COOKIE}=${encodeURIComponent(returnLink)}; Path=${FOUNDER_OAUTH_PATH}; HttpOnly; SameSite=Lax; Max-Age=600${secure ? "; Secure" : ""}`,
      ]);
      return redirect(response, authorization.toString());
    }
    if (form) {
      if (!linked && !bearer && !(session && verifyCsrf(session, form.get("csrf"), signingKey))) throw new HttpError(403, "Invalid CSRF token");
      const accountId = form.get("account") ?? "";
      if (url.pathname === "/admin/founder-calendars/book-here") {
        const done = await founderCalendars.setBookHere(accountId);
        return redirect(response, back(done ? "done=book-here" : "error=missing"));
      }
      if (url.pathname === "/admin/founder-calendars/disconnect") {
        await founderCalendars.disconnect(accountId);
        log({ level: "info", event: "founder_calendar_disconnected" });
        return redirect(response, back("done=disconnected"));
      }
      throw new HttpError(404, "Not found");
    }
    if (method !== "GET" || url.pathname !== "/admin/founder-calendars") throw new HttpError(404, "Not found");
    const accounts = await founderCalendars.accounts();
    let readError: string | null = null;
    let perAccount: Record<string, number> = {};
    const preview = accounts.length === 0 ? [] : await founder.openSlotsByAccount().then((result) => {
      perAccount = result.perAccount;
      return result.all;
    }).catch((error: unknown) => {
      log({ level: "warn", event: "founder_slots_failed", error: safeError(error), ...(error instanceof FounderCalendarReadError ? { accountId: error.accountId, reason: error.reason } : {}) });
      if (error instanceof FounderCalendarReadError) readError = `Couldn't read ${error.account} (${error.reason}). Disconnect it or connect it again.`;
      return null;
    });
    const notices: Record<string, string> = { connected: "Connected. Connect another account, or pick which one takes bookings.", "book-here": "Saved. New setup calls go on that calendar.", disconnected: "Disconnected." };
    const errors: Record<string, string> = { declined: "Google sign-in was cancelled. Connect again when you're ready.", partial: "That account isn't connected. Leave both calendar boxes ticked and connect again.", failed: "Couldn't connect that account. Try again.", missing: "That account isn't connected anymore." };
    return sendHtml(response, 200, renderFounderCalendars({
      accounts,
      auth: viaLink ? { k: k! } : { csrf: session && adminSession ? csrfForSession(session, signingKey) : "bearer-auth" },
      connectHref: viaLink ? `/admin/founder-calendars/connect?k=${encodeURIComponent(k!)}` : "/admin/founder-calendars/connect",
      windows: dependencies.env.FOUNDER_BOOKING_WINDOWS,
      timeZone: dependencies.env.FOUNDER_TIMEZONE,
      preview,
      readError,
      perAccount,
      chrome: adminChrome(),
      notice: notices[url.searchParams.get("done") ?? ""],
      error: errors[url.searchParams.get("error") ?? ""],
    }));
  }

  /**
   * Google's return from a founder calendar connect, at the shared redirect URI. False (handled elsewhere, as
   * today) unless the state was signed for a founder connect and matches this browser's founder cookie.
   */
  async function finishFounderConnect(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const signingKey = dependencies.env.SESSION_SIGNING_KEY;
    if (!signingKey) return false;
    const now = dependencies.clock.now();
    const attempt = clientForAttempt(dependencies.env, `${signingKey}:founder-calendar`, (key) => verifyGoogleOAuthAttempt(url.searchParams.get("state"), readCookie(request, FOUNDER_OAUTH_COOKIE), key, now.getTime()));
    if (!attempt) return false;
    const secure = dependencies.env.NODE_ENV === "production";
    response.setHeader("set-cookie", [FOUNDER_OAUTH_COOKIE, FOUNDER_RETURN_COOKIE].map((name) => `${name}=; Path=${FOUNDER_OAUTH_PATH}; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`));
    // Back to the calendars page with the same signed link the connect started with, never a new one (so a link
    // can't renew itself here), and none once it has run out.
    const returnLink = readCookie(request, FOUNDER_RETURN_COOKIE);
    const linked = returnLink && founderConnectTokenValid(signingKey, returnLink, now) ? returnLink : null;
    const back = (query: string): void => {
      const target = `/admin/founder-calendars?${linked ? `k=${encodeURIComponent(linked)}&` : ""}${query}`;
      if (linked || returnLink !== FOUNDER_RETURN_ADMIN) return redirect(response, target);
      // Started with admin access: a redirect at the end of Google's trip leaves the SameSite=Strict admin cookie
      // behind, but this page's own refresh is a same-site navigation, so the admin session opens the page.
      sendHtml(response, 200, `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${target}"><title>Founder calendars</title><p><a href="${target}">Back to your calendars</a></p>`);
    };
    const code = url.searchParams.get("code");
    if (url.searchParams.has("error") || !code) {
      back("error=declined");
      return true;
    }
    try {
      const result = await founderCalendars.exchangeCode(attempt.client, code, attempt.result, `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/app/integrations/google/callback`);
      const account = await founderCalendars.connect({ client: attempt.client, ...result });
      log({ level: "info", event: "founder_calendar_connected", accountId: account.id, calendars: account.calendarsSource });
      back("done=connected");
    } catch (error) {
      log({ level: "warn", event: "founder_calendar_connect_failed", error: safeError(error) });
      back(`error=${error instanceof FounderConnectError ? "partial" : "failed"}`);
    }
    return true;
  }

  async function continueForwardingCheck(tenantId: string, startedAt: string | null, envelope: ReturnType<typeof parseTelnyxEnvelope>): Promise<void> {
    // One check record per shop, written by the check endpoint and by each of these steps: never interleave.
    const speak = await dependencies.store.withLock(`forwarding-check:${tenantId}`, () => continueForwardingCheckLocked(tenantId, startedAt, envelope));
    if (!speak) return;
    // Picked up. If forwarding works, Call Otto's own line is what answered: give that a moment to register,
    // then say what this call is (to a person or a screener) instead of dead air, or hang up if it can't be said.
    await new Promise((resolve) => setTimeout(resolve, dependencies.env.NODE_ENV === "test" ? 0 : 1_500));
    const confirmedAt = await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "confirmed_at");
    if (confirmedAt && confirmedAt >= speak.startedAt) return;
    const client = new TelnyxForwardingClient({ apiKey: dependencies.env.TELNYX_API_KEY!, ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}) });
    const spoke = await client.speak(speak.callControlId, FORWARDING_CHECK_SPEECH, `check-speak:${envelope.data.id}`, typeof envelope.data.payload.client_state === "string" ? envelope.data.payload.client_state : null);
    if (!spoke) await client.hangUp(speak.callControlId);
    log({ level: "info", event: "forwarding_check_answered_by_phone", tenantId, afterMs: speak.afterMs });
  }

  async function continueForwardingCheckLocked(tenantId: string, startedAt: string | null, envelope: ReturnType<typeof parseTelnyxEnvelope>): Promise<{ callControlId: string; startedAt: string; afterMs: number } | null> {
    const callControlId = envelope.data.payload.call_control_id;
    if (typeof callControlId !== "string") return null;
    if (envelope.data.event_type === "call.speak.ended") {
      // Our explanation finished on one of our own test legs (client_state says so): always hang it up, even when a
      // newer test has started, so an old leg never sits on the owner's phone while the next test rings it.
      if (dependencies.env.TELNYX_API_KEY) await new TelnyxForwardingClient({ apiKey: dependencies.env.TELNYX_API_KEY, ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}) }).hangUp(callControlId);
      return null;
    }
    let check: ForwardingCheckRecord | null = null;
    try { check = JSON.parse(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "check") ?? "null") as ForwardingCheckRecord | null; } catch { check = null; }
    // This call's test isn't saved yet (a very fast pick-up beat our own save): have Telnyx send it again.
    if (startedAt && (!check || check.startedAt < startedAt)) throw new Error("Forwarding check not saved yet");
    // Only the latest check's leg; an older leg finishing late never rewrites a newer test.
    if (!check || (startedAt ? check.startedAt !== startedAt : check.callControlId !== callControlId)) return null;
    if (!check.callControlId) check = { ...check, callControlId };
    const at = envelope.data.occurred_at ?? dependencies.clock.now().toISOString();
    const type = envelope.data.event_type;
    if (type === "call.answered") {
      if (!check.answeredAt) await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "check", JSON.stringify({ ...check, answeredAt: at }));
      const confirmedAt = await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "confirmed_at");
      if ((confirmedAt && confirmedAt >= check.startedAt) || !dependencies.env.TELNYX_API_KEY) return null;
      return { callControlId, startedAt: check.startedAt, afterMs: Date.parse(at) - Date.parse(check.startedAt) };
    }
    if (type === SCREENING_DETECTED_EVENT || type === AMD_ENDED_EVENT || type === GREETING_ENDED_EVENT) {
      // Premium AMD on our test call. The phone's own screener (iOS Call Screening or Live Voicemail) answering
      // means carrier forwarding can never fire: the app says so at once, while our short explanation plays.
      // Telnyx sends "machine" first for Apple's screener too, then the screening tone (call_screening.detected) or
      // the end of its prompt (greeting.ended: prompt_ended). Only the first verdict is kept.
      const confirmedAt = await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "confirmed_at");
      if (confirmedAt && confirmedAt >= check.startedAt) return null;
      const result = typeof envelope.data.payload.result === "string" ? envelope.data.payload.result.slice(0, 40) : null;
      const screened = type === SCREENING_DETECTED_EVENT || (type === GREETING_ENDED_EVENT && result === "prompt_ended");
      if (screened && !check.screenedAt) {
        await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "check", JSON.stringify({ ...check, screenedAt: at }));
        log({ level: "info", event: "forwarding_check_phone_screens", tenantId, afterMs: Date.parse(at) - Date.parse(check.startedAt) });
      }
      if (type === AMD_ENDED_EVENT && result && !check.amdResult) {
        const judged = { ...check, amdResult: result };
        await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "check", JSON.stringify(judged));
        // A "machine" verdict that lands after the hangup is what makes this test a voicemail miss: count it here too.
        await countVoicemailMiss(tenantId, judged);
      } else if (type === AMD_ENDED_EVENT) await countVoicemailMiss(tenantId, check);
      return null;
    }
    if (type === "call.hangup") {
      const cause = typeof envelope.data.payload.hangup_cause === "string" ? envelope.data.payload.hangup_cause.slice(0, 40) : null;
      const source = typeof envelope.data.payload.hangup_source === "string" ? envelope.data.payload.hangup_source.slice(0, 20) : null;
      const ended = check.endedAt ? check : { ...check, endedAt: at, hangupCause: cause, hangupSource: source };
      if (!check.endedAt) await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "check", JSON.stringify(ended));
      await countVoicemailMiss(tenantId, ended);
      log({ level: "info", event: "forwarding_check_ended", tenantId, answered: Boolean(check.answeredAt), cause });
    }
    return null;
  }

  /**
   * Every inbound call proves the forwarded line reaches us, except one from the business number itself: that's a
   * real call (the owner dialing Otto from that phone, or a genuine missed call), never proof, unless our automatic
   * check is open (some carriers show the forwarding phone's own number on the forwarded test).
   * Our own number (TELNYX_FROM_NUMBER) only ever calls owners (tests, urgent alerts, the setup helper): one of those
   * reaching the shop's line was forwarded there. It proves forwarding works, it's ended at once and never becomes a
   * call record, so Otto never talks to Otto. A pass while a test is open records what the owner was set up for when
   * they started it; how long it took never decides which code is on.
   */
  async function noteForwardedCall(tenantId: string, callerPhone: string, callControlId: string, occurredAt?: string | null): Promise<"check" | "customer"> {
    const now = dependencies.clock.now();
    const [checkJson, businessNumber] = await Promise.all([
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "check"),
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "business_number"),
    ]);
    let check: ForwardingCheckRecord | null = null;
    try { check = checkJson ? JSON.parse(checkJson) as ForwardingCheckRecord : null; } catch { check = null; }
    const open = Boolean(check) && now.getTime() - Date.parse(check!.startedAt) < FORWARDING_CHECK_WINDOW_MS;
    const ours = Boolean(dependencies.env.TELNYX_FROM_NUMBER) && callerPhone === dependencies.env.TELNYX_FROM_NUMBER;
    const fromCheck = ours || (open && check?.method === "auto" && businessNumber !== null && callerPhone === businessNumber);
    if (!fromCheck && businessNumber !== null && callerPhone === businessNumber) return "customer";
    // The setup helper ringing the business number, forwarded back here: end its leg before the helper can start.
    if (ours) await endLoopedSetupCall(tenantId, businessNumber, now, open && check ? check.startedAt : null);
    await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "confirmed_at", now.toISOString());
    // Only the test's own leg records what it was set up for (a manual test comes from any phone): a customer call
    // landing during the test proves forwarding works, never which choice is on.
    if (open && check && (fromCheck || check.method === "manual")) {
      const choice = check.choice ?? forwardingChoice((await dependencies.store.getConfig(tenantId)).operationMode);
      // Our own call is timed from when we placed it to when Telnyx says it reached Otto (the event's own time: a
      // retried or slow webhook never stretches it). Ring first that got here with no ring: every call is still
      // forwarded, recorded as every call, so the card shows the one clear-it code and Otto keeps off this number
      // until a ring-first test passes. Every call that rang first: the every-call code isn't on yet.
      const eventMs = occurredAt ? Date.parse(occurredAt) : Number.NaN;
      const afterMs = eventMs - Date.parse(check.startedAt);
      // While the setup helper is on the line with that phone it's busy, and busy forwards at once: not timed then.
      const helper = readSetupCall(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "setup_call"));
      const phoneBusy = Boolean(helper?.to && helper.to === businessNumber && !helper.endedAt && helper.startedAt && now.getTime() - Date.parse(helper.startedAt) < SETUP_CALL_STALE_MS);
      const timed = fromCheck && check.method === "auto" && !phoneBusy && Number.isFinite(afterMs) && afterMs >= 0;
      const atOnce = timed && choice === "ring-first" && ringFirstVerdict(afterMs) === "at_once";
      const rangFirst = timed && choice === "every-call" && everyCallVerdict(afterMs) === "rang";
      // Ring first is proven only by our own timed call: a test from another phone, or one we couldn't time, says
      // calls reach Otto but not that the phone rang first, so it never records ring first.
      const proves = choice === "every-call" ? !rangFirst : timed && !atOnce;
      // Under the test's lock, and only for the test that's still the newest: an older test landing late never
      // rewrites what a newer one recorded.
      await dependencies.store.withLock(`forwarding-check:${tenantId}`, async () => {
        let latest: ForwardingCheckRecord | null = null;
        try { latest = JSON.parse(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "check") ?? "null") as ForwardingCheckRecord | null; } catch { latest = null; }
        if (latest?.startedAt !== check!.startedAt) return;
        if (timed) await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "check", JSON.stringify({ ...latest, forwardedAfterMs: afterMs, ...(atOnce ? { atOnce: true } : {}), ...(rangFirst ? { rangFirst: true } : {}) }));
        if (atOnce) await saveTestedFor(tenantId, { mode: "every-call", code: null, at: now.toISOString() });
        else if (proves) await saveTestedFor(tenantId, { mode: choice, code: check!.code ?? null, at: now.toISOString(), rangSeconds: choice === "ring-first" ? rangSeconds(afterMs) : null, ...(timed ? { timed: true } : {}) });
        // Ring first that never rang moves the codes one step on (ringFirstTry); one that rang starts them over.
        if (atOnce) {
          const misses = parseRingFirstMisses(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "ring_first_misses"));
          await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "ring_first_misses", String(misses + 1));
        } else if (proves && choice === "ring-first") await keepRingFirstMisses(tenantId);
      });
      if (timed) log({ level: "info", event: atOnce ? "forwarding_check_forwards_all" : rangFirst ? "forwarding_check_rang_first" : "forwarding_check_timed", tenantId, afterMs, choice });
    }
    if (!fromCheck) return "customer";
    await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "check_inbound_call", callControlId);
    if (open && check?.callControlId && dependencies.env.TELNYX_API_KEY) {
      await new TelnyxForwardingClient({ apiKey: dependencies.env.TELNYX_API_KEY, ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}) })
        .hangUp(check.callControlId).catch((error) => log({ level: "warn", event: "forwarding_check_hangup_failed", tenantId, error: safeError(error) }));
    }
    log({ level: "info", event: "forwarding_check_passed", tenantId });
    return "check";
  }

  /**
   * A ring-first test of ours that ended in voicemail: the code never took (the forward would have fired at the ring
   * time, long before voicemail). It is a miss like one that never rang, so the codes move one step on
   * (ringFirstTry): clear and retry, then the other form, then help.
   * Counted when the test's outcome is settled as voicemail, from whichever event settles it (the hangup, or a
   * "machine" verdict that arrives after it), and marked on the test (missCounted) so one test moves the codes on
   * exactly once whatever the order of events and however often one is sent again. Always called under the test's
   * lock, with the test record as just saved.
   */
  async function countVoicemailMiss(tenantId: string, check: ForwardingCheckRecord): Promise<void> {
    if (check.choice !== "ring-first" || check.method !== "auto" || check.missCounted === true) return;
    const [confirmedAt, missesValue] = await Promise.all([
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "confirmed_at"),
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "ring_first_misses"),
    ]);
    const status = forwardingCheckStatus({ ...check, method: "auto" }, confirmedAt, dependencies.clock.now().toISOString());
    if (!voicemailMiss({ choice: check.choice, status })) return;
    // Count first, then mark the test counted. The store has no transaction across the two keys: if the second write
    // fails, a retry counts this test again (the ladder moves one step further), never zero times (the owner stuck on
    // the same failed code).
    await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "ring_first_misses", String(parseRingFirstMisses(missesValue) + 1));
    await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "check", JSON.stringify({ ...check, missCounted: true }));
    log({ level: "info", event: "forwarding_check_voicemail_miss", tenantId });
  }

  /** After a ring-first pass or a change of choice: the ring-first codes start over (see ringFirstMissesKept). */
  async function keepRingFirstMisses(tenantId: string): Promise<void> {
    const [missesValue, carrierJson] = await Promise.all([
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "ring_first_misses"),
      dependencies.store.getIntegrationSecret(tenantId, "forwarding", "carrier"),
    ]);
    const misses = parseRingFirstMisses(missesValue);
    if (!misses) return;
    let name: string | null = null;
    try { name = carrierJson ? (JSON.parse(carrierJson) as CarrierInfo).name ?? null : null; } catch { name = null; }
    const kept = ringFirstMissesKept(gsmNetwork(name), misses);
    if (kept === misses) return;
    if (kept) await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "ring_first_misses", String(kept));
    else await dependencies.store.deleteIntegrationSecret(tenantId, "forwarding", "ring_first_misses");
  }

  async function saveTestedFor(tenantId: string, record: TestedFor): Promise<void> {
    await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "tested_for", JSON.stringify(record));
  }

  /**
   * Our own call reached the shop's line while the setup helper was ringing the business number (placed in the last
   * minute, still up): it's the helper's leg, forwarded back. Mark it ended as looped under the setup-call lock (so its
   * answer never starts the helper) and hang it up; the screen says their phone already sends every call to Otto. How fast it came back
   * never decides what's on: a Decline, a busy phone or no signal forward as fast as forward-all does.
   * While any forwarding test is open, or once the helper was picked up, this call is taken to be something else of
   * ours (the test's own leg), so the helper is left alone.
   */
  async function endLoopedSetupCall(tenantId: string, businessNumber: string | null, now: Date, openTestStartedAt: string | null): Promise<void> {
    if (!businessNumber) return;
    // Every call is on (picked, or what the last test found): their phone sends every call to Otto. Otherwise it was
    // missed or declined and forwarded like any missed call.
    const [config, state] = await Promise.all([dependencies.store.getConfig(tenantId), readForwarding(tenantId)]);
    const nowIso = now.toISOString();
    const latest = state.check ? { startedAt: state.check.startedAt, choice: state.check.choice ?? null, status: forwardingCheckStatus(state.check, state.confirmedAt, nowIso) } : null;
    // Our call really did come back here, so the choice counts too (unlike before a call is placed, where only a test
    // does): every call picked, or left with its code maybe still on, and the call returned means it is on.
    const outcome: SetupCallOutcome = everyCallLikelyOn({ mode: config.operationMode, testedFor: currentTestedFor(state, nowIso), latest }) || mayForwardAll({ mode: config.operationMode, testedFor: state.testedFor ?? null }) ? "looped" : "missed";
    const ended = await dependencies.store.withLock(`setup-call:${tenantId}`, async () => {
      const call = readSetupCall(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "setup_call"));
      // Any phone we rang for the helper (the owner's mobile, often the business number itself) that forwards here.
      // Picked up: the owner is talking to the helper, so this is some other call of ours. A forwarding test still
      // open (started before or after the helper) is the likelier source of this call: the helper is left alone.
      if (!call?.callControlId || call.endedAt || !call.startedAt || call.answeredAt) return null;
      if (openTestStartedAt) return null;
      const afterMs = now.getTime() - Date.parse(call.startedAt);
      if (!(afterMs < 60_000)) return null;
      await dependencies.store.saveIntegrationSecret(tenantId, "forwarding", "setup_call", JSON.stringify({ ...call, endedAt: now.toISOString(), hangupCause: "no_answer", outcome } satisfies SetupCallRecord));
      return { callControlId: call.callControlId, afterMs };
    });
    if (!ended) return;
    log({ level: "info", event: "setup_call_forwarded_back", tenantId, afterMs: ended.afterMs });
    log({ level: "info", event: "setup_call_ended", tenantId, outcome, cause: "forwarded_back", talkedSec: 0, booked: false });
    await setupCaller()?.hangUp(ended.callControlId).catch((error: unknown) => log({ level: "warn", event: "setup_call_hangup_failed", tenantId, error: safeError(error) }));
    // Looped: the screen says their phone already sends every call to Otto, with a time to book. Missed: our team emails.
    if (outcome === "missed") await founder.queueSafely(tenantId, "no_answer");
  }

  /**
   * Before a mode or ring-time change, write down what the phone may be set up for, since a pass only records what
   * a test proved. Only dialing or a test is evidence; picking a choice never is (walk 12: "Otto answers every call"
   * tapped and then "Ring my phone first", nothing dialed, recorded every call as on and made Call me now refuse).
   * - Leaving every call after the app saw its code dialed on this visit (`dialedEveryCall`): forward-all may be on,
   *   and it wins over the ring-first code. Recorded as every call unless a test already says so, so Otto keeps off
   *   the number (helper, urgent calls, transfers) until a ring-first test passes. Dialed where the app couldn't see
   *   it (another phone): a ring-first test that reaches Otto with no ring records it then, and a setup call that
   *   comes back to the Otto line ends as looped.
   * - Forwarding that worked before any test recorded anything: assume the old settings, so the change still shows
   *   the one new code to dial.
   */
  async function rememberLegacyTestedFor(tenantId: string, config: BusinessConfig, nextMode: ForwardingMode, evidence: { dialedEveryCall?: boolean } = {}): Promise<void> {
    const [state, lineNumber] = await Promise.all([
      readForwarding(tenantId),
      dependencies.store.getIntegrationSecret(tenantId, "telnyx", "inbound_number"),
    ]);
    const plan = lineNumber && state.businessNumber && state.carrier ? shopForwardingPlan(state.carrier, lineNumber, config.operationMode, config.answerAfterRings, state.ringFirstMisses) : null;
    const leavingEveryCall = config.operationMode === "always" && nextMode !== "always" && plan !== null && plan.family !== "unknown";
    if (leavingEveryCall && evidence.dialedEveryCall) {
      if (state.testedFor?.mode === "every-call") return;
      await saveTestedFor(tenantId, { mode: "every-call", code: plan.on, at: dependencies.clock.now().toISOString(), assumed: true });
      return;
    }
    if (state.testedFor || !state.confirmedAt) return;
    await saveTestedFor(tenantId, { mode: forwardingChoice(config.operationMode), code: plan?.on ?? null, at: state.confirmedAt });
  }

  /**
   * "Test again" while the last test call is still up (the phone's screener still on the line, our explanation still
   * playing): hang it up and give it a moment to clear, so the new test never reaches a phone that's busy on the old
   * one (busy forwarding would send it to Otto and pass a phone that still answers calls itself).
   */
  async function hangUpLiveCheck(tenantId: string): Promise<void> {
    if (!dependencies.env.TELNYX_API_KEY) return;
    let previous: ForwardingCheckRecord | null = null;
    try { previous = JSON.parse(await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "check") ?? "null") as ForwardingCheckRecord | null; } catch { previous = null; }
    if (!previous?.callControlId || previous.method !== "auto" || previous.endedAt) return;
    if (dependencies.clock.now().getTime() - Date.parse(previous.startedAt) >= FORWARDING_CHECK_WINDOW_MS) return;
    // A test that reached Otto was already hung up when it passed.
    const confirmedAt = await dependencies.store.getIntegrationSecret(tenantId, "forwarding", "confirmed_at");
    if (confirmedAt && confirmedAt >= previous.startedAt) return;
    await new TelnyxForwardingClient({ apiKey: dependencies.env.TELNYX_API_KEY, ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}) })
      .hangUp(previous.callControlId).catch((error) => log({ level: "warn", event: "forwarding_check_hangup_failed", tenantId, error: safeError(error) }));
    // Something on the phone had it (a screener, Live Voicemail, a person): let the phone clear the call first.
    if (previous.answeredAt) await new Promise((resolve) => setTimeout(resolve, dependencies.env.NODE_ENV === "test" ? 0 : 1_500));
  }

  /** Lapse and restore run under `billing:<tenant>`, the lock the grace sweep holds while it releases a line. */
  async function handleBillingLapse(tenantId: string, status: SubscriptionRecord["status"], eventId: string): Promise<void> {
    await dependencies.store.withLock(`billing:${tenantId}`, () => handleBillingLapseLocked(tenantId, status, eventId));
  }

  async function handleBillingRestored(tenantId: string, eventId: string): Promise<void> {
    await dependencies.store.withLock(`billing:${tenantId}`, () => handleBillingRestoredLocked(tenantId, eventId));
  }

  async function handleBillingLapseLocked(tenantId: string, status: SubscriptionRecord["status"], eventId: string): Promise<void> {
    const account = await dependencies.store.getOwnerAccountByTenant(tenantId);
    if (account?.status !== "active") return;
    if ((await dependencies.store.getConfig(tenantId)).paused) return; // already off (billing or owner)
    // Billing lapse keeps the number answering with voicemail for the grace period; account deletion still disconnects.
    const grace = await startGraceLine(tenantId).catch((error) => {
      log({ level: "error", event: "billing_lapse_voicemail_failed", tenantId, error: safeError(error) });
      throw new HttpError(502, "Could not move the phone line to voicemail; Stripe will retry");
    });
    if (!grace) await pauseLiveRoute(tenantId).catch((error) => {
      log({ level: "error", event: "billing_lapse_pause_failed", tenantId, error: safeError(error) });
      throw new HttpError(502, "Could not pause the live phone route; Stripe will retry");
    });
    const config = await dependencies.store.withLock(`config:${tenantId}`, async () => {
      const current = await dependencies.store.getConfig(tenantId);
      // Remember that billing (not the owner) paused it, so payment can turn it back on.
      await dependencies.store.saveConfig({ ...current, paused: true, pausedForBilling: !current.paused || current.pausedForBilling === true });
      return current;
    });
    const now = dependencies.clock.now().toISOString();
    const family = (await readForwarding(tenantId)).carrier?.family ?? null;
    // What happened and what callers get now, then the one fix (a link straight to the plan) or how to stop forwarding.
    const body = billingPausedText({ status, graceDays: grace ? GRACE_DAYS : null, family, baseUrl: dependencies.env.PUBLIC_BASE_URL });
    for (const destinationRef of config.ownerNotificationRefs) {
      await dependencies.store.enqueueNotification({
        id: randomUUID(), tenantId, callId: null, channel: "sms", destinationRef,
        body,
        priority: "high", state: "pending", attempts: 0, nextAttemptAt: now,
        idempotencyKey: `billing-lapse:${tenantId}:${eventId}:${destinationRef}`,
        providerReceipt: null, lastError: null, createdAt: now, sentAt: null,
      });
    }
    log({ level: "warn", event: grace ? "billing_lapse_voicemail" : "billing_lapse_paused", tenantId, status });
  }

  /** Billing paused this shop and it has now paid: reconnect the line and tell the owner. */
  async function handleBillingRestoredLocked(tenantId: string, eventId: string): Promise<void> {
    const account = await dependencies.store.getOwnerAccountByTenant(tenantId);
    if (account?.status !== "active") return;
    const config = await dependencies.store.getConfig(tenantId);
    if (!config.pausedForBilling) {
      await clearGrace(dependencies.store, tenantId);
      return;
    }
    const [route, inboundNumber] = await Promise.all([
      dependencies.store.getProviderRouteForTenant("telnyx", tenantId),
      dependencies.store.getIntegrationSecret(tenantId, "telnyx", "inbound_number"),
    ]);
    if (route && inboundNumber && dependencies.env.TELNYX_API_KEY) {
      // Reconnects from either state: disconnected, or on the grace-period voicemail.
      await voiceRouting(inboundNumber, route.externalId).setPaused(false).catch((error) => {
        log({ level: "error", event: "billing_restore_resume_failed", tenantId, error: safeError(error) });
        throw new HttpError(502, "Could not reconnect the live phone route; Stripe will retry");
      });
    }
    await dependencies.store.withLock(`config:${tenantId}`, async () => {
      const current = await dependencies.store.getConfig(tenantId);
      await dependencies.store.saveConfig({ ...current, paused: false, pausedForBilling: false });
    });
    await clearGrace(dependencies.store, tenantId);
    const now = dependencies.clock.now().toISOString();
    for (const destinationRef of config.ownerNotificationRefs) {
      await dependencies.store.enqueueNotification({
        id: randomUUID(), tenantId, callId: null, channel: "sms", destinationRef,
        body: billingRestoredText(),
        priority: "normal", state: "pending", attempts: 0, nextAttemptAt: now,
        idempotencyKey: `billing-restored:${tenantId}:${eventId}:${destinationRef}`,
        providerReceipt: null, lastError: null, createdAt: now, sentAt: null,
      });
    }
    log({ level: "info", event: "billing_restored_resumed", tenantId });
  }

  /**
   * A successful charge (a paid invoice, or a checkout paid) for a shop on free creator access, or past it: it is a
   * paying shop now. Its Stripe subscription is read and applied like any payment (plan, status, line), and its grant
   * is done, so the expiry pass never ends a paying shop. Called under the billing lock.
   */
  async function creatorPaid(tenantId: string, event: StripeEvent): Promise<void> {
    const existing = await dependencies.store.getSubscription(tenantId);
    if (isCreatorStatus(existing?.status) || existing?.status === "creator_ended") {
      const subscriptionId = chargeSubscriptionId(event);
      if (!stripeClient || !subscriptionId) {
        log({ level: "error", event: "creator_payment_unreconciled", tenantId, stripeEventType: event.type });
        return;
      }
      const live = await stripeClient.retrieveSubscription(subscriptionId)
        .catch(() => { throw new HttpError(502, "Stripe subscription lookup failed; Stripe will retry"); });
      if ((live.tenantId && live.tenantId !== tenantId) || !stripeClient.hasPlanPrice(live.priceIds)) {
        log({ level: "error", event: "creator_payment_unreconciled", tenantId, stripeEventType: event.type, reason: "subscription" });
        return;
      }
      await syncPlan(tenantId, live);
      const now = dependencies.clock.now().toISOString();
      const record: SubscriptionRecord = {
        tenantId, providerCustomerId: live.customer ?? null, providerSubscriptionId: live.id, status: live.status,
        currentPeriodEnd: live.currentPeriodEnd ?? null,
        providerEventCreatedAt: typeof event.created === "number" ? new Date(event.created * 1_000).toISOString() : now,
        createdAt: existing?.createdAt ?? now, updatedAt: now,
      };
      // As any billing event: the line first, then the record.
      if (!isPaidStatus(record.status)) await handleBillingLapse(tenantId, record.status, event.id);
      else await handleBillingRestored(tenantId, event.id);
      await dependencies.store.saveSubscription(record);
      if (isPaidStatus(record.status)) await dependencies.store.deleteIntegrationSecret(tenantId, "stripe", "open_checkout");
      log({ level: "info", event: "creator_access_converted_to_paid", tenantId, status: record.status });
    }
    // Paying now (here, or by the checkout just applied): its grant is done.
    if (!isCreatorStatus((await dependencies.store.getSubscription(tenantId))?.status)) await creatorAccess.paid(tenantId);
  }

  /**
   * A completed Checkout session that we made for this shop: the card step's subscription Checkout (client reference
   * is the shop, or it is the session we stored), finished by the owner (paid, or the card taken for a trial).
   */
  async function ourCompletedCheckout(tenantId: string, event: StripeEvent): Promise<boolean> {
    if (event.type !== "checkout.session.completed") return false;
    const session = event.data.object as { id?: unknown; mode?: unknown; status?: unknown; client_reference_id?: unknown };
    if (session.mode !== "subscription" || session.status !== "complete") return false;
    if (session.client_reference_id === tenantId) return true;
    const stored = await dependencies.store.getIntegrationSecret(tenantId, "stripe", "open_checkout");
    return Boolean(stored && typeof session.id === "string" && (JSON.parse(stored) as { id?: string }).id === session.id);
  }

  /** The Stripe subscription a charge (a paid invoice, or a completed Checkout) is for, or null. */
  function chargeSubscriptionId(event: StripeEvent): string | null {
    const object = event.data.object as { subscription?: unknown; parent?: { subscription_details?: { subscription?: unknown } } };
    return typeof object.subscription === "string" ? object.subscription
      : typeof object.parent?.subscription_details?.subscription === "string" ? object.parent.subscription_details.subscription : null;
  }

  /**
   * Whether a charge may change a shop on free creator access, or past it: a paid invoice for a subscription Stripe
   * says is this shop's (on one of our plan prices), or a completed subscription Checkout we made for it.
   */
  async function creatorChargeAllowed(tenantId: string, event: StripeEvent): Promise<boolean> {
    if (event.type === "checkout.session.completed") return ourCompletedCheckout(tenantId, event);
    if (event.type !== "invoice.paid" && event.type !== "invoice.payment_succeeded") return false;
    const subscriptionId = chargeSubscriptionId(event);
    if (!stripeClient || !subscriptionId) return false;
    const live = await stripeClient.retrieveSubscription(subscriptionId)
      .catch(() => { throw new HttpError(502, "Stripe subscription lookup failed; Stripe will retry"); });
    return live.tenantId === tenantId && stripeClient.hasPlanPrice(live.priceIds);
  }

  async function handleStripe(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!dependencies.env.STRIPE_WEBHOOK_SECRET) throw new HttpError(503, "Stripe webhooks are not configured");
    const rawBody = await readBody(request, 256_000);
    let event;
    try {
      event = verifyStripeWebhook(rawBody, singleHeader(request.headers["stripe-signature"]), dependencies.env.STRIPE_WEBHOOK_SECRET, dependencies.clock.now().getTime());
    } catch {
      throw new HttpError(401, "Invalid Stripe webhook signature");
    }
    if (event.type === "checkout.session.completed" || event.type.startsWith("customer.subscription.")) {
      const object = event.data.object;
      const metadata = object.metadata && typeof object.metadata === "object" ? object.metadata as Record<string, unknown> : {};
      const tenantId = typeof metadata.tenant_id === "string" ? metadata.tenant_id : typeof object.client_reference_id === "string" ? object.client_reference_id : null;
      if (!tenantId || !await dependencies.store.getOwnerAccountByTenant(tenantId)) throw new HttpError(400, "Stripe event tenant is not recognized");
      // One shop's billing events are applied one at a time, each against a fresh API read,
      // so a slow stale read can never overwrite a newer state.
      await dependencies.store.withLock(`billing:${tenantId}`, async () => {
        const existing = await dependencies.store.getSubscription(tenantId);
        if (isCompStatus(existing?.status)) {
          // A complimentary shop never takes a Stripe status (it never had a checkout): ignored, and said so.
          log({ level: "error", event: "stripe_event_for_comp_shop_ignored", tenantId, stripeEventType: event.type });
          return;
        }
        if ((isCreatorStatus(existing?.status) || existing?.status === "creator_ended") && !await ourCompletedCheckout(tenantId, event)) {
          // A shop on free creator access, or past it, becomes a normal shop only on a paid invoice (creatorPaid,
          // below) or a Checkout we made for it that completed (paid, or a card taken for a trial). A subscription
          // event on its own (trialing or active, nothing charged) changes nothing: no status, plan, add-on or line.
          log({ level: "warn", event: "stripe_event_for_creator_shop_ignored", tenantId, stripeEventType: event.type });
          return;
        }
        const now = dependencies.clock.now().toISOString();
        const subscriptionId = event.type.startsWith("customer.subscription.")
          ? (typeof object.id === "string" ? object.id : null)
          : (typeof object.subscription === "string" ? object.subscription : null);
        let record: SubscriptionRecord | null = null;
        if (stripeClient && subscriptionId) {
          const live = await stripeClient.retrieveSubscription(subscriptionId)
            .catch(() => { throw new HttpError(502, "Stripe subscription lookup failed; Stripe will retry"); });
          if (live.tenantId && live.tenantId !== tenantId) throw new HttpError(400, "Stripe subscription belongs to a different workspace");
          if (isCreatorStatus(existing?.status) && live.status !== "active" && live.status !== "trialing") {
            // Free creator access is ended by its grant, never by Stripe: a subscription that isn't paying changes
            // nothing for this shop (no status, plan or add-on), and is said so. A real payment makes it a paying shop.
            log({ level: "warn", event: "stripe_event_for_creator_shop_ignored", tenantId, stripeEventType: event.type, status: live.status });
            return;
          }
          const otherSubscription = existing?.providerSubscriptionId && existing.providerSubscriptionId !== live.id;
          if (!stripeClient.hasPlanPrice(live.priceIds)) {
            log({ level: "warn", event: "stripe_subscription_ignored_wrong_price", tenantId });
          } else if (otherSubscription && isPaidStatus(existing?.status)) {
            // Never let a second subscription cancel or replace the one that is paying.
            if (live.status !== "canceled") log({ level: "error", event: "stripe_duplicate_subscription_requires_refund", tenantId });
          } else {
            // The event's own payload is a fact as of its created time (order-proof); the API read is the truth now.
            const payloadItems = (object.items as { data?: unknown } | undefined)?.data;
            if (event.type.startsWith("customer.subscription.") && Array.isArray(payloadItems) && typeof event.created === "number") {
              await recordUnlimitedObservation(dependencies.store, tenantId, { at: new Date(event.created * 1_000).toISOString(), items: stripeClient.addOnItemsFrom(payloadItems as Array<Record<string, unknown>>) });
            }
            await syncPlan(tenantId, live);
            record = {
              tenantId,
              providerCustomerId: live.customer ?? existing?.providerCustomerId ?? null,
              providerSubscriptionId: live.id,
              status: live.status,
              currentPeriodEnd: live.currentPeriodEnd ?? existing?.currentPeriodEnd ?? null,
              providerEventCreatedAt: typeof event.created === "number" ? new Date(event.created * 1_000).toISOString() : now,
              createdAt: existing?.createdAt ?? now,
              updatedAt: now,
            };
          }
        } else {
          record = subscriptionFromStripeEvent(event, existing, now);
        }
        if (record && isCreatorStatus(existing?.status) && record.status !== "active" && record.status !== "trialing") {
          // Free creator access is ended by its grant, never by Stripe: an old checkout or subscription for this shop
          // (expired, cancelled) is ignored. A payment that does go through makes it a paying shop, as it should.
          log({ level: "warn", event: "stripe_event_for_creator_shop_ignored", tenantId, stripeEventType: event.type, status: record.status });
          record = null;
        }
        if (record) {
          if (record.status !== existing?.status) telemetry.capture("subscription_status_changed", tenantId, tenantId, { status: record.status, stripe_event_type: event.type });
          // Pause or resume first: if Telnyx fails, nothing is saved and Stripe's retry sees the same transition.
          // Reconcile the line with the current status on every event, not only on a status edge,
          // so a crash between steps cannot leave a paid shop paused or an unpaid shop live.
          if (!isPaidStatus(record.status)) await handleBillingLapse(tenantId, record.status, event.id);
          else await handleBillingRestored(tenantId, event.id);
          await dependencies.store.saveSubscription(record);
          if (isPaidStatus(record.status)) {
            await dependencies.store.deleteIntegrationSecret(tenantId, "stripe", "open_checkout");
          }
        }
      });
    }
    // A card saved on Plan and billing becomes the default here too, in case the owner closed the page first.
    const cardSession = event.data.object as { id?: unknown; mode?: unknown; metadata?: Record<string, unknown> };
    if (event.type === "checkout.session.completed" && cardSession.mode === "setup" && cardSession.metadata?.front_office === CARD_UPDATE_TAG && typeof cardSession.id === "string" && typeof cardSession.metadata?.tenant_id === "string") {
      const owner = await dependencies.store.getOwnerAccountByTenant(cardSession.metadata.tenant_id);
      if (owner && stripeClient) {
        await finishCardChange(owner, cardSession.id).catch((error) => {
          // Not a paid plan any more, or someone else's form: nothing to switch, and nothing for Stripe to retry.
          if (error instanceof HttpError && (error.status === 403 || error.status === 409)) return;
          throw new HttpError(502, "Card default update failed; Stripe will retry");
        });
      }
    }
    // The guarantee clock and overage clamping start at the first successful charge, taken from Stripe:
    // a paid invoice (paid_at), or a checkout completed with payment. Idempotent (keeps the earliest).
    const firstCharge = firstChargeFromEvent(event);
    if (firstCharge && await dependencies.store.getOwnerAccountByTenant(firstCharge.tenantId)) {
      // Under the billing lock, as a creator-access claim is: a payment and a claim never interleave.
      await dependencies.store.withLock(`billing:${firstCharge.tenantId}`, async () => {
        // Decided once, here, and both steps below depend on it: for a shop on free creator access (or past it), only
        // a paid invoice for its own subscription or a completed subscription Checkout we made for it counts. Anything
        // else records nothing: no first payment (billing history), no conversion.
        const existing = await dependencies.store.getSubscription(firstCharge.tenantId);
        if ((isCreatorStatus(existing?.status) || existing?.status === "creator_ended") && !await creatorChargeAllowed(firstCharge.tenantId, event)) {
          log({ level: "warn", event: "stripe_charge_for_creator_shop_ignored", tenantId: firstCharge.tenantId, stripeEventType: event.type });
          return;
        }
        await recordFirstPaid(dependencies.store, firstCharge.tenantId, firstCharge.at);
        await creatorPaid(firstCharge.tenantId, event);
      });
    }
    const firstReceipt = await dependencies.store.claimWebhook(`stripe:${event.id}`);
    // Meta's Subscribe: saved as pending here, before Stripe is answered (queueMetaSubscribe, on a retry too: it keeps
    // one per shop), then sent in the background, so Meta being slow or down never holds or fails this webhook. Any
    // Stripe event for the shop sends one still waiting.
    if (dependencies.env.META_CAPI_TOKEN) {
      type Meta = { tenant_id?: unknown } | undefined;
      const object = event.data.object as { metadata?: Meta; client_reference_id?: unknown; subscription_details?: { metadata?: Meta }; parent?: { subscription_details?: { metadata?: Meta } } };
      // Checkout and subscription events carry the shop on the object; invoices (paid or not) on their subscription.
      const named = [object.metadata?.tenant_id, object.client_reference_id, object.parent?.subscription_details?.metadata?.tenant_id, object.subscription_details?.metadata?.tenant_id]
        .find((value): value is string => typeof value === "string");
      const metaTenant = named ?? firstChargeFromEvent(event)?.tenantId ?? null;
      if (metaTenant) {
        await queueMetaSubscribe(event).catch((error) => log({ level: "warn", event: "meta_conversion_queue_failed", tenantId: metaTenant, error: safeError(error) }));
        void flushMetaSubscribe(metaTenant).catch((error) => log({ level: "warn", event: "meta_conversion_failed", tenantId: metaTenant, error: safeError(error) }));
      }
    }
    if (!firstReceipt) return sendJson(response, 200, { received: true, duplicate: true });
    if (event.type === "checkout.session.completed") {
      const tenantId = typeof event.data.object.client_reference_id === "string" ? event.data.object.client_reference_id : null;
      if (tenantId) telemetry.capture("checkout_completed", tenantId, tenantId, { stripe_event_type: event.type });
    }
    return sendJson(response, 200, { received: true });
  }

  async function handleTelnyx(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const rawBody = await readBody(request);
    requireProviderAuth(request, rawBody);
    enforceProviderRate(request, "webhook:telnyx");
    if (request.headers["content-type"]?.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
      const callback = parseTelnyxTexmlCallback(rawBody);
      if (callback.callStatus === "conversation_ended" && callback.providerCallId) {
        const existing = await dependencies.store.getCallByProviderId(callback.providerCallId);
        if (existing) {
          // Only a recording Telnyx has, and only with the call recordings add-on on (off: anything recorded is
          // deleted). A link saved without one showed the owner a broken player (walk 12). A recording that lands later
          // is found when the call is opened (see the call detail's recording lookup).
          const recordingUrl = await recordingLink(dependencies.store, recordingClient, dependencies.env.PUBLIC_BASE_URL, { tenantId: existing.tenantId, providerCallId: callback.providerCallId });
          trackFinalizedCall(await service.finalize(toTelnyxTexmlCallSummary(
            rawBody,
            existing.tenantId,
            dependencies.clock.now(),
            recordingUrl,
          )), "texml");
        }
      }
      return sendJson(response, 200, { received: true });
    }
    const envelope = parseTelnyxEnvelope(rawBody);
    const help = setupHelpState(envelope.data.payload.client_state);
    if (help) {
      // Otto's setup helper calling an owner who tapped "Set it up with me". Never a customer call record.
      await continueSetupCall(help.tenantId, help.phase, envelope).catch((error) => {
        log({ level: "error", event: "setup_call_step_failed", tenantId: help.tenantId, step: envelope.data.event_type, error: safeError(error) });
        throw new HttpError(502, "Setup call step failed");
      });
      return sendJson(response, 200, { received: true, setupCall: true });
    }
    const checkState = forwardingCheckState(envelope.data.payload.client_state);
    if (checkState) {
      // Our "Test my forwarding" call to the owner's business phone. Never a customer call record.
      await continueForwardingCheck(checkState.tenantId, checkState.startedAt, envelope).catch((error) => {
        log({ level: "error", event: "forwarding_check_step_failed", tenantId: checkState.tenantId, step: envelope.data.event_type, error: safeError(error) });
        throw new HttpError(502, "Forwarding check step failed");
      });
      return sendJson(response, 200, { received: true, forwardingCheck: true });
    }
    const backupCall = backupCallState(envelope.data.payload.client_state);
    if (backupCall) {
      // Otto's call to a shop's backup person (confirmation or emergency). Never a customer call record.
      const callControlId = envelope.data.payload.call_control_id;
      if (typeof callControlId === "string" && dependencies.env.TELNYX_API_KEY) {
        const digits = typeof envelope.data.payload.digits === "string" ? envelope.data.payload.digits : null;
        const { tenantId, callId, attempt, stamp } = backupCall;
        const ownerName = ownerFirstName((await dependencies.store.getOwnerAccountByTenant(tenantId))?.displayName);
        await continueBackupCall({
          apiKey: dependencies.env.TELNYX_API_KEY, eventType: envelope.data.event_type, eventId: envelope.data.id, callControlId, state: backupCall, digits,
          handlers: {
            ownerFirstName: ownerName,
            agreed: async () => {
              if (await recordBackupAgreement(dependencies.store, tenantId, { stamp, at: dependencies.clock.now().toISOString(), callControlId })) log({ level: "info", event: "emergency_backup_agreed", tenantId });
            },
            answered: async () => { if (callId) await emergencyBackup.backupAnswered(tenantId, callId, attempt, callControlId); },
            seen: async () => { if (callId) await emergencyBackup.backupCallSeen(tenantId, callId, attempt, callControlId); },
            hungUp: async () => { if (callId) await emergencyBackup.backupHungUp(tenantId, callId, attempt); },
            noPress: async () => { if (callId) await emergencyBackup.backupNoPress(tenantId, callId, attempt); },
            gotIt: async () => {
              if (!callId) return backupGotItWords(ownerName, true);
              const result = await emergencyBackup.backupGotIt(tenantId, callId);
              return backupGotItWords(result.ownerFirstName, result.alreadyHandled);
            },
            stop: () => emergencyBackup.backupStopped(tenantId, { callId, stamp }),
          },
          ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}),
        }).catch((error) => {
          log({ level: "error", event: "backup_call_step_failed", step: envelope.data.event_type, error: safeError(error) });
          throw new HttpError(502, "Backup call step failed");
        });
      }
      return sendJson(response, 200, { received: true });
    }
    const chaseCall = chaseCallState(envelope.data.payload.client_state);
    if (chaseCall && CHASE_CONTROL_EVENTS.has(envelope.data.event_type)) {
      // Otto's call back to a missed caller (Chase): its call-control steps only. The assistant's own events
      // (conversation ended, insights) fall through and finish the call's record like any call's.
      await continueChaseCall(chaseCall, envelope).catch((error) => {
        log({ level: "error", event: "chase_call_step_failed", step: envelope.data.event_type, error: safeError(error) });
        throw new HttpError(502, "Chase call step failed");
      });
      return sendJson(response, 200, { received: true, chaseCall: true });
    }
    const ownerAlert = ownerAlertState(envelope.data.payload.client_state);
    if (ownerAlert) {
      // Our urgent call to an owner: speak when answered, hang up when done. Never a customer call record.
      // No webhook claim: a failed step answers 502 so Telnyx redelivers, and command_id (the event id) makes a
      // redelivered speak or hangup a no-op at Telnyx.
      const callControlId = envelope.data.payload.call_control_id;
      if (typeof callControlId === "string" && dependencies.env.TELNYX_API_KEY) {
        const digits = typeof envelope.data.payload.digits === "string" ? envelope.data.payload.digits : null;
        const onOptOut = async () => {
          // Pressed 9: no more automated calls to this owner until they turn them back on in Settings.
          // Only a grant older than this keypress: a redelivered webhook never undoes a later "turn it back on".
          // Telnyx always stamps occurred_at; without it, stopping wins.
          const revoked = await revokeOwnerCallConsent(dependencies.store, ownerAlert.tenantId, { at: dependencies.clock.now().toISOString(), source: "keypad", ...(envelope.data.occurred_at ? { before: envelope.data.occurred_at } : {}) });
          if (revoked) log({ level: "info", event: "owner_calls_opted_out", tenantId: ownerAlert.tenantId, source: "keypad" });
        };
        // Backup for emergencies: "answered" is recorded when it happens (a hang-up's client_state can't be trusted to
        // say so). A hang-up the owner never picked up (rang out, busy, rejected) calls the backup now; answered and
        // hung up with no key is neither a yes nor a failure (it may be voicemail), so the wait runs on. Pressing 1
        // ("If you've got it") means the owner has it.
        const alertCallId = ownerAlert.callId;
        if (alertCallId && envelope.data.event_type === "call.answered") await emergencyBackup.ownerCallAnswered(ownerAlert.tenantId, alertCallId);
        if (alertCallId && envelope.data.event_type === "call.hangup") {
          const cause = (envelope.data.payload as { hangup_cause?: unknown }).hangup_cause;
          await emergencyBackup.ownerCallHungUp(ownerAlert.tenantId, alertCallId, typeof cause === "string" ? cause : null);
        }
        const onAck = alertCallId ? async () => { await emergencyBackup.acknowledge(ownerAlert.tenantId, alertCallId, { how: "alert_call", by: null }); } : undefined;
        await continueOwnerAlertCall({ apiKey: dependencies.env.TELNYX_API_KEY, eventType: envelope.data.event_type, eventId: envelope.data.id, callControlId, state: ownerAlert, digits, onOptOut, ...(onAck ? { onAck } : {}), ...(dependencies.fetcher ? { fetcher: dependencies.fetcher } : {}) })
          .catch((error) => {
            log({ level: "error", event: "owner_alert_call_step_failed", step: envelope.data.event_type, error: safeError(error) });
            throw new HttpError(502, "Owner alert call step failed");
          });
      }
      return sendJson(response, 200, { received: true });
    }
    if (envelope.data.event_type === "message.finalized") {
      const finalized = asTelnyxMessageFinalized(envelope);
      if (!await dependencies.store.claimWebhook(telnyxEventId(envelope, rawBody))) return sendJson(response, 200, { received: true, duplicate: true });
      const notification = await dependencies.store.getNotificationByProviderReceipt(finalized.data.payload.id);
      if (notification) {
        const statuses = finalized.data.payload.to.map((destination) => destination.status);
        notification.state = statuses.every((status) => status === "delivered")
          ? "delivered"
          : statuses.some((status) => status === "sending_failed" || status === "delivery_failed")
            ? "delivery_failed"
            : statuses.some((status) => status === "delivery_unconfirmed")
              ? "delivery_unconfirmed"
              : "sent";
        notification.lastError = notification.state === "delivery_failed"
          ? finalized.data.payload.errors.map((error) => [error.code, error.title].filter(Boolean).join(": ")).filter(Boolean).join("; ").slice(0, 500) || "Carrier delivery failed"
          : null;
        await dependencies.store.saveNotification(notification);
        log({ level: notification.state === "delivery_failed" ? "error" : "info", event: "notification_finalized", notificationId: notification.id, state: notification.state });
      }
      return sendJson(response, 200, { received: true });
    }
    if (envelope.data.event_type === "message.received") {
      const received = asTelnyxMessageReceived(envelope);
      const action = received.data.payload.autoresponse_type?.toUpperCase();
      const phone = received.data.payload.from.phone_number;
      if ((action === "STOP" || action === "START") && /^\+1[2-9]\d{9}$/.test(phone)) {
        const tenants = await dependencies.store.listTenantIds();
        // Applied exactly once, atomically: an event already applied changes nothing (a redelivered START can never
        // undo a later STOP), and a failure records nothing, so Telnyx's redelivery applies it.
        if (!await dependencies.store.applySmsConsent({ eventId: telnyxEventId(envelope, rawBody), phone, optedOut: action === "STOP", tenantIds: tenants })) {
          return sendJson(response, 200, { received: true, duplicate: true });
        }
        log({ level: "info", event: "sms_consent_changed", action, tenantCount: tenants.length });
        // Chase (only while CHASE_ENABLED): a call back to this number in flight or live is hung up (best effort; the
        // checks at pick-up hang up anything it misses).
        if (action === "STOP" && chase) {
          await chase.cancel({ phone }, "they texted STOP").catch((error) => log({ level: "error", event: "chase_cancel_failed", error: safeError(error) }));
        }
        return sendJson(response, 200, { received: true });
      }
      if (!await dependencies.store.claimWebhook(telnyxEventId(envelope, rawBody))) return sendJson(response, 200, { received: true, duplicate: true });
      return sendJson(response, 200, { received: true });
    }
    if (envelope.data.event_type === "assistant.initialization") {
      const initReceived = performance.now();
      const initialization = asTelnyxInitialization(envelope);
      const tenantId = await tenantForAssistant(initialization.data.payload.assistant_id);
      // Chase (only while CHASE_ENABLED): Otto's own call back (its record was made when it was picked up) gets its
      // chase variables, never an incoming call's admission (daily limit, forwarding check, a new record).
      if (chase && tenantId && chaseFor(tenantId)) {
        const chaseRecord = await dependencies.store.getCallByProviderId(initialization.data.payload.call_control_id);
        if (chaseRecord?.qualityFlags.includes(CHASE_CALL_FLAG) && chaseRecord.tenantId === tenantId) {
          const variables = await chaseVariables(chaseRecord.tenantId, chaseRecord);
          if (variables) return sendJson(response, 200, { dynamic_variables: variables, conversation: { metadata: { tenant_id: tenantId } } });
        }
      }
      const callerPhone = initialization.data.payload.telnyx_end_user_target ?? "unknown";
      // Logging only: whatever in this webhook looks like a SIP header or a forwarding field (numbers masked to the
      // last four), so we can later tell whether Telnyx shows that a carrier forwarded the call. Nothing reads it.
      try {
        const headers = forwardingHeaderLog((JSON.parse(rawBody) as { data?: { payload?: unknown } }).data?.payload);
        if (headers) log({ level: "info", event: "inbound_call_headers", tenantId, caller: maskPhones(callerPhone), headers });
      } catch { /* A body we can't read again is not worth failing a call for. */ }
      // LAB ONLY: a call the lab assistant takes for the voice lab shop (null when LAB_S2S_ASSISTANT is unset).
      const labCall = await labTenantFor(initialization.data.payload.assistant_id) === tenantId;
      const admitted = await admitCall({
        labS2s: labCall,
        tenantId,
        callerPhone,
        callControlId: initialization.data.payload.call_control_id,
        occurredAt: initialization.data.occurred_at ?? null,
        eventId: telnyxEventId(envelope, rawBody),
        fromNumberVerified: initialization.data.payload.telnyx_end_user_target_verified === true,
      });
      const config = admitted.config;
      if (admitted.access === "forwarding_check") {
        // Our own forwarding check reached the shop: confirm it and end the call without a call record.
        return sendJson(response, 200, {
          dynamic_variables: { tenant_id: config.tenantId, business_name: config.businessName, call_direction: "inbound", opening_greeting: FORWARDING_CHECK_GREETING, caller_phone: callerPhone, call_access: "forwarding_check", owner_transfer_targets: [] },
          conversation: { metadata: { tenant_id: config.tenantId } },
        });
      }
      const localContext = admitted.local;
      // LAB ONLY (LAB_S2S_ASSISTANT): the lab's speech-to-speech assistant gets its whole prompt here, with the open
      // times fetched now and the shop's towns. No other assistant reaches this.
      // Only for that assistant AND only when it routed to the voice lab shop; anything unexpected: no prompt.
      // The lean voice rollout (LEAN_VOICE_TENANT_IDS, off unless set): the shop's own assistant gets the same
      // call-start prompt, with its own facts and the tools its lean assistant keeps.
      const leanCall = !labCall && isLeanVoiceTenant(leanVoiceSettings(dependencies.env), tenantId);
      const labPrompt = labCall || leanCall
        ? await labS2sPrompt(config, admitted.access, callerPhone, localContext, initialization.data.payload.call_control_id, LAB_S2S_BUDGET_MS - (performance.now() - initReceived), labCall ? labS2sToolNames(config) : leanToolNames(config, dependencies.env.PUBLIC_BASE_URL))
        : null;
      // The speech-to-speech voice speaks the greeting as written and reads ASCII only (voiceAscii).
      const spoken = isSpeechToSpeechTenant(speechToSpeechSettings(dependencies.env), tenantId) ? voiceAscii : (text: string) => text;
      return sendJson(response, 200, {
        dynamic_variables: {
          tenant_id: config.tenantId,
          business_name: spoken(config.businessName),
          call_direction: "inbound",
          opening_greeting: spoken(buildTelnyxGreeting(config)),
          caller_phone: initialization.data.payload.telnyx_end_user_target ?? "unknown",
          current_local_date: localContext.date,
          current_local_time: localContext.time,
          business_timezone: config.timezone,
          call_access: admitted.access,
          caller_reputation: callerReputation(initialization.data.payload),
          owner_transfer_targets: [],
          ...(labPrompt ? { otto_prompt: labPrompt } : {}),
        },
        conversation: { metadata: { tenant_id: config.tenantId } },
      });
    }
    if (envelope.data.event_type === "call.conversation.ended") {
      const ended = asTelnyxConversationEnded(envelope);
      const routedTenantId = await tenantForAssistant(ended.data.payload.assistant_id);
      if (await dependencies.store.getIntegrationSecret(routedTenantId, "forwarding", "check_inbound_call") === ended.data.payload.call_control_id) {
        return sendJson(response, 200, { received: true, forwardingCheck: true });
      }
      const existing = await dependencies.store.getCallByProviderId(ended.data.payload.call_control_id);
      // A record that was deleted (by its owner, or a call back to a machine): its end recreates nothing (200, so the
      // provider stops retrying an end that can never be saved), and any audio the provider kept for it is deleted.
      if (!existing && await dependencies.store.isProviderCallDeleted(ended.data.payload.call_control_id)) {
        await recordingClient?.deleteForCall(ended.data.payload.call_control_id).catch(() => log({ level: "warn", event: "deleted_call_recording_delete_failed" }));
        return sendJson(response, 200, { received: true, deleted: true });
      }
      const tenantId = existing?.tenantId ?? routedTenantId;
      if (tenantId !== routedTenantId) throw new HttpError(403, "Webhook assistant does not match the call tenant");
      // Only with the call recordings add-on on; off, anything the provider recorded is deleted (see recordingLink).
      const recordingUrl = await recordingLink(dependencies.store, recordingClient, dependencies.env.PUBLIC_BASE_URL, { tenantId, providerCallId: ended.data.payload.call_control_id });
      const summary = toTelnyxCallSummary(
        ended,
        rawBody,
        tenantId,
        dependencies.clock.now(),
        recordingUrl,
      );
      if (summary.consentState === "declined" && recordingClient) {
        await recordingClient.deleteForCall(summary.providerCallId).catch((error) => {
          log({ level: "error", event: "declined_recording_delete_failed", providerCallId: summary.providerCallId, error: safeError(error) });
        });
        summary.recordingUrl = null;
      }
      trackFinalizedCall(await service.finalize(summary), "ai_assistant");
    }
    sendJson(response, 200, { received: true });
  }

  /**
   * A pipeline call's answer that names a next question also says what that question waits for (A1 of the pipeline
   * contract): the plan step that very line quotes, so the two never disagree.
   */
  /** The owner's first name as the voice says it (null: "the owner"), cached per shop for a few minutes. */
  async function ownerNameFor(tenantId: string): Promise<string | null> {
    const now = dependencies.clock.now().getTime();
    const hit = ownerNames.get(tenantId);
    if (hit && now - hit.at < OWNER_NAME_TTL_MS) return hit.name;
    const [config, account] = await Promise.all([dependencies.store.getConfig(tenantId), dependencies.store.getOwnerAccountByTenant(tenantId)]);
    const name = spokenOwnerName(account?.displayName, config.businessName);
    if (ownerNames.size > 1_000) ownerNames.clear();
    ownerNames.set(tenantId, { name, at: now });
    return name;
  }

  async function ownerNameForCall(providerCallId: string): Promise<string | null> {
    const call = await dependencies.store.getCallByProviderId(providerCallId).catch(() => null);
    return call ? ownerNameFor(call.tenantId).catch(() => null) : null;
  }

  /**
   * A pipeline call's lookup answer gets the line its voice speaks the moment it arrives (voice/pipeline-say.ts), in
   * the shop's own words for the owner. Anything else, or a read that fails, goes out as it was.
   */
  async function withPipelineSay(tool: VoiceToolName, providerCallId: string, answer: unknown): Promise<unknown> {
    const said = await withPipelineSayLine(tool, providerCallId, answer);
    // Voice v5: no lookup answer asks the pipeline's model for a save_intake it no longer has.
    return said && typeof said === "object" && typeof (said as { message?: unknown }).message === "string"
      ? { ...(said as Record<string, unknown>), message: pipelineMessage((said as { message: string }).message) }
      : said;
  }

  async function withPipelineSayLine(tool: VoiceToolName, providerCallId: string, answer: unknown): Promise<unknown> {
    if ((tool !== "check_service_area" && tool !== "check_availability") || !answer || typeof answer !== "object") return answer;
    const result = answer as Record<string, unknown>;
    if (typeof result.say === "string") return answer;
    try {
      const call = await dependencies.store.getCallByProviderId(providerCallId);
      if (!call) return answer;
      const [config, owner, events] = await Promise.all([
        dependencies.store.getConfig(call.tenantId),
        withinMs(ownerNameFor(call.tenantId), TOOL_NEXT_QUESTION_MS),
        tool === "check_availability" ? dependencies.store.listToolEvents(call.id).catch(() => []) : Promise.resolve([]),
      ]);
      // Nothing open on an earlier look too (this one is already on the record): say so now, with the reason.
      const emptyLooks = events.filter((event) => event.tool === "calendar.availability" && event.result === "success" && (event.metadata?.count ?? 0) === 0).length;
      const coverage = [...events].reverse().find((event) => event.tool === "coverage.check" && event.result === "success")?.metadata?.status;
      const calendarError = [...events].reverse().find((event) => event.tool === "calendar.availability")?.redactedError ?? null;
      const say = pipelineSay(tool, result, { owner: owner ?? null, timeZone: config.timezone, now: dependencies.clock.now(), widened: emptyLooks >= 2, coverage: typeof coverage === "string" ? coverage : null, calendarError });
      return say ? { ...result, ...say } : answer;
    } catch {
      return answer;
    }
  }

  /**
   * A pipeline call's answer also carries its goals (voice/pipeline-goal.ts): the goal to move on next, every goal
   * still open and what is already known. The voice's model words every question from these; a read that is slow or
   * fails leaves the answer as it was (the voice falls back on next_question as a hint).
   */
  async function withGoals<T>(providerCallId: string, answer: T, owner?: string | null, withinMsBudget?: number): Promise<T> {
    if (!answer || typeof answer !== "object") return answer;
    try {
      const name = owner !== undefined ? owner : await withinMs(ownerNameForCall(providerCallId), TOOL_NEXT_QUESTION_MS) ?? null;
      const read = service.pipelineGoalsForCall(providerCallId, name);
      const goals = withinMsBudget === undefined ? await read : await withinMs(read, withinMsBudget);
      return goals ? { ...answer, goal: goals.goal, open_goals: goals.open, known: goals.known } : answer;
    } catch {
      return answer;
    }
  }

  async function withExpects<T>(providerCallId: string, answer: T, withinMsBudget?: number): Promise<T> {
    const line = answer && typeof answer === "object" ? (answer as Record<string, unknown>).next_question : undefined;
    if (typeof line !== "string") return answer;
    const read = service.expectsForLine(providerCallId, line);
    const expects = withinMsBudget === undefined ? await read.catch(() => undefined) : await withinMs(read, withinMsBudget);
    return expects ? { ...answer, expects } : answer;
  }

  /**
   * A call reaching a shop's line, by either voice (the Telnyx assistant's assistant.initialization or the custom voice
   * pipeline's /pipeline/calls/start): the shop must take calls, our own forwarding check is confirmed and never
   * recorded, one number gets at most REPEAT_CALLER_DAILY_LIMIT calls a day, and the call record is made once.
   */
  async function admitCall(input: { tenantId: string; callerPhone: string; callControlId: string; occurredAt: string | null; eventId: string; fromNumberVerified: boolean; pipeline?: boolean; labS2s?: boolean }): Promise<
    | { access: "forwarding_check"; config: BusinessConfig }
    | { access: "allowed" | "blocked_daily_limit"; config: BusinessConfig; call: CallRecord; local: { date: string; time: string }; recordingRegistered: boolean }
  > {
    await requireOperational(input.tenantId);
    const config = await dependencies.store.getConfig(input.tenantId);
    if (await noteForwardedCall(input.tenantId, input.callerPhone, input.callControlId, input.occurredAt) === "check") return { access: "forwarding_check", config };
    // A repeated pipeline start for the same call is not another call from that number.
    const already = input.pipeline && await dependencies.store.getCallByProviderId(input.callControlId) ? 1 : 0;
    const recentCalls = /^\+1[2-9]\d{9}$/.test(input.callerPhone)
      ? await dependencies.store.countCallsFromNumberSince(config.tenantId, input.callerPhone, new Date(dependencies.clock.now().getTime() - 24 * 60 * 60_000).toISOString()) - already
      : 0;
    // A fixed safeguard, not an owner setting: one number can't use up the shop's calls in a day.
    // The lab's own test numbers skip the limit, only on pipeline calls to an allow-listed shop (PIPELINE_TEST_CALLERS),
    // and on calls the lab speech-to-speech assistant takes for the voice lab shop (labTenantFor).
    const testCaller = ((Boolean(input.pipeline) && dependencies.env.PIPELINE_TENANT_IDS.includes(input.tenantId)) || input.labS2s === true)
      && dependencies.env.PIPELINE_TEST_CALLERS.includes(input.callerPhone);
    const access = !testCaller && recentCalls >= REPEAT_CALLER_DAILY_LIMIT ? "blocked_daily_limit" : "allowed";
    const call = await service.recordStarted({
      eventId: input.eventId,
      tenantId: input.tenantId,
      providerCallId: input.callControlId,
      fromNumber: input.callerPhone,
      fromNumberVerified: input.fromNumberVerified,
      startedAt: input.occurredAt ?? dependencies.clock.now().toISOString(),
      consentState: config.recordingDisclosure.trim() ? "disclosed" : "unknown",
      ...(input.pipeline ? { pipeline: true } : {}),
    });
    // Call recordings: the call is registered as one that may have audio before any recording can start, so a
    // recording that lands late, a call closed by the backstop or by recovery, or a failed delete is still found.
    const recordingRegistered = await registerPotentialRecording(dependencies.store, call, config, dependencies.clock.now());
    if (!recordingRegistered) log({ level: "error", event: "recording_registration_failed", tenantId: input.tenantId });
    return { access, config, call, local: formatLocalCallContext(dependencies.clock.now(), config.timezone), recordingRegistered };
  }

  /** The voice pipeline's bearer token, compared in constant time. Only /pipeline/* and /tools/* ever ask. */
  function pipelineBearer(request: IncomingMessage): boolean {
    const token = dependencies.env.PIPELINE_TOKEN;
    return Boolean(token) && bearerMatches(request, token!);
  }

  /** The pipeline's call id for a tool: x-otto-call-id, one value, a usable length. */
  function pipelineToolCallId(request: IncomingMessage): string | null {
    const header = request.headers["x-otto-call-id"];
    if (typeof header !== "string") return null;
    return header.trim().length > 0 && header.length <= MAX_PROVIDER_CALL_ID_LENGTH ? header : null;
  }

  /** A pipeline tool call must name, in header and body alike, a call the pipeline started and let in. */
  async function requirePipelineToolCall(callId: string, rawBody: string): Promise<void> {
    if (signedToolCallId(rawBody) !== callId) throw new HttpError(401, "Call identifier does not match the tool payload");
    const call = await dependencies.store.getCallByProviderId(callId);
    if (!call || !isPipelineCall(call) || await pipelineAccess(callId) !== "allowed") throw new HttpError(403, "Not a voice pipeline call");
  }

  /** The pipeline call with this id: 409 when there is none (never started here, or deleted). */
  async function pipelineCall(callId: string): Promise<CallRecord> {
    if (await dependencies.store.isProviderCallDeleted(callId)) throw new HttpError(409, "No pipeline call with that id");
    const call = await dependencies.store.getCallByProviderId(callId);
    if (!call || !isPipelineCall(call)) throw new HttpError(409, "No pipeline call with that id");
    return call;
  }

  /** The access a pipeline call was given at start (claimOnce in pipelineStart), or null. */
  async function pipelineAccess(callId: string): Promise<string | null> {
    const entry = await dependencies.store.getToolResult(callId, PIPELINE_ACCESS_KEY).catch(() => null);
    const value = entry?.status === "done" ? (entry.result as { value?: unknown } | null)?.value : null;
    return typeof value === "string" ? value : null;
  }

  /**
   * The custom voice pipeline (products/voice-pipeline): call start, each spoken line, and call end. Only with
   * PIPELINE_TOKEN set (else these paths are 404 like any unknown one) and only with that token.
   */
  async function handlePipeline(request: IncomingMessage, response: ServerResponse, url: URL, token: string): Promise<void> {
    const route = url.pathname.slice("/pipeline/".length);
    if (request.method !== "POST" || !["calls/start", "calls/ended", "calls/utterance", "greetings"].includes(route)) throw new HttpError(404, "Not found");
    if (!bearerMatches(request, token)) throw new HttpError(401, "Invalid pipeline credentials");
    // One shared secret from one service: a generous global cap, per route.
    if (!limiter.allow(`pipeline:${route}`, 3_000, 60_000)) throw new HttpError(429, "Too many pipeline requests");
    if (route === "calls/start") return pipelineStart(request, response);
    if (route === "calls/utterance") return pipelineUtterance(request, response);
    if (route === "greetings") return pipelineGreetingList(response);
    return pipelineEnded(request, response);
  }

  async function pipelineStart(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const input = pipelineStartSchema.parse(parseJson<unknown>(await readBody(request, 16_000)));
    const to = normalizeUsPhone(input.to) ?? (/^\+[1-9]\d{7,14}$/.test(input.to) ? input.to : null);
    const found = to ? await dependencies.store.getTenantIdByInboundNumber(to) : null;
    // The rollout switch: only shops on PIPELINE_TENANT_IDS. Any other shop is answered as an unknown number, and since
    // every other pipeline route needs a call started here, the token reaches no other shop's calls.
    const tenantId = found && dependencies.env.PIPELINE_TENANT_IDS.includes(found) ? found : null;
    if (!tenantId) throw new HttpError(404, "Unknown number");
    const existing = await dependencies.store.getCallByProviderId(input.call_id);
    if (existing && (existing.tenantId !== tenantId || !isPipelineCall(existing))) throw new HttpError(409, "Call already belongs to another line");
    if (await dependencies.store.isProviderCallDeleted(input.call_id)) throw new HttpError(409, "Call was deleted");
    const callerPhone = normalizeUsPhone(input.from) ?? (/^\+[1-9]\d{7,14}$/.test(input.from) ? input.from : UNKNOWN_CALLER);
    // The pipeline's own clock only counts when it agrees with ours: an old started_at must not dodge the daily
    // repeat-caller count or the stale-call windows.
    const startedAt = input.started_at && Math.abs(Date.parse(input.started_at) - dependencies.clock.now().getTime()) <= PIPELINE_START_SKEW_MS ? input.started_at : null;
    // Admitted once per call: a retried or concurrent start gets the access the call was first given (later calls from
    // the same number never change it).
    const access = await claimOnce(dependencies.store, dependencies.clock, {
      providerCallId: input.call_id, key: PIPELINE_ACCESS_KEY, staleMs: 30_000, waitMs: 5_000,
      run: async () => (await admitCall({
        tenantId, callerPhone, callControlId: input.call_id, occurredAt: startedAt,
        eventId: `pipeline-start:${input.call_id}`, fromNumberVerified: false, pipeline: true,
      })).access,
      fallback: async () => { throw new HttpError(503, "Call start is still in progress"); },
    });
    if (access !== "forwarding_check") await requireOperational(tenantId);
    const record = access === "forwarding_check" ? null : await dependencies.store.getCallByProviderId(input.call_id);
    if (access !== "forwarding_check" && !record) throw new HttpError(409, "No pipeline call with that id");
    const config = await dependencies.store.getConfig(tenantId);
    // Call recordings: registered (durably) before the voice can start a recording; idempotent with the admission's.
    const recordingRegistered = record && access === "allowed" ? await registerPotentialRecording(dependencies.store, record, config, dependencies.clock.now()) : false;
    const admitted = { access, config, call: record, local: formatLocalCallContext(dependencies.clock.now(), config.timezone), recordingRegistered };
    const local = admitted.local;
    const ownerName = await ownerNameFor(tenantId).catch(() => null);
    const context = { callAccess: admitted.access, callerPhone, localDate: local.date, localTime: local.time, timezone: config.timezone, ownerName };
    log({ level: "info", event: "pipeline_call_started", tenantId, access: admitted.access });
    sendJson(response, 200, {
      tenant_id: config.tenantId,
      call_access: admitted.access,
      business_name: config.businessName,
      greeting: admitted.access === "forwarding_check" ? FORWARDING_CHECK_GREETING : admitted.access === "blocked_daily_limit" ? DAILY_LIMIT_GREETING : buildTelnyxGreeting(config),
      // The default greeting gets Otto's name and a few wordings (the voice picks one per call); a shop's own stays as is.
      // With call recordings on, each one says "calls are recorded" after the shop's name (off: exactly as before).
      ...(admitted.access === "allowed" ? { greeting_variants: pipelineGreetings(config.greeting.trim()).map((text) => greetingWithNotice(config, text)) } : {}),
      // Call recordings add-on: record both sides of this call (the voice starts the recording). Off: never.
      // Never when the call couldn't be registered as recorded first (its audio would go untracked).
      record_call: admitted.access === "allowed" && callRecordingOn(config) && admitted.recordingRegistered,
      timezone: config.timezone,
      local_date: local.date,
      local_time: local.time,
      caller_phone: callerPhone,
      prompt: buildPipelinePrompt(config, context),
      // How the voice names the owner (its own goodbye and fallback lines); absent: "the owner".
      ...(ownerName ? { owner_name: ownerName } : {}),
      tools: admitted.access === "allowed" ? buildPipelineTools(config) : [],
      questions: admitted.call ? conductorQuestions(admitted.call, config) : [],
      limits: { max_call_seconds: CALL_TIME_LIMIT_SECONDS, wrap_up_after_seconds: WRAP_UP_AFTER_SECONDS },
    });
  }

  /**
   * Voice v6: the greeting wordings of every shop on PIPELINE_TENANT_IDS, by the number callers dial, so the voice can
   * render them before a call and play one the moment the stream starts. Only the allow-listed shops; no call is made.
   */
  async function pipelineGreetingList(response: ServerResponse): Promise<void> {
    const greetings: Array<{ to: string; variants: string[] }> = [];
    for (const tenantId of dependencies.env.PIPELINE_TENANT_IDS) {
      const to = await dependencies.store.getIntegrationSecret(tenantId, "telnyx", "inbound_number").catch(() => null);
      if (!to) continue;
      const config = await dependencies.store.getConfig(tenantId).catch(() => null);
      if (!config) continue;
      greetings.push({ to, variants: pipelineGreetings(config.greeting.trim()).map((text) => greetingWithNotice(config, text)) });
    }
    sendJson(response, 200, { greetings });
  }

  async function pipelineUtterance(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const input = pipelineUtteranceSchema.parse(parseJson<unknown>(await readBody(request, 16_000)));
    if (!limiter.allow(`pipeline-utterance:${input.call_id}`, 240, 60_000)) throw new HttpError(429, "Too many pipeline requests");
    const call = await pipelineCall(input.call_id);
    // Only a call let in: a forwarding check or a blocked repeat caller has nothing to capture.
    if (await pipelineAccess(input.call_id) !== "allowed") throw new HttpError(409, "This call was not let in");
    // Over (or handed off as spam): nothing left to capture.
    if (call.endedAt || call.billingDisposition === "spam_excluded") return sendJson(response, 200, {});
    // The shop was paused or stopped taking calls mid-call: no more captures or alerts (402 or 503, as at start).
    await requireOperational(call.tenantId);
    const config = await dependencies.store.getConfig(call.tenantId);
    sendJson(response, 200, await pipelineConductors.utterance({ call, config, role: input.role, text: input.text }));
  }

  async function pipelineEnded(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const rawBody = await readBody(request, 1_000_000);
    const input = pipelineEndedSchema.parse(parseJson<unknown>(rawBody));
    const existing = await pipelineCall(input.call_id);
    pipelineConductors.end(input.call_id);
    const from = normalizeUsPhone(input.from) ?? (/^\+[1-9]\d{7,14}$/.test(input.from) ? input.from : undefined);
    // The pipeline's history in the shape the Telnyx end-of-call event carries, read by the same summary code.
    const ended = asTelnyxConversationEnded({
      data: {
        record_type: "event",
        event_type: "call.conversation.ended",
        id: `pipeline-ended:${input.call_id}`,
        occurred_at: input.ended_at,
        payload: {
          assistant_id: "voice-pipeline",
          call_control_id: input.call_id,
          duration_sec: Math.round(input.duration_sec),
          reason: input.reason,
          messages: input.messages,
          ...(from ? { from } : {}),
        },
      },
    });
    // The call recordings add-on: the voice records the call (record_call) and the link is kept like any other call's.
    // Off: no link, and the audio is deleted, except a recording the voice says is the lab's own (lab_recorded):
    // that one is tracked and gone after 90 days.
    const recordingUrl = await recordingLink(dependencies.store, recordingClient, dependencies.env.PUBLIC_BASE_URL, { tenantId: existing.tenantId, providerCallId: input.call_id }, { deleteWhenOff: input.lab_recorded !== true, now: dependencies.clock.now() });
    const summary = toTelnyxCallSummary(ended, rawBody, existing.tenantId, dependencies.clock.now(), recordingUrl);
    // Runs only while the call has no end: a retry after a failure part-way finishes it, a repeat changes nothing.
    const finalized = await service.finalizeReported(summary);
    if (finalized) trackFinalizedCall(finalized, "pipeline");
    sendJson(response, 200, { ok: true });
  }

  /** Outcome only: never the caller's name, number, address or transcript. */
  function trackFinalizedCall(call: CallRecord, channel: "texml" | "ai_assistant" | "pipeline"): void {
    telemetry.capture("call_finalized", call.tenantId, call.tenantId, {
      channel,
      outcome: call.outcome,
      emergency: call.emergency?.emergency === true,
      duration_seconds: call.durationSeconds,
      consent_state: call.consentState,
      billing_disposition: call.billingDisposition,
    });
  }

  async function handleIntake(tool: ToolRequest): Promise<unknown> {
    const input = parseTool(tool, intakeSchema);
    requireToolCallId(tool, input.provider_call_id);
    const tenantId = await tenantForCall(input.provider_call_id);
    await requireOperational(tenantId);
    // The shop's own questions, by position. The service pairs them with the questions this call started with.
    const extraAnswerSlots = [input.extra_answer_1, input.extra_answer_2, input.extra_answer_3];
    const result = await service.saveIntake({
      tenantId,
      providerCallId: input.provider_call_id,
      fromNumber: await callerNumber(input.provider_call_id, input.from_number),
      fields: {
        problemDescription: input.problem_description ?? "",
        ...(input.caller_name === undefined ? {} : { callerName: input.caller_name }),
        ...(input.company_name === undefined ? {} : { companyName: input.company_name }),
        ...(input.callback_number === undefined ? {} : { callbackNumber: input.callback_number }),
        ...(input.service_address === undefined ? {} : { address: input.service_address }),
        ...(input.service_category === undefined ? {} : { serviceCategory: input.service_category }),
        ...(input.service_category_confidence === undefined ? {} : { serviceCategoryConfidence: input.service_category_confidence }),
        ...(input.equipment_details === undefined ? {} : { equipmentDetails: input.equipment_details }),
        ...(input.access_notes === undefined ? {} : { accessNotes: input.access_notes }),
        ...(input.diagnostic_fee_accepted === undefined ? {} : { diagnosticFeeAccepted: input.diagnostic_fee_accepted }),
        ...(input.human_requested === undefined ? {} : { humanRequested: input.human_requested }),
        ...(input.confidence === undefined ? {} : { confidence: input.confidence }),
      },
      ...(extraAnswerSlots.some((slot) => typeof slot === "string" && slot.trim()) ? { extraAnswerSlots } : {}),
      ...(input.recording_disclosure_declined === undefined ? {} : { recordingDisclosureDeclined: input.recording_disclosure_declined }),
      signal: tool.signal,
    });
    return result;
  }

  async function handleAvailability(tool: ToolRequest): Promise<unknown> {
    const input = parseTool(tool, availabilitySchema);
    requireToolCallId(tool, input.provider_call_id);
    const tenantId = await tenantForCall(input.provider_call_id);
    await requireOperational(tenantId);
    const off = await switchedOff(tenantId, tool.name, input.provider_call_id);
    if (off) return off;
    const result = await service.checkAvailability({
      tenantId,
      providerCallId: input.provider_call_id,
      windowStart: input.window_start,
      windowEnd: input.window_end,
      signal: tool.signal,
    });
    return { ...result, wrap_up: await service.wrapUp(input.provider_call_id) };
  }

  async function handleServiceArea(tool: ToolRequest): Promise<unknown> {
    const input = parseTool(tool, serviceAreaSchema);
    requireToolCallId(tool, input.provider_call_id);
    const tenantId = await tenantForCall(input.provider_call_id);
    await requireOperational(tenantId);
    const off = await switchedOff(tenantId, tool.name, input.provider_call_id);
    if (off) return off;
    const result = await service.checkServiceArea({
      tenantId,
      providerCallId: input.provider_call_id,
      address: input.address,
    });
    return { ...result, wrap_up: await service.wrapUp(input.provider_call_id) };
  }

  /**
   * find_address (lean voice and lab assistant only): the caller's place to real addresses, by one Google Places Text
   * Search biased to the shop's area, with a 1.5 s timeout. Anything that goes wrong is "not found" and the caller is
   * asked for the street address. The log keeps the outcome only, never the caller's words or an address.
   */
  async function handleFindAddress(tool: ToolRequest): Promise<unknown> {
    const input = parseTool(tool, findAddressSchema);
    requireToolCallId(tool, input.provider_call_id);
    const tenantId = await tenantForCall(input.provider_call_id);
    await requireOperational(tenantId);
    const config = await dependencies.store.getConfig(tenantId);
    if (!callSteps(config).askAddress) {
      log({ level: "warn", event: "tool_switched_off", tenantId, tool: tool.name, step: "askAddress" });
      return FIND_ADDRESS_OFF;
    }
    const apiKey = dependencies.env.GOOGLE_PLACES_API_KEY;
    if (!apiKey) {
      log({ level: "warn", event: "find_address", tenantId, status: "not_found", reason: "unconfigured" });
      return FIND_ADDRESS_NOT_FOUND;
    }
    const started = performance.now();
    const result = await searchPlacesText({ apiKey, textQuery: placesQuery(input.place, input.town, config), fetcher: dependencies.fetcher ?? globalThis.fetch, signal: tool.signal });
    const answer = findAddressAnswer(result, config);
    log({
      level: result.ok ? "info" : "warn", event: "find_address", tenantId, status: answer.status,
      latencyMs: Math.round(performance.now() - started),
      ...(result.ok ? {} : { reason: result.reason }),
      ...(answer.status === "found" ? { candidates: answer.candidates.length, inArea: answer.candidates.map((candidate) => candidate.in_area ?? null) } : {}),
    });
    return answer;
  }

  async function handleTriage(tool: ToolRequest): Promise<unknown> {
    const input = parseTool(tool, triageSchema);
    requireToolCallId(tool, input.provider_call_id);
    const tenantId = await tenantForCall(input.provider_call_id);
    await requireOperational(tenantId);
    const severity = voiceSeverity(input.severity);
    if (severity !== undefined && !(typeof input.severity === "string" && input.severity.trim().toLowerCase() === severity)) {
      log({ level: "warn", event: "triage_unknown_severity", tenantId, providerCallId: input.provider_call_id, received: typeof input.severity === "string" ? input.severity.slice(0, 40) : typeof input.severity, treatedAs: severity });
    }
    const result = await service.triageCall({
      tenantId,
      providerCallId: input.provider_call_id,
      fromNumber: await callerNumber(input.provider_call_id, input.from_number),
      problemDescription: input.problem_description,
      ...(input.caller_name === undefined ? {} : { callerName: input.caller_name }),
      ...(input.llm_score === undefined ? {} : { llmScore: input.llm_score }),
      ...(input.llm_reason === undefined ? {} : { llmReason: input.llm_reason }),
      ...(input.urgent_requested === true ? { urgentRequested: true } : {}),
      ...(severity ? { severity } : {}),
      ...(input.reason ? { severityReason: input.reason } : {}),
    });
    return { ...result, wrap_up: await service.wrapUp(input.provider_call_id) };
  }

  async function handleBooking(tool: ToolRequest): Promise<unknown> {
    const input = parseTool(tool, bookingSchema);
    requireToolCallId(tool, input.provider_call_id);
    const tenantId = await tenantForCall(input.provider_call_id);
    await requireOperational(tenantId);
    const off = await switchedOff(tenantId, tool.name, input.provider_call_id);
    if (off) return off;
    // The address is a required argument for every shop that takes one, as it always was.
    if (input.address === undefined && callSteps(await dependencies.store.getConfig(tenantId)).askAddress) throw new HttpError(400, "book_slot requires the service address");
    const result = await service.bookConfirmedSlot({
      tenantId,
      providerCallId: input.provider_call_id,
      slotStart: input.slot_start,
      callerName: input.caller_name,
      callbackNumber: input.callback_number,
      address: input.address,
      serviceCategory: input.service_category,
      problemDescription: input.problem_description,
      explicitConfirmation: input.explicit_confirmation,
      diagnosticFeeAccepted: input.diagnostic_fee_accepted,
      signal: tool.signal,
    });
    return { ...result, wrap_up: await service.wrapUp(input.provider_call_id) };
  }

  async function handleHandoff(tool: ToolRequest): Promise<unknown> {
    const input = parseTool(tool, handoffSchema);
    requireToolCallId(tool, input.provider_call_id);
    const tenantId = await tenantForCall(input.provider_call_id);
    await requireOperational(tenantId);
    if (input.reason === "explicit_request") {
      if (!isExplicitHumanRequest(input.caller_quote)) {
        throw new HttpError(409, "Human handoff requires the caller's explicit request for a person");
      }
    } else {
      const call = await dependencies.store.getCallByProviderId(input.provider_call_id);
      if (!call || call.tenantId !== tenantId || call.emergency?.emergency !== true) {
        throw new HttpError(409, "Emergency handoff requires a prior deterministic emergency triage result");
      }
    }
    // Once per call: a repeat (the model asking again) changes nothing and gets one short, final line. Check,
    // handoff, transfer lookup and the done mark all sit under one lock, and the mark is saved only after all
    // of it worked, so a failed first try can still be finished by the next one.
    return dependencies.store.withLock(`transfer:${input.provider_call_id}`, async () => {
      const onceKey = `request-human:${input.provider_call_id}`;
      if (await dependencies.store.getIntegrationSecret(tenantId, "transfer", onceKey)) {
        return { status: "handoff_queued", already: true, transferAvailable: false, transferTargets: [], wrap_up: await service.wrapUp(input.provider_call_id), message: "Already done. Do not call request_human again. Carry on from your last result." };
      }
      const result = await service.queueHumanHandoff({
        tenantId,
        providerCallId: input.provider_call_id,
        fromNumber: await callerNumber(input.provider_call_id, input.from_number),
        ...(input.caller_name === undefined ? {} : { callerName: input.caller_name }),
        ...(input.problem_description === undefined ? {} : { problemDescription: input.problem_description }),
        ...(input.reason === "explicit_request" ? { callerQuote: input.caller_quote } : {}),
        reason: input.reason,
      });
      const config = await dependencies.store.getConfig(tenantId);
      const call = await dependencies.store.getCallByProviderId(input.provider_call_id);
      const key = `attempt:${input.provider_call_id}`;
      let targets: Awaited<ReturnType<typeof approvedTransferTargets>> = [];
      if (!await dependencies.store.getIntegrationSecret(tenantId, "transfer", key)) {
        targets = await approvedTransferTargets(dependencies.store, config, call?.fromNumber ?? input.from_number, tenantId === dependencies.env.DEFAULT_TENANT_ID ? dependencies.env.TELNYX_FROM_NUMBER : undefined);
        if (targets.length) await dependencies.store.saveIntegrationSecret(tenantId, "transfer", key, "issued");
      }
      await dependencies.store.saveIntegrationSecret(tenantId, "transfer", onceKey, dependencies.clock.now().toISOString());
      return { ...result, wrap_up: await service.wrapUp(input.provider_call_id), transferAvailable: targets.length > 0, transferTargets: targets, message: targets.length ? "Owner alert and callback are saved. Offer one warm transfer to the configured Owner target. If it fails, return to the caller; the callback remains open." : result.message };
    });
  }

  async function handleAdmin(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const method = request.method ?? "GET";
    // "Email me a sign-in link": the request, the confirm page and the tap. Nothing matches while it is off.
    if (await adminSignIn.route(request, response, url, method, requestIp(request))) return;
    if (method === "POST" && url.pathname === "/admin/login") {
      const form = parseForm(await readBody(request, 16_000));
      if (!limiter.allow(`${requestIp(request)}:login`, 10, 15 * 60_000)) throw new HttpError(429, "Too many sign-in attempts");
      if (!safeTokenMatch(form.get("token"), dependencies.env.ADMIN_TOKEN)) return sendHtml(response, 401, renderLogin("Invalid admin token.", { emailLink: adminSignIn.enabled }));
      const session = mintAdminSession(dependencies.env.SESSION_SIGNING_KEY!);
      response.setHeader("set-cookie", adminCookie(session, dependencies.env.NODE_ENV === "production"));
      return redirect(response, "/admin");
    }
    if (method === "GET" && url.pathname === "/admin/logout") {
      response.setHeader("set-cookie", "afo_admin=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0");
      return redirect(response, "/admin");
    }
    if (method === "GET" && url.pathname === "/admin/integrations/google/callback") {
      const attempt = clientForAttempt(dependencies.env, dependencies.env.SESSION_SIGNING_KEY!, (key) => verifyGoogleOAuthAttempt(url.searchParams.get("state"), readCookie(request, "afo_google_pkce"), key));
      if (!attempt) throw new HttpError(400, "Google OAuth state is invalid or expired");
      if (url.searchParams.has("error")) throw new HttpError(400, "Google authorization was declined");
      const code = url.searchParams.get("code");
      if (!code) throw new HttpError(400, "Google did not return an authorization code");
      const { refreshToken } = await exchangeGoogleCode(dependencies.env, attempt.client, code, attempt.result);
      await dependencies.store.saveIntegrationSecret(dependencies.env.DEFAULT_TENANT_ID, "google", "refresh_token", encodeGoogleConnection(refreshToken, attempt.client));
      const config = await dependencies.store.getConfig(dependencies.env.DEFAULT_TENANT_ID);
      await dependencies.store.saveConfig({ ...config, calendarConnectionRef: "google-oauth" });
      response.setHeader("set-cookie", clearGoogleOAuthCookie(dependencies.env.NODE_ENV === "production"));
      return redirect(response, "/admin/config");
    }

    // Brock's setup-call calendars: the admin session, or the signed link from scripts/founder-connect-link.ts.
    if (url.pathname === "/admin/founder-calendars" || url.pathname.startsWith("/admin/founder-calendars/")) return handleFounderCalendars(request, response, url);
    // The Google OAuth review account: only the signed link from scripts/review-account-link.ts.
    if (url.pathname === "/admin/review-account") return handleReviewAccount(request, response, url);

    const session = readCookie(request, "afo_admin");
    const bearer = bearerMatches(request, dependencies.env.ADMIN_TOKEN);
    const sessionAuthorized = verifyAdminSession(session, dependencies.env.SESSION_SIGNING_KEY!);
    if (!bearer && !sessionAuthorized) return sendHtml(response, 401, renderLogin("", { emailLink: adminSignIn.enabled }));
    const csrf = session ? csrfForSession(session, dependencies.env.SESSION_SIGNING_KEY!) : "bearer-auth";

    if (method === "GET" && url.pathname === "/admin/readiness") {
      const [report, config] = await Promise.all([
        getActivationReport(),
        dependencies.store.getConfig(dependencies.env.DEFAULT_TENANT_ID),
      ]);
      return sendHtml(response, 200, renderReadiness(report, config, adminChrome()));
    }
    if (method === "GET" && url.pathname === "/admin/simulator") {
      return sendHtml(response, 200, renderSimulator(null, csrf, adminChrome()));
    }
    if (method === "POST" && url.pathname === "/admin/simulator") {
      const form = parseForm(await readBody(request, 16_000));
      if (!bearer && (!session || !verifyCsrf(session, form.get("csrf"), dependencies.env.SESSION_SIGNING_KEY!))) throw new HttpError(403, "Invalid CSRF token");
      const selected = form.get("scenario");
      const valid = SIMULATION_SCENARIOS.some(([id]) => id === selected);
      if (selected !== "all" && !valid) throw new HttpError(400, "Unknown simulator scenario");
      const results = selected === "all" ? await runAllSimulations() : [await runSimulation(selected as SimulationScenarioId)];
      return sendHtml(response, 200, renderSimulator(results, csrf, adminChrome()));
    }

    if (method === "GET" && url.pathname === "/admin/integrations/google/start") {
      const googleOAuth = clientForNewConnections(dependencies.env);
      if (!googleOAuth) throw new HttpError(503, "Google OAuth is not configured on the server");
      const attempt = createGoogleOAuthAttempt(oauthAttemptKey(dependencies.env.SESSION_SIGNING_KEY!, googleOAuth.name), dependencies.env.NODE_ENV === "production");
      const callback = `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/admin/integrations/google/callback`;
      const authorization = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      authorization.search = new URLSearchParams({
        client_id: googleOAuth.id,
        redirect_uri: callback,
        response_type: "code",
        access_type: "offline",
        prompt: "consent",
        scope: GOOGLE_CALENDAR_SCOPES.join(" "),
        state: attempt.state,
        code_challenge: attempt.challenge,
        code_challenge_method: "S256",
      }).toString();
      response.setHeader("set-cookie", attempt.cookie);
      return redirect(response, authorization.toString());
    }

    if (method === "GET" && url.pathname === "/admin") {
      const [config, calls, googleConnected, activation] = await Promise.all([
        dependencies.store.getConfig(dependencies.env.DEFAULT_TENANT_ID),
        dependencies.store.listCalls(dependencies.env.DEFAULT_TENANT_ID, 50),
        isGoogleConnected(dependencies.env, dependencies.store),
        getActivationReport(),
      ]);
      return sendHtml(response, 200, renderDashboard({ config, calls, csrf, activation, integrations: { ...dependencies.integrations, "Google Calendar": googleConnected }, chrome: adminChrome() }));
    }
    if (method === "GET" && url.pathname === "/admin/signups") {
      return sendHtml(response, 200, renderPilotSignups(await dependencies.store.listPilotSignups(200), adminChrome()));
    }
    if (method === "GET" && url.pathname === "/admin/owners") {
      return sendHtml(response, 200, renderOwnerAccounts(await dependencies.store.listOwnerAccounts(200), csrf, creatorAccess.enabled ? await creatorSection(url.searchParams.get("creators")) : null, adminChrome()));
    }
    // Free creator access (only while CREATOR_ACCESS_ENABLED): add emails, or remove one, on /admin/owners. Same admin
    // session and CSRF as the rest; emails never go into logs.
    const creatorRemove = /^\/admin\/creators\/([0-9a-f-]{36})\/remove$/i.exec(url.pathname);
    if (method === "POST" && creatorAccess.enabled && (url.pathname === "/admin/creators" || creatorRemove)) {
      const form = parseForm(await readBody(request, 64_000));
      if (!bearer && (!session || !verifyCsrf(session, form.get("csrf"), dependencies.env.SESSION_SIGNING_KEY!))) throw new HttpError(403, "Invalid CSRF token");
      if (creatorRemove?.[1]) {
        let notice = "removed";
        try {
          if (!await creatorAccess.remove(creatorRemove[1])) throw new HttpError(404, "Creator access not found");
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) throw error;
          // Removed: the hourly pass moves the shop's line once the provider answers.
          log({ level: "error", event: "creator_access_remove_failed", error: safeError(error) });
          notice = "removed_pending";
        }
        return redirect(response, `/admin/owners?creators=${notice}#creator-access`);
      }
      const ends = creatorEndsAt(form.get("ends"), dependencies.clock.now());
      if ("error" in ends) return redirect(response, `/admin/owners?creators=${ends.error}#creator-access`);
      const result = await creatorAccess.add({ text: form.get("emails") ?? "", plan: parseCreatorPlan(form.get("plan")), endsAt: ends.endsAt, note: form.get("note") ?? "" });
      return redirect(response, `/admin/owners?creators=added_${result.added}_${result.invalid}#creator-access`);
    }
    const resetLinkMatch = /^\/admin\/owners\/([0-9a-f-]+)\/reset-link$/i.exec(url.pathname);
    if (method === "POST" && resetLinkMatch?.[1]) {
      const form = parseForm(await readBody(request, 4_000));
      if (!bearer && (!session || !verifyCsrf(session, form.get("csrf"), dependencies.env.SESSION_SIGNING_KEY!))) throw new HttpError(403, "Invalid CSRF token");
      const owner = await dependencies.store.getOwnerAccountById(resetLinkMatch[1]);
      if (!owner) throw new HttpError(404, "Owner account not found");
      const { token, tokenHash } = createPasswordResetToken();
      await dependencies.store.createPasswordReset(owner.id, tokenHash, new Date(dependencies.clock.now().getTime() + 30 * 60_000).toISOString());
      log({ level: "info", event: "admin_reset_link_created", accountId: owner.id });
      return sendHtml(response, 200, renderAdminResetLink(owner.email, `${dependencies.env.PUBLIC_BASE_URL.replace(/\/$/, "")}/reset?token=${encodeURIComponent(token)}`, adminChrome()));
    }
    const ownerStatusMatch = /^\/admin\/owners\/([0-9a-f-]+)\/status$/i.exec(url.pathname);
    if (method === "POST" && ownerStatusMatch?.[1]) {
      const form = parseForm(await readBody(request, 16_000));
      if (!bearer && (!session || !verifyCsrf(session, form.get("csrf"), dependencies.env.SESSION_SIGNING_KEY!))) throw new HttpError(403, "Invalid CSRF token");
      const status = form.get("status");
      if (status !== "pending_activation" && status !== "active" && status !== "suspended") throw new HttpError(400, "Invalid owner status");
      const account = await dependencies.store.getOwnerAccountById(ownerStatusMatch[1]);
      if (!account) throw new HttpError(404, "Owner account not found");
      if (status === "active") {
        // Blank ids provision a fresh number and assistant, exactly like the owner's own button.
        const assistantId = form.get("assistantId")?.trim() || null;
        const inboundNumber = form.get("inboundNumber")?.trim() || null;
        if (Boolean(assistantId) !== Boolean(inboundNumber)) throw new HttpError(400, "Enter both an assistant ID and a number, or leave both blank to provision new ones");
        if (inboundNumber && !/^\+[1-9]\d{7,14}$/.test(inboundNumber)) throw new HttpError(400, "A dedicated Telnyx number in E.164 format is required for activation");
        await goLive(account, assistantId && inboundNumber ? { assistantId, inboundNumber } : null);
      } else {
        const config = await dependencies.store.getConfig(account.tenantId);
        await pauseLiveRoute(account.tenantId)
          .catch(() => { throw new HttpError(502, "Telnyx could not disconnect the live phone route; account status was not changed"); });
        await dependencies.store.saveConfig({ ...config, paused: true });
        await dependencies.store.updateOwnerAccountStatus(account.id, status, dependencies.clock.now().toISOString());
      }
      return redirect(response, "/admin/owners");
    }
    // Lead guarantee, support side ("reply to your receipt"): GET shows eligibility, POST refunds the first month.
    // Same zero-lead check as the owner button (a late claim past day 37 is allowed here). Once per shop, ever.
    const leadRefundMatch = /^\/admin\/owners\/([0-9a-f-]+)\/lead-refund$/i.exec(url.pathname);
    if (leadRefundMatch?.[1] && (method === "GET" || method === "POST")) {
      const owner = await dependencies.store.getOwnerAccountById(leadRefundMatch[1]);
      if (!owner) throw new HttpError(404, "Owner account not found");
      if (method === "GET") return sendJson(response, 200, { tenantId: owner.tenantId, guarantee: await guarantee.status(owner.tenantId) });
      const form = parseForm(await readBody(request, 4_000));
      if (!bearer && (!session || !verifyCsrf(session, form.get("csrf"), dependencies.env.SESSION_SIGNING_KEY!))) throw new HttpError(403, "Invalid CSRF token");
      try {
        const refund = await guarantee.refund(owner.tenantId, "admin");
        return sendJson(response, 200, { refunded: true, refund });
      } catch (error) {
        if (error instanceof GuaranteeError) throw new HttpError(error.status, error.message);
        log({ level: "error", event: "lead_guarantee_refund_failed", tenantId: owner.tenantId, by: "admin", error: safeError(error) });
        throw new HttpError(502, "Stripe refund failed; nothing was recorded. Retry or refund in the Stripe dashboard.");
      }
    }
    if (method === "GET" && url.pathname === "/admin/config") {
      const [config, googleConnected, ownerPhone] = await Promise.all([
        dependencies.store.getConfig(dependencies.env.DEFAULT_TENANT_ID),
        isGoogleConnected(dependencies.env, dependencies.store),
        dependencies.store.getIntegrationSecret(dependencies.env.DEFAULT_TENANT_ID, "notifications", "owner-primary"),
      ]);
      return sendHtml(response, 200, renderConfig(config, csrf, {
        googleAvailable: anyGoogleClient(dependencies.env),
        googleConnected,
        ownerPhoneConfigured: Boolean(ownerPhone),
        weeklyEmailAvailable: Boolean(dependencies.env.RESEND_API_KEY && dependencies.env.RESEND_FROM_EMAIL),
      }, "platform", adminChrome()));
    }
    if (method === "POST" && url.pathname === "/admin/config") {
      const form = parseForm(await readBody(request, 64_000));
      if (!bearer && (!session || !verifyCsrf(session, form.get("csrf"), dependencies.env.SESSION_SIGNING_KEY!))) throw new HttpError(403, "Invalid CSRF token");
      await dependencies.store.withLock(`config:${dependencies.env.DEFAULT_TENANT_ID}`, async () => {
      const current = await dependencies.store.getConfig(dependencies.env.DEFAULT_TENANT_ID);
      const updated = configFromForm(current, form, "platform");
      const ownerPhone = form.get("ownerPhone")?.trim();
      if (ownerPhone) {
        if (!/^\+[1-9]\d{7,14}$/.test(ownerPhone)) throw new HttpError(400, "Owner phone must use E.164 format");
        await dependencies.store.saveIntegrationSecret(dependencies.env.DEFAULT_TENANT_ID, "notifications", "owner-primary", ownerPhone);
        updated.ownerNotificationRefs = ["owner-primary"];
        updated.ownerTransferNumberRef = "owner-primary";
      }
      if (!dependencies.env.DEMO_MODE) {
        if (!routingClient) throw new HttpError(503, "Telnyx voice routing is not configured");
        await routingClient.setPaused(updated.paused).catch((error) => {
          log({ level: "error", event: "voice_routing_update_failed", error: safeError(error) });
          throw new HttpError(502, "Telnyx voice routing could not be updated; configuration was not changed");
        });
      }
      await saveAssistantConfig(dependencies.store, dependencies.env, updated, undefined, log);
      });
      return redirect(response, "/admin/config");
    }
    if (method === "GET" && url.pathname === "/admin/prompt") {
      const config = await dependencies.store.getConfig(dependencies.env.DEFAULT_TENANT_ID);
      return sendHtml(response, 200, renderPrompt(config, dependencies.env.PUBLIC_BASE_URL, dependencies.env.TELNYX_VOICE, adminChrome()));
    }
    const recordingMatch = /^\/admin\/provider\/telnyx\/recordings\/(.+)$/.exec(url.pathname);
    if (method === "GET" && recordingMatch?.[1]) {
      if (!recordingClient) throw new HttpError(503, "Telnyx recordings are not configured");
      let providerCallId: string;
      try {
        providerCallId = decodeURIComponent(recordingMatch[1]);
      } catch {
        throw new HttpError(400, "Invalid recording identifier");
      }
      const call = await dependencies.store.getCallByProviderId(providerCallId);
      if (!call || call.tenantId !== dependencies.env.DEFAULT_TENANT_ID) throw new HttpError(404, "Recording not found");
      const downloadUrl = await recordingClient.getDownloadUrl(providerCallId);
      if (!downloadUrl) throw new HttpError(404, "Recording is not available yet");
      response.writeHead(302, { location: downloadUrl, "cache-control": "no-store" });
      response.end();
      return;
    }
    const deleteCallMatch = /^\/admin\/calls\/([0-9a-f-]+)\/delete$/i.exec(url.pathname);
    if (method === "POST" && deleteCallMatch?.[1]) {
      const form = parseForm(await readBody(request, 16_000));
      if (!bearer && (!session || !verifyCsrf(session, form.get("csrf"), dependencies.env.SESSION_SIGNING_KEY!))) throw new HttpError(403, "Invalid CSRF token");
      if (form.get("confirm") !== "delete") throw new HttpError(400, "Deletion confirmation is required");
      const deleted = await deletionService.deleteCall(dependencies.env.DEFAULT_TENANT_ID, deleteCallMatch[1])
        .catch(() => { throw new HttpError(502, "Provider deletion failed. The local record was retained so deletion can be retried."); });
      if (!deleted) throw new HttpError(404, "Call not found");
      return redirect(response, "/admin");
    }
    const callMatch = /^\/admin\/calls\/([0-9a-f-]+)$/i.exec(url.pathname);
    if (method === "GET" && callMatch?.[1]) {
      const call = await dependencies.store.getCall(callMatch[1]);
      if (!call || call.tenantId !== dependencies.env.DEFAULT_TENANT_ID) throw new HttpError(404, "Call not found");
      const [config, booking, callbackTask, events, notifications] = await Promise.all([
        dependencies.store.getConfig(call.tenantId),
        dependencies.store.getBookingForCall(call.id),
        dependencies.store.getCallbackTaskForCall(call.id),
        dependencies.store.listToolEvents(call.id),
        dependencies.store.listNotifications(call.id),
      ]);
      return sendHtml(response, 200, renderCallDetail({ config, call, booking, callbackTask, events, notifications, csrf, chrome: adminChrome() }));
    }
    throw new HttpError(404, "Not found");
  }

  /**
   * Billing grace-period voicemail, served by the shared TeXML app (TELNYX_VOICEMAIL_APP_ID).
   * The greeting only names the shop the caller already dialed, so an unsigned instruction fetch is
   * still answered (a signed one must verify). Recording and transcription callbacks are always
   * Telnyx-signed and bound to this tenant and call by an HMAC token in their URL.
   */
  async function handleVoicemail(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const method = request.method ?? "GET";
    if (method !== "POST" && method !== "GET") throw new HttpError(405, "Method not allowed");
    const rawBody = method === "POST" ? await readBody(request, 64_000) : "";
    const form = method === "POST" ? new URLSearchParams(rawBody) : url.searchParams;
    const tokenSecret = dependencies.env.SESSION_SIGNING_KEY ?? dependencies.env.TOOL_TOKEN;
    const sendTexml = (xml: string): void => {
      response.writeHead(200, { "content-type": "application/xml; charset=utf-8", "cache-control": "no-store" });
      response.end(xml);
    };

    if (url.pathname === "/texml/voicemail" || url.pathname === "/texml/voicemail/done") {
      if (method === "POST" && request.headers["telnyx-signature-ed25519"]) requireProviderAuth(request, rawBody);
      enforceProviderRate(request, "texml:voicemail");
      if (url.pathname === "/texml/voicemail/done") return sendTexml(renderHangupTexml(null));
      const callSid = form.get("CallSid")?.trim() || null;
      const dialed = form.get("To")?.trim() ?? "";
      const to = normalizeUsPhone(dialed) ?? (/^\+[1-9]\d{7,14}$/.test(dialed) ? dialed : null);
      const tenantId = to ? await dependencies.store.getTenantIdByInboundNumber(to) : null;
      const config = tenantId ? await dependencies.store.getConfig(tenantId).catch(() => null) : null;
      if (!tenantId || !config || !callSid) {
        log({ level: "warn", event: "voicemail_unknown_number" });
        return sendTexml(renderHangupTexml("Sorry, this number is not in service. Goodbye."));
      }
      log({ level: "info", event: "voicemail_answered", tenantId });
      return sendTexml(renderVoicemailTexml({
        businessName: config.businessName, publicBaseUrl: dependencies.env.PUBLIC_BASE_URL,
        tenantId, callSid, token: voicemailToken(tokenSecret, tenantId, callSid),
      }));
    }

    const recordingCallback = url.pathname === "/texml/voicemail/recording";
    if (method !== "POST" || (!recordingCallback && url.pathname !== "/texml/voicemail/transcription")) throw new HttpError(404, "Not found");
    requireProviderAuth(request, rawBody);
    enforceProviderRate(request, "texml:voicemail-callback");
    const tenantId = url.searchParams.get("t");
    const callSid = form.get("CallSid");
    if (!tenantId || !callSid || !voicemailTokenMatches(tokenSecret, tenantId, callSid, url.searchParams.get("s"))) {
      throw new HttpError(403, "Voicemail callback is not bound to this call");
    }
    const config = await dependencies.store.getConfig(tenantId).catch(() => null);
    if (!config) return sendJson(response, 200, { received: true, ignored: "unknown_tenant" });
    // One short line, so the text stays within two segments: the billing text already gave the full steps.
    const note = await graceStartedAt(dependencies.store, tenantId)
      ? pausedVoicemailNote(forwardingStopCode((await readForwarding(tenantId)).carrier?.family ?? null))
      : "";
    const fallbackBase = `voicemail-fallback:${tenantId}:${callSid}`;
    // One gate per call: whichever callback arrives first decides whether a no-transcript fallback may exist.
    const firstForCall = await dependencies.store.claimWebhook(fallbackBase);
    // No phone number goes in a text: the voicemail is kept as a call, and the text links to its call-back page
    // (the Call button and what they said). The email has no such limit: the whole message, when it came, and the
    // caller's number to tap.
    const voicemailMessage = async (transcript: string | null, transcribed: boolean, whole: string | null = transcript): Promise<{ sms: string; emailSubject: string; emailText: string; emailHtml: string }> => {
      // The call keeps the whole message; the text carries the short piece.
      const from = form.get("From")?.trim() || null;
      const call = url.searchParams.get("k") === "fallback"
        ? await recordDroppedPipelineCall(tenantId, callSid, from, whole)
        : await recordGraceVoicemail(dependencies.store, dependencies.clock, { tenantId, callSid, from, transcript: whole });
      const link = await ownerCallLink(dependencies.store, { publicBaseUrl: dependencies.env.PUBLIC_BASE_URL, tenantId, callId: call.id, now: dependencies.clock.now() });
      const email = voicemailEmailContent({ baseUrl: dependencies.env.PUBLIC_BASE_URL, shop: config.businessName, timeZone: config.timezone, call, transcript: whole, transcribed, note, link });
      return { sms: voicemailSms({ callerName: call.fields.callerName, transcript, transcribed, note, link }), emailSubject: email.subject, emailText: email.text, emailHtml: email.html };
    };

    if (recordingCallback) {
      const status = form.get("RecordingStatus");
      if (!firstForCall || (status && status !== "completed")) return sendJson(response, 200, { received: true });
      // Goes out only if the transcript has not arrived (and cancelled it) within a few minutes.
      await queueOwnerMessage(graceContext, {
        tenantId,
        ...await voicemailMessage(null, false),
        idempotencyBase: fallbackBase,
        sendAfter: new Date(dependencies.clock.now().getTime() + VOICEMAIL_FALLBACK_DELAY_MS),
      });
      return sendJson(response, 200, { received: true });
    }

    for (const key of [...config.ownerNotificationRefs.map((reference) => `${fallbackBase}:${reference}`), `${fallbackBase}:email`]) {
      await dependencies.store.cancelPendingNotification(key);
    }
    const transcript = transcriptSnippet(form.get("TranscriptionText") ?? "");
    const result = await queueOwnerMessage(graceContext, {
      tenantId,
      ...await voicemailMessage(transcript || null, true, form.get("TranscriptionText")),
      idempotencyBase: `voicemail:${tenantId}:${callSid}`,
    });
    log({ level: "info", event: "voicemail_transcribed", tenantId, channel: result.channel, queued: result.queued });
    return sendJson(response, 200, { received: true });
  }

  /**
   * The voice pipeline's stream dropped and its TeXML redirected here. Signed exactly as /texml/voicemail is: a request
   * with a Telnyx signature must verify, and one without only gets the TeXML (it names the shop the caller dialed and
   * changes nothing). The caller hears that the owner will call back and can leave a message, taken by the grace-line
   * voicemail callbacks (always signed). A signed fetch leaves the owner's follow-up at once, message or not.
   */
  async function handlePipelineFallback(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST") throw new HttpError(405, "Method not allowed");
    const rawBody = await readBody(request, 64_000);
    const signed = Boolean(request.headers["telnyx-signature-ed25519"]);
    if (signed) requireProviderAuth(request, rawBody);
    enforceProviderRate(request, "texml:pipeline-fallback");
    const form = new URLSearchParams(rawBody);
    const sendTexml = (xml: string): void => {
      response.writeHead(200, { "content-type": "application/xml; charset=utf-8", "cache-control": "no-store" });
      response.end(xml);
    };
    const callSid = form.get("CallSid")?.trim() || null;
    const dialed = form.get("To")?.trim() ?? "";
    const to = normalizeUsPhone(dialed) ?? (/^\+[1-9]\d{7,14}$/.test(dialed) ? dialed : null);
    const tenantId = to ? await dependencies.store.getTenantIdByInboundNumber(to) : null;
    const config = tenantId ? await dependencies.store.getConfig(tenantId).catch(() => null) : null;
    if (!tenantId || !config || !callSid || callSid.length > MAX_PROVIDER_CALL_ID_LENGTH) {
      log({ level: "warn", event: "pipeline_fallback_unknown_number" });
      return sendTexml(renderHangupTexml("Sorry, we got cut off. Please call back. Goodbye."));
    }
    if (signed) await recordDroppedPipelineCall(tenantId, callSid, form.get("From")?.trim() || null, null);
    log({ level: "info", event: "pipeline_fallback_answered", tenantId, signed });
    const tokenSecret = dependencies.env.SESSION_SIGNING_KEY ?? dependencies.env.TOOL_TOKEN;
    return sendTexml(renderVoicemailTexml({
      businessName: config.businessName, publicBaseUrl: dependencies.env.PUBLIC_BASE_URL,
      tenantId, callSid, token: voicemailToken(tokenSecret, tenantId, callSid), fallback: true,
    }));
  }

  /**
   * One dropped pipeline call leaves the owner one follow-up, never zero and never two. A live pipeline call is taken
   * over (closed with no follow-up of its own, so its late end report only repairs it) and the dropped-call record holds
   * the follow-up; a pipeline call that already ended with its own follow-up keeps it, and this record keeps only the
   * message. Without a pipeline call on file, this record holds the follow-up.
   */
  async function recordDroppedPipelineCall(tenantId: string, callSid: string, from: string | null, transcript: string | null): Promise<CallRecord> {
    const taken = await service.takeOverForFallback(tenantId, callSid);
    return recordGraceVoicemail(dependencies.store, dependencies.clock, { tenantId, callSid, from, transcript, fallback: true, followUp: taken !== "has_follow_up" });
  }

  function requireProviderAuth(request: IncomingMessage, rawBody: string): void {
    if (dependencies.env.DEMO_MODE && bearerMatches(request, dependencies.env.TOOL_TOKEN)) return;
    if (!dependencies.env.TELNYX_PUBLIC_KEY) {
      throw new HttpError(dependencies.env.DEMO_MODE ? 401 : 503, dependencies.env.DEMO_MODE ? "Invalid tool credentials" : "Telnyx webhook verification is not configured");
    }
    const verified = verifyTelnyxWebhook(
      rawBody,
      singleHeader(request.headers["telnyx-timestamp"]),
      singleHeader(request.headers["telnyx-signature-ed25519"]),
      dependencies.env.TELNYX_PUBLIC_KEY,
      dependencies.clock.now().getTime(),
    );
    if (!verified) throw new HttpError(401, "Invalid Telnyx webhook signature");
  }

  async function tenantForAssistant(assistantId: string): Promise<string> {
    // LAB ONLY, resolved first: the lab assistant serves the voice lab shop and nothing else (labTenantFor).
    const lab = await labTenantFor(assistantId);
    if (lab) return lab;
    const route = await dependencies.store.getProviderRoute("telnyx", assistantId);
    if (route) return route.tenantId;
    if (assistantId === dependencies.env.TELNYX_ASSISTANT_ID || (dependencies.env.DEMO_MODE && !dependencies.env.TELNYX_ASSISTANT_ID)) {
      return dependencies.env.DEFAULT_TENANT_ID;
    }
    throw new HttpError(403, "Webhook assistant is not assigned to a tenant");
  }

  /**
   * LAB ONLY: the voice lab shop's id when `assistantId` is the lab assistant (LAB_S2S_ASSISTANT) and every condition
   * holds: it is not the default assistant, no shop's stored route names it, and the recorded voice lab line is a
   * complimentary lab shop. Anything else, or any error: null, and routing is exactly as without the lab.
   */
  async function labTenantFor(assistantId: string): Promise<string | null> {
    const lab = dependencies.env.LAB_S2S_ASSISTANT;
    if (!lab || assistantId !== lab || lab === dependencies.env.TELNYX_ASSISTANT_ID) return null;
    try {
      if (await dependencies.store.getProviderRoute("telnyx", lab)) {
        log({ level: "error", event: "lab_s2s_assistant_is_a_shop_route" });
        return null;
      }
      const line = await readVoiceLabLine(dependencies.store);
      return line && await isVoiceLabTenant(dependencies.store, line.tenantId) ? line.tenantId : null;
    } catch (error) {
      log({ level: "warn", event: "lab_s2s_route_failed", error: redactError(error) });
      return null;
    }
  }

  /**
   * LAB ONLY: the lab assistant's prompt for this call. The owner's name and the open times are fetched within
   * `budgetMs` (the rest of LAB_S2S_BUDGET_MS since the webhook arrived); past it the prompt goes without them and the
   * stragglers are not awaited.
   */
  /**
   * Chase: one step of Otto's call back. Nothing listens to the callee until a person is confirmed:
   * - Picked up: every check, then the call itself speaks Otto's opening line (Call Control speak: no speech
   *   recognition, no tools). The person hears Otto at once; a voicemail hears a line and nothing else happens.
   * - A person (or "not sure"), and the line has ended: Otto's assistant starts, carrying on the opening ("What can
   *   we help with?", with the recording notice first when calls are recorded). Exactly once per dial.
   * - A machine, a fax or a voicemail beep: hung up. No assistant, no record, nothing heard.
   * - No verdict in time (CHASE_VERDICT_WAIT_MS): as "not sure" (a timer here, and the sweep across servers).
   * Every step belongs to one dial (generation and provider call id); a stale one does nothing.
   */
  async function continueChaseCall(state: ChaseCallState, envelope: ReturnType<typeof parseTelnyxEnvelope>): Promise<void> {
    const callControlId = envelope.data.payload.call_control_id;
    if (typeof callControlId !== "string" || !chase) return;
    // Only for a shop Chase runs for (every shop while it's sold, else a lab shop): any other shop's webhook changes
    // nothing and asks the provider for nothing.
    if (!chaseFor(state.tenantId)) {
      log({ level: "warn", event: "chase_call_webhook_ignored", tenantId: state.tenantId, step: envelope.data.event_type });
      return;
    }
    const { tenantId, callId, attempt } = state;
    const ref = { tenantId, callId, attempt, generation: state.generation };
    const type = envelope.data.event_type;
    // Each hang-up goes through the chase: kept until the provider confirms the call is gone, retried by the sweep.
    const hangUp = (why: string) => chase.mustHangUp(callId, callControlId, why);
    if (type === "call.initiated") {
      if (!await chase.seen(ref, callControlId)) await hangUp("stopped while ringing");
      return;
    }
    if (type === "call.answered") {
      if (!await chase.pickedUp(ref, callControlId)) {
        await hangUp("stopped at pickup");
        return;
      }
      watchVerdict(state, callControlId);
      await speakChaseOpening(state, callControlId, envelope.data.occurred_at ?? null);
      return;
    }
    if (type === "call.hangup") {
      // The call is gone: nothing left to hang up for it, whatever dial it was.
      await chase.callGone(callId, callControlId);
      const cause = (envelope.data.payload as { hangup_cause?: unknown }).hangup_cause;
      return chase.hungUp(ref, typeof cause === "string" ? cause : null);
    }
    if (!await chase.isCurrentDial(ref, callControlId)) {
      log({ level: "info", event: "chase_stale_step_ignored", tenantId, callId, attempt, step: type });
      return;
    }
    // Anything after the pickup also proves it (its own webhook may have been lost): the watchdogs then hold.
    if (await chase.ensurePickedUp(ref, callControlId)) watchVerdict(state, callControlId);
    if (type === "call.speak.ended") {
      const ready = await chase.openingEnded(ref, callControlId);
      // Timing: the line's real end against the pickup and against its estimate (to tune CHASE_START_LEAD_MS).
      const dial = (await dependencies.store.getChase(callId))?.dial;
      const now = dependencies.clock.now().getTime();
      log({
        level: "info", event: "chase_opening_ended", tenantId, callId, attempt,
        ...(dial?.pickedUpAt ? { endedSincePickupMs: now - Date.parse(dial.pickedUpAt) } : {}),
        ...(dial?.openingEndsBy ? { pastEstimateMs: now - Date.parse(dial.openingEndsBy) } : {}),
        ...(dial?.assistantAt && dial.pickedUpAt ? { startClaimedSincePickupMs: Date.parse(dial.assistantAt) - Date.parse(dial.pickedUpAt) } : {}),
      });
      if (ready) await startChaseAssistant(state, callControlId, false);
      return;
    }
    const result = typeof envelope.data.payload.result === "string" ? envelope.data.payload.result : null;
    if (type === "call.machine.premium.greeting.ended" || result === "machine" || result === "fax_detected") {
      // A machine: its call back has no conversation. A record a start was making (or one a watchdog start made) goes.
      const started = (await dependencies.store.getChase(callId))?.chaseCallId ?? null;
      await chase.voicemail(ref, callControlId);
      await dropChaseRecord(tenantId, callControlId, started);
      await hangUp("a machine answered");
      log({ level: "info", event: "chase_voicemail", tenantId, callId, attempt, beep: type === "call.machine.premium.greeting.ended" });
      return;
    }
    // A person, or not sure: every check once more; then Otto starts once the opening line has ended.
    if (!await chase.answered(ref, callControlId)) {
      await hangUp("stopped at the verdict");
      return;
    }
    await startChaseAssistant(state, callControlId, false);
  }

  /** No verdict within CHASE_VERDICT_WAIT_MS of the pickup: Otto starts as for "not sure" (the sweep does it too). */
  function watchVerdict(state: ChaseCallState, callControlId: string): void {
    setTimeout(() => void startChaseAssistant(state, callControlId, true), CHASE_VERDICT_WAIT_MS).unref();
  }

  /** A call back's record that must not stay (its start never went out, or a machine answered): deleted, tombstoned. */
  async function dropChaseRecord(tenantId: string, callControlId: string, recordId: string | null): Promise<void> {
    // Under the call's own lock, the one finalization and recovery hold from their read to their save: neither can
    // read the record, lose it to this delete, and then save it back.
    await dependencies.store.withLock(`call:${callControlId}`, async () => {
      const record = recordId ? await dependencies.store.getCall(recordId) : await dependencies.store.getCallByProviderId(callControlId);
      if (record && record.tenantId === tenantId && record.providerCallId === callControlId && record.qualityFlags.includes(CHASE_CALL_FLAG)) {
        await dependencies.store.deleteCall(tenantId, record.id);
        log({ level: "info", event: "chase_record_dropped", tenantId });
      }
    });
  }

  /** Milliseconds since the provider's pickup time, for the timing log. */
  function sincePickup(occurredAt: string | null | undefined): number | undefined {
    const at = occurredAt ? Date.parse(occurredAt) : Number.NaN;
    return Number.isNaN(at) ? undefined : dependencies.clock.now().getTime() - at;
  }

  /** The opening line, spoken by the call itself in Otto's voice, sent with nothing awaited after the last check. */
  async function speakChaseOpening(state: ChaseCallState, callControlId: string, pickedUpAt: string | null): Promise<void> {
    const ref = { tenantId: state.tenantId, callId: state.callId, attempt: state.attempt, generation: state.generation };
    if (!chaseCaller || !chase) return;
    const [item, config] = await Promise.all([dependencies.store.getChase(state.callId), dependencies.store.getConfig(state.tenantId)]);
    const missed = item ? await dependencies.store.getCall(item.callId) : null;
    if (!item || !missed) return;
    const { line } = chaseOpeningParts({ shop: config.businessName, missedAt: missed.endedAt ?? missed.startedAt, now: dependencies.clock.now(), mode: item.mode });
    const voice = leanVoiceFor(config, leanVoiceSettings(dependencies.env));
    const sent = await chase.sendOpening(ref, callControlId, () => chaseCaller.speak({ callControlId, commandId: `chase-open:${callControlId}`, clientState: chaseCallClientState(state), text: line, voice }), chaseOpeningMs(line));
    if (sent === "blocked") {
      await chase.mustHangUp(state.callId, callControlId, "stopped before the opening");
      return;
    }
    if (sent === "not_now") return;
    const sentAfterMs = sincePickup(pickedUpAt);
    await sent.sending.catch((error: unknown) => log({ level: "warn", event: "chase_opening_failed", tenantId: state.tenantId, callId: state.callId, error: chaseError(error) }));
    log({ level: "info", event: "chase_opening_sent", tenantId: state.tenantId, callId: state.callId, attempt: state.attempt, ...(sentAfterMs !== undefined ? { sentSincePickupMs: sentAfterMs } : {}) });
  }

  /**
   * Otto's assistant for this dial, exactly once (claimed on the chase; the sweep hangs up a claim not confirmed
   * within CHASE_START_BOUND_MS). A person confirmed while the opening still has more than CHASE_START_LEAD_MS to
   * play: the start is timed for that point (a timer here; the line's end and the watchdog start it otherwise).
   * The recording state is read last, right before the record and the request: a switch after that read (a few
   * milliseconds) can miss this call's greeting, which Brock accepted. The record is made just before the last check
   * and deleted in the same step if the start doesn't go out. No enrichment wait (a booking call back still looks up
   * its open times).
   */
  async function startChaseAssistant(state: ChaseCallState, callControlId: string, force: boolean): Promise<void> {
    const ref = { tenantId: state.tenantId, callId: state.callId, attempt: state.attempt, generation: state.generation };
    if (!chaseCaller || !chase || !chaseFor(state.tenantId)) return;
    const { claimed, openingSaid, waitMs } = await chase.claimAssistant(ref, callControlId, force);
    if (!claimed) {
      // Too early in the line: try again at its estimated end minus the lead (a no-op if something else started it).
      if (waitMs !== undefined) setTimeout(() => void startChaseAssistant(state, callControlId, false), waitMs + 20).unref();
      return;
    }
    const began = Date.now();
    let recordId: string | null = null;
    try {
      const [item, route, prepared] = await Promise.all([dependencies.store.getChase(state.callId), dependencies.store.getProviderRouteForTenant("telnyx", state.tenantId), dependencies.store.getConfig(state.tenantId)]);
      const missed = item ? await dependencies.store.getCall(item.callId) : null;
      if (!item || item.tenantId !== state.tenantId || !route || !missed) throw new Error("Chase call has no chase or assistant");
      const tools = chaseTools(prepared, dependencies.env.PUBLIC_BASE_URL, item.mode);
      const toolNames = chaseToolNames(prepared, dependencies.env.PUBLIC_BASE_URL, item.mode);
      const times = item.mode === "book" && toolNames.includes("book_slot");
      const local = formatLocalCallContext(dependencies.clock.now(), prepared.timezone);
      const owner = await ownerNameFor(state.tenantId).catch(() => null);
      const base = await labS2sPrompt(prepared, "allowed", item.phone, local, callControlId, times ? LAB_S2S_BUDGET_MS : 0, toolNames, { times });
      // The last read of the recording state: the greeting (and its notice), the record's recording fields and its
      // registration all come from this one read, right before the request. If the pickup's webhook was lost, the
      // opening line was never said: the greeting says it.
      const config = await dependencies.store.getConfig(state.tenantId);
      const parts = chaseOpeningParts({ shop: config.businessName, missedAt: missed.endedAt ?? missed.startedAt, now: dependencies.clock.now(), mode: item.mode });
      const greeting = greetingWithNotice(config, openingSaid ? parts.followUp : `${parts.line} ${parts.followUp}`);
      const instructions = buildChasePrompt(base, { shop: config.businessName, owner, opening: openingSaid ? `${parts.line} ${greeting}` : greeting, mode: item.mode, openTimes: times && /\n# Open times \(already checked/.test(base) });
      const variables = { ...chaseVariablesFor(state.tenantId, item, missed, config), opening_greeting: greeting };
      const record = await service.recordStarted({
        eventId: `chase-call:${callControlId}`, tenantId: state.tenantId, providerCallId: callControlId, fromNumber: item.phone, fromNumberVerified: true,
        startedAt: item.dial?.pickedUpAt ?? dependencies.clock.now().toISOString(), consentState: config.recordingDisclosure.trim() ? "disclosed" : "unknown", chase: true, config,
      });
      recordId = record.id;
      // Call recordings: the call back may be recorded like any call, so it is registered (kept 90 days, or deleted) first.
      if (!await registerPotentialRecording(dependencies.store, record, config, dependencies.clock.now())) log({ level: "error", event: "recording_registration_failed", tenantId: state.tenantId });
      const sent = await chase.sendStart(ref, callControlId, () => chaseCaller.start({ callControlId, commandId: `chase-start:${callControlId}`, clientState: chaseCallClientState(state), assistantId: route.externalId, instructions, greeting, tools, dynamicVariables: variables }));
      if (sent === "blocked" || sent === "not_now") {
        // Never went out: its record goes in the same step, and the call is hung up.
        await dropChaseRecord(state.tenantId, callControlId, recordId);
        await chase.mustHangUp(state.callId, callControlId, "stopped before Otto started");
        return;
      }
      const dial = item.dial;
      const pickedUp = dial?.pickedUpAt ? Date.parse(dial.pickedUpAt) : Number.NaN;
      const sentAt = dependencies.clock.now().getTime();
      const sending = Date.now();
      await sent.sending;
      await chase.linkChaseCall(ref, recordId);
      await chase.assistantStarted(ref);
      const confirmedAt = dependencies.clock.now().getTime();
      log({
        level: "info", event: "chase_call_started", tenantId: state.tenantId, callId: state.callId, attempt: state.attempt, mode: item.mode, force, openingSaid,
        // Our part from the claim to the start request, and the request itself.
        oursMs: sending - began, startRequestMs: Date.now() - sending,
        // Against the pickup (our receipt of it): the start sent and confirmed. The gap after the line is
        // (first audio) - (chase_opening_ended's endedSincePickupMs); first audio comes a little after the confirm.
        ...(!Number.isNaN(pickedUp) ? { startSentSincePickupMs: sentAt - pickedUp, startConfirmedSincePickupMs: confirmedAt - pickedUp } : {}),
        // How far ahead of the line's estimated end the start went out (positive: while the line was still playing).
        ...(dial?.openingEndsBy ? { sentBeforeEstimatedEndMs: Date.parse(dial.openingEndsBy) - sentAt } : {}),
      });
    } catch (error) {
      // Never a silent line: the try fails and the call is hung up (kept until gone; the sweep retries).
      log({ level: "error", event: "chase_start_failed", tenantId: state.tenantId, callId: state.callId, error: chaseError(error) });
      await chase.startFailed(ref, callControlId).catch(() => undefined);
      await dropChaseRecord(state.tenantId, callControlId, recordId).catch(() => undefined);
      await chase.mustHangUp(state.callId, callControlId, "Otto's start failed").catch(() => undefined);
    }
  }

  /** A chase call's variables (its opening among them), from its record and its chase; null when it has none. */
  async function chaseVariables(tenantId: string, record: CallRecord): Promise<Record<string, string> | null> {
    const item = await dependencies.store.getChaseByChaseCall(record.id);
    const missed = item ? await dependencies.store.getCall(item.callId) : null;
    if (!item || !missed || item.tenantId !== tenantId) return null;
    return chaseVariablesFor(tenantId, item, missed, await dependencies.store.getConfig(tenantId));
  }

  function chaseVariablesFor(tenantId: string, item: ChaseItem, missed: CallRecord, config: BusinessConfig): Record<string, string> {
    const now = dependencies.clock.now();
    const local = formatLocalCallContext(now, config.timezone);
    // Call recordings on (or a change not yet confirmed by the assistant): the opening says so, like every greeting.
    // What the assistant itself says first (the call already spoke the opening line): the notice first when recorded.
    const opening = greetingWithNotice(config, chaseOpeningParts({ shop: config.businessName, missedAt: missed.endedAt ?? missed.startedAt, now, mode: item.mode }).followUp);
    return {
      tenant_id: tenantId, business_name: config.businessName, call_direction: "outbound_chase", opening_greeting: opening, caller_phone: item.phone,
      current_local_date: local.date, current_local_time: local.time, business_timezone: config.timezone, call_access: "allowed",
    };
  }

  async function labS2sPrompt(config: BusinessConfig, access: PipelineCallContext["callAccess"], callerPhone: string, local: { date: string; time: string }, callId: string, budgetMs: number, toolNames: readonly string[], options: { times?: boolean } = {}): Promise<string> {
    const abort = new AbortController();
    const enrich = (async (): Promise<{ ownerName: string | null; openTimes: LabS2sFacts["openTimes"] }> => {
      const ownerName = await ownerNameFor(config.tenantId).catch(() => null);
      if (access !== "allowed" || !callSteps(config).offerTimes || options.times === false || abort.signal.aborted) return { ownerName, openTimes: null };
      const now = dependencies.clock.now();
      const result = await service.checkAvailability({ tenantId: config.tenantId, providerCallId: callId, windowStart: now.toISOString(), windowEnd: new Date(now.getTime() + 7 * 24 * 60 * 60_000).toISOString(), signal: abort.signal });
      const openTimes = result.status === "available" && result.slots.length && result.spokenSummary ? { spoken: result.spokenSummary, starts: result.slots.map((slot) => slot.start) } : null;
      return { ownerName, openTimes };
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, budgetMs)); });
    const facts = await Promise.race([enrich.catch((error: unknown) => {
      log({ level: "warn", event: "lab_s2s_facts_failed", error: redactError(error) });
      return null;
    }), late]);
    clearTimeout(timer);
    if (!facts) {
      abort.abort();
      // A straggler that fails later is never an unhandled rejection.
      void enrich.catch(() => undefined);
      log({ level: "warn", event: "lab_s2s_facts_late", budgetMs: Math.round(budgetMs) });
    }
    return buildLabS2sPrompt(config, { callAccess: access, callerPhone, localDate: local.date, localTime: local.time, timezone: config.timezone, ownerName: facts?.ownerName ?? null }, {
      openTimes: facts?.openTimes ?? null,
      towns: callSteps(config).checkServiceArea ? config.serviceAreaTerms : [],
    }, toolNames);
  }

  function enforceProviderRate(request: IncomingMessage, route: string): void {
    const callId = singleHeader(request.headers["x-telnyx-call-control-id"]) ?? requestIp(request);
    if (!limiter.allow(`provider:${callId}:${route}`, 240, 60_000)) throw new HttpError(429, "Too many authenticated provider requests");
  }

  /** True when the call's shop is on the speech-to-speech voice (TELNYX_VOICE_MODE and the tenant lists). */
  async function speaksAscii(providerCallId: string): Promise<boolean> {
    // A pipeline call's answers are a speech-to-speech call's (plan questions, say lines, ASCII).
    if (dependencies.env.PIPELINE_TOKEN && isPipelineCall(await dependencies.store.getCallByProviderId(providerCallId).catch(() => null))) return true;
    const settings = speechToSpeechSettings(dependencies.env);
    if (settings.defaultMode !== "speech_to_speech" && settings.tenantIds.length === 0) return false;
    // Every shop is asked to speak speech-to-speech, none opted out: no read needed.
    if (settings.defaultMode === "speech_to_speech" && (settings.standardTenantIds?.length ?? 0) === 0) return true;
    const call = await dependencies.store.getCallByProviderId(providerCallId).catch(() => null);
    // The tool's own shop (tenantForCall): a demo call not recorded yet is the demo shop's.
    const tenantId = call?.tenantId ?? (dependencies.env.DEMO_MODE ? dependencies.env.DEFAULT_TENANT_ID : null);
    return Boolean(tenantId && isSpeechToSpeechTenant(settings, tenantId));
  }

  async function tenantForCall(providerCallId: string): Promise<string> {
    const call = await dependencies.store.getCallByProviderId(providerCallId);
    if (!call && dependencies.env.DEMO_MODE) return dependencies.env.DEFAULT_TENANT_ID;
    if (!call) throw new HttpError(409, "Call initialization has not been recorded");
    return call.tenantId;
  }

  async function getActivationReport(): Promise<ActivationReport> {
    const config = await dependencies.store.getConfig(dependencies.env.DEFAULT_TENANT_ID);
    const [googleConnected, ownerDestinations] = await Promise.all([
      isGoogleConnected(dependencies.env, dependencies.store),
      Promise.all(config.ownerNotificationRefs.map((reference) => dependencies.store.getIntegrationSecret(config.tenantId, "notifications", reference))),
    ]);
    return buildActivationReport({
      env: dependencies.env,
      config,
      googleConnected,
      ownerPhoneConfigured: ownerDestinations.some(Boolean),
    });
  }

  async function requireOperational(tenantId = dependencies.env.DEFAULT_TENANT_ID): Promise<void> {
    if (dependencies.env.DEMO_MODE) return;
    const config = await dependencies.store.getConfig(tenantId);
    if (config.paused) throw new HttpError(503, "Service is paused");
    // The public demo line answers anyone, with or without provider test mode; it never sends (NotificationRouter).
    if (tenantId === dependencies.env.PUBLIC_DEMO_TENANT_ID && !await dependencies.store.getOwnerAccountByTenant(tenantId)) return;
    if (dependencies.env.PROVIDER_TEST_MODE) return;
    if (tenantId !== dependencies.env.DEFAULT_TENANT_ID) {
      // Voice goes live without carrier texting approval (10DLC): texts are held until it lands (TelnyxSmsAdapter).
      if (!dependencies.env.LIVE_PROVIDER_PROOF_AT) throw new HttpError(503, "Commercial provider prerequisites are not satisfied");
      // The complimentary voice lab shop (scripts/voice-lab-line.ts) answers its one lab line; it never sends anything.
      if (await isVoiceLabTenant(dependencies.store, tenantId)) return;
      const account = await dependencies.store.getOwnerAccountByTenant(tenantId);
      const subscription = await dependencies.store.getSubscription(tenantId);
      if (account?.status !== "active") throw new HttpError(503, "Shop activation is not complete");
      if (!isPaidStatus(subscription?.status)) throw new HttpError(402, "An active paid subscription is required for customer traffic");
      return;
    }
    const report = await getActivationReport();
    if (!report.go) throw new HttpError(503, "Commercial activation gate is not satisfied");
  }
}

/** Operator-facing (admin activation); owners see OWNER_SETUP_STUCK instead. */
const ASSISTANT_TAKEN = "That Telnyx assistant is already assigned to another tenant";
const OWNER_SETUP_STUCK = "We couldn’t finish setting up your line. We’ve been alerted and will fix it. Your setup is saved.";

function toolForPath(pathname: string): VoiceToolName | null {
  return pathname.startsWith("/tools/") ? TOOL_ROUTES[pathname.slice(7)] ?? LEAN_TOOL_ROUTES[pathname.slice(7)] ?? null : null;
}

/**
 * How long a failed tool's answer waits for the call's next question and its voice mode (read at once) before it goes
 * without: after the 4 s deadline, the answer still lands well inside the provider's 5 s webhook timeout.
 */
const TOOL_NEXT_QUESTION_MS = 300;

/** The promise's value, or undefined if it fails or takes longer than `ms`. */
async function withinMs<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise.catch(() => undefined), new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Every text in a tool's answer as the speech-to-speech voice can read it (voiceAscii: "$89" -> "89 dollars"). */
export function asciiForVoice<T>(value: T): T {
  if (typeof value === "string") return voiceAscii(value) as T;
  if (Array.isArray(value)) return value.map((item) => asciiForVoice(item)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, asciiForVoice(item)])) as T;
  return value;
}

/** Null, or the words "null" / "undefined" as text: how a model or the provider writes a field it has nothing for. */
function isNotGiven(value: unknown): boolean {
  return value === null || (typeof value === "string" && /^\s*(null|undefined)\s*$/i.test(value));
}

/** A field with nothing in it means "not given", so it is dropped (a required one still fails). */
function withoutNullFields(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([, field]) => !isNotGiven(field)));
}

/**
 * What was tolerated in a tool body, or null when nothing was: how many fields were null, which of our optional
 * fields were sent but unusable, and why the caller number was. Our field names, counts and kinds only.
 */
function inputRepairs(schema: z.ZodObject, sent: unknown, parsed: Record<string, unknown>): Record<string, unknown> | null {
  const body = sent && typeof sent === "object" && !Array.isArray(sent) ? sent as Record<string, unknown> : {};
  const fields = Object.keys(schema.shape);
  const nullFields = Object.values(body).filter(isNotGiven).length;
  const dropped = fields.filter((key) => key !== "from_number" && body[key] !== undefined && !isNotGiven(body[key]) && parsed[key] === undefined);
  const fromNumber = fields.includes("from_number") ? fromNumberProblem(body.from_number) : null;
  if (!nullFields && !dropped.length && !fromNumber) return null;
  return { ...(nullFields ? { nullFields } : {}), ...(dropped.length ? { dropped: dropped.join(",") } : {}), ...(fromNumber ? { fromNumber } : {}) };
}

/** Which fields failed and how (names and types only, never what the caller said), so a rejected tool call can be fixed from the log. */
function invalidFields(error: z.ZodError): string {
  return error.issues.slice(0, 8).map((issue) => `${issue.path.join(".") || "(body)"}:${issue.code}`).join(",");
}

/** "0 1 9 9": digits read one at a time. */
function spokenDigits(digits: string): string {
  return digits.split("").join(" ");
}

function unwrapToolPayload(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const nested = record.args ?? record.arguments;
  if (!nested || typeof nested !== "object" || Array.isArray(nested)) return value;
  const { args: _args, arguments: _arguments, ...outer } = record;
  return { ...(nested as Record<string, unknown>), ...outer };
}


function formatLocalCallContext(now: Date, timeZone: string): { date: string; time: string } {
  return {
    date: new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", year: "numeric", month: "long", day: "numeric" }).format(now),
    time: new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(now),
  };
}

/** The Stripe client for this server's plans, or null when checkout isn't configured. Shared with the period-end job. */
export function createStripeClient(env: Environment, fetcher: typeof fetch): StripeBillingClient | null {
  const prices = planPriceIds(env);
  if (!env.STRIPE_SECRET_KEY || !prices.solo) return null;
  return new StripeBillingClient(env.STRIPE_SECRET_KEY, {
    base: prices.solo,
    ...(prices.pro ? { pro: prices.pro } : {}),
    ...(prices.team ? { team: prices.team } : {}),
    ...(prices.fleet ? { fleet: prices.fleet } : {}),
    legacy: Object.values(legacyPlanPriceIds(env)).flat(),
    unlimited: Object.fromEntries(Object.entries(unlimitedPriceIds(env)).filter(([, price]) => Boolean(price))) as Partial<Record<PlanId, string>>,
    recordings: recordingsPriceIds(env),
    // Chase: only while CHASE_ENABLED (off: never sold, never read from a subscription).
    ...(env.CHASE_ENABLED ? { chase: Object.fromEntries(Object.entries({ solo: env.STRIPE_PRICE_ID_CHASE_SOLO, team: env.STRIPE_PRICE_ID_CHASE_TEAM, fleet: env.STRIPE_PRICE_ID_CHASE_FLEET }).filter(([, price]) => Boolean(price))) as Partial<Record<PlanId, string>> } : {}),
  }, fetcher);
}

/** A plan change priced for the owner before anything is charged. */
interface BillingQuote {
  plan: PlanId; unlimited: boolean; monthlyCents: number; renewsAt: string | null; live: boolean; noChange: boolean;
  /** Charged to the card today (after any account credit), and credited to the next bill. */
  todayCents: number; creditCents: number;
  /** True when Stripe refused the preview and this is our own estimate ("about"). */
  estimated: boolean;
  /** Unix seconds the proration is computed at; the confirmed change sends it back so Stripe bills the same amount. */
  prorationDate: number | null;
}
interface ConfirmedQuote { prorationDate: number; todayCents: number; creditCents: number; estimated: boolean }
function parseConfirm(value: unknown): ConfirmedQuote | null {
  if (!value || typeof value !== "object") return null;
  const { prorationDate, todayCents, creditCents, estimated } = value as Record<string, unknown>;
  const whole = (item: unknown): item is number => typeof item === "number" && Number.isSafeInteger(item) && item >= 0;
  return whole(prorationDate) && whole(todayCents) && whole(creditCents) && typeof estimated === "boolean" ? { prorationDate, todayCents, creditCents, estimated } : null;
}

/** The shop's config on a plan: label lives in the catalog; price, included calls and overage are saved with the shop. */
function onPlan(config: BusinessConfig, plan: Plan, unlimited = config.unlimitedCalls === true): BusinessConfig {
  return { ...config, planId: plan.id, flatMonthlyPriceCents: plan.priceCents, includedCalls: plan.includedCalls, overageCentsPerCall: plan.overageCentsPerCall, unlimitedCalls: unlimited && Boolean(plan.unlimited) };
}
function isOnPlan(config: BusinessConfig, plan: Plan, unlimited = config.unlimitedCalls === true): boolean {
  return config.planId === plan.id && config.flatMonthlyPriceCents === plan.priceCents && config.includedCalls === plan.includedCalls && config.overageCentsPerCall === plan.overageCentsPerCall
    && (config.unlimitedCalls === true) === (unlimited && Boolean(plan.unlimited));
}

function routeKey(pathname: string): string {
  if (pathname === "/webhooks/telnyx") return "webhook:telnyx";
  if (pathname.startsWith("/texml/")) return `texml:${pathname.slice(7)}`;
  if (pathname.startsWith("/tools/")) return `tool:${pathname.slice(7)}`;
  if (pathname.startsWith("/admin/calls/")) return "admin:call";
  if (pathname.startsWith("/c/")) return "callback-link";
  // The live path polls every two seconds; its own bucket keeps it from starving the call page's actions.
  if (/^\/(?:api\/)?app\/calls\/[^/]+\/path$/.test(pathname)) return "owner:call-path";
  if (pathname.startsWith("/app/calls/")) return "owner:call";
  if (pathname.startsWith("/app/provider/")) return "owner:recording";
  if (pathname.startsWith("/api/app/")) return "owner:api";
  if (pathname.startsWith("/api/demo/")) return "demo:api";
  if (pathname.startsWith("/web/")) return "web:asset";
  if (pathname.startsWith("/demo/")) return "/demo";
  if (pathname.startsWith("/app")) return "owner:app";
  return pathname;
}

/** For a number we will dial (owner mobile, backup, business line): a US one, not premium, personal or abroad. */
function normalizeDialablePhone(value: string): string | null {
  const number = normalizeUsPhone(value);
  return number && isUsDialable(number) ? number : null;
}

const NOT_DIALABLE = "Otto can’t call that kind of number. Enter a regular US mobile or business number, like (941) 555-0123.";

function normalizeUsPhone(value: string): string | null {
  const digits = value.replace(/\D/g, "");
  const national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(national) ? `+1${national}` : null;
}

function normalizeOptionalUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function parseOptionalCount(value: string | undefined): number | null | undefined {
  if (!value) return null;
  const count = Number(value);
  return Number.isInteger(count) && count >= 0 && count <= 500 ? count : undefined;
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function safeTokenMatch(supplied: string | null, expected: string): boolean {
  if (supplied === null) return false;
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqualBuffers(left, right);
}

function timingSafeEqualBuffers(left: Buffer, right: Buffer): boolean {
  let mismatch = 0;
  for (let index = 0; index < left.length; index += 1) mismatch |= left[index]! ^ right[index]!;
  return mismatch === 0;
}

/** The short optional notice an owner can switch on in setup. */
const RECORDING_NOTICE = TRANSFER_RECORDING_NOTICE;

/** Sign-up problems by field, each naming the fix. The schema's issues plus the checks it can't make (phone, password). */
const SIGNUP_TIMED_OUT = "Your sign-up timed out. Start again with Google or your email.";
/** The card step for a shop with no mobile on file. */
export const CHECKOUT_PHONE_FIRST = "Add your mobile number first, then add your card.";
/** Signup screen 2 without a mobile: the account waits until there is one. */
export const SIGNUP_PHONE_MISSING = "Add your mobile number. It’s how we reach you about your line.";

function signupFieldErrors(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>, values: Record<string, string>, verified: boolean, only?: ReadonlyArray<keyof SignupFieldErrors>): SignupFieldErrors {
  const errors: SignupFieldErrors = {};
  const bad = new Set(issues.map((issue) => issue.path[0]));
  if (only) {
    if (only.includes("email") && bad.has("email")) errors.email = "Enter an email like you@yourshop.com.";
    if (only.includes("password") && (bad.has("password") || !values.password)) errors.password = `Make your password at least ${PASSWORD_MIN_LENGTH} characters.`;
    return errors;
  }
  if (bad.has("businessName")) {
    const shop = (values.businessName ?? "").trim();
    errors.businessName = !shop ? "Enter your shop name." : shop.length < 2 ? "Use at least 2 characters for your shop name." : "Shorten your shop name to 120 characters.";
  }
  // The mobile is required (walk 11-30): no account, and no card step, without a number we can reach the owner on.
  const phoneInput = (values.phone ?? "").trim();
  if (!phoneInput) errors.phone = SIGNUP_PHONE_MISSING;
  else if (bad.has("phone") || !normalizeDialablePhone(phoneInput)) errors.phone = "Enter a 10-digit US mobile number.";
  if (bad.has("email")) errors.email = "Enter an email like you@yourshop.com.";
  if (!verified && (bad.has("password") || !values.password)) errors.password = `Make your password at least ${PASSWORD_MIN_LENGTH} characters.`;
  return errors;
}

function serviceAreaMessage(errors: string[]): string {
  return errors.length > 0
    ? `Add a state to: ${errors.slice(0, 5).join(", ")}. Use a city and state ("Sarasota FL") or a 5-digit ZIP.`
    : "Add at least one city and state or 5-digit ZIP.";
}

/** Settings save: a change to "What Otto does on a call" would make Otto's instructions longer than the speaking voice reads. */
/** Checkout or a plan change while a price for sale doesn't match Stripe (application/price-gate.ts): nothing is charged. */
export const PRICES_PAUSED = "Checkout is paused for a few minutes while we check our prices. Nothing was charged. Please try again soon.";

export const TOO_MUCH_FOR_A_CALL = "That’s more than Otto can keep in mind on a call. Shorten your questions, then save again.";
/** The same, for a shop with no questions of its own: a step switched back on brought back long prices or answers. */
export const TOO_MUCH_WITHOUT_QUESTIONS = "That’s more than Otto can keep in mind on a call. Shorten your prices or answers, then save again.";

function configFromForm(current: BusinessConfig, form: URLSearchParams, surface: "owner" | "platform", now: Date = new Date()): BusinessConfig {
  const required = (name: string): string => {
    const value = form.get(name)?.trim();
    if (!value) throw new HttpError(400, `${name} is required`);
    return value;
  };
  const timezone = required("timezone");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
  } catch {
    throw new HttpError(400, "timezone must be a valid IANA timezone");
  }
  const operationMode = required("operationMode");
  if (!(["always", "after_hours", "overflow"] as const).includes(operationMode as BusinessConfig["operationMode"])) throw new HttpError(400, "Invalid operation mode");
  const bookingMode = required("bookingMode");
  if (bookingMode !== "confirm" && bookingMode !== "direct") throw new HttpError(400, "Invalid booking mode");
  // The price follows the plan (set by checkout, plan changes and Stripe); only the platform form may set it by hand.
  const monthlyDollars = surface === "platform" ? Number(form.get("flatMonthlyPrice") ?? "0") : current.flatMonthlyPriceCents / 100;
  if (surface === "platform" && (!Number.isFinite(monthlyDollars) || monthlyDollars < 49 || monthlyDollars > 400)) throw new HttpError(400, "Flat monthly price must be between $49 and $400");
  const serviceState = required("serviceState");
  if (serviceState !== "paused" && serviceState !== "active") throw new HttpError(400, "Invalid service state");
  const answerAfterRings = Number(form.get("answerAfterRings") ?? "0");
  // Half rings allowed: 2.5 rings is the 15-second default ("15 seconds (2–3 rings)").
  if (!Number.isInteger(answerAfterRings * 2) || answerAfterRings < 2 || answerAfterRings > 12) throw new HttpError(400, "Answer-after-rings must be between 2 and 12");
  // Calls are kept until the owner deletes them (no automatic deletion); only the platform form still sends this.
  const dataRetentionDays = form.has("dataRetentionDays") ? Number(form.get("dataRetentionDays")) : current.dataRetentionDays;
  if (!Number.isInteger(dataRetentionDays) || dataRetentionDays < 7 || dataRetentionDays > 365) throw new HttpError(400, "Data retention must be 7–365 days");
  const supportEmail = form.get("supportEmail")?.trim() || null;
  if (supportEmail && !z.string().email().safeParse(supportEmail).success) throw new HttpError(400, "Support email is invalid");
  const list = (name: string): string[] => (form.get(name) ?? "").split(",").map((item) => item.trim()).filter(Boolean).slice(0, 100);
  const defaultServiceDurationMinutes = Number(form.get("defaultServiceDurationMinutes") ?? "0");
  if (!Number.isInteger(defaultServiceDurationMinutes) || defaultServiceDurationMinutes < 15 || defaultServiceDurationMinutes > 480) throw new HttpError(400, "Default service duration must be 15–480 minutes");
  const emergencyThreshold = Number(form.get("emergencyThreshold") ?? "0");
  if (!Number.isFinite(emergencyThreshold) || emergencyThreshold < 0.5 || emergencyThreshold > 0.9) throw new HttpError(400, "Emergency threshold must be between 0.5 and 0.9");
  const weekdayStart = required("weekdayStart");
  const weekdayEnd = required("weekdayEnd");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(weekdayStart) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(weekdayEnd)) throw new HttpError(400, "Coverage times must use HH:MM");
  const bookableWeekdayStart = required("bookableWeekdayStart");
  const bookableWeekdayEnd = required("bookableWeekdayEnd");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(bookableWeekdayStart) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(bookableWeekdayEnd)) throw new HttpError(400, "Bookable hours must use HH:MM");
  const minimumLeadTimeMinutes = Number(form.get("minimumLeadTimeMinutes") ?? "0");
  if (!Number.isInteger(minimumLeadTimeMinutes) || minimumLeadTimeMinutes < 0 || minimumLeadTimeMinutes > 10_080) throw new HttpError(400, "Minimum lead time must be 0–10080 minutes");
  // Not an owner setting any more (the fixed REPEAT_CALLER_DAILY_LIMIT applies); the platform form may still send it.
  const maxCallsPerCallerPerDay = form.has("maxCallsPerCallerPerDay") ? Number(form.get("maxCallsPerCallerPerDay")) : current.maxCallsPerCallerPerDay;
  if (!Number.isInteger(maxCallsPerCallerPerDay) || maxCallsPerCallerPerDay < 1 || maxCallsPerCallerPerDay > 20) throw new HttpError(400, "Caller daily limit must be 1–20 calls");
  const ownerDailySmsHour = Number(form.get("ownerDailySmsHour") ?? current.ownerDailySmsHour);
  if (!Number.isInteger(ownerDailySmsHour) || ownerDailySmsHour < 0 || ownerDailySmsHour > 23) throw new HttpError(400, "Daily summary hour must be 0–23");
  // Forms without the Sunday email's time (the platform admin page, the old owner page) keep the saved hour.
  const ownerWeeklyEmailHour = form.has("ownerWeeklyEmailHour") ? Number(form.get("ownerWeeklyEmailHour")) : current.ownerWeeklyEmailHour;
  if (!Number.isInteger(ownerWeeklyEmailHour) || ownerWeeklyEmailHour < 0 || ownerWeeklyEmailHour > 23) throw new HttpError(400, "Sunday email hour must be 0–23");
  // Forms that don't show the minutes alert (the platform admin page) keep the saved value.
  const usageAlertPercent = form.has("usageAlertPercent") ? Number(form.get("usageAlertPercent")) : current.usageAlertPercent;
  if (!isValidUsageAlertPercent(usageAlertPercent)) throw new HttpError(400, `Minutes alert must be between ${MIN_USAGE_ALERT_PERCENT}% and ${MAX_USAGE_ALERT_PERCENT}%`);
  const holidayDates = list("holidayDates");
  if (holidayDates.some((value) => !isIsoDate(value))) throw new HttpError(400, "Holiday dates must use valid YYYY-MM-DD values");
  // Forms without the Days off list (the platform admin page) keep the saved days.
  const daysOff = form.has("daysOff") ? (() => {
    try { return parseDaysOff(form.get("daysOff") ?? "", localDate(now, timezone)); } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : "Check your days off"); }
  })() : current.daysOff ?? [];
  // "What Otto does on a call": each switch arrives as on or off. A form that doesn't show the card (the platform
  // admin page, an app tab opened before the card existed) sends neither, and the saved choice stays.
  const tri = (name: string, saved: boolean): boolean => (form.get(name) === "on" ? true : form.get(name) === "off" ? false : saved);
  const savedSteps = normalizeCallSteps(current.callSteps);
  const steps = Object.fromEntries(CALL_STEP_KEYS.map((key) => [key, tri(CALL_STEP_FIELDS[key], savedSteps[key])])) as unknown as CallSteps;
  const customQuestions = form.has("customQuestions") ? (() => {
    try { return parseCustomQuestions(form.get("customQuestions") ?? ""); } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : "Check your questions"); }
  })() : normalizeCustomQuestions(current.customQuestions);
  // "Otto's voice": only a pick changes it. A form without the card (the platform admin page, an older app tab) or
  // with no pick ("", a shop on the default) keeps what is saved, so a save never records a voice nobody picked.
  const pickedVoice = form.get("ottoVoice")?.trim() || undefined;
  if (pickedVoice !== undefined && !isOttoVoice(pickedVoice)) throw new HttpError(400, "Pick one of Otto’s voices.");
  const ottoVoice = pickedVoice ?? current.ottoVoice;
  return {
    ...current,
    callSteps: steps,
    customQuestions,
    ...(ottoVoice !== undefined ? { ottoVoice } : {}),
    paused: serviceState === "paused",
    businessName: required("businessName").slice(0, 120),
    greeting: required("greeting").slice(0, 1_000),
    timezone,
    operationMode: operationMode as BusinessConfig["operationMode"],
    answerAfterRings,
    bookingMode,
    // The owner app sends on or off; the platform form is a tick box (absent means off).
    warmTransferEnabled: surface === "owner" ? tri("warmTransferEnabled", current.warmTransferEnabled === true) : form.get("warmTransferEnabled") === "on",
    serviceAreaTerms: (() => { const area = normalizeServiceAreaInput(form.get("serviceAreaTerms") ?? ""); if (area.errors.length > 0) throw new HttpError(400, serviceAreaMessage(area.errors)); return area.terms; })(),
    emergencyKeywords: (() => {
      // Every box ticked is about 100 phrases; Other adds a few. Refuse a list too long instead of dropping words.
      const words = (form.get("emergencyKeywords") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
      if (words.length > 200) throw new HttpError(400, "That’s too many emergency words. Untick a few or shorten Other.");
      return words;
    })(),
    emergencyThreshold,
    minimumLeadTimeMinutes,
    daysOff,
    maxCallsPerCallerPerDay,
    defaultServiceDurationMinutes,
    serviceCategories: (() => {
      const services = list("serviceCategories");
      if (surface !== "owner") return services;
      if (services.length === 0) throw new HttpError(400, "Pick at least one thing you fix.");
      // Only what's new is checked, so an old entry never blocks saving another page.
      // Services that come with a trade tick box aren't typed by the owner, so they never count against Other.
      const known = new Set([...current.serviceCategories, ...TRADES.flatMap((trade) => trade.services)].map((item) => item.toLowerCase()));
      const problem = otherServiceProblem(services.filter((item) => !known.has(item.toLowerCase())));
      if (problem) throw new HttpError(400, problem);
      return services;
    })(),
    priceSnippets: parseLines(form.get("priceSnippets") ?? "", 50).map((line) => {
      const [label, ...rest] = line.split(":");
      const item = { label: label!.trim().slice(0, 120), text: rest.join(":").trim().slice(0, 1_000) };
      // A half-filled row in the owner app would vanish on save: say which one instead.
      if (surface === "owner" && Boolean(item.label) !== Boolean(item.text)) throw new HttpError(400, item.label ? `Add a price for “${item.label}”, or remove that row.` : "A price is missing its service. Fill it in, or remove that row.");
      return item;
    }).filter((item) => item.label && item.text),
    approvedKnowledge: parseLines(form.get("approvedKnowledge") ?? "", 50).map((line) => {
      const [topic, ...rest] = line.split(":");
      const item = { topic: topic!.trim().slice(0, 120), text: rest.join(":").trim().slice(0, 1_000) };
      if (surface === "owner" && Boolean(item.topic) !== Boolean(item.text)) throw new HttpError(400, item.topic ? `Add an answer for “${item.topic}”, or remove that row.` : "An answer is missing its question. Fill it in, or remove that row.");
      return item;
    }).filter((item) => item.topic && item.text),
    pronunciations: parseLines(form.get("pronunciations") ?? "", 100).map((line) => {
      const [term, ...rest] = line.split(":");
      return { term: term!.trim().slice(0, 120), spokenAs: rest.join(":").trim().slice(0, 240) };
    }).filter((item) => item.term && item.spokenAs),
    customerSmsEnabled: form.has("customerSmsEnabled"),
    ownerWeeklyEmailEnabled: form.has("ownerWeeklyEmailEnabled"),
    ownerWeeklyEmailHour,
    ownerDailySmsEnabled: form.has("ownerDailySmsEnabled"),
    ownerDailySmsHour,
    // Remember an explicit change to the recap or the Sunday email, so their default-on rollout never overrides it.
    ownerDailySmsSetByOwner: current.ownerDailySmsSetByOwner === true || form.has("ownerDailySmsEnabled") !== current.ownerDailySmsEnabled || ownerDailySmsHour !== current.ownerDailySmsHour,
    ownerWeeklyEmailSetByOwner: current.ownerWeeklyEmailSetByOwner === true || form.has("ownerWeeklyEmailEnabled") !== current.ownerWeeklyEmailEnabled || ownerWeeklyEmailHour !== current.ownerWeeklyEmailHour,
    ownerRealtimeSmsEnabled: form.has("ownerRealtimeSmsEnabled"),
    // Remember an explicit change, so a later default-on rollout never overrides it.
    ownerRealtimeSmsSetByOwner: current.ownerRealtimeSmsSetByOwner === true || form.has("ownerRealtimeSmsEnabled") !== current.ownerRealtimeSmsEnabled,
    usageAlertPercent,
    requireDiagnosticFeeAcceptance: form.has("requireDiagnosticFeeAcceptance"),
    // Owners toggle a fixed notice; only the platform admin form may send its own text (single line).
    recordingDisclosure: surface === "platform" ? (form.get("recordingDisclosure") ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200) : form.get("recordingNotice") === "on" ? RECORDING_NOTICE : "",
    dataRetentionDays,
    supportEmail,
    flatMonthlyPriceCents: Math.round(monthlyDollars * 100),
    afterHours: {
      ...current.afterHours,
      weekdayStart,
      weekdayEnd,
      weekends: form.has("weekends"),
      holidayDates,
    },
    bookableHours: {
      ...current.bookableHours,
      weekdayStart: bookableWeekdayStart,
      weekdayEnd: bookableWeekdayEnd,
      weekends: form.has("bookableWeekends"),
    },
  };
}

function parseLines(value: string, limit: number): string[] {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, limit);
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Provider error text can quote the phone number; logs keep the HTTP status and wording, not the number. */
function withoutNumbers(text: string): string {
  return text.replace(/\+?\d[\d\s().-]{6,}\d/g, "[number]");
}

function safeError(error: unknown): string {
  if (error instanceof z.ZodError) return "Request validation failed";
  if (error instanceof Error) return redactError(error);
  return "Unknown error";
}

function renderFounderWelcome(template: string, founderName: string, businessName: string): string {
  const rendered = template
    .replaceAll("{founder_name}", founderName)
    .replaceAll("{business_name}", businessName)
    .replace(/\s+/g, " ")
    .trim();
  const compliant = /reply\s+stop/i.test(rendered) ? rendered : `${rendered} Reply STOP to opt out.`;
  return compliant.slice(0, 500);
}

async function isGoogleConnected(env: Environment, store: Store, tenantId = env.DEFAULT_TENANT_ID): Promise<boolean> {
  return Boolean(await store.getIntegrationSecret(tenantId, "google", "refresh_token") || (tenantId === env.DEFAULT_TENANT_ID && env.GOOGLE_REFRESH_TOKEN));
}

async function exchangeGoogleCode(env: Environment, client: GoogleOAuthClient, code: string, verifier: string, callbackPath = "/admin/integrations/google/callback"): Promise<{ refreshToken: string; accessToken: string | null }> {
  const callback = `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}${callbackPath}`;
  const response = await withTimeout(fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.id,
      client_secret: client.secret,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: callback,
    }),
  }), 5_000);
  const payload = await response.json().catch(() => ({})) as { refresh_token?: string; access_token?: string; scope?: string };
  if (!response.ok || !payload.refresh_token) throw new HttpError(502, "Google did not return a refresh token; reconnect with consent enabled");
  if (missingCalendarPermissions(payload.scope).length > 0) {
    // Don't keep a grant Otto can't use: the token is dropped here, never saved. It is not revoked at Google,
    // because that would also end any other shop's working connection made with the same Google account.
    throw new HttpError(400, "Google Calendar isn't connected. Otto needs both calendar permissions, your busy times and adding events, to book jobs. Connect again and leave both boxes ticked.");
  }
  return { refreshToken: payload.refresh_token, accessToken: typeof payload.access_token === "string" ? payload.access_token : null };
}

/**
 * Which Google account was connected, for Settings ("Connected as owner@shop.com"): the primary calendar's title,
 * which Google sets to the account's email, read with the events permission the owner just gave (no new scope).
 * Best effort: a renamed calendar or any failure shows plain "Connected".
 */
async function googleAccountLabel(accessToken: string | null): Promise<string | null> {
  if (!accessToken) return null;
  try {
    const response = await withTimeout(fetch("https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=1&fields=summary", {
      headers: { authorization: `Bearer ${accessToken}` },
    }), 3_000);
    if (!response.ok) return null;
    const summary = ((await response.json().catch(() => ({}))) as { summary?: unknown }).summary;
    return typeof summary === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(summary) && summary.length <= 254 ? summary : null;
  } catch {
    return null;
  }
}

function areaCode(phone: string | null): string | null {
  const match = /^\+1([2-9]\d{2})\d{7}$/.exec(phone ?? "");
  return match?.[1] ?? null;
}

/** A browser navigation or form post (it asks for HTML), not the app's JSON API, a webhook or a voice tool. */
function wantsPage(request: IncomingMessage): boolean {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (/^\/(api|webhooks|tools|texml)\//.test(path)) return false;
  return String(request.headers.accept ?? "").includes("text/html");
}

/** The error as a page with a way back: Calls for the owner app, the home page anywhere else. */
function errorPage(status: number, message: string, path: string): string {
  // The iPhone app's checkout and billing sheet: never a link out of it (walk 12-03).
  if (path === "/handoff" || path === "/handoff/done") return renderHandoffPage("This couldn’t open", "Close this window and try again from the app.");
  const inApp = path === "/app" || path.startsWith("/app/");
  const back = inApp ? { href: "/app", label: "Back to Calls" } : { href: "/", label: "Go to the home page" };
  if (status === 404) return renderErrorPage({ status, title: "Page not found", message: "This page doesn’t exist, or it moved.", back });
  // Never "nothing was changed": a 5xx can come after part of the work is done (signup after the account exists).
  if (status >= 500) return renderErrorPage({ status, title: "Something went wrong", message: "Please try again in a minute.", back });
  // A stale form (its CSRF token no longer matches the session), never the raw "Invalid CSRF token".
  if (status === 403 && /csrf/i.test(message)) return renderErrorPage({ status, title: "This page expired", message: "Go back and try again.", back });
  if (status === 403) return renderErrorPage({ status, title: "You can’t do that here", message: message || "Ask the shop owner.", back });
  // Walk 12 round 2: the signup limit page was a dead end with only the home page.
  if (status === 429 && path.startsWith("/signup")) return renderErrorPage({ status, title: "Too many tries", message: "Wait an hour and try again. Already have an account? Sign in.", back: { href: "/login", label: "Sign in" } });
  return renderErrorPage({ status, title: "That didn’t work", message: message || "Please try again.", back });
}
