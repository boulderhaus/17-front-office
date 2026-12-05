import { randomBytes } from "node:crypto";
import { z } from "zod";
import { DEFAULT_TELNYX_VOICE } from "../voice/system-prompt.js";
import { validVapidKeys } from "../adapters/web-push.js";
import { parseBookingWindows } from "../domain/founder-booking.js";
import { DEFAULT_PLANS } from "../domain/plans.js";

export { DEFAULT_TELNYX_VOICE };

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().positive().default(8787),
  PUBLIC_BASE_URL: z.string().url().default("http://127.0.0.1:8787"),
  DEFAULT_TENANT_ID: z.string().min(1).default("demo"),
  /**
   * The public demo line (anyone may call it to hear Call Otto). It keeps answering outside provider test mode
   * without the paid/readiness gate, and never texts, emails or calls anyone. Only a tenant with no owner account
   * qualifies, so a real shop can never be exempted by mistake.
   */
  PUBLIC_DEMO_TENANT_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).max(100).optional()),
  DEFAULT_BUSINESS_NAME: z.string().min(1).max(120).default("Your Service Business"),
  DEFAULT_TIMEZONE: z.string().min(1).default("America/Chicago"),
  DEMO_MODE: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  PROVIDER_TEST_MODE: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  LIVE_PROVIDER_PROOF_AT: z.preprocess((value) => value === "" ? undefined : value, z.string().datetime({ offset: true }).optional()),
  DATABASE_URL: z.string().optional(),
  DATA_ENCRYPTION_KEY: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().refine((value) => Buffer.from(value, "base64").length === 32, "DATA_ENCRYPTION_KEY must decode to exactly 32 bytes").optional(),
  ),
  ADMIN_TOKEN: z.string().min(20),
  /**
   * The one address the founder admin's "Email me a sign-in link" goes to (src/http/admin-sign-in.ts). The link is
   * one-time and lasts 15 minutes; the token itself is never emailed. Unset or empty (or no RESEND_*): no button and
   * no route, and /admin signs in with ADMIN_TOKEN only, as before.
   */
  ADMIN_SIGN_IN_EMAIL: z.preprocess((value) => value === "" ? undefined : value, z.string().trim().toLowerCase().email().max(254).optional()),
  TOOL_TOKEN: z.string().min(20),
  SESSION_SIGNING_KEY: z.string().min(32).optional(),
  /**
   * The shared secret with the custom voice pipeline service (Pipecat on Telnyx media streaming). Accepted only on
   * /pipeline/* and /tools/*. Unset: /pipeline/* answers 404 and nothing else changes.
   */
  PIPELINE_TOKEN: z.preprocess((value) => value === "" ? undefined : value, z.string().min(32).optional()),
  /**
   * The custom voice pipeline's rollout switch: the shops (tenant ids, comma-separated) whose calls it may start. Unset
   * or empty: no shop, so /pipeline/calls/start answers 404 for every number and the token reaches no call.
   */
  PIPELINE_TENANT_IDS: z.preprocess((value) => value === undefined ? "" : value, z.string().max(4_000)
    .transform((value) => [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))])),
  /**
   * The lab's own test caller numbers (comma-separated E.164, at most 10): on a custom-voice-pipeline call to a shop on
   * PIPELINE_TENANT_IDS, these numbers skip the repeat-caller daily limit. Nothing else changes for them or anyone.
   */
  PIPELINE_TEST_CALLERS: z.preprocess((value) => value === undefined ? "" : value, z.string().max(400)
    .transform((value) => [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))])
    .pipe(z.array(z.string().regex(/^\+[1-9]\d{7,14}$/, "PIPELINE_TEST_CALLERS must be E.164 numbers")).max(10, "PIPELINE_TEST_CALLERS takes at most 10 numbers"))),
  /**
   * LAB ONLY (voice/lab-s2s.ts): the separate speech-to-speech lab assistant's id. It serves only the recorded voice lab
   * shop (application/voice-lab.ts). Unset: no effect anywhere.
   */
  LAB_S2S_ASSISTANT: z.preprocess((value) => value === "" ? undefined : value, z.string().regex(/^assistant-[\w-]+$/, "LAB_S2S_ASSISTANT is a Telnyx assistant id").optional()),
  /**
   * The lean voice rollout (voice/lean-voice.ts): shops (tenant ids, comma-separated, or "*" for every shop and the demo)
   * whose assistant runs on a text model with a text-to-speech voice and gets its prompt at call start. Unset: off.
   */
  LEAN_VOICE_TENANT_IDS: z.string().max(4_000).optional(),
  /** The lean voice's text model (default zai-org/GLM-5.3-Flash). */
  LEAN_VOICE_MODEL: z.string().max(200).optional(),
  /** The lean voice's text-to-speech voice (default the standard Telnyx voice). */
  LEAN_VOICE: z.string().max(200).optional(),
  TELNYX_API_KEY: z.string().optional(),
  TELNYX_PUBLIC_KEY: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().refine((value) => Buffer.from(value, "base64").length === 32, "TELNYX_PUBLIC_KEY must decode to exactly 32 bytes").optional(),
  ),
  TELNYX_FROM_NUMBER: z.string().optional(),
  TELNYX_MESSAGING_PROFILE_ID: z.string().uuid().optional(),
  TELNYX_ASSISTANT_ID: z.string().min(1).optional(),
  TELNYX_TEMPLATE_ASSISTANT_ID: z.string().min(1).optional(),
  /** The "Call me now" setup helper's assistant, made by scripts/configure-telnyx.ts --apply (optional: else the saved id). */
  TELNYX_SETUP_ASSISTANT_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).max(200).optional()),
  TELNYX_CAMPAIGN_ID: z.string().min(1).optional(),
  /** Call Control connection used for the owner's one-tap forwarding check call. Without it, owners test by calling themselves. */
  TELNYX_CHECK_CONNECTION_ID: z.string().min(1).optional(),
  /**
   * Voice for every assistant we create or push (voice_settings.voice). The voice lab (research/voice-lab)
   * left the timbre to the founder, so the default stays the current Ultra voice. Never turn on
   * expressive_mode: it leaks <break> tags into transcripts.
   */
  TELNYX_VOICE: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).default(DEFAULT_TELNYX_VOICE)),
  /**
   * The voice every assistant gets (src/voice/voice-mode.ts). "standard" (the default): a text model with a
   * text-to-speech voice, as before. "speech_to_speech": every shop, the demo line and the "Call me now" setup helper
   * use the speech-to-speech model (TELNYX_S2S_MODEL and TELNYX_S2S_VOICE), except tenants in
   * TELNYX_STANDARD_TENANT_IDS; a shop that can't (model or voice unset, no backend text model, instructions over the
   * limit) quietly keeps the standard voice. Run scripts/configure-telnyx.ts --apply after changing it.
   * Rollback: set this back to "standard" and run scripts/configure-telnyx.ts --apply.
   */
  TELNYX_VOICE_MODE: z.preprocess((value) => value === "" ? undefined : value, z.enum(["standard", "speech_to_speech"]).default("standard")),
  /**
   * Comma-separated tenant ids that keep the standard voice while TELNYX_VOICE_MODE is "speech_to_speech"
   * ("platform" is the setup helper). Rollback for one shop: add its id here and run scripts/configure-telnyx.ts --apply.
   */
  TELNYX_STANDARD_TENANT_IDS: z.preprocess((value) => value === undefined ? "" : value, z.string().max(4_000)
    .transform((value) => [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))])),
  /**
   * Opt-in speech-to-speech voice while TELNYX_VOICE_MODE is "standard": comma-separated tenant ids whose assistant
   * uses a speech-to-speech model (never the demo line). Empty (the default): every shop and the demo line build the
   * standard assistant. Rollback is removing a tenant here and running scripts/configure-telnyx.ts --apply.
   * A tenant listed here is strict in either mode: if it can't be speech-to-speech that is an error, never a quiet fallback.
   */
  TELNYX_S2S_TENANT_IDS: z.preprocess((value) => value === undefined ? "" : value, z.string().max(4_000)
    .transform((value) => [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))])),
  /** The speech-to-speech model. No default: a listed tenant with this unset is never pushed, and the default mode falls back to standard. */
  TELNYX_S2S_MODEL: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).max(200).optional()),
  /** The voice paired with TELNYX_S2S_MODEL (Telnyx rejects a speech-to-speech model with another provider's voice). No default. */
  TELNYX_S2S_VOICE: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).max(200).optional()),
  /** Telnyx integration secret name with our provider key, for a speech-to-speech model on our own key (OpenAI GPT-Live). */
  TELNYX_S2S_LLM_KEY_REF: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).max(200).optional()),
  /** Optional backend text model that runs tools for a speech-to-speech assistant. Unset: the model the shop's assistant already uses. */
  TELNYX_S2S_BACKEND_MODEL: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).max(200).optional()),
  /**
   * Optional text model for the short summary of each call that leads the owner's text and email (Telnyx chat
   * completions). Unset: TELNYX_S2S_BACKEND_MODEL, else the text model the shop's assistant runs on.
   */
  CALL_SUMMARY_MODEL: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).max(200).optional()),
  /** Speech-to-text model for Settings > Names and words "Say it" clips (Telnyx /v2/ai/audio/transcriptions). Unset: clips are kept, nothing is transcribed. */
  TELNYX_STT_MODEL: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).optional()),
  /**
   * Shared TeXML app (scripts/configure-voicemail-app.ts) that answers a lapsed shop's number with
   * a voicemail for 30 days instead of disconnecting it. Without it, a billing lapse disconnects.
   */
  TELNYX_VOICEMAIL_APP_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).optional()),
  TELNYX_MESSAGING_APPROVED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  /**
   * Telnyx Inbound Call Screening on shop numbers. "flag" (default) labels likely spam and still lets it
   * reach the assistant, which checks intent sooner. "reject" drops it at the carrier with no record or
   * alert, so a forwarded or new-mobile emergency caller could be lost; opt in only deliberately.
   */
  CALL_SCREENING_MODE: z.preprocess((value) => value === "" ? undefined : value, z.enum(["flag", "reject", "off"]).default("flag")),
  FOUNDER_WELCOME_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  SUPPORT_EMAIL: z.preprocess((value) => value === "" ? undefined : value, z.string().email().optional()),
  // Owner-facing controls stay hidden until each capability passes live acceptance.
  // On: owners choose "book it on my calendar" or "I'll confirm". "false" forces confirm on every settings save.
  DIRECT_BOOKING_BETA: z.enum(["true", "false"]).default("true").transform((value) => value === "true"),
  WARM_TRANSFER_BETA: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  FOUNDER_WELCOME_FROM_NUMBER: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().regex(/^\+[1-9]\d{7,14}$/, "FOUNDER_WELCOME_FROM_NUMBER must use E.164 format").optional(),
  ),
  FOUNDER_WELCOME_NAME: z.preprocess((value) => value === "" ? undefined : value, z.string().trim().min(1).max(80).optional()),
  FOUNDER_WELCOME_TEMPLATE: z.string().max(500).default("Welcome to Call Otto. I'm {founder_name}. This is my number if you need anything or have an idea for making this more useful for {business_name}. Reply STOP to opt out."),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  // A second OAuth client for migrating projects; existing tokens keep their own client.
  GOOGLE_CLIENT_ID_NEXT: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  GOOGLE_CLIENT_SECRET_NEXT: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  GOOGLE_OAUTH_NEW_CONNECTIONS: z.enum(["legacy", "next"]).default("legacy"),
  GOOGLE_REFRESH_TOKEN: z.string().optional(),
  /** find_address (lean voice and lab assistant): Google Places API (New) Text Search, Places only, with a daily cap. Unset: "not found". */
  GOOGLE_PLACES_API_KEY: z.preprocess((value) => value === "" ? undefined : value, z.string().min(10).optional()),
  /** "Continue with Microsoft" on sign-in and sign-up (Entra app, redirect URI PUBLIC_BASE_URL/auth/microsoft/callback). Unset hides the button. */
  MICROSOFT_CLIENT_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).optional()),
  MICROSOFT_CLIENT_SECRET: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).optional()),
  GOOGLE_CALENDAR_ID: z.string().default("primary"),
  OWNER_DESTINATIONS_JSON: z.string().default("{}"),
  FOUNDING_CHECKOUT_URL: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().url().refine((value) => value.startsWith("https://"), "FOUNDING_CHECKOUT_URL must use HTTPS").optional(),
  ),
  STRIPE_SECRET_KEY: z.preprocess((value) => value === "" ? undefined : value, z.string().min(20).optional()),
  /** Lets the card change open inside Plan and billing (Stripe embedded Checkout). Unset: Stripe's own card page, which sends the owner back by itself. */
  STRIPE_PUBLISHABLE_KEY: z.preprocess((value) => value === "" ? undefined : value, z.string().regex(/^pk_(live|test)_[A-Za-z0-9]{10,}$/).optional()),
  STRIPE_WEBHOOK_SECRET: z.preprocess((value) => value === "" ? undefined : value, z.string().min(20).optional()),
  STRIPE_PRICE_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  /** Pro plan, old name. Used when STRIPE_PRICE_ID_PRO is unset. Pro is no longer sold; its prices stay recognized. */
  STRIPE_PRICE_ID_PLUS: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  /** The monthly plan prices (scripts/create-stripe-plans.ts). Solo falls back to STRIPE_PRICE_ID. Pro is legacy (recognized, never sold) and falls back to STRIPE_PRICE_ID_PLUS. A plan without a price isn't sold. */
  STRIPE_PRICE_ID_SOLO: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  STRIPE_PRICE_ID_PRO: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  STRIPE_PRICE_ID_TEAM: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  /** The Team price before the 2026-11-26 change to $149.99: Team subscriptions still on it keep being recognized as Team (never sold). */
  STRIPE_PRICE_ID_TEAM_LEGACY: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  /** The prices before the 2026-12-02 pricing ($49.99, $149.99, $349.99), set once the plan prices point at the new ones: recognized, never sold (plans.ts DEC_2026_LEGACY_PRICES). */
  STRIPE_PRICE_ID_SOLO_LEGACY_4999: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  STRIPE_PRICE_ID_TEAM_LEGACY_14999: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  STRIPE_PRICE_ID_FLEET_LEGACY_34999: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  STRIPE_PRICE_ID_FLEET: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  /** The Unlimited calls add-on, one monthly price per plan (a second subscription item). Unset: that plan doesn't offer it. */
  STRIPE_PRICE_ID_UNLIMITED_SOLO: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  STRIPE_PRICE_ID_UNLIMITED_TEAM: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  STRIPE_PRICE_ID_UNLIMITED_FLEET: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  /** The call recordings add-on ($20 a month, every plan): its own subscription item. Unset: recordings aren't sold and Settings doesn't offer them. */
  STRIPE_PRICE_ID_RECORDINGS: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  /** The call recordings add-on by plan tier ($20 / $40 / $60). Solo falls back to STRIPE_PRICE_ID_RECORDINGS. Unset: that tier isn't sold. */
  STRIPE_PRICE_ID_RECORDINGS_SOLO: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  STRIPE_PRICE_ID_RECORDINGS_TEAM: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  STRIPE_PRICE_ID_RECORDINGS_FLEET: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  /**
   * Chase (Otto calls missed callers back), one monthly price per plan: its own subscription item. Unset for a plan:
   * that plan's Settings card shows no switch. Only read while CHASE_ENABLED is true.
   */
  STRIPE_PRICE_ID_CHASE_SOLO: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  STRIPE_PRICE_ID_CHASE_TEAM: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  STRIPE_PRICE_ID_CHASE_FLEET: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("price_").optional()),
  /** Coupon applied once at checkout (50% off, duration once): "first month half off". Created by scripts/create-stripe-plans.ts. */
  STRIPE_FIRST_MONTH_COUPON_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).optional()),
  /** Limited-time switch for the first-month offer. false: no coupon at checkout and no "half off" copy anywhere. */
  FIRST_MONTH_OFFER_ENABLED: z.preprocess((value) => value === "" ? undefined : value, z.enum(["true", "false"]).default("true").transform((value) => value === "true")),
  /** Percent the first-month coupon takes off, for the prices shown on our pages. Must match the coupon. */
  STRIPE_FIRST_MONTH_PERCENT_OFF: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(1).max(100).default(50)),
  /** Free days before the first charge. Hard paywall by default (0): the card is charged at checkout. */
  STRIPE_TRIAL_DAYS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(0).max(90).default(0)),
  /** What each plan is called, costs and includes, shown on the homepage, card step and Settings. Must match the Stripe prices. */
  PLAN_SOLO_LABEL: z.preprocess((value) => value === "" ? undefined : value, z.string().trim().min(1).max(40).default("Solo")),
  PLAN_SOLO_PRICE_CENTS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(100).max(1_000_000).default(DEFAULT_PLANS.solo.priceCents)),
  PLAN_SOLO_CALLS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(1).max(100_000).default(60)),
  PLAN_PRO_LABEL: z.preprocess((value) => value === "" ? undefined : value, z.string().trim().min(1).max(40).default("Pro")),
  PLAN_PRO_PRICE_CENTS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(100).max(1_000_000).default(DEFAULT_PLANS.pro.priceCents)),
  PLAN_PRO_CALLS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(1).max(100_000).default(125)),
  PLAN_TEAM_LABEL: z.preprocess((value) => value === "" ? undefined : value, z.string().trim().min(1).max(40).default("Team")),
  PLAN_TEAM_PRICE_CENTS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(100).max(1_000_000).default(DEFAULT_PLANS.team.priceCents)),
  PLAN_TEAM_CALLS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(1).max(100_000).default(250)),
  PLAN_FLEET_LABEL: z.preprocess((value) => value === "" ? undefined : value, z.string().trim().min(1).max(40).default("Fleet")),
  PLAN_FLEET_PRICE_CENTS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(100).max(1_000_000).default(DEFAULT_PLANS.fleet.priceCents)),
  PLAN_FLEET_CALLS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(1).max(100_000).default(500)),
  /** What the Unlimited add-on adds to each plan per month. Must match the STRIPE_PRICE_ID_UNLIMITED_* prices. */
  PLAN_SOLO_UNLIMITED_CENTS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(100).max(1_000_000).default(5_000)),
  PLAN_TEAM_UNLIMITED_CENTS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(100).max(1_000_000).default(7_500)),
  PLAN_FLEET_UNLIMITED_CENTS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(100).max(1_000_000).default(12_500)),
  /** What Chase adds to each plan per month (Brock, Dec 2: $20, $40, $60). Must match the STRIPE_PRICE_ID_CHASE_* prices. */
  PLAN_SOLO_CHASE_CENTS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(100).max(1_000_000).default(2_000)),
  PLAN_TEAM_CHASE_CENTS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(100).max(1_000_000).default(4_000)),
  PLAN_FLEET_CHASE_CENTS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(100).max(1_000_000).default(6_000)),
  /**
   * Chase: Otto calls back callers who didn't get handled (src/application/chase.ts). "false" (the default): no
   * Settings card, no call backs, nothing changes for any shop. Calls go out over TELNYX_CHECK_CONNECTION_ID.
   */
  CHASE_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  /**
   * Chase lab shops (comma-separated shop ids): Chase runs for these shops only, with CHASE_ENABLED off, to place real
   * test call backs. No Stripe: it stands in for "Chase sold, the shop paying, the owner switched it on" (default
   * settings when none are saved), nothing else; every Chase rule still applies, and the shop must be on the lean voice.
   * No Settings card, price or switch anywhere. Each chase decision is logged as one "chase_lab" line. Unset: nothing.
   */
  CHASE_LAB_TENANT_IDS: z.preprocess((value) => value === undefined ? "" : value, z.string().max(2_000)).transform(parseChaseLabTenants),
  /**
   * Free creator access (src/application/creator-access.ts): emails added on the founder admin page get a plan with no
   * card until an end date. "false" (the default): no admin section, nothing is claimed, sign-up and sign-in are
   * unchanged for everyone.
   */
  CREATOR_ACCESS_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  /** Each answered call past the plan's included calls, billed at the end of the billing period. */
  OVERAGE_CENTS_PER_CALL: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(0).max(1_000).default(75)),
  /** Web push for owner call alerts (scripts/generate-vapid-keys.ts). Both or neither; unset hides "Turn on call alerts". */
  VAPID_PUBLIC_KEY: z.preprocess((value) => value === "" ? undefined : value, z.string().regex(/^[A-Za-z0-9_-]{87}$/, "VAPID_PUBLIC_KEY must be a base64url P-256 public key").optional()),
  VAPID_PRIVATE_KEY: z.preprocess((value) => value === "" ? undefined : value, z.string().regex(/^[A-Za-z0-9_-]{43}$/, "VAPID_PRIVATE_KEY must be a base64url P-256 private key").optional()),
  VAPID_SUBJECT: z.preprocess((value) => value === "" ? undefined : value, z.string().regex(/^(mailto:\S+@\S+|https:\/\/\S+)$/).default("mailto:hello@bydutchworks.com")),
  /**
   * Native push for the Call Otto phone app, next to texts, emails and web push (never instead of them). Off unless
   * "true". APNs (iPhone): the .p8 auth key's id, the Apple team and the key itself (PEM, PEM with literal \n, or
   * base64 of the file; a secret). FCM (Android): a Google service account JSON with Firebase Messaging access (a secret).
   */
  PUSH_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  // Read only with PUSH_ENABLED=true, and never fatal: a bad or partial credential turns that platform off and is
  // logged at start-up (nativePushStatus in adapters/native-push.ts).
  APNS_KEY_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  APNS_TEAM_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  APNS_PRIVATE_KEY: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  /** The app's bundle id: APNs' topic. */
  APNS_BUNDLE_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().default("co.callotto.app")),
  FCM_SERVICE_ACCOUNT_JSON: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  FCM_PROJECT_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  /**
   * The phone app's identity, so emailed sign-in links and call links open in the app (not a secret): Apple's
   * "TEAMID.bundle.id" for /.well-known/apple-app-site-association, and the Android package with its signing
   * certificate's SHA-256 fingerprint(s), comma-separated, for /.well-known/assetlinks.json. Unset serves neither.
   */
  // Never fatal either: a malformed value serves nothing (appLinkFiles in http/app-links.ts) and is logged at start-up.
  OWNER_APP_APPLE_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  OWNER_APP_ANDROID_PACKAGE: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  OWNER_APP_ANDROID_SHA256: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  /**
   * Sign in with Apple token revocation on account delete (App Review 5.1.1(v), http/apple-siwa.ts): the Apple team
   * id, the key id of a Sign in with Apple key (developer.apple.com > Keys) and that key's .p8 PEM text (literal \n
   * escapes are fine). Set all three or none; unset, sign-in and delete behave as before. The key is a secret.
   */
  APPLE_TEAM_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  APPLE_SIWA_KEY_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  APPLE_SIWA_PRIVATE_KEY: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  RESEND_API_KEY: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("re_").optional()),
  RESEND_FROM_EMAIL: z.preprocess((value) => value === "" ? undefined : value, z.string().email().optional()),
  /** Display name on owner emails: "Call Otto <hello@callotto.co>". No angle brackets or quotes, so it cannot break the header. */
  RESEND_FROM_NAME: z.preprocess((value) => value === "" ? undefined : value, z.string().trim().min(1).max(60).regex(/^[^<>"\r\n]+$/, "RESEND_FROM_NAME must be plain text").default("Call Otto")),
  /**
   * Our team's follow-up when the AI setup helper can't finish: sent as "Call Otto team" from this address
   * (default team@ + the domain of RESEND_FROM_EMAIL), replies to FOUNDER_REPLY_TO (default SUPPORT_EMAIL).
   */
  FOUNDER_FROM_EMAIL: z.preprocess((value) => value === "" ? undefined : value, z.string().email().optional()),
  FOUNDER_REPLY_TO: z.preprocess((value) => value === "" ? undefined : value, z.string().email().optional()),
  /** When owners may book a 10-minute setup call with Brock, in FOUNDER_TIMEZONE: "Mon-Fri 10:00-12:00,14:00-17:00". */
  FOUNDER_BOOKING_WINDOWS: z.preprocess((value) => value === "" ? undefined : value, z.string().max(300).default("Mon-Fri 10:00-12:00,14:00-17:00")),
  FOUNDER_TIMEZONE: z.preprocess((value) => value === "" ? undefined : value, z.string().min(1).default("America/New_York")),
  // Product analytics + error tracking. Unset = everything off (tests, local).
  POSTHOG_KEY: z.preprocess((value) => value === "" ? undefined : value, z.string().regex(/^phc_[A-Za-z0-9_-]{8,}$/, "POSTHOG_KEY must be a PostHog project API key (phc_...)").optional()),
  // Only PostHog Cloud ingestion hosts: the /ingest proxy forwards here, so it must never be arbitrary.
  POSTHOG_HOST: z.preprocess((value) => value === "" ? undefined : typeof value === "string" ? value.replace(/\/$/, "") : value, z.enum(["https://us.i.posthog.com", "https://eu.i.posthog.com"]).default("https://us.i.posthog.com")),
  // Meta ad conversions (src/http/meta-conversions.ts). Unset = no pixel and nothing sent to Meta.
  META_PIXEL_ID: z.preprocess((value) => value === "" ? undefined : value, z.string().regex(/^\d{5,20}$/, "META_PIXEL_ID must be the Meta Pixel (dataset) id, digits only").optional()),
  // Conversions API access token for that pixel. Needs META_PIXEL_ID; never logged.
  META_CAPI_TOKEN: z.preprocess((value) => value === "" ? undefined : value, z.string().min(20).max(1000).optional()),
  META_GRAPH_API_VERSION: z.preprocess((value) => value === "" ? undefined : value, z.string().regex(/^v\d{2}\.\d$/, "META_GRAPH_API_VERSION looks like v26.0").default("v26.0")),
});

export type Environment = z.infer<typeof schema>;

/**
 * CHASE_LAB_TENANT_IDS: shop ids separated by commas. Fails closed: if any entry isn't a plain shop id (letters, digits,
 * "_" or "-"; never "*" or a space), the whole list is empty and Chase runs for no shop.
 */
export function parseChaseLabTenants(value: string): string[] {
  const entries = value.split(",").map((id) => id.trim()).filter(Boolean);
  return entries.every((id) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) ? [...new Set(entries)] : [];
}

export function loadEnvironment(values: NodeJS.ProcessEnv): Environment {
  const parsed = schema.parse(values);
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: parsed.DEFAULT_TIMEZONE }).format();
  } catch {
    throw new Error("DEFAULT_TIMEZONE must be a valid IANA timezone");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: parsed.FOUNDER_TIMEZONE }).format();
  } catch {
    throw new Error("FOUNDER_TIMEZONE must be a valid IANA timezone");
  }
  parseBookingWindows(parsed.FOUNDER_BOOKING_WINDOWS);
  if (parsed.ADMIN_TOKEN === parsed.TOOL_TOKEN) throw new Error("ADMIN_TOKEN and TOOL_TOKEN must be different");
  if (parsed.SESSION_SIGNING_KEY && (parsed.SESSION_SIGNING_KEY === parsed.ADMIN_TOKEN || parsed.SESSION_SIGNING_KEY === parsed.TOOL_TOKEN)) {
    throw new Error("SESSION_SIGNING_KEY must be distinct from ADMIN_TOKEN and TOOL_TOKEN");
  }
  // LAB ONLY: the lab assistant is never a production or default assistant (it would take that line's calls).
  if (parsed.LAB_S2S_ASSISTANT && parsed.LAB_S2S_ASSISTANT === parsed.TELNYX_ASSISTANT_ID) {
    throw new Error("LAB_S2S_ASSISTANT must not be TELNYX_ASSISTANT_ID");
  }
  if (parsed.PIPELINE_TOKEN && [parsed.ADMIN_TOKEN, parsed.TOOL_TOKEN, parsed.SESSION_SIGNING_KEY].includes(parsed.PIPELINE_TOKEN)) {
    throw new Error("PIPELINE_TOKEN must be distinct from ADMIN_TOKEN, TOOL_TOKEN and SESSION_SIGNING_KEY");
  }
  const stripeValues = [parsed.STRIPE_SECRET_KEY, parsed.STRIPE_WEBHOOK_SECRET, parsed.STRIPE_PRICE_ID_SOLO ?? parsed.STRIPE_PRICE_ID].filter(Boolean).length;
  if (stripeValues !== 0 && stripeValues !== 3) throw new Error("STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, and STRIPE_PRICE_ID_SOLO (or STRIPE_PRICE_ID) must be configured together");
  if ((parsed.STRIPE_PRICE_ID_PLUS || parsed.STRIPE_PRICE_ID_PRO || parsed.STRIPE_PRICE_ID_TEAM || parsed.STRIPE_PRICE_ID_TEAM_LEGACY || parsed.STRIPE_PRICE_ID_SOLO_LEGACY_4999 || parsed.STRIPE_PRICE_ID_TEAM_LEGACY_14999 || parsed.STRIPE_PRICE_ID_FLEET_LEGACY_34999 || parsed.STRIPE_PRICE_ID_FLEET || parsed.STRIPE_PRICE_ID_UNLIMITED_SOLO || parsed.STRIPE_PRICE_ID_UNLIMITED_TEAM || parsed.STRIPE_PRICE_ID_UNLIMITED_FLEET || parsed.STRIPE_FIRST_MONTH_COUPON_ID
    || parsed.STRIPE_PRICE_ID_CHASE_SOLO || parsed.STRIPE_PRICE_ID_CHASE_TEAM || parsed.STRIPE_PRICE_ID_CHASE_FLEET) && stripeValues !== 3) {
    throw new Error("The Unlimited add-on prices, the bigger plans and the first-month coupon require the base Stripe configuration");
  }
  if (Boolean(parsed.VAPID_PUBLIC_KEY) !== Boolean(parsed.VAPID_PRIVATE_KEY)) throw new Error("VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be configured together");
  if (parsed.VAPID_PUBLIC_KEY && parsed.VAPID_PRIVATE_KEY && !validVapidKeys(parsed.VAPID_PUBLIC_KEY, parsed.VAPID_PRIVATE_KEY)) throw new Error("VAPID_PUBLIC_KEY does not match VAPID_PRIVATE_KEY");
  if (Boolean(parsed.RESEND_API_KEY) !== Boolean(parsed.RESEND_FROM_EMAIL)) {
    throw new Error("RESEND_API_KEY and RESEND_FROM_EMAIL must be configured together");
  }
  if (Boolean(parsed.MICROSOFT_CLIENT_ID) !== Boolean(parsed.MICROSOFT_CLIENT_SECRET)) throw new Error("MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET must be configured together");
  if (parsed.GOOGLE_OAUTH_NEW_CONNECTIONS === "next" && !(parsed.GOOGLE_CLIENT_ID_NEXT && parsed.GOOGLE_CLIENT_SECRET_NEXT)) {
    throw new Error("GOOGLE_OAUTH_NEW_CONNECTIONS=next requires GOOGLE_CLIENT_ID_NEXT and GOOGLE_CLIENT_SECRET_NEXT");
  }
  if (!parsed.DEMO_MODE) {
    for (const key of ["DATABASE_URL", "DATA_ENCRYPTION_KEY", "SESSION_SIGNING_KEY"] as const) {
      if (!parsed[key]) throw new Error(`${key} is required outside demo mode`);
    }
    if (parsed.TELNYX_FROM_NUMBER && !/^\+[1-9]\d{7,14}$/.test(parsed.TELNYX_FROM_NUMBER)) throw new Error("TELNYX_FROM_NUMBER must use E.164 format");
    if (!parsed.PUBLIC_BASE_URL.startsWith("https://")) throw new Error("PUBLIC_BASE_URL must use HTTPS outside demo mode");
    parseOwnerDestinations(parsed.OWNER_DESTINATIONS_JSON, false);
    if (parsed.PROVIDER_TEST_MODE && !hasProviderTestConfiguration(parsed)) {
      throw new Error("PROVIDER_TEST_MODE requires Telnyx voice/SMS, Google, sender, and owner destination configuration");
    }
  }
  return parsed;
}

