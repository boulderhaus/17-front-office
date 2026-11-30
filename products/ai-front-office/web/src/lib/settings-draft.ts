/**
 * Unsaved settings survive a reload (walk 11-30: edits behind the Save bar were lost on reload with no warning; an
 * iPhone shows no "Leave site?" box). Only the fields the owner changed are kept, each with the saved value it was
 * changed from: after the reload a change comes back only if the saved value is still that one, so a newer save
 * from another phone is never overwritten by an old draft. Kept for the browser session, for one shop: a draft from
 * another account signed in on the same tab is never applied. Pure, so tests cover it.
 */
export type DraftValues = Record<string, string | boolean>
export interface SettingsDraft { changes: DraftValues; from: DraftValues }

export const SETTINGS_DRAFT_KEY = "otto.settings.draft"

/** What differs from the saved values, or null when nothing does. */
export function draftOf(values: DraftValues, saved: DraftValues): SettingsDraft | null {
  const changes: DraftValues = {}
  const from: DraftValues = {}
  for (const key of Object.keys(values)) {
    if (values[key] === saved[key] || saved[key] === undefined) continue
    changes[key] = values[key]!
    from[key] = saved[key]!
  }
  return Object.keys(changes).length > 0 ? { changes, from } : null
}

/** The saved values with the draft's changes on top, where the saved value hasn't moved since. */
export function applyDraft(saved: DraftValues, draft: SettingsDraft | null): DraftValues {
  if (!draft) return saved
  const next = { ...saved }
  for (const key of Object.keys(draft.changes)) {
    if (saved[key] !== undefined && saved[key] === draft.from[key] && typeof draft.changes[key] === typeof saved[key]) next[key] = draft.changes[key]!
  }
  return next
}

export function readDraft(storage: Pick<Storage, "getItem"> | null | undefined, shop: string): SettingsDraft | null {
  try {
    const raw = storage?.getItem(SETTINGS_DRAFT_KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as (Partial<SettingsDraft> & { shop?: unknown }) | null
    if (value?.shop !== shop) return null
    const plain = (item: unknown): item is DraftValues => typeof item === "object" && item !== null && !Array.isArray(item) && Object.values(item).every((entry) => typeof entry === "string" || typeof entry === "boolean")
    return value && plain(value.changes) && plain(value.from) ? { changes: value.changes, from: value.from } : null
  } catch {
    return null
  }
}

export function writeDraft(storage: Pick<Storage, "setItem" | "removeItem"> | null | undefined, draft: SettingsDraft | null, shop: string): void {
  try {
    if (draft) storage?.setItem(SETTINGS_DRAFT_KEY, JSON.stringify({ shop, ...draft }))
    else storage?.removeItem(SETTINGS_DRAFT_KEY)
  } catch {
    // Storage blocked: the browser's own "Leave site?" is the only warning left.
  }
}
