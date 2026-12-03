/**
 * How the owner dials a forwarding code on this device. Pure functions (no DOM), so tests can import them.
 *
 * - iPhone (any browser, and the app): the code is typed on the Phone keypad. Never a tel: link and never Copy and
 *   Paste: iOS 27 blocks forwarding codes that arrive as a link or a paste ("Call Forwarding Link Blocked", walk 12-03
 *   on a real iPhone), and keeps blocking pasted codes until the Phone app is closed and opened again. The code shows
 *   large, in keypad groups, with one line saying to type it. Every call on a carrier with the iPhone's own Call
 *   Forwarding switch offers that as the other way (a plain number can be pasted there).
 * - Android Chrome / Samsung Internet: a tel: link opens the dialer with the code filled in (# must be %23).
 * - Firefox on Android blocks tel: links with * or #: copy instead.
 * - A computer can't dial: show the code and a QR code that opens this page on their phone.
 */
import { IPHONE_TYPE_LINE } from "../../../src/domain/forwarding-steps.js"

export type DialPlatform = "iphone" | "android" | "phone" | "desktop"

// One decision and one set of words, shared with the phone page, the emailed steps and the setup helper
// (src/domain/forwarding-steps.ts).
export { codeChunks, codeParts, forwardingClear, forwardingSteps, forwardToDigits, ringFirstNext, BACK_TO_TYPING_LINK, IPHONE_BLOCKED_FIX, IPHONE_BLOCKED_LINE, IPHONE_BLOCKED_TITLE, IPHONE_NO_PASTE_LINE, IPHONE_PASTE_LINE, IPHONE_PASTE_LINK, IPHONE_SETTINGS_LINK, IPHONE_SETTINGS_TITLE, IPHONE_TYPE_LINE, IPHONE_TYPE_NOTE, IPHONE_TYPE_TITLE, SETTINGS_ARROW_LINE, SWITCH_CARRIERS_LINE, VERIZON_APP_LINE, BACK_TO_CODE_LINK, CODE_FAILED_LINK, CODE_FAILED_LINK_DESKTOP, OLDER_IPHONE_LINE, RETRY_CODE_LINE, SETTINGS_OFF_LINE, SETTINGS_ON_STEPS, SWITCH_INSTEAD_LINE, type ForwardingSteps, type RingFirstNext } from "../../../src/domain/forwarding-steps.js"

/** True where the code must be typed by hand and is never offered as Copy: an iPhone. */
export function typesCode(platform: DialPlatform): boolean {
  return platform === "iphone"
}

export function dialPlatform(userAgent: string): DialPlatform {
  if (/iPhone|iPad|iPod/i.test(userAgent)) return "iphone"
  if (/Android/i.test(userAgent)) return /Firefox|FxiOS|Focus/i.test(userAgent) ? "phone" : "android"
  if (/Mobi|Phone/i.test(userAgent)) return "phone"
  return "desktop"
}

/** The tel: link to render for a forwarding code on this platform, or null: only Android browsers that dial it. */
export function dialHref(platform: DialPlatform, dialLink: string | null): string | null {
  return platform === "android" && dialLink ? dialLink : null
}

/** Under the code: both choices dial the same Otto line, only the code around it changes (walk 11-30). */
export function sameLineLine(ottoNumber: string): string {
  // The number never breaks across lines ("(555)" / "555-0123" read as two numbers).
  return `Both choices send calls to your Otto line, ${ottoNumber.replace(/ /g, "\u00a0")}. Only the code around it changes.`
}

/** The code spelled out for screen readers: "star star zero zero four ...". */
export function spokenCode(code: string): string {
  return code.split("").map((char) => (char === "*" ? "star" : char === "#" ? "pound" : char)).join(" ")
}

/** Same as the server's ringSeconds: about 6 s a ring, to the nearest 5, kept to 5–30 s (10 s when unset). */
export function ringSeconds(rings: number): number {
  if (!Number.isFinite(rings) || rings <= 0) return 10
  return Math.min(30, Math.max(5, Math.round((rings * 6) / 5) * 5))
}

