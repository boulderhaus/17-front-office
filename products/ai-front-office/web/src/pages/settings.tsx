import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Link, Navigate, useBlocker, useLocation, useParams } from "react-router-dom"
import { Check, ChevronRight, LifeBuoy, LogOut, ShieldCheck, type LucideIcon } from "lucide-react"
import { toast } from "sonner"
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { AppShell } from "@/components/app/shell"
import { settingsPage, settingsPageHref } from "@/components/app/settings-pages"
import { api, setCsrf, useApi } from "@/lib/api"
import { useMediaQuery, useMode } from "@/lib/mode"
import { leavesSettings } from "@/lib/nav"
import { alertsRowSummary, type PhoneAlerts } from "@/lib/alert-reach"
import { isNativeApp, nativeAlertsState } from "@/lib/native"
import { afterSave, applyDraft, draftOf, readDraft, rebase, sameValue, settingsChanges, writeDraft } from "@/lib/settings-draft"
import type { ApiDashboard, ApiSettings, SettingsValues } from "@/lib/types"
import { cn } from "@/lib/utils"
import { AlertsSection, AnsweringSection, AnswersSection, BusinessSection, CalendarSection, DataSection, PlanSection, TeamSection } from "./settings-sections"

/** Every setting lives on one of these pages: a short list on a phone, under Settings in the side menu on a computer. */
export interface SectionDef {
  id: string
  title: string
  description: string
  icon: LucideIcon
  /** Has fields that save with the Save button (the rest act on their own). */
  form: boolean
  /** The row's value on the phone's list. `dashboard`: the line, for a change still waiting on its new code. */
  summary: (context: SettingsContextValue, dashboard?: ApiDashboard | null) => string
  render: () => ReactNode
}

// "After hours" works like ring first (forwarding sends Otto only the calls you miss), so it reads that way.
const MODE_WORDS: Record<string, string> = { always: "Otto answers every call", overflow: "Ring my phone first", after_hours: "Ring my phone first" }
/**
 * How calls are answered, as the list shows it: the saved choice, and until its new code is dialed and tested, that
 * it isn't on yet (walk 12: "Ring my phone first" here while the menu said the change wasn't on).
 */
function answeringSummary(text: (name: string) => string, dashboard?: ApiDashboard | null): string {
  if (text("serviceState") === "paused") return "Paused"
  const words = MODE_WORDS[text("operationMode")] ?? "On"
  if (!dashboard?.line.business.update) return words
  return `${words} (${dashboard.line.business.plan?.on ? "dial the new code" : "not on yet"})`
}

export const SECTIONS: SectionDef[] = [
  { ...settingsPage("business"), form: true, description: "Name, greeting, where you work and what you fix.", summary: ({ text }) => text("businessName"), render: () => <BusinessSection /> },
  { ...settingsPage("answering"), form: true, description: "Which calls Otto answers, and what counts as an emergency.", summary: ({ text }, dashboard) => answeringSummary(text, dashboard), render: () => <AnsweringSection /> },
  { ...settingsPage("answers"), form: false, description: "What you offer, the price Otto quotes for each, and any notes Otto adds, like “plus parts” or “first visit only”.", summary: ({ text }) => { const count = [text("priceSnippets"), text("approvedKnowledge")].join("\n").split("\n").filter((line) => line.trim()).length; return count ? `${count} saved` : "None yet" }, render: () => <AnswersSection /> },
  { ...settingsPage("alerts"), form: true, description: "How we let you know about new calls.", summary: ({ settings }) => alertsRowSummary(settings.integrations.ownerPhoneConfigured, null), render: () => <AlertsSection /> },
  { ...settingsPage("calendar"), form: true, description: "Google Calendar, appointment hours and booking.", summary: ({ settings }) => (settings.integrations.googleConnected ? "Connected" : settings.integrations.googleAvailable ? "Not connected" : "Not available yet"), render: () => <CalendarSection /> },
  { ...settingsPage("plan"), form: false, description: "Your plan, your card, invoices, cancel.", summary: ({ settings }) => settings.plan.label, render: () => <PlanSection /> },
  { ...settingsPage("team"), form: false, description: "People who work your calls with you.", summary: () => "Invite people", render: () => <TeamSection /> },
  { ...settingsPage("data"), form: false, description: "Download your calls, sign out, delete.", summary: () => "Every call kept", render: () => <DataSection /> },
]
// Old links and the status pill used these ids.
const ALIASES: Record<string, string> = { shop: "business", area: "business", appointments: "calendar", emergencies: "answering" }

