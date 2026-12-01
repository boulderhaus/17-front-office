/**
 * "What Otto does on a call" (Settings > How calls are answered): the rows of the card and the "Ask every caller"
 * questions, as plain data so they can be tested without a browser. The server holds the real rules
 * (src/domain/call-steps.ts); the names here are the settings API's.
 */

export interface StepRow {
  /** The settings value this switch saves. */
  field: string
  label: string
  /** One line: what the caller gets with the switch on, and with it off. */
  on: string
  off: string
}

/** Always on, shown with a lock and no switch. */
export const LOCKED_STEPS: Array<{ key: string; label: string; line: string }> = [
  { key: "safety", label: "Safety check", line: "For gas, smoke or carbon monoxide, Otto tells the caller to leave and call 911, and alerts you right away." },
  { key: "caller", label: "Name, number and problem", line: "Otto always takes these, so you can call back." },
]

export const STEP_ROWS: StepRow[] = [
  { field: "stepScreenSalesCalls", label: "End sales calls", on: "Otto says goodbye to sales calls, robocalls and wrong numbers.", off: "Otto takes a message from everyone. These calls count toward your plan." },
  { field: "stepAskAddress", label: "Ask for the address", on: "Otto asks where the job is.", off: "Otto never asks for an address." },
  { field: "stepCheckServiceArea", label: "Check your service area", on: "Otto checks the address against where you work.", off: "Otto takes a job at any address." },
  { field: "stepOfferTimes", label: "Offer appointment times", on: "Otto offers your open times.", off: "Otto takes the details and says you’ll call back." },
  { field: "stepQuotePrices", label: "Give your prices", on: "Otto reads the prices you saved, word for word.", off: "Otto never gives a price. It takes a message." },
  { field: "stepAnswerQuestions", label: "Answer common questions", on: "Otto answers from the answers you saved.", off: "Otto takes a message instead." },
]

/** Live transfer: shown only where it is turned on for this account. */
export const TRANSFER_ROW: StepRow = { field: "warmTransferEnabled", label: "Put callers through to you", on: "When a caller asks for a person, Otto rings your mobile and connects them.", off: "When a caller asks for a person, Otto says you’ll call back." }

/** A step that is on but has nothing to work from yet: one line on what Otto does meanwhile, and the link that fixes it. */
export interface StepNeeds { label: string; to: string; badge?: string }
export interface StepState { checked: boolean; disabled: boolean; hint: string; needs?: StepNeeds }

/** What the owner has saved that a step works from (the saved lists, not unsaved edits: Otto uses what is saved). */
export interface StepContent { area: boolean; prices: boolean; answers: boolean }

/** Where each list is filled in. */
export const AREA_LINK = "/app/settings/business#where-you-work"
export const PRICES_LINK = "/app/settings/answers"
export const ANSWERS_LINK = "/app/settings/answers#answers"

/**
 * Walk 12 (D10): a new shop can have "Check your service area" on with no cities saved, and "Give your prices" on with
 * no prices. The switch stays on (the owner's choice), and the row says what Otto really does until the list is filled:
 * with no area the server answers "unconfigured", so Otto offers no times and the owner confirms the address
 * (src/application/call-service.ts checkServiceArea); with no prices Otto never gives one; with no answers it takes a
 * message.
 */
export const AREA_NEEDED_HINT = "No cities saved yet, so Otto offers no times and you confirm each address."
/** Offer times, on, while the area check is on with no cities saved: Otto offers no times until there are some. */
export const OFFER_TIMES_AREA_HINT = "Otto offers your open times once your cities are saved. Until then you confirm each address and time."
export const PRICES_NEEDED_HINT = "No prices saved yet, so Otto gives none and takes a message."
export const ANSWERS_NEEDED_HINT = "No answers saved yet, so Otto takes a message."

/** The prices row, off, while the service-call fee question (Calendar > Booking) is on. */
/** The service-call fee switch's name in Calendar > Booking (plain words, walk 11-30); the prices hint names it. */
export const FEE_SWITCH_LABEL = "Caller must agree to your service fee"
export const PRICES_OFF_FEE_ON_HINT = `Otto never gives a price. Bookings wait for your OK while “${FEE_SWITCH_LABEL}” is on.`

