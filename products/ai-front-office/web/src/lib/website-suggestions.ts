import { joinPrice } from "./offerings.js"

/**
 * "Fill from your website" (Settings › Your offerings and prices, walk 13): the server reads the shop's website and
 * suggests offerings and answers. The owner adds or skips each one (or adds them all); an added one goes into the
 * saved list ("Label: words" per line, the same text the Add flow saves). These helpers keep that review.
 */

export interface OfferingSuggestion { label: string; price: string; note: string }
export interface AnswerSuggestion { question: string; answer: string }
export interface WebsiteSuggestions { available: true; offerings: OfferingSuggestion[]; answers: AnswerSuggestion[]; pages: number }
export type WebsiteSuggestionsReply = WebsiteSuggestions | { available: false; message: string }

/** The saved lists hold 50 lines each (the server keeps the first 50). */
export const MAX_SAVED_LINES = 50

/** new: waiting on the owner. added: in the saved list now. skipped: the owner said no. onList: the list already has it. */
export type RowState = "new" | "added" | "skipped" | "onList"
export interface SuggestionRow { kind: "offering" | "answer"; key: string; label: string; text: string; price: string; note: string; state: RowState }

const labelsIn = (saved: string) => new Set(saved.split("\n").map((line) => line.split(":")[0]!.trim().toLowerCase()).filter(Boolean))

/** The saved line's two halves: an offering's name and the words Otto says (price, then notes), or a topic and answer. */
export function rowPair(row: SuggestionRow): [string, string] {
  return [row.label.replace(/:/g, "").trim(), row.text.replace(/\s+/g, " ").trim()]
}

/** The review rows: one per suggestion, marked onList when the saved list already has that name. */
export function suggestionRows(reply: WebsiteSuggestions, savedPrices: string, savedAnswers: string): SuggestionRow[] {
  const prices = labelsIn(savedPrices)
  const answers = labelsIn(savedAnswers)
  return [
    ...reply.offerings.map((item, index): SuggestionRow => ({
      kind: "offering", key: `o${index}`, label: item.label, price: item.price, note: item.note,
      text: item.price ? joinPrice(item.price, item.note) : "",
      state: prices.has(item.label.trim().toLowerCase()) ? "onList" : "new",
    })),
    ...reply.answers.map((item, index): SuggestionRow => ({
      kind: "answer", key: `a${index}`, label: item.question, price: "", note: "", text: item.answer,
      state: answers.has(item.question.trim().toLowerCase()) ? "onList" : "new",
    })),
  ]
}

/** Can Add put it straight in the list? An offering needs a price (one with none opens the editor for the owner to type it). */
export const addable = (row: SuggestionRow) => row.state === "new" && Boolean(row.text)

/**
 * The saved text with these rows' lines added at the end: each name once (one the list has is left out), at most 50
 * lines. `added` are the rows that fit; `full` is true when some didn't.
 */
export function withRows(saved: string, rows: SuggestionRow[]): { text: string; added: SuggestionRow[]; full: boolean } {
  const lines = saved.split("\n").map((line) => line.trim()).filter(Boolean)
  const names = labelsIn(saved)
  const added: SuggestionRow[] = []
  let full = false
  for (const row of rows) {
    const [label, text] = rowPair(row)
    if (!label || !text || names.has(label.toLowerCase())) continue
    if (lines.length >= MAX_SAVED_LINES) { full = true; continue }
    lines.push(`${label}: ${text}`)
    names.add(label.toLowerCase())
    added.push(row)
  }
  return { text: lines.join("\n"), added, full }
}

/** Add all: every row still waiting that can go straight in (offerings without a price wait for one). */
export const addAllRows = (rows: SuggestionRow[]) => rows.filter(addable)

/** The rows after some were added or skipped. */
export function markRows(rows: SuggestionRow[], keys: string[], state: RowState): SuggestionRow[] {
  const changing = new Set(keys)
  return rows.map((row) => (changing.has(row.key) ? { ...row, state } : row))
}