export interface SettingsContextValue {
  settings: ApiSettings
  values: SettingsValues
  text: (name: string) => string
  flag: (name: string) => boolean
  set: (name: string, value: string | boolean) => void
  bind: (name: string) => { name: string; value: string; onChange: (event: { target: { value: string } }) => void }
  dirty: boolean
  discard: () => void
  saving: boolean
  /** True once the server has the changes; false when it refused (the toast says why). */
  save: () => Promise<boolean>
  reload: () => Promise<void>
  /** Automated emergency calls: saved on its own, right away (it records or withdraws the owner's consent). */
  urgentBusy: boolean
  /** True once the server has it; false when it refused (the toast says why). */
  toggleUrgentCalls: (on: boolean) => Promise<boolean>
  /** Keeps what a save-on-its-own control changed (text consent, the mobile) when moving between pages; edits stay. */
  patchSettings: (patch: (current: ApiSettings) => ApiSettings) => void
  /** One field the server already saved on its own ("Say it"): it shows as saved, and every other unsaved edit stays. */
  markSaved: (name: string, saved: string, local: string, patch?: (current: ApiSettings) => ApiSettings) => void
  /**
   * Saves one field right away (a question, a price, an answer, a call-step switch: walk 11-30). Only that field is
   * sent, so an unsaved edit elsewhere on the page is neither sent nor lost. Resolves null once saved, else the
   * server's one-line reason.
   */
  saveField: (name: string, value: string | boolean) => Promise<string | null>
}

export const SettingsContext = createContext<SettingsContextValue | null>(null)
export function useSettings(): SettingsContextValue {
  const value = useContext(SettingsContext)
  if (!value) throw new Error("useSettings outside the settings area")
  return value
}

function sessionStore(): Storage | null {
  try { return window.sessionStorage } catch { return null }
}

/**
 * The settings form's state: the saved settings, the edits on top, and what saves them. Settings keeps it across its
 * pages; the iPhone app's billing sheet (pages/sheet.tsx) uses it for its one page.
 */