/**
 * A row as it shows: the service-area check needs the address, so it is off and locked while the address is off
 * (the saved choice comes back with the address). Prices off while the service-call fee question is on means
 * every booking waits for the owner's OK, and the row says so.
 */
export function stepState(row: StepRow, flag: (field: string) => boolean, content?: StepContent): StepState {
  if (row.field === "stepCheckServiceArea" && !flag("stepAskAddress")) return { checked: false, disabled: true, hint: "Off, because Otto isn’t asking for the address." }
  const checked = flag(row.field)
  // Prices off while the fee question is on (Calendar > Booking): Otto can't read the fee, so it books nothing itself.
  if (row.field === "stepQuotePrices" && !checked && flag("requireDiagnosticFeeAcceptance") && flag("stepOfferTimes")) return { checked, disabled: false, hint: PRICES_OFF_FEE_ON_HINT }
  // On, with nothing saved to work from: say what Otto does until then, with the link that adds it.
  if (checked && content) {
    if (row.field === "stepCheckServiceArea" && !content.area) return { checked, disabled: false, hint: AREA_NEEDED_HINT, needs: { label: "Add your cities", to: AREA_LINK, badge: "Needs cities" } }
    if (row.field === "stepQuotePrices" && !content.prices) return { checked, disabled: false, hint: PRICES_NEEDED_HINT, needs: { label: "Add your prices", to: PRICES_LINK, badge: "Needs prices" } }
    if (row.field === "stepOfferTimes" && !content.area && flag("stepAskAddress") && flag("stepCheckServiceArea")) return { checked, disabled: false, hint: OFFER_TIMES_AREA_HINT, needs: { label: "Add your cities", to: AREA_LINK } }
    if (row.field === "stepAnswerQuestions" && !content.answers) return { checked, disabled: false, hint: ANSWERS_NEEDED_HINT, needs: { label: "Add answers", to: ANSWERS_LINK, badge: "Needs answers" } }
  }
  return { checked, disabled: false, hint: checked ? row.on : row.off }
}

/** True when a saved list (one item per line, or comma separated) has anything in it. */
export function hasSaved(value: unknown): boolean {
  return String(value ?? "").split(/[\n,]/).some((item) => item.trim().length > 0)
}

/**
 * The service-fee switch's line (Calendar > Booking; walk 12, D23: it had no place for the fee and never said where
 * Otto gets it). Otto reads the fee from Your offerings and prices (src/domain/call-steps.ts feeGate): with "Give your
 * prices" off, or no price saved, there is no fee to read, so each booking waits for the owner's OK.
 */
export function feeHint(input: { on: boolean; quotePrices: boolean; pricesSaved: boolean }): { hint: string; needs?: StepNeeds } {
  const where = "Otto reads your fee from Your offerings and prices. No yes, no booking."
  if (!input.on) return { hint: where }
  if (!input.quotePrices) return { hint: "“Give your prices” is off, so Otto can’t read your fee. Each booking waits for your OK.", needs: { label: "Turn it on", to: "/app/settings/answering#call-steps" } }
  if (!input.pricesSaved) return { hint: "No fee saved yet, so each booking waits for your OK.", needs: { label: "Add your fee", to: PRICES_LINK } }
  return { hint: where }
}

export const MAX_QUESTIONS = 3
export const MAX_QUESTION_LENGTH = 80

/** The saved questions (one per line) as rows to edit; always at least one row, so there is a box to type in. */
export function questionRows(stored: string): string[] {
  const rows = stored.split("\n").map((line) => line.trim()).filter(Boolean)
  return rows.length > 0 ? rows : [""]
}

