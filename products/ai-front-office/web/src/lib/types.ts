// Mirrors src/http/owner-api-model.ts on the server.
export type Outcome = "in_progress" | "booked" | "pending_confirmation" | "handoff_queued" | "ignored_spam" | "failed"

export interface ApiCall {
  /** "Text": the owner's own reply, drafted on the server (src/domain/owner-text-draft.ts); null when there's no number to text. */
  textDraft?: { to: string; body: string; kind: "missed" | "callback" | "confirm" | "emergency" } | null
  id: string
  startedAt: string
  endedAt: string | null
  durationSeconds: number | null
  outcome: Outcome
  phone: string | null
  fields: {
    callerName: string | null
    problemDescription: string
    address: string | null
    serviceCategory: string | null
    equipmentDetails: string | null
    accessNotes: string | null
    requestedStart: string | null
    /** The caller's answers to the shop's own questions (Settings > "Ask every caller"). */
    extraAnswers?: Array<{ question: string; answer: string }>
    /** Other times the caller asked for that weren't booked (a time was already in). Older servers leave it out. */
    alsoAskedFor?: string[]
  }
  /** The address is outside the shop's service area (Otto checked it). Older servers leave it out. */
  outsideArea?: boolean
  emergency: { emergency: boolean; severity: "routine" | "urgent" | "life_safety"; immediateInstruction: string | null } | null
  transcript: string | null
}

export interface ApiTask {
  callId: string
  reason: string
  priority: "normal" | "high"
  status: "open" | "snoozed" | "completed" | "cancelled"
  dueAt: string
  completedAt: string | null
  completionSource: "owner" | "verified_booking" | null
  /** What the owner said happened (walk 11-30); null for a plain Done. Older servers leave it out. */
  ownerOutcome?: "booked" | "callback_later" | "handled" | "declined" | "spam" | null
  /** The visit time the owner picked with Booked. */
  bookedFor?: string | null
  updatedAt: string
}

export interface ForwardingCode {
  carrier: string
  on: string
  off: string
}

export type CarrierFamily = "verizon" | "gsm" | "office" | "unknown"

export interface ForwardingPlan {
  family: CarrierFamily
  on: string | null
  off: string | null
  /**
   * The code that turns every call off, whatever today's choice: what clears it when leaving every call (before any
   * ring-first test once a test proved it on, or after a test found every call still forwarded).
   */
  everyCallOff?: string | null
  /** Android-safe tel: link for everyCallOff. */
  everyCallOffDialLink?: string | null
  dialLink: string | null
  offDialLink: string | null
  /** Every call goes to Call Otto; the owner's phone never rings for this number. */
  forwardsAll: boolean
  /** About how long the owner's phone rings before Call Otto answers (GSM timer, Verizon ~30 s), or null. */
  ringSeconds: number | null
  what: string
  tips: string[]
  confirm: string | null
  /** GSM only: T-Mobile family, AT&T family, or another GSM carrier. */
  network?: "tmobile" | "att" | "gsm" | null
  /** Ring first after tests where the phone never rang: clear, clear again, another code instead, or help. */
  retry?: "clear" | "clear_again" | "instead" | "help" | null
  /** T-Mobile family ring first: optional decline and no-signal codes, one at a time, after a ring-first pass. */
  extras?: string[]
  offEach?: string[]
  ringFirstUnsupported?: boolean
  googleFi?: boolean
}

/** Backup for emergencies: one emergency's follow-up (src/http/backup-routes.ts on the server). */
export interface ApiEmergency {
  callId: string
  state: "waiting" | "calling" | "got_it" | "nobody"
  /** Nobody has said they've got it yet: "I've got it" shows. */
  open: boolean
  backupName: string
  timeline: Array<{ at: string; text: string }>
}

/** Settings, "Call recordings": a paid add-on. */
export interface ApiRecordings {
  available: boolean
  on: boolean
  priceCents: number
  keepDays: number
}

export type ChaseReach = "call" | "text_then_call" | "text"
export type ChaseMode = "intake" | "book" | "notify"