/** Verizon's no-answer timer is fixed: said wherever a Verizon owner picks "Ring my phone first". */
export const VERIZON_RING_LINE = "Rings about 3 to 6 times first. Verizon sets that."

/**
 * "Ring my phone first" in what the owner actually gets (2026-12-03): seconds only where the carrier publishes a ring
 * time (T-Mobile and its resellers), "3 to 6 rings" on Verizon, "a few rings" on AT&T and everyone else.
 */
export function ringFirstLine(input: { family: string | null | undefined; network?: string | null; seconds?: number | null }): string {
  if (input.family === "office") return "Otto takes the calls you miss."
  if (input.family === "verizon") return VERIZON_RING_LINE
  if (input.network === "tmobile") return `Rings about ${input.seconds ?? 10} seconds, then Otto answers.`
  return "Rings a few times, then Otto answers."
}

/** What each of the three ring-first codes covers, in the order they are typed. */
export const RING_FIRST_CODE_LABELS: readonly string[] = ["when you don’t answer", "when your phone is off or has no signal", "when you decline or are on a call"]

/** "Ring my phone first", in what the owner actually gets. Mirrors RING_CHOICES on the server (a test keeps them equal). */
export const RING_CHOICES: ReadonlyArray<{ rings: number; seconds: number; label: string }> = [
  { rings: 2, seconds: 10, label: "About 10 seconds (2 rings)" },
  { rings: 2.5, seconds: 15, label: "15 seconds (2–3 rings)" },
  { rings: 3, seconds: 20, label: "About 20 seconds (3 rings)" },
  { rings: 4, seconds: 25, label: "About 25 seconds (4 rings)" },
  { rings: 5, seconds: 30, label: "30 seconds (5 rings)" },
]

/** The choices plus a saved value from before them (6–12 rings all mean the 30-second most), so a select never drops it. */
export function ringChoicesWith(current: number): Array<{ rings: number; seconds: number; label: string }> {
  if (!Number.isFinite(current) || RING_CHOICES.some((choice) => choice.rings === current)) return [...RING_CHOICES]
  const seconds = ringSeconds(current)
  const label = seconds === 30 ? "30 seconds (the longest carriers allow)" : `About ${seconds} seconds`
  return [...RING_CHOICES, { rings: current, seconds, label }].sort((left, right) => left.rings - right.rings)
}

/**
 * Copy a code from a tap: the Clipboard API first, then the old hidden-textarea copy (`fallback`) for browsers that
 * refuse it. Never navigates anywhere. True when it was copied.
 */
export async function copyText(text: string, env: { clipboard: { writeText: (text: string) => Promise<void> } | undefined; fallback: (text: string) => boolean }): Promise<boolean> {
  if (env.clipboard) {
    try {
      await env.clipboard.writeText(text)
      return true
    } catch {
      // Denied or not allowed here: try the old way below.
    }
  }
  try {
    return env.fallback(text)
  } catch {
    return false
  }
}

/** How to dial the code on this device, in one line. An iPhone types it: iOS blocks a pasted forwarding code. */
export function pasteLine(platform: DialPlatform): string {
  if (platform === "iphone") return IPHONE_TYPE_LINE
  if (platform === "desktop") return "On your phone: open Phone, tap Keypad, type the code, then Call."
  return "Open your Phone app’s keypad, paste the code, then Call."
}

/** Where the iPhone's two answering settings live, kept on one line (no-break spaces) so a "›" never starts a line. */
export const IPHONE_PHONE_SETTINGS = "Settings\u00a0›\u00a0Apps\u00a0›\u00a0Phone"

/**
 * Before a ring-first test on an iPhone (or a computer, whose owner may carry one), and after a test the iPhone
 * answered itself: the one line that lets the carrier see an unanswered call (walk 11-30: Live Voicemail, on by
 * default, answered our test, so it never reached Otto). iOS 26: Settings › Apps › Phone.
 */
