import { useEffect, useMemo } from "react"
import { createBrowserRouter, Navigate, Route, RouterProvider, Routes, useLocation } from "react-router-dom"
import { Toaster } from "@/components/ui/sonner"
import { OutcomeDialogHost } from "@/components/app/outcome-dialog"
import { MapsChooserHost } from "@/components/app/maps-chooser"
import { TextUnavailableHost } from "@/components/app/text-unavailable"
import { OfflineBanner } from "@/components/app/offline-banner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Skeleton } from "@/components/ui/skeleton"
import { AppShell, type BackLink } from "@/components/app/shell"
import { CalendarHeaderActions, CalendarPage } from "@/pages/calendar"
import { CallPage } from "@/pages/call"
import { JobsPage } from "@/pages/jobs"
import { SettingsArea } from "@/pages/settings"
import { SheetArea } from "@/pages/sheet"
import { StartPage } from "@/pages/start"
import { TeamPage } from "@/pages/team"
import { TodayPage } from "@/pages/today"
import { useApi } from "@/lib/api"
import { identifyOwner } from "@/lib/analytics"
import { ModeContext, useMediaQuery, type AppMode } from "@/lib/mode"
import { callBack } from "@/lib/nav"
import { isNativeApp, nativePlatform, refreshNativeAlerts, startNativeApp } from "@/lib/native"
import { readSheetMode, sheetPageOfPath, sheetRedirect } from "@/lib/sheet-mode"
import { startMoneyReturns } from "@/lib/handoff"
import type { ApiDashboard } from "@/lib/types"

/**
 * Screens that show callers' names, numbers, addresses, transcripts or recordings are
 * `ph-no-capture`: session replay records a blank box and autocapture ignores them.
 */
function Screen({ title, subtitle, actions, children, callerData = true, back, hideTitle }: { title: string; subtitle?: string; actions?: React.ReactNode; children: React.ReactNode; callerData?: boolean; back?: BackLink; hideTitle?: boolean }) {
  return <AppShell title={title} subtitle={subtitle} actions={actions} back={back} hideTitle={hideTitle}>{callerData ? <div className="ph-no-capture">{children}</div> : children}</AppShell>
}

/** A call's own screen: its "‹ Jobs" / "‹ Calls" goes back to the list that opened it, or to Calls. */
function CallScreen({ base }: { base: "/app" | "/demo" }) {
  const location = useLocation()
  return <Screen title="Call" back={callBack({ key: location.key, state: location.state, base })} hideTitle><CallPage /></Screen>
}

function Loading() {
  return (
    <div className="grid gap-4">
      <Skeleton className="h-[84px] rounded-xl" />
      {[0, 1].map((key) => <Skeleton key={key} className="h-40 rounded-xl" />)}
    </div>
  )
}