/** Settings, "Chase": Otto calls back callers who didn't get handled. A paid add-on. */
export interface ApiChase {
  /** The switch shows: this plan has a Chase price. */
  available: boolean
  on: boolean
  reach: ChaseReach
  /** How many times Otto tries; Otto picks when, and `schedule` says it in plain words. */
  attempts: 1 | 2 | 3
  attemptChoices: Array<1 | 2 | 3>
  schedule: string
  mode: ChaseMode
  priceCents: number | null
  priceLine: string | null
  /** The ways to reach a caller that may be picked (calls only today), and why the text ones can't. */
  reachAllowed: ChaseReach[]
  textNote: string
}

/** A call's Chase entry: where Otto's call back to this caller is. */
export interface ApiChaseEntry {
  state: "waiting" | "calling" | "done" | "stopped"
  line: string
  reason: "short" | "no_details" | "dropped" | "owner_asked"
  outcome: "talked" | "no_answer" | "voicemail" | "unknown" | null
  attempts: number
  maxAttempts: number
  dueAt: string | null
  chaseCallId: string | null
}

/** Settings > Alerts, "Backup for emergencies". */
export interface ApiBackup {
  available: boolean
  waitChoices: number[]
  defaultWait: number
  person: { name: string; phone: string; waitMinutes: number; agreed: boolean; agreedAt: string | null } | null
}