/**
 * Walk 13: Ring my phone first on an iPhone gets its own first step, before the code (never inside the code's step):
 * the one switch that lets the carrier see an unanswered call, and screening that would answer our test.
 */
export const IPHONE_RING_FIRST_STEP = `Ring my phone first needs one iPhone switch: ${IPHONE_PHONE_SETTINGS}\u00a0›\u00a0Live\u00a0Voicemail, Off. If Screen Unknown Callers is on, set it to Never.`
export const IPHONE_RING_FIRST_LINE = `On iPhone, turn off Live Voicemail first: ${IPHONE_PHONE_SETTINGS}\u00a0›\u00a0Live\u00a0Voicemail. Set Screen Unknown Callers to Never.`

/** While the test calls: the phone rings, and the screen says when it's done. */
export function testCallingLine(everyCall: boolean): string {
  return everyCall ? "Your phone shouldn’t ring. We’ll tell you when it’s done." : "Your phone will ring. Let it ring. We’ll tell you when it’s done."
}

/** "0:12": how long the test has been calling. */
export function elapsedLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}

/** The phone in the owner's hand, for advice about the phone's own answering. */
export type AnswerDevice = "iphone" | "android" | "other"

/**
 * Our test call was picked up within seconds by the phone itself (Live Voicemail, call screening) or by voicemail:
 * say what really happened, then the one fix (walk 11-30: never "Someone picked up the test", and never steer a
 * failed ring-first test to every call). Test again sits right under it.
 */
export function phoneAnsweredLines(device: AnswerDevice, personHungUp = false): [string, string] {
  // A person picked up and hung up on it (a human voice, and the phone's side ended the call).
  if (personHungUp) return ["You answered the test, so it never reached Otto.", "Test again and let it ring."]
  if (device === "iphone") return ["Your iPhone answered the test itself (Live Voicemail or call screening), so the call never reached Otto.", IPHONE_RING_FIRST_LINE]
  return ["Your phone or voicemail answered the test, so it never reached Otto.", "Turn off call screening, then test again."]
}

/**
 * "Otto answers every call" was picked and our test call got through to the phone, which answered it (walk 12-03 on a
 * real iPhone: the pasted code was blocked, the iPhone's call screening answered our test, and the screen only said
 * "Now dial the new code above"). A call can only reach the phone while forwarding is off, so say that first, then
 * what answered, then the one thing to do. `viaSettings`: they are on the iPhone's own switch. Never blames the owner.
 */
export function everyCallNotOnLines(input: { device: AnswerDevice; personHungUp?: boolean; viaSettings?: boolean; hasCode?: boolean }): [string, string, string] {
  const what = input.personHungUp ? "Our test call rang your phone and was answered there."
    : input.device === "iphone" ? "Our test call reached your iPhone, and it answered by itself (call screening or Live Voicemail)."
    : "Our test call reached your phone, and it answered by itself (call screening or voicemail)."
  const fix = input.viaSettings ? "Check Call Forwarding is on and Forward To is your Otto line, then test again."
    : input.hasCode === false ? "Turn on forward all calls with your phone company, then test again."
    : input.device === "iphone" ? "Type the code above in the Phone app, wait for the gray Succeeded box, then test again."
    : "Dial the code above, wait for it to say it worked, then test again."
  return ["Forwarding isn’t on yet.", what, fix]
}

/** What the phone shows once the code goes through, said right before they dial so it never looks like an error. */
export function afterDialLine(family: string | null | undefined, platform: DialPlatform): string {
  if (family === "verizon") return "You’ll hear a tone. Hang up and come back."
  if (platform === "iphone") return "Your carrier shows a gray box that says Succeeded. Tap Dismiss and come back."
  if (platform === "desktop") return "Your phone then shows a box that says it worked. Tap Dismiss or OK."
  return "Your phone shows a message that it worked. Close it and come back."
}
