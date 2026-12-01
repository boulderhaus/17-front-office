/**
 * "Your offerings and prices" (Settings, walk 12): each saved price is an offering with a price and optional notes
 * ("plus parts", "first visit only"). The saved shape stays what the server and Otto always used: a label and the
 * words Otto says ({label, text}, "Label: text" per line). The notes go in that text after the price, so Otto reads
 * the price, then the notes, word for word. These helpers split a saved text back into price and notes for the
 * screen, and join them for saving.
 */

export interface PriceParts { price: string; notes: string }

/** "$189. Main line extra." → price "$189", notes "Main line extra.". Text with no break is all price. */
export function splitPrice(text: string): PriceParts {
  const trimmed = text.trim()
  // The first sentence or clause break (". ", ", ", "; ") or a spaced dot: "$89.50", "$1,200" and "$150 - $200" never split.
  const match = /^(.+?)(?:[.;,]\s+|\s+·\s+)(.+)$/s.exec(trimmed)
  if (!match) return { price: trimmed, notes: "" }
  return { price: match[1]!.trim(), notes: match[2]!.trim() }
}

/** The words Otto says: the price, then the notes as their own sentence ("$189. Main line extra."). No notes: just the price. */
export function joinPrice(price: string, notes: string): string {
  const amount = price.replace(/\s+/g, " ").trim().replace(/[\s.;,]+$/, "")
  const extra = notes.replace(/\s+/g, " ").trim()
  if (!extra) return amount
  return `${amount}. ${extra.charAt(0).toUpperCase()}${extra.slice(1)}${/[.!?]$/.test(extra) ? "" : "."}`
}

/**
 * The text to save for an edited row: the old text when price and notes are what it already said (so opening a row
 * and saving never rewords it), else the joined new words.
 */
export function priceTextFor(previous: string | null, price: string, notes: string): string {
  if (previous !== null) {
    const parts = splitPrice(previous)
    if (parts.price === price.trim() && parts.notes === notes.trim()) return previous.trim()
  }
  return joinPrice(price, notes)
}

export interface OfferingSample { name: string; price: string; notes: string; ask: string }

/**
 * A sample offering for the shop's trade, shown as a sample to fill in (never saved until the owner changes and saves
 * it). Plumbing's when the shop has no trade picked, or none of these.
 */
const SAMPLES: Record<string, OfferingSample> = {
  plumbing: { name: "Drain cleaning", price: "$189", notes: "Main line extra", ask: "How much to clean a drain?" },
  hvac: { name: "AC tune-up", price: "$129", notes: "Per system", ask: "How much for a tune-up?" },
  electrical: { name: "Outlet install", price: "$150", notes: "Plus parts", ask: "How much to put in an outlet?" },
}

export function offeringSample(trades: string[]): OfferingSample {
  const key = trades.find((trade) => SAMPLES[trade])
  return SAMPLES[key ?? "plumbing"]!
}