export function useSettingsState(path: "/api/app/settings" | "/api/app/sheet" = "/api/app/settings") {
  const { reload: reloadDashboard } = useMode()
  const settings = useApi<ApiSettings>(path)
  const [values, setValues] = useState<SettingsValues | null>(null)
  const [saving, setSaving] = useState(false)
  const [urgentBusy, setUrgentBusy] = useState(false)
  // Saved on its own, right away: it records (or withdraws) the owner's consent to automated calls.
  const toggleUrgentCalls = async (on: boolean): Promise<boolean> => {
    setUrgentBusy(true)
    try {
      const result = await api<{ urgentCalls: NonNullable<ApiSettings["urgentCalls"]> }>("/api/app/alerts/urgent-calls", { method: "POST", body: { on } })
      if (settings.data) settings.setData({ ...settings.data, urgentCalls: result.urgentCalls })
      toast.success(on ? "We’ll call your mobile about emergencies." : "Emergency calls are off.")
      return true
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "That didn’t change. Please try again.")
      return false
    } finally {
      setUrgentBusy(false)
    }
  }
  // markSaved changes one saved value and keeps the form as it is (its own field included).
  const keepEdits = useRef(false)
  const loaded = useRef(false)
  // The saved values the form was built on. Newer ones (a save, a plan change, the page back in view) come in with
  // every unsaved edit kept on top, except where the server's value changed (rebase). Walk 12: a plan change reloaded
  // the whole form and dropped an unsaved day off.
  const base = useRef<SettingsValues | null>(null)
  // What a save just sent: those fields take the server's saved value; everything else unsaved stays.
  const justSent = useRef<SettingsValues | null>(null)
  // What the server last saved, for a field saved on its own (saveField).
  const latestSaved = useRef<SettingsValues | null>(null)
  // saveField calls run one after another (see saveField).
  const fieldSaves = useRef<Promise<unknown>>(Promise.resolve())
  const savingNow = useRef(false)
  useEffect(() => { latestSaved.current = settings.data?.values ?? null }, [settings.data?.values])
  useEffect(() => {
    if (!settings.data) return
    const fresh = settings.data.values
    const before = base.current
    base.current = fresh
    const sent = justSent.current
    justSent.current = null
    if (keepEdits.current) { keepEdits.current = false; return }
    if (!loaded.current) {
      // First load: unsaved edits from before a reload come back, with the Save bar, only if nothing was saved since
      // they were made (see settings-draft). Nothing shows until the server has answered: never a default or a draft.
      loaded.current = true
      setValues(applyDraft(fresh, readDraft(sessionStore(), settings.data.shopId), settings.data.version))
      return
    }
    setValues((current) => (!current || !before ? fresh : sent ? afterSave(current, before, sent, fresh) : rebase(current, before, fresh)))
  }, [settings.data?.values]) // eslint-disable-line react-hooks/exhaustive-deps
  // Every unsaved edit is kept for a reload, with the version it was made on; saving or discarding clears it.
  useEffect(() => {
    if (!settings.data || !values) return
    writeDraft(sessionStore(), draftOf(values, settings.data.values, settings.data.version), settings.data.shopId)
  }, [values, settings.data])
  // The server's settings again (a plan change, the page back in view). A save that starts meanwhile has the newer
  // values, so a read already on its way is dropped rather than painted over the save.
  const refreshes = useRef(0)
  const setSettings = settings.setData
  const reloadSettings = useCallback(async () => {
    const ticket = ++refreshes.current
    try {
      const next = await api<ApiSettings>(path)
      if (ticket !== refreshes.current) return
      if (next.csrf) setCsrf(next.csrf)
      setSettings(next)
    } catch {
      // Couldn't read them: the page keeps what it has.
    }
  }, [setSettings, path])
  // Back in view (another tab, the phone unlocked, a page restored from the back-forward cache): the server's
  // settings again, so a page left open never shows, or saves on top of, what was true when it loaded (walk 12).
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === "visible" && !savingNow.current) void reloadSettings() }
    const restored = (event: PageTransitionEvent) => { if (event.persisted) refresh() }
    document.addEventListener("visibilitychange", refresh)
    window.addEventListener("pageshow", restored)
    return () => { document.removeEventListener("visibilitychange", refresh); window.removeEventListener("pageshow", restored) }
  }, [reloadSettings])

  const context = useMemo<SettingsContextValue | null>(() => {
    if (!settings.data || !values) return null
    const saved = settings.data.values
    const text = (name: string) => String(values[name] ?? "")
    const set = (name: string, value: string | boolean) => setValues((current) => ({ ...(current ?? {}), [name]: value }))
    return {
      settings: settings.data,
      values,
      text,
      flag: (name) => values[name] === true,
      set,
      bind: (name) => ({ name, value: text(name), onChange: (event) => set(name, event.target.value) }),
      // Only a real difference from what was loaded: the same words in another order is no change (walk 12).
      dirty: Object.keys(values).some((key) => !sameValue(key, values[key], saved[key])),
      discard: () => setValues(saved),
      saving,
      save: async () => {
        // Only what the owner changed, with what each was: never the whole form (walk 12: a Days off save sent the
        // page's old "every call" with it and undid the owner's "ring first").
        const changes = settingsChanges(values, saved)
        if (!changes) { setValues(saved); return true }
        setSaving(true)
        savingNow.current = true
        refreshes.current++
        try {
          const next = await api<ApiSettings>("/api/app/settings", { method: "PUT", body: { ...changes.fields, changedFrom: changes.changedFrom, version: settings.data!.version } })
          justSent.current = changes.fields
          settings.setData(next)
          await reloadDashboard()
          toast.success("Saved.")
          return true
        } catch (error) {
          toast.error(error instanceof Error ? error.message : "That didn’t save. Please try again.")
          return false
        } finally {
          savingNow.current = false
          setSaving(false)
        }
      },
      reload: async () => { await reloadSettings(); await reloadDashboard() },
      urgentBusy,
      toggleUrgentCalls,
      // Functional updates: a patch that lands late (a clip saving) never puts back older settings.
      patchSettings: (patch) => settings.setData((current) => (current ? patch(current) : current)),
      saveField: (name, value) => {
        // One at a time, in order: the second of two switches flipped at once says what the first one saved.
        const run = async (): Promise<string | null> => {
          try {
            const from = (latestSaved.current ?? saved)[name]
            refreshes.current++
            const next = await api<ApiSettings>("/api/app/settings", { method: "PUT", body: { [name]: value, ...(from === undefined ? {} : { changedFrom: { [name]: from } }) } })
            latestSaved.current = next.values
            // This field shows as saved; every other unsaved edit stays, on top of anything saved elsewhere meanwhile.
            justSent.current = { ...justSent.current, [name]: value }
            settings.setData(next)
            return null
          } catch (error) {
            return error instanceof Error ? error.message : "That didn’t save. Please try again."
          }
        }
        const result = fieldSaves.current.then(run, run)
        fieldSaves.current = result
        return result
      },
      markSaved: (name, savedValue, local, patch) => {
        keepEdits.current = true
        settings.setData((current) => {
          if (!current) return current
          const next = { ...current, values: { ...current.values, [name]: savedValue } }
          return patch ? patch(next) : next
        })
        set(name, local)
      },
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, values, saving, reloadDashboard, reloadSettings, urgentBusy])
  return { settings, context }
}

