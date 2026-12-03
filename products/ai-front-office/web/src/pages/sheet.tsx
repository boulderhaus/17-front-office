import { Skeleton } from "@/components/ui/skeleton"
import { Button } from "@/components/ui/button"
import { useMode } from "@/lib/mode"
import { SHEET_TITLES, sheetAccountLine, sheetDoneHref, type SheetMode } from "@/lib/sheet-mode"
import { SettingsContext, useSettingsState } from "./settings"
import { AddOnSheetSection, PlanSection } from "./settings-sections"

/**
 * The iPhone app's billing page (lib/sheet-mode.ts), in Safari: one page, nothing around it. Plan and billing (plan,
 * card, bills, cancel) or one add-on's card, under its title, whose account it is, and Done. No app header, menu, bell
 * or account, and no link into the rest of the app. Its data is the billing page's own (/api/app/sheet), never the
 * shop's settings.
 */
export function SheetArea({ sheet }: { sheet: SheetMode }) {
  const { settings, context } = useSettingsState("/api/app/sheet")
  const { dashboard } = useMode()
  const body = settings.error ? <p className="rounded-xl border bg-card p-4">{settings.error}</p>
    : !context ? <div className="grid gap-3 py-4">{[0, 1, 2].map((key) => <Skeleton key={key} className="h-24 w-full rounded-xl" />)}</div>
    : sheet.page === "billing" ? <PlanSection />
    : <AddOnSheetSection page={sheet.page} />
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="sticky top-0 z-20 flex min-h-14 items-center justify-between gap-3 border-b bg-background/95 px-4 pt-[env(safe-area-inset-top)] backdrop-blur supports-[backdrop-filter]:bg-background/80">
        <h1 className="text-lg font-semibold tracking-tight">{SHEET_TITLES[sheet.page]}</h1>
        {/* A plain link: the server ends this billing session and hands back to the app, which refreshes. */}
        <Button size="tap" className="min-w-20" asChild><a href={sheetDoneHref(sheet)}>Done</a></Button>
      </header>
      {/* Whose billing this is: a one-time link opened by someone else would show it here. */}
      <p className="mx-auto grid max-w-2xl gap-0.5 px-4 pt-3 text-sm text-muted-foreground">
        <span className="font-medium text-foreground">{sheetAccountLine(dashboard?.shop.businessName, sheet.email)}</span>
        <span>Not your account? Close this page.</span>
      </p>
      <main id="main" tabIndex={-1} className="mx-auto grid max-w-2xl px-4 pt-2 pb-[calc(2.5rem+env(safe-area-inset-bottom))] outline-none">
        <SettingsContext.Provider value={context}>
          <div className="grid divide-y">{body}</div>
        </SettingsContext.Provider>
      </main>
    </div>
  )
}
