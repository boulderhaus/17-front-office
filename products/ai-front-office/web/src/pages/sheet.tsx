import { Skeleton } from "@/components/ui/skeleton"
import { Button } from "@/components/ui/button"
import { SHEET_TITLES, sheetDoneHref, type SheetMode } from "@/lib/sheet-mode"
import { SettingsContext, useSettingsState } from "./settings"
import { AddOnSheetSection, PlanSection } from "./settings-sections"

/**
 * The iPhone app's billing sheet (lib/sheet-mode.ts): one page, nothing around it. Plan and billing (plan, card, bills,
 * cancel) or one add-on's card, under its title and Done. No app header, menu, bell or account, and no link into the
 * rest of the app: the owner is in the app already, behind this sheet.
 */
export function SheetArea({ sheet }: { sheet: SheetMode }) {
  const { settings, context } = useSettingsState()
  const body = settings.error ? <p className="rounded-xl border bg-card p-4">{settings.error}</p>
    : !context ? <div className="grid gap-3 py-4">{[0, 1, 2].map((key) => <Skeleton key={key} className="h-24 w-full rounded-xl" />)}</div>
    : sheet.page === "billing" ? <PlanSection />
    : <AddOnSheetSection page={sheet.page} />
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="sticky top-0 z-20 flex min-h-14 items-center justify-between gap-3 border-b bg-background/95 px-4 pt-[env(safe-area-inset-top)] backdrop-blur supports-[backdrop-filter]:bg-background/80">
        <h1 className="text-lg font-semibold tracking-tight">{SHEET_TITLES[sheet.page]}</h1>
        {/* A plain link: the server's return page sends the sheet back to the app, which closes it and refreshes. */}
        <Button size="tap" className="min-w-20" asChild><a href={sheetDoneHref(sheet)}>Done</a></Button>
      </header>
      <main id="main" tabIndex={-1} className="mx-auto grid max-w-2xl px-4 pt-2 pb-[calc(2.5rem+env(safe-area-inset-bottom))] outline-none">
        <SettingsContext.Provider value={context}>
          <div className="grid divide-y">{body}</div>
        </SettingsContext.Provider>
      </main>
    </div>
  )
}
