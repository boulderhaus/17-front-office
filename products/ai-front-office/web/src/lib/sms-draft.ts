/**
 * The Text button: the phone's message app, opened on a draft written from the call, so the owner only taps Send.
 * "Hi Linda, this is Suncoast Heating. Saw you called about your AC not cooling. When's a good time for us to come by?"
 */

/** A summary longer than this is cut at a word, so the draft stays a text, not a paragraph. */
const MAX_PROBLEM = 60

/**
 * The problem as the caller would hear it, or null when the summary can't be said back to them: one written about
 * the caller ("Caller reports…", "She says…"). Only a plain lowercase-able opening word is lowercased
 * ("Kitchen sink…" → "kitchen sink…"); a name ("Linda's AC…") or an acronym (AC, HVAC) keeps its capital.
 */
function aboutProblem(raw: string | null, name?: string): string | null {
  let problem = raw?.trim().replace(/\s+/g, " ").replace(/[.!?\s]+$/, "")
  if (!problem) return null
  if (/^(the )?(caller|customer|client|homeowner|he|she|they)\b/i.test(problem)) return null
  problem = problem.split(/(?<=[.!?])\s/)[0]!.replace(/[.!?]+$/, "")
  if (problem.length > MAX_PROBLEM) problem = problem.slice(0, MAX_PROBLEM + 1).replace(/\s+\S*$/, "").replace(/[,;:\s]+$/, "")
  const first = problem.split(" ")[0]!
  return /^[A-Z][a-z]+$/.test(first) && first !== name ? problem[0]!.toLowerCase() + problem.slice(1) : problem
}

/**
 * `bookedFor` ("Dec 1, 2:00 PM"): the visit is already set, so the draft confirms it instead of asking for a time
 * (walk 11-30: a booked call's Text asked "When's a good time for us to come by?").
 */
/**
 * `askedFor` ("Wed, Dec 2 at 10:00 AM"): the caller asked for that time and Otto didn't book it, so the draft asks
 * whether it still works (walk 13: "sometimes calling doesn't work", so a time can be confirmed by text too).
 */
export function smsDraft(input: { callerName: string | null; problem: string | null; shop: string | null; bookedFor?: string | null; askedFor?: string | null; emergency?: boolean }): string {
  const first = input.callerName?.trim().split(/\s+/)[0]
  const shop = input.shop?.trim()
  // Walk 12 round 2: an emergency draft asked "When's a good time for us to come by?" on a gas call.
  if (input.emergency) return `${first ? `Hi ${first}` : "Hi"}${shop ? `, this is ${shop}.` : "."} Got your urgent call. Are you safe? I'm calling you now.`
  if (input.bookedFor) return `${first ? `Hi ${first}` : "Hi"}${shop ? `, this is ${shop}.` : "."} Confirming your visit on ${input.bookedFor}. See you then.`
  if (input.askedFor) return `${first ? `Hi ${first}` : "Hi"}${shop ? `, this is ${shop}.` : "."} You asked for ${input.askedFor}. Does that time still work?`
  const problem = aboutProblem(input.problem, first)
  const hello = first ? `Hi ${first}` : "Hi"
  const from = shop ? `, this is ${shop}.` : "."
  const about = problem ? ` Saw you called about ${problem}.` : " Saw you called."
  return `${hello}${from}${about} When's a good time for us to come by?`
}

/**
 * iPhone (iOS 8 and later) reads the body after "&", Android after "?" (RFC 5724). Picked by the browser's
 * user agent; anything that isn't an Apple phone or tablet gets the standard "?".
 */
export function smsHref(phone: string, body: string, userAgent: string, touchMac = false): string {
  const apple = /iPhone|iPad|iPod/.test(userAgent) || touchMac
  return `sms:${phone}${apple ? "&" : "?"}body=${encodeURIComponent(body)}`
}