export interface ApiDashboard {
  /** Backup for emergencies: the follow-ups of listed calls, plus any still open. Older servers leave it out. */
  emergencies?: ApiEmergency[]
  /** Web push call alerts: the VAPID key (null: not offered yet) and how many phones have them on (app phones included). native: the Call Otto app's own alerts, per platform (absent: off). */
  push?: { publicKey: string | null; devices: number; native?: { ios: boolean; android: boolean } }
  line: {
    number: string | null
    mode: "overflow" | "after_hours" | "always"
    forwarding: ForwardingCode[]
    business: {
      number: string | null
      carrier: { name: string | null; lineType: string | null; family: CarrierFamily; chosen: boolean } | null
      plan: ForwardingPlan | null
      choices: Array<{ family: Exclude<CarrierFamily, "unknown">; network?: "att" | "tmobile" | "fi"; label: string }>
      /** The owner's mobile from signup, offered as the number customers call. */
      suggested: string | null
      /**
       * Today's choice or code differs from what the last passed test was for (or what an untested every call may
       * have set): dial plan.on once (after clearFirst, the off code, when leaving every call; an office line with
       * leavingEveryCall turns off "forward all calls" in the website first). Stays until a test passes for it.
       */
      update: { clearFirst: string | null; leavingEveryCall: boolean } | null
      /** Forwarding works and the last passed test was for every call. */
      everyCallOn: boolean
      /** A later test found the last pass no longer holds: today's setup is untested (never "Forwarding works"). */
      superseded?: boolean
      /** Our own timed test proved every call on: leaving it for ring first clears it first, before any ring-first test. */
      everyCallProven?: boolean
      /** Forwarding works and the last passed test was for today's choice and code, so its ring time is real. */
      codeApplied: boolean
      /** Every call is picked, or the last passed test was for every call: all calls to the number may go to Otto. */
      mayForwardAll: boolean
      /** How long "Ring my phone first" rings for this carrier (GSM timer, Verizon ~30 s), or null when unknown. */
      ringFirstSeconds?: number | null
      /** The last test that proved today's choice: when, and for ring first how long the phone rang first. */
      lastTest?: { mode: "every-call" | "ring-first"; at: string; rangSeconds: number | null; timed?: boolean } | null
    }
    confirmedAt: string | null
    check: {
      /** forwards_all: ring first was picked, but our call reached Otto with no ring (every call still forwarded). */
      status: "idle" | "calling" | "passed" | "phone_answers" | "you_answered" | "voicemail" | "declined" | "not_reached" | "forwards_all" | "rings_first"
      method: "auto" | "manual" | null
      startedAt: string | null
      answeredAfterSec: number | null
      /** A person picked up our test and hung up on it (someone answered), not the phone's own answering. */
      personHungUp?: boolean
      callerId: string | null
      /** We tried to call the business phone and couldn't: the test waits for a call from another phone. */
      autoFailed?: boolean
      /** Past the daily limit on our test calls: no call was placed. */
      capped?: boolean
      /** What the owner was set up for when this test started; a result for another choice or code is stale. */
      choice?: "every-call" | "ring-first" | null
      code?: string | null
      /** Seconds from placing our check call to it reaching Otto (timed tests only). */
      forwardedAfterSec?: number | null
    }
    helpRequestedAt: string | null
    /** "Set it up with me" reaches our team by email, so the app may promise a reply. */
    helpTeam?: boolean
    /** Where to write when "Set it up with me" reached no one (the company email). */
    helpEmail?: string
    /** The AI setup helper's last call: endedAt is null while it's still up. */
    helpCall: { to: string; startedAt: string; answeredAt?: string | null; endedAt: string | null; outcome?: "done" | "missed" | "voicemail" | "looped" | "failed" | null; booked?: boolean } | null
    /** "Didn't ring? Book a time": the signed booking page, when booking is set up. */
    helpBookUrl?: string | null
    /** Brock's follow-up email in the last 24 hours, and whether it has a booking link. */
    founderEmail?: { sentAt: string; link: boolean } | null
  }
  csrf: string
  now: string
  preview: boolean
  viewer: { role: "owner" | "member"; status: "pending" | "active" | "suspended" | string }
  shop: {
    businessName: string
    timezone: string
    paused: boolean
    pausedForBilling: boolean
    /** Consent to text alerts is on file and texts go to the owner's mobile. */
    alertsOn: boolean
    /** Texts can be sent at all (carrier approval recorded). */
    textsLive?: boolean
    /** False when the shop switched "Ask for the address" off: a call with no address is complete. */
    asksAddress?: boolean
    rulesSaved: boolean
    greeting: string
    hours: string
    /** When the shop opens on a weekday, "08:00": Later's "Remind me tomorrow" time. Older servers leave it out. */
    opensAt?: string
    /** When booking hours end on a weekday, "17:00": the phone's Day view opens on the shop's hours. Older servers leave it out. */
    closesAt?: string
    /** Upcoming days off, "YYYY-MM-DD" in the shop's time zone, both ends included. Older servers leave it out. */
    daysOff?: Array<{ start: string; end: string }>
    flatMonthlyPriceCents: number
    includedCalls: number
    overageCentsPerCall: number
  }
  googleConnected: boolean
  googleAvailable: boolean
  paid: boolean
  checkoutConfigured: boolean
  /** A brand-new signup that has not paid: only this owner is sent to the card step. Older servers leave it out. */
  needsCard?: boolean
  /**
   * The iPhone app's billing sheet: this sign-in was made by GET /handoff for one page (lib/sheet-mode.ts), shown
   * alone with Done. Null for every other session; older servers leave it out.
   */
  sheet?: { page: string; state: string } | null
  billing: { status: string; trialEndsAt: string | null; /** Free creator access: when it ends. Null otherwise. */ creatorUntil: string | null; chargeNote: string | null; planId: PlanId; plans: ApiPlan[]; unlimited: boolean }
  /** The lead guarantee, decided by the server: the refund button shows only when state is "eligible". */
  guarantee: Guarantee
  onboarding: { hoursSet: boolean; completed: boolean }
  /** This billing period in answered calls (spam and calls under 15 seconds never count). Extra calls are billed after the period ends. */
  usage: { countedCalls: number; includedCalls: number; extraCalls: number; extraCents: number; overageCentsPerCall: number; excludedSpamCalls: number; excludedShortCalls: number; periodEnd: string; unlimited: boolean; fairUseCalls: number | null }
  /** Present only when analytics is on: opaque account and shop ids for PostHog. */
  analytics?: { distinctId: string; tenantId: string }
  calls: ApiCall[]
  tasks: ApiTask[]
}