function Workspace({ base }: { base: "/app" | "/demo" }) {
  const preview = base === "/demo"
  const location = useLocation()
  // The iPhone app's billing page reads its own small model (/api/app/sheet's `dashboard`), never the owner dashboard:
  // a billing session can't read that (src/http/app.ts billingSheetModel).
  const onSheet = !preview && sheetPageOfPath(location.pathname) !== null
  const loaded = useApi<ApiDashboard & { dashboard?: ApiDashboard }>(preview ? "/api/demo/dashboard" : onSheet ? "/api/app/sheet" : "/api/app/dashboard")
  const dashboard = { data: onSheet ? loaded.data?.dashboard ?? null : loaded.data, error: loaded.error, reload: loaded.reload }
  const member = dashboard.data?.viewer.role === "member"
  const mode = useMemo<AppMode>(() => ({ base, preview, member, dashboard: dashboard.data, reload: dashboard.reload }), [base, preview, member, dashboard.data, dashboard.reload])
  useEffect(() => identifyOwner(dashboard.data?.analytics), [dashboard.data?.analytics])
  // The phone app: an alert that arrives while it's open, or coming back to it, shows the new calls.
  const reloadDashboard = dashboard.reload
  useEffect(() => {
    if (!isNativeApp()) return
    const refresh = () => void reloadDashboard()
    window.addEventListener("otto:refresh", refresh)
    return () => window.removeEventListener("otto:refresh", refresh)
  }, [reloadDashboard])
  const platform = nativePlatform()
  const nativeAlerts = !preview && platform !== null && dashboard.data?.push?.native?.[platform] === true
  useEffect(() => { if (nativeAlerts) void refreshNativeAlerts() }, [nativeAlerts])
  const ready = (node: React.ReactNode) => (dashboard.data ? node : dashboard.error ? <p className="rounded-xl border bg-card p-4">{dashboard.error}</p> : <Loading />)
  // Walk 11-30: a brand-new signup that hasn't paid goes to the card step, never the dashboard (the server
  // redirects a fresh page load; this covers moves inside the app). Settings stays open: the mobile lives there.
  // The server decides who that is: a lapsed shop (past due, canceled) or one set up by hand is not sent there,
  // so it sees its calls and "Paused for billing".
  // The iPhone app's billing sheet (lib/sheet-mode.ts): its one page, alone, whatever link inside it was followed.
  // Decided by the server's answer only; until it comes, a sheet address shows nothing of the app.
  if (!preview) {
    const sheet = readSheetMode(dashboard.data?.sheet)
    if (!dashboard.data && sheetPageOfPath(location.pathname)) {
      return <div className="grid min-h-dvh place-items-center p-6 text-center text-[15px] text-muted-foreground">{dashboard.error ?? "Loading…"}</div>
    }
    const away = dashboard.data ? sheetRedirect(location.pathname, location.search, sheet) : null
    if (away) return <Navigate to={away} replace />
    if (sheet) return <ModeContext.Provider value={mode}><SheetArea sheet={sheet} /></ModeContext.Provider>
  }
  const needsCard = !preview && !member && dashboard.data?.needsCard === true
  if (needsCard && !/^\/app\/(?:start|settings)(?:\/|$)/.test(location.pathname)) return <Navigate to="/app/start" replace />
  return (
    <ModeContext.Provider value={mode}>
      <Routes>
        <Route index element={<Screen title="Calls" subtitle="Who called, and who’s waiting on you.">{ready(<TodayPage />)}</Screen>} />
        {/* "Calls" is the home screen; /calls is an alias so a typed or shared link lands there too. */}
        <Route path="calls" element={<Navigate to={base} replace />} />
        {!preview && <Route path="start" element={dashboard.data ? <StartPage /> : <div className="mx-auto max-w-xl p-4">{ready(null)}</div>} />}
        <Route path="jobs" element={<Screen title="Jobs" subtitle="Every job from your calls, by where it stands.">{ready(<JobsPage />)}</Screen>} />
        <Route path="calendar" element={<Screen title="Calendar" subtitle="Booked visits and times callers asked for." actions={<CalendarHeaderActions />}>{ready(<CalendarPage />)}</Screen>} />
        <Route path="calls/:id" element={<CallScreen base={base} />} />
        {/* Team: the owner reaches it from the Settings group (its back goes to Settings); a teammate from the menu. */}
        {!preview && <Route path="team" element={<Screen title="Team" subtitle="Who works your calls, and who takes booked jobs." callerData={false} back={member ? undefined : { to: `${base}/settings`, label: "Settings" }}>{ready(<TeamPage />)}</Screen>} />}
        {/* One route for the whole settings area, so an unsaved edit survives moving between its pages. */}
        {/* Team members never see Settings: a typed or old link goes home (the server refuses them too). */}
        {!preview && <Route path="settings/*" element={!dashboard.data ? <Screen title="Settings" callerData={false}>{ready(null)}</Screen> : member ? <Navigate to={base} replace /> : <SettingsArea />} />}
        <Route path="*" element={<Navigate to={base} replace />} />
      </Routes>
    </ModeContext.Provider>
  )
}

function Root() {
  const location = useLocation()
  if (location.pathname.startsWith("/demo")) return <Workspace base="/demo" />
  return <Workspace base="/app" />
}

function Layout() {
  // Phones and tablets: just under the top bar, where eyes are, never over its menu button. Computers: top right.
  const phone = useMediaQuery("(max-width: 1023px)")
  // Below the phone's top bar (56px), never over it: an Undo toast sat on the menu button (walk 12-03 re-check).
  const top = "calc(env(safe-area-inset-top) + 62px)"
  return (
    <TooltipProvider delayDuration={200}>
      <Routes>
        <Route path="/demo/*" element={<Root />} />
        <Route path="/app/*" element={<Root />} />
        <Route path="*" element={<Navigate to="/app" replace />} />
      </Routes>
      {/* Every Done asks what happened, in one place (walk 11-30). */}
      <OutcomeDialogHost />
      {/* The iPhone app's "which maps app" choice, the first time Map is tapped. */}
      {isNativeApp() && <MapsChooserHost />}
      {/* The iPhone app's Text where this device can't text: the draft, to copy. */}
      {isNativeApp() && <TextUnavailableHost />}
      {/* One toast host for the whole app, always at the top. One toast shows at a time, the newest: four undo toasts stacked over the header (walk 11-30). */}
      {/* On a phone it sits over the top bar, so it leaves quickly and can be swiped or closed to reach Back. */}
      {/* Walk 12-02: says so while Call Otto can't be reached; clears on the next answer. */}
      <OfflineBanner />
      <Toaster position={phone ? "top-center" : "top-right"} offset={phone ? { top, left: 12, right: 12 } : { top: 16, right: 24 }} mobileOffset={{ top, left: 8, right: 8 }} duration={phone ? 2500 : 4000} visibleToasts={1} richColors closeButton />
    </TooltipProvider>
  )
}

// A data router (not <BrowserRouter>), so Settings can hold the owner on the page while an edit is unsaved
// (useBlocker), including the browser's Back. The routes themselves are unchanged, below the one catch-all.
const router = createBrowserRouter([{ path: "*", element: <Layout /> }])

// The phone app: a tap on a call alert or an emailed call link opens that call (no-op in a browser).
startNativeApp((path) => void router.navigate(path))
// The iPhone app's Safari openings (checkout, billing): their return links and coming back by hand.
startMoneyReturns()

export default function App() {
  return <RouterProvider router={router} />
}