/** /app/settings and /app/settings/:section. The form state lives here, so moving between pages never loses an edit. */
export function SettingsArea() {
  const { dashboard } = useMode()
  const sectionId = useParams()["*"]?.replace(/\/$/, "") || undefined
  const wide = useMediaQuery("(min-width: 1024px)")
  const { settings, context } = useSettingsState()
  const section = SECTIONS.find((item) => item.id === sectionId) ?? null
  const dirty = context?.dirty ?? false

  // Team lives on its own page; an old /app/settings/team link lands there too (walk 11-26, leftover e).
  if (sectionId === "team") return <Navigate to={settingsPageHref("team")} replace />
  if (sectionId && !section) return <Navigate to={ALIASES[sectionId] ? `/app/settings/${ALIASES[sectionId]}` : "/app/settings"} replace />
  // A computer always shows a page next to the menu; a phone shows the list first.
  if (!sectionId && wide) return <Navigate to="/app/settings/business" replace />

  const body = settings.error ? <p className="rounded-xl border bg-card p-4">{settings.error}</p>
    : !context ? <div className="grid gap-3">{[0, 1, 2, 3].map((key) => <Skeleton key={key} className="h-14 w-full rounded-xl" />)}</div>
    : section ? <SectionPage section={section} /> : <SettingsIndex />
  return (
    <AppShell
      title={section && !wide ? section.title : "Settings"}
      // Phone: the page's one grey line sits under its title, like Calls, Jobs and Calendar (a computer has it in the sticky header).
      subtitle={section && !wide ? section.description : undefined}
      back={section ? { to: "/app/settings", label: "Settings" } : undefined}
    >
      {/* Wide screens: the pages are listed under Settings in the side menu, so the chosen page has the full width. */}
      <SettingsContext.Provider value={context}>
        {/* Before the card: setup's step 2 links here to fix the shop name or mobile, so the way back is right here
            (walk 12: no way back to the card step). */}
        {dashboard?.needsCard && <Link to="/app/start" className="mb-4 inline-flex min-h-11 items-center text-[15px] font-semibold text-brand-ink underline underline-offset-4">Continue to your card</Link>}
        <div className="min-w-0">{body}</div>
        <LeaveGuard dirty={dirty} />
      </SettingsContext.Provider>
    </AppShell>
  )
}

/**
 * Leaving Settings with unsaved changes (the menu, the drawer, Back, a call link) asks first: Save, Discard or Stay.
 * Moving between settings pages never asks: the edit travels with them. A reload or closing the tab gets the
 * browser's own "Leave site?".
 */