export type PlanId = "solo" | "pro" | "team" | "fleet"

/** A plan: Solo first and picked by default. chargeNote is the line under the card button. */
export interface ApiPlan {
  id: PlanId; label: string; priceCents: number; firstMonthCents: number; includedCalls: number; overageCentsPerCall: number; blurb: string; who: string; chargeNote: string
  /** What adding a card today costs (src/domain/plans.ts priceQuote): the one price summary shows this. */
  quote: PriceQuote
  /** The Unlimited calls add-on on this plan (totals include the plan), or null where it isn't offered. */
  unlimited: { addOnCents: number; priceCents: number; firstMonthCents: number; fairUseCalls: number; chargeNote: string; quote: PriceQuote } | null
}

/** Today's charge, the regular monthly price, the struck-through full price and when the monthly price starts. */
export interface PriceQuote { todayCents: number; monthlyCents: number; strikeCents: number | null; renewsAt: string }

/** A plan change priced before anything is charged (POST /api/app/billing/preview). */
export interface BillingQuote {
  plan: PlanId; unlimited: boolean; monthlyCents: number; renewsAt: string | null; live: boolean; noChange: boolean
  /** Charged to the card today, and credited to the next bill. */
  todayCents: number; creditCents: number
  /** Stripe refused its preview: our own estimate, shown as "about". */
  estimated: boolean
  prorationDate: number | null
}

/** The top line of Plan and billing (GET /api/app/billing/summary). */
export interface BillingSummary { lastPaid: { amountCents: number; paidAt: string } | null; next: { amountCents: number; at: string } | null; endsAt: string | null; monthlyCents: number }

export interface Guarantee {
  state: "none" | "watching" | "eligible" | "pending" | "refunded" | "closed"
  /** False when the server could not read every call in the window: never eligible then. */
  complete: boolean
  /** Real customer leads in the first 30 days so far. */
  leads: number
  windowEndsAt: string | null
  claimUntil: string | null
  refund: { amountCents: number; at: string } | null
}

export interface Activation {
  status: "live" | "waiting" | "blocked" | "failed"
  message: string | null
}

export interface ApiCallDetail {
  call: ApiCall
  recordingUrl: string | null
  booking: { status: string; requestedStart: string | null } | null
  /** "Text": the server's draft of the owner's own reply (domain/owner-text-draft.ts); null when there's no number to text. */
  textDraft?: { to: string; body: string; kind: "missed" | "callback" | "confirm" | "emergency" } | null
  task: ApiTask | null
  alerts: Array<{ priority: "normal" | "high"; state: string }>
  canDelete: boolean
  /** Otto's path through the call; null for calls from before paths were recorded, and in the demo. */
  path?: ApiCallPath | null
  /** Backup for emergencies: this emergency's follow-up, or null. */
  emergency?: ApiEmergency | null
  /** Chase (only while the server has it on): this call's call back, the missed call a call back was for, and the button. */
  chase?: ApiChaseEntry | null
  chaseOf?: string | null
  canAskChase?: boolean
}

export type ApiCallPathState = "done" | "waiting" | "flagged" | "partial" | "current" | "todo" | "skipped"

export interface ApiCallPathStep {
  key: string
  label: string
  state: ApiCallPathState
  at: string | null
  note: string | null
}

export interface ApiCallPath {
  steps: ApiCallPathStep[]
  extras: ApiCallPathStep[]
  live: boolean
  /** The call is over; the path may still be settling (live) but never looks live. */
  ended?: boolean
  done: number
  startedAt: string
}

export type SettingsValues = Record<string, string | boolean>

export interface TradeOption { key: string; label: string; services: string[] }
export interface EmergencyOption { key: string; label: string; trades: string[]; words: string[] }
export interface SettingsCatalog { trades: TradeOption[]; emergencies: EmergencyOption[]; alwaysOnWords: string[]; alwaysOnLine: string }

