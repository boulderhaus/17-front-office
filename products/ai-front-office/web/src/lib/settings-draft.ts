/**
 * Unsaved settings survive a reload (walk 11-30: edits behind the Save bar were lost on reload with no warning; an
 * iPhone shows no "Leave site?" box). Only the fields the owner changed are kept, each with the saved value it was
 * changed from, and the settings version the page had loaded. After the reload the draft comes back only while the
 * server's version is still that one (walk 12: a draft could bring back an old "Otto answers every call" after the
 * forwarding card had set "Ring my phone first", and the next save wrote it). Kept for the browser session, for one
 * shop: a draft from another account signed in on the same tab is never applied. Pure, so tests cover it.
 */
export type DraftValues = Record<string, string | boolean>
export interface SettingsDraft { changes: DraftValues; from: DraftValues; version?: string }

export const SETTINGS_DRAFT_KEY = "otto.settings.draft"

/**
 * Comma lists the server keeps as plain lists, where order means nothing: the same items in another order (a box
 * ticked off and on again puts its words last) is no change, so it never shows the Save bar (walk 12).
 */
const LIST_FIELDS = new Set(["serviceCategories", "emergencyKeywords", "serviceAreaTerms", "holidayDates"])
const listKey = (value: string): string => [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))].sort().join("\n")

/** True when the two values mean the same saved setting. */
export function sameValue(name: string, left: string | boolean | undefined, right: string | boolean | undefined): boolean {
  if (left === right) return true
  return LIST_FIELDS.has(name) && typeof left === "string" && typeof right === "string" && listKey(left) === listKey(right)
}

/** What differs from the saved values, or null when nothing does. */
export function draftOf(values: DraftValues, saved: DraftValues, version?: string): SettingsDraft | null {
  const changes: DraftValues = {}
  const from: DraftValues = {}
  for (const key of Object.keys(values)) {
    if (saved[key] === undefined || sameValue(key, values[key], saved[key])) continue
    changes[key] = values[key]!
    from[key] = saved[key]!
  }
  if (Object.keys(changes).length === 0) return null
  return version === undefined ? { changes, from } : { changes, from, version }
}

/** The saved values with the changes on top, where the saved value is still the one each change was made from. */
function withChanges(saved: DraftValues, draft: SettingsDraft): DraftValues {
  const next = { ...saved }
  for (const key of Object.keys(draft.changes)) {
    if (saved[key] !== undefined && saved[key] === draft.from[key] && typeof draft.changes[key] === typeof saved[key]) next[key] = draft.changes[key]!
  }
  return next
}

/**
 * A draft kept for a reload, on top of the settings just loaded: only when the settings are still the version the
 * draft was made on. Saved anywhere since (another phone, the forwarding card, a plan change), the draft is dropped
 * whole: an old choice must never come back looking like the owner's.
 */
export function applyDraft(saved: DraftValues, draft: SettingsDraft | null, version: string): DraftValues {
  if (!draft || draft.version !== version) return saved
  return withChanges(saved, draft)
}

/**
 * Newer saved values arrived while the page is open (a plan change reloads them, the page came back into view):
 * every unsaved edit stays on top, except a field the server changed since, where the newer saved value wins.
 * Walk 12: a plan change used to reload the whole form and drop an unsaved day off.
 */
export function rebase(values: DraftValues, before: DraftValues, after: DraftValues): DraftValues {
  const draft = draftOf(values, before)
  return draft ? withChanges(after, draft) : after
}

/**
 * A save came back: what it sent is saved now, as the server wrote it (it may tidy a list); every other unsaved edit
 * stays, on top of anything saved elsewhere meanwhile.
 */
export function afterSave(values: DraftValues, before: DraftValues, sent: DraftValues, after: DraftValues): DraftValues {
  const next = rebase(values, before, after)
  for (const key of Object.keys(sent)) if (after[key] !== undefined) next[key] = after[key]!
  return next
}

/**
 * What a save sends: only the fields that differ from what the page loaded, and what each was (walk 12: the page
 * sent every field, and an old "every call" overwrote the owner's newer "ring first"). Null when nothing changed.
 */
export function settingsChanges(values: DraftValues, saved: DraftValues): { fields: DraftValues; changedFrom: DraftValues } | null {
  const draft = draftOf(values, saved)
  return draft ? { fields: draft.changes, changedFrom: draft.from } : null
}

export function readDraft(storage: Pick<Storage, "getItem"> | null | undefined, shop: string): SettingsDraft | null {
  try {
    const raw = storage?.getItem(SETTINGS_DRAFT_KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as (Partial<SettingsDraft> & { shop?: unknown }) | null
    if (value?.shop !== shop) return null
    const plain = (item: unknown): item is DraftValues => typeof item === "object" && item !== null && !Array.isArray(item) && Object.values(item).every((entry) => typeof entry === "string" || typeof entry === "boolean")
    if (!value || !plain(value.changes) || !plain(value.from)) return null
    return typeof value.version === "string" ? { changes: value.changes, from: value.from, version: value.version } : { changes: value.changes, from: value.from }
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