/** Who our team's follow-up emails come from and where replies go. Null when email isn't set up. */
export function founderEmailSender(env: Environment): { from: string; replyTo: string | null } | null {
  const domain = env.RESEND_FROM_EMAIL?.split("@")[1];
  const address = env.FOUNDER_FROM_EMAIL ?? (domain ? `team@${domain}` : null);
  if (!address) return null;
  return { from: `${FOUNDER_FROM_NAME} <${address}>`, replyTo: env.FOUNDER_REPLY_TO ?? env.SUPPORT_EMAIL ?? null };
}

export const FOUNDER_FROM_NAME = "Call Otto team";

function hasProviderTestConfiguration(env: Environment): boolean {
  return Boolean(
    env.TELNYX_API_KEY
    && env.TELNYX_PUBLIC_KEY
    && env.TELNYX_FROM_NUMBER
    && env.TELNYX_MESSAGING_PROFILE_ID
    && env.TELNYX_ASSISTANT_ID
    && env.GOOGLE_CLIENT_ID
    && env.GOOGLE_CLIENT_SECRET
    && Object.keys(parseOwnerDestinations(env.OWNER_DESTINATIONS_JSON, false)).length > 0,
  );
}

export function parseOwnerDestinations(value: string, requireAtLeastOne: boolean): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("OWNER_DESTINATIONS_JSON must be valid JSON");
  }
  const destinations = z.record(z.string().min(1), z.string().regex(/^\+[1-9]\d{7,14}$/, "Owner numbers must use E.164 format")).parse(parsed);
  if (requireAtLeastOne && Object.keys(destinations).length === 0) throw new Error("OWNER_DESTINATIONS_JSON must configure at least one owner number");
  return destinations;
}

export function demoEnvironment(overrides: Partial<NodeJS.ProcessEnv> = {}): Environment {
  return loadEnvironment({
    NODE_ENV: "development",
    DEMO_MODE: "true",
    ADMIN_TOKEN: randomBytes(24).toString("base64url"),
    TOOL_TOKEN: randomBytes(24).toString("base64url"),
    SESSION_SIGNING_KEY: randomBytes(32).toString("base64url"),
    ...overrides,
  });
}