export interface ApiSettings {
  /** Automated emergency calls to the owner's mobile: offered, and on only with the owner's recorded consent. */
  /** held: the urgent number may send every call to Otto, so urgent calls to it are skipped (push and email still go). */
  urgentCalls?: { available: boolean; on: boolean; disclosure: string; held?: boolean }
  /** Call recordings add-on: offered (its price is set), on, the price and how long recordings are kept. Older servers leave it out. */
  recordings?: ApiRecordings
  /** Backup for emergencies. Older servers leave it out. */
  backup?: ApiBackup
  /** Owner text alerts: live (approved), on (consent on file), and the saved mobile, masked. */
  texts?: { live: boolean; on: boolean; mobile: string | null }
  /** Chase (Otto calls missed callers back). Only while the server has it switched on; otherwise left out. */
  chase?: ApiChase
  csrf: string
  /** Changes on every save, from anywhere (Settings, the forwarding card, a plan change): a draft kept for a reload is used only while it matches. */
  version: string
  values: SettingsValues
  /** Tick boxes for "What you fix" and "What counts as an emergency"; the stored values stay plain word lists. */
  catalog?: SettingsCatalog
  /** The shop's own area from the mobile's area code, offered when "Where you work" is only a state. */
  areaSuggestion?: string | null
  /** Names and words: the words the owner said ("Say it"); heard is what speech-to-text made of it, or null. */
  wordClips?: Array<{ term: string; heard: string | null; savedAt: string }>
  status: string
  /** No password on the account (Google, Microsoft or email link): deleting needs a sign-in from the last 10 minutes. */
  signIn?: { hasPassword: boolean; recent: boolean }
  businessName: string
  /** This shop's id, for its own calls export. */
  shopId: string
  plan: {
    id: PlanId; label: string; flatMonthlyPriceCents: number; includedCalls: number; overageCentsPerCall: number; paid: boolean; plans: ApiPlan[]
    /** False for a legacy plan (Pro) the shop keeps but nobody can buy. */
    sold: boolean
    unlimited: boolean
    unlimitedOffer: { addOnCents: number; priceCents: number; fairUseCalls: number } | null
  }
  integrations: {
    googleAvailable: boolean
    googleConnected: boolean
    /** The connected Google account's email, when Google said it. */
    googleAccount?: string | null
    /** Not connected because Google stopped accepting the connection (revoked or expired). */
    googleNeedsReconnect?: boolean
    ownerPhoneConfigured: boolean
    /** The saved mobile, masked: "(941) •••-0177". */
    ownerPhoneMasked?: string | null
    weeklyEmailAvailable: boolean
    directBookingAvailable: boolean
    /** Live transfer to the owner is turned on for this account, so its switch shows in "What Otto does on a call". */
    warmTransferAvailable?: boolean
    /** "Otto's voice" shows: the shop is on the lean voice, where the pick is what callers hear. */
    voiceChoiceAvailable?: boolean
    /** The voice a shop with no pick hears (the deployment's default); null when it isn't one of the four. */
    defaultVoice?: string | null
  }
  /** "Ask every caller": how many questions, and how long each may be. */
  callSteps?: { maxQuestions: number; maxQuestionLength: number }
}

/** The card on file and past bills (GET /api/app/billing/details). cardChange: how "Change card" opens. */
export interface BillingDetails {
  /** brand "link": a Stripe Link wallet (no card number; email names it). */
  /** notSetToPay: saved on the account, but Stripe has no card set to pay the bills. */
  card: { brand: string; last4: string; expMonth: number; expYear: number; email?: string; notSetToPay?: boolean } | null
  invoices: Array<{ id: string; at: string; amountCents: number; status: "paid" | "failed" | "due"; viewUrl: string | null; pdfUrl: string | null }>
  cardChange: "embedded" | "hosted" | null
  /** Stripe refused a card read: the card is unknown, not missing. */
  cardUnknown?: boolean
}
/** Where a card change opens (POST /api/app/billing/card). */
export type CardChangeStart = { mode: "embedded"; clientSecret: string; publishableKey: string; uiMode: "embedded" | "embedded_page" } | { mode: "hosted"; url: string }