function LeaveGuard({ dirty }: { dirty: boolean }) {
  const context = useContext(SettingsContext)
  const blocker = useBlocker(({ nextLocation }) => dirty && leavesSettings(nextLocation))
  useEffect(() => {
    if (!dirty) return
    const hold = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = "" }
    window.addEventListener("beforeunload", hold)
    return () => window.removeEventListener("beforeunload", hold)
  }, [dirty])
  // Saved or discarded while the question was up (the dialog's Save and Discard included): nothing is left to lose, so go.
  // This is the only place that moves on: a second proceed (from a button as well) throws in React Router.
  useEffect(() => { if (blocker.state === "blocked" && !dirty) blocker.proceed() }, [blocker, dirty])
  // The blocker as it is now, not as it was when Save was tapped: Stay may have closed the question mid-save.
  const latest = useRef(blocker)
  useEffect(() => { latest.current = blocker }, [blocker])
  if (!context) return null
  const { save, saving, discard } = context
  return (
    <AlertDialog open={blocker.state === "blocked"} onOpenChange={(open) => { if (!open && blocker.state === "blocked") blocker.reset() }}>
      {/* Stay: back to the page, not to a menu row that closed with the drawer. */}
      <AlertDialogContent onCloseAutoFocus={() => requestAnimationFrame(() => { if (document.activeElement === document.body) document.getElementById("main")?.focus({ preventScroll: true }) })}>
        <AlertDialogHeader>
          <AlertDialogTitle>Leave without saving?</AlertDialogTitle>
          <AlertDialogDescription>Your changes aren’t saved yet.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Stay</AlertDialogCancel>
          <Button type="button" variant="outline" size="tap" disabled={saving} onClick={discard}>Discard</Button>
          <Button type="button" size="tap" disabled={saving} onClick={() => void save().then((saved) => { if (!saved && latest.current.state === "blocked") latest.current.reset?.() })}>{saving ? "Saving…" : "Save"}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** In the phone app: this phone's notifications, read again whenever the app comes back to the front. Else null. */
function usePhoneAlerts(): PhoneAlerts | null {
  const [state, setState] = useState<PhoneAlerts | null>(null)
  useEffect(() => {
    if (!isNativeApp()) return
    let live = true
    const check = () => void nativeAlertsState().then((next) => { if (live) setState(next) }).catch(() => { if (live) setState("off") })
    check()
    const visible = () => { if (document.visibilityState === "visible") check() }
    document.addEventListener("visibilitychange", visible)
    return () => { live = false; document.removeEventListener("visibilitychange", visible) }
  }, [])
  return state
}

/** Phone: one short list, each row with its current value, each opening its own page. */
function SettingsIndex() {
  const context = useSettings()
  const { dashboard } = useMode()
  const phoneAlerts = usePhoneAlerts()
  return (
    <div className="grid gap-5 lg:hidden">
      {context.dirty && <UnsavedBar />}
      <div className="divide-y overflow-hidden rounded-xl border bg-card">
        {SECTIONS.map((item) => (
          <Link key={item.id} to={settingsPageHref(item.id)} className="flex min-h-15 items-center gap-3 px-4 py-2.5 hover:bg-muted/50">
            <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-secondary text-brand-ink"><item.icon className="size-5" /></span>
            <span className="grid min-w-0 flex-1">
              <span className="text-base font-medium">{item.title}</span>
              {/* The saved value, never an unsaved draft. Two lines at most: "Ring my phone first (dial the new code)"
                  never loses its point to an ellipsis on a phone (walk 12). */}
              <span className="line-clamp-2 text-sm text-muted-foreground">{item.id === "alerts" && phoneAlerts ? alertsRowSummary(context.settings.integrations.ownerPhoneConfigured, phoneAlerts) : item.summary({ ...context, text: (name) => String(context.settings.values[name] ?? "") }, dashboard)}</span>
            </span>
            <ChevronRight className="size-5 shrink-0 text-muted-foreground" />
          </Link>
        ))}
      </div>
      {/* Signed in, Help and Privacy stay one tap away (they were only on the public site). */}
      <div className="divide-y overflow-hidden rounded-xl border bg-card" aria-label="Help and privacy">
        <a href="/support" className="flex min-h-15 items-center gap-3 px-4 py-2.5 hover:bg-muted/50">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-secondary text-brand-ink"><LifeBuoy className="size-5" /></span>
          <span className="grid min-w-0 flex-1"><span className="text-base font-medium">Help and support</span></span>
          <ChevronRight className="size-5 shrink-0 text-muted-foreground" />
        </a>
        <a href="/privacy" className="flex min-h-15 items-center gap-3 px-4 py-2.5 hover:bg-muted/50">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-secondary text-brand-ink"><ShieldCheck className="size-5" /></span>
          <span className="grid min-w-0 flex-1"><span className="text-base font-medium">Privacy notice</span></span>
          <ChevronRight className="size-5 shrink-0 text-muted-foreground" />
        </a>
      </div>
      <a href="/logout" className="flex min-h-14 items-center gap-3 rounded-xl border bg-card px-4 text-base font-medium"><LogOut className="size-5" />Sign out</a>
    </div>
  )
}

function UnsavedBar() {
  const { save, saving } = useSettings()
  return (
    <div className="flex min-h-14 items-center justify-between gap-3 rounded-xl bg-amber-50 px-4 py-2 text-[15px] text-amber-950 ring-1 ring-amber-200 ring-inset">
      <strong className="font-semibold">You have unsaved changes.</strong>
      <Button size="tap" disabled={saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</Button>
    </div>
  )
}

/**
 * True while a phone's keyboard is up: a text box has focus on a touch screen. The Save bar pinned to the bottom steps
 * aside then, so it never sits over the box being typed in (walk 12: it covered the field on an iPhone).
 */
function useKeyboardUp(): boolean {
  const [up, setUp] = useState(false)
  useEffect(() => {
    const touch = window.matchMedia?.("(pointer: coarse)").matches ?? false
    if (!touch) return
    const typing = (node: Element | null): boolean => node instanceof HTMLTextAreaElement
      || (node instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit", "reset", "range", "color", "file", "image", "hidden"].includes(node.type))
      || (node instanceof HTMLElement && node.isContentEditable)
    const update = () => setUp(typing(document.activeElement))
    // Focus moving from one box to the next passes through the page for a moment: read it once focus has landed.
    const later = () => requestAnimationFrame(update)
    document.addEventListener("focusin", update)
    document.addEventListener("focusout", later)
    return () => { document.removeEventListener("focusin", update); document.removeEventListener("focusout", later) }
  }, [])
  return up
}

/**
 * Save: on a computer it sits top right in the page's own sticky header, always in view and disabled until
 * something changes (Stripe and Vercel put it with the content it saves, never floating mid-screen).
 * On a phone it is a bar pinned to the bottom of the screen, shown only while something differs from what was
 * loaded, and out of the way while the keyboard is up.
 */
function SectionPage({ section }: { section: SectionDef }) {
  const { save, saving, dirty, discard } = useSettings()
  const keyboardUp = useKeyboardUp()
  const location = useLocation()
  useEffect(() => { window.scrollTo(0, 0) }, [location.pathname])
  const saveButton = (className?: string) => dirty || saving
    ? <Button size="tap" type="submit" className={cn("min-w-36", className)} disabled={saving}>{saving ? "Saving…" : "Save changes"}</Button>
    : <span className={cn("inline-flex h-12 min-w-36 items-center justify-center gap-1.5 text-[15px] font-medium text-muted-foreground lg:pointer-fine:h-11", className)}><Check className="size-4" />All changes saved</span>
  const body = (
    <>
      <header className="sticky top-0 z-10 -mx-1 hidden items-center justify-between gap-6 border-b bg-card px-1 py-3 lg:flex">
        <div className="grid gap-0.5">
          <h2 className="text-[22px] font-semibold tracking-tight">{section.title}</h2>
          <p className="text-[15px] text-muted-foreground">{section.description}</p>
        </div>
        {section.form && (
          <div className="flex shrink-0 items-center gap-2">
            {dirty && <Button type="button" variant="ghost" size="tap" onClick={discard}>Discard</Button>}
            {saveButton()}
          </div>
        )}
      </header>
      <div className="grid divide-y">{section.render()}</div>
    </>
  )
  if (!section.form) return <div className="grid max-w-3xl gap-2">{body}</div>
  return (
    <form className="grid max-w-3xl gap-2" onSubmit={(event) => { event.preventDefault(); void save() }}>
      {body}
      {dirty && !keyboardUp && (
        // Flush with the bottom of the screen: it takes the page's bottom padding, so no empty band shows under it.
        <div className="sticky bottom-0 z-10 -mx-4 -mb-[calc(2.5rem+env(safe-area-inset-bottom))] flex items-center gap-3 border-t bg-card px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] lg:hidden">
          <Button type="button" variant="outline" size="tap" className="flex-1" onClick={discard}>Discard</Button>
          {saveButton("flex-[2]")}
        </div>
      )}
    </form>
  )
}