/** Rows back to what is saved: trimmed, empty rows dropped. Enter adds no line break in a question box, but a paste could carry one. */
export function joinQuestions(rows: string[]): string {
  return rows.map((row) => row.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n")
}

/**
 * A question as the server will store it. The same steps, in the same order, as cleanCustomQuestion in
 * src/domain/call-steps.ts (a test holds the two together): compatibility forms folded first, so an iPhone's
 * auto-ellipsis is three characters here too, then control characters, braces and double quotes.
 */
export function cleanQuestion(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/[{}<>\\`]/g, "")
    .replace(/["\u201c\u201d\u201e\u201f\u2033\u00ab\u00bb]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
}

/** A question's length as the server counts it: the length of the cleaned text it will store. */
export function questionLength(text: string): number {
  return cleanQuestion(text).length
}

/** The fix, when a question is too long to save; null when it fits. */
export function questionProblem(text: string, max: number = MAX_QUESTION_LENGTH): string | null {
  const length = questionLength(text)
  return length > max ? `That’s ${length} characters. Shorten it to ${max} or less.` : null
}

/** The card's one line of help: how many, and where in the call Otto asks them. */
export function questionsLine(max: number, asksAddress: boolean, offersTimes: boolean): string {
  return `Up to ${max} short questions. Otto asks them after ${asksAddress ? "the address" : "the callback number"}${offersTimes ? ", before offering times" : ""}.`
}

/**
 * The card as a call flow (walk 11-30: "make it visually look like a call flow coming through"): every step in the
 * order Otto takes it on a call, from pickup to your alert. The same switches and saves as the rows above; this only
 * puts them in call order. `transfer` shows only where live transfer is turned on for the account.
 *
 * Walk 12 (11-30: "make sure the flow makes sense intuitively to how calls actually happen"): the order is the
 * server's call plan (src/domain/call-plan.ts buildCallPlan): the problem, name and number, address, service area,
 * the shop's own questions, times, then prices and answers, then the wrap-up. Ending a sales call can happen at any
 * point, so it is not a numbered step: it sits under the flow (ANYTIME_STEPS). Display only: the saved switches and
 * what Otto does are unchanged.
 */
export type FlowNode =
  | { kind: "fixed"; key: string; label: string; line: string }
  | { kind: "locked"; key: string; label: string; line: string }
  | { kind: "switch"; key: string; row: StepRow }
  | { kind: "questions"; key: "questions"; label: string }

export function callFlow(transfer: boolean): FlowNode[] {
  const row = (field: string): FlowNode => ({ kind: "switch", key: field, row: STEP_ROWS.find((item) => item.field === field)! })
  const locked = (key: string): FlowNode => ({ kind: "locked", ...LOCKED_STEPS.find((step) => step.key === key)! })
  return [
    { kind: "fixed", key: "ring", label: "A call comes in", line: "Otto picks up in a few seconds." },
    { kind: "fixed", key: "greeting", label: "Greeting", line: "Otto says your greeting." },
    locked("safety"),
    locked("caller"),
    row("stepAskAddress"),
    row("stepCheckServiceArea"),
    { kind: "questions", key: "questions", label: "Your questions" },
    row("stepOfferTimes"),
    row("stepQuotePrices"),
    row("stepAnswerQuestions"),
    ...(transfer ? [{ kind: "switch", key: TRANSFER_ROW.field, row: TRANSFER_ROW } as FlowNode] : []),
    { kind: "fixed", key: "end", label: "Wrap-up and your alert", line: "Otto tells the caller what happens next and ends the call. The call shows in Calls, and we alert you." },
  ]
}

/** Steps that can happen at any point in a call, shown under the flow rather than numbered on it. */
export const ANYTIME_STEPS: StepRow[] = STEP_ROWS.filter((row) => row.field === "stepScreenSalesCalls")

/** One question saved or changed at `index` (past the end: added). Empty text removes it. */
export function withQuestion(saved: string[], index: number, text: string): string[] {
  const next = [...saved]
  if (index >= next.length) next.push(text)
  else next[index] = text
  return next.map((item) => item.replace(/\s+/g, " ").trim()).filter(Boolean)
}

/** The saved questions as a list (none: an empty list, so the card shows Add a question). */
export function savedQuestions(stored: string): string[] {
  return stored.split("\n").map((line) => line.trim()).filter(Boolean)
}
