/**
 * Team page: how a person shows when no name is on file. An owner who signed up with email has the placeholder
 * "Shop owner" as a name (walk 11-30: "Shop owner (you)" with an "S" avatar): show their email instead, with
 * initials from whichever is shown. Pure, so tests cover it.
 */
const PLACEHOLDER_NAMES = new Set(["", "shop owner", "owner"])

export function personLabel(person: { name: string; email?: string | null }): string {
  const name = person.name.trim()
  return PLACEHOLDER_NAMES.has(name.toLowerCase()) && person.email ? person.email : name || "Teammate"
}

/** "Walt Ortiz" → "WO", "walt@example.test" → "W", "dana.miller@..." → "DM". Never more than two letters. */
export function initials(label: string): string {
  const words = (label.includes("@") ? label.split("@")[0]! : label).split(/[\s._-]+/).map((word) => word.replace(/[^\p{L}\p{N}]/gu, "")).filter(Boolean)
  const letters = words.length > 1 ? words[0]![0]! + words[words.length - 1]![0]! : words[0]?.[0] ?? "?"
  return letters.toUpperCase()
}
