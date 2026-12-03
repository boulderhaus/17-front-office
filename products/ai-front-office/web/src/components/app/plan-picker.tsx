import { useState, type ReactNode } from "react"
import { Switch } from "@/components/ui/switch"
import { ADDON_LINE, ADDON_NAME, money, perCall } from "@/lib/format"
import type { ApiPlan, PlanId } from "@/lib/types"
import { cn } from "@/lib/utils"
import { COUNT_NOTE } from "@/lib/usage-tile"

/** "$50.00": exact cents, for amounts that are charged (dialogs, totals that must match the button). */
export function cents(value: number): string {
  return `$${(value / 100).toFixed(2)}`
}

/** "Dec 26" in the shop's time zone. */
export function shortDay(iso: string, timezone: string): string {
  // A no-break space keeps "Dec 26" together at the end of a line.
  return new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "short", day: "numeric" }).format(new Date(iso)).replace(" ", "\u00a0")
}

/** The plan plus the add-on, monthly (mirrors monthlyCents in src/domain/plans.ts). */
export function monthlyOf(plan: ApiPlan, unlimited: boolean): number {
  return unlimited && plan.unlimited ? plan.unlimited.priceCents : plan.priceCents
}

/**
 * Solo, Team and Fleet, all in plain view: price, answered calls a month and about how many people.
 * A radio group of real buttons; the picked card has the dark border.
 */
/**
 * today: the card step (walk 11-30). Each card shows what is charged today (Stripe's quote, Unlimited included when
 * it's on), the regular price struck and "then $X/mo", the same number as the summary and the Pay button.
 */
export function PlanCards({ plans, picked, onPick, currentId, disabled, columns = false, compact = false, today }: { plans: ApiPlan[]; picked: PlanId; onPick: (id: PlanId) => void; currentId?: PlanId; disabled?: boolean; columns?: boolean; compact?: boolean; today?: { unlimited: boolean } }) {
  // Walk 13 (Plan and billing): one compact row per plan, the radio, the name, its calls and who it's for on one line,
  // and the price on the right. Same radio group, same picks.
  if (compact) {
    return (
      <div className="grid gap-2">
      <div className="grid gap-2" role="radiogroup" aria-label="Plans">
        {plans.map((plan) => {
          const on = picked === plan.id
          return (
            <button key={plan.id} type="button" role="radio" aria-checked={on} disabled={disabled} onClick={() => onPick(plan.id)}
              className={cn("flex min-h-14 items-center gap-3 rounded-xl border-2 bg-card px-3.5 py-2.5 text-left transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-60",
                on ? "border-brand-ink shadow-[0_2px_0_rgba(11,37,69,.18)]" : "border-border hover:border-brand-ink/40")}>
              <span aria-hidden className={cn("grid size-5 shrink-0 place-items-center rounded-full border-2", on ? "border-brand-ink" : "border-brand-ink/30")}>{on && <span className="size-2.5 rounded-full bg-brand-ink" />}</span>
              <span className="grid min-w-0 flex-1">
                <span className="flex items-center gap-2"><strong className="text-[16px] font-semibold">{plan.label}</strong>{currentId === plan.id && <span className="rounded-md bg-brand-yellow px-1.5 py-px text-[12px] font-semibold text-brand-ink">Current</span>}</span>
                <span className="flex flex-wrap gap-x-1 text-[14px] text-muted-foreground"><span className="whitespace-nowrap"><span className="tabular font-semibold text-brand-ink">{plan.includedCalls.toLocaleString("en-US")}</span> calls ·</span><span className="whitespace-nowrap">{plan.who}</span></span>
              </span>
              <span className="tabular shrink-0 text-[17px] font-semibold whitespace-nowrap">{money(plan.priceCents)}<small className="text-[13px] font-medium text-muted-foreground">/mo</small></span>
            </button>
          )
        })}
      </div>
      <p className="pl-1 text-[13px] text-muted-foreground text-pretty">{COUNT_NOTE}</p>
      </div>
    )
  }
  return (
    <div className="grid gap-2">
    <div className={cn("grid gap-2.5", columns && "lg:grid-cols-3")} role="radiogroup" aria-label="Plans">
      {plans.map((plan) => {
        const on = picked === plan.id
        const quote = today ? (today.unlimited && plan.unlimited ? plan.unlimited.quote : plan.quote) : null
        const price = quote && quote.todayCents > 0
          ? (
            <span className="grid justify-items-end text-right">
              <span className="flex items-baseline gap-1.5 whitespace-nowrap"><span className="tabular text-[18px] font-semibold">{money(quote.todayCents)}</span>{quote.strikeCents ? <s className="tabular text-[14px] text-muted-foreground"><span className="sr-only">Regular price </span>{money(quote.strikeCents)}</s> : null}</span>
              {quote.todayCents < quote.monthlyCents && <small className="tabular text-[13px] font-medium whitespace-nowrap text-muted-foreground">then {money(quote.monthlyCents)}/mo</small>}
            </span>
          )
          : <span className="tabular text-[18px] font-semibold whitespace-nowrap">{money(plan.priceCents)}<small className="text-[13px] font-medium text-muted-foreground">/mo</small></span>
        return (
          <button key={plan.id} type="button" role="radio" aria-checked={on} disabled={disabled} onClick={() => onPick(plan.id)}
            className={cn("grid min-h-11 content-start gap-1 rounded-xl border-2 bg-card px-4 py-3 text-left transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-60",
              on ? "border-brand-ink shadow-[0_2px_0_rgba(11,37,69,.18)]" : "border-border hover:border-brand-ink/40")}>
            <span className={cn("flex justify-between gap-3", today ? "items-start" : "items-center")}>
              <span className="flex items-center gap-2.5">
                <span aria-hidden className={cn("grid size-5 shrink-0 place-items-center rounded-full border-2", on ? "border-brand-ink" : "border-brand-ink/30")}>{on && <span className="size-2.5 rounded-full bg-brand-ink" />}</span>
                <strong className="text-[17px] font-semibold">{plan.label}</strong>
                {currentId === plan.id && <span className="rounded-md bg-brand-yellow px-2 py-0.5 text-[13px] font-semibold text-brand-ink">Current</span>}
              </span>
              <span className={cn(columns && "lg:hidden")}>{price}</span>
            </span>
            {columns && <span className="hidden pl-7.5 lg:block">{price}</span>}
            <span className="grid pl-7.5 text-[15px] text-muted-foreground">
              {/* With the add-on on (card step), the calls it gives: 3× the plan's, the same number its switch names. */}
              <span className="whitespace-nowrap"><span className="tabular font-semibold text-brand-ink">{(today?.unlimited && plan.unlimited ? plan.unlimited.fairUseCalls : plan.includedCalls).toLocaleString("en-US")}</span> {columns ? "calls a month" : "answered calls a month"}</span>
              <span>{plan.who}</span>
            </span>
          </button>
        )
      })}
    </div>
    <p className="pl-1 text-[14px] text-muted-foreground text-pretty">{COUNT_NOTE}</p>
    </div>
  )
}

/**
 * The add-on (Busy season boost; walk 12 renamed it from Unlimited, since it has a cap, and walk 13 renamed it again):
 * a box under the plans, with a real switch, its price, "3× your monthly calls" and one plain line that names the cap
 * and what comes past it.
 */
export function UnlimitedAddOn({ plan, checked, onCheckedChange, id, disabled }: { plan: ApiPlan; checked: boolean; onCheckedChange: (on: boolean) => void; id: string; disabled?: boolean }) {
  if (!plan.unlimited) return null
  return (
    <div className={cn("grid gap-1 rounded-xl border-2 border-dashed px-4 py-3 transition-colors", checked ? "border-brand-ink bg-brand-yellow/15" : "border-brand-ink/25")}>
      <span className="text-[12px] font-semibold tracking-wide text-muted-foreground uppercase">Optional</span>
      <label htmlFor={id} className="flex min-h-11 cursor-pointer items-center justify-between gap-3">
        <span className="flex items-center gap-3 text-[16px] font-semibold">
          <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} aria-describedby={`${id}-hint`} />
          <span className="grid leading-tight">{ADDON_NAME}<span className="text-[14px] font-medium text-muted-foreground">{ADDON_LINE}</span></span>
        </span>
        <span className="tabular text-[16px] font-semibold whitespace-nowrap">+{money(plan.unlimited.addOnCents)}/mo</span>
      </label>
      <span id={`${id}-hint`} className="text-[14px] text-balance text-muted-foreground">{plan.unlimited.fairUseCalls.toLocaleString("en-US")} calls a month with no extra charges. Past that, {perCall(plan.overageCentsPerCall)} each.</span>
    </div>
  )
}

/** "Solo with Busy season boost": a plan and its add-on, in the words every screen uses. */
export function planName(plan: Pick<ApiPlan, "label" | "unlimited">, unlimited: boolean): string {
  return unlimited && plan.unlimited ? `${plan.label} with ${ADDON_NAME}` : plan.label
}

/**
 * The card step's plan (walk 12: the plan was picked on the shop screen, then all three cards and the switch showed
 * again here, so it was chosen twice). The pick from the shop screen shows as one line with Change; Change opens
 * the same cards and switch, for an owner who wants another plan before paying.
 */
export function PlanChoice({ plans, picked, onPick, unlimited, onUnlimited }: { plans: ApiPlan[]; picked: PlanId; onPick: (id: PlanId) => void; unlimited: boolean; onUnlimited: (on: boolean) => void }) {
  const [open, setOpen] = useState(false)
  const plan = plans.find((item) => item.id === picked) ?? null
  if (!plan) return null
  const withAddOn = Boolean(unlimited && plan.unlimited)
  if (!open) {
    const calls = withAddOn && plan.unlimited ? plan.unlimited.fairUseCalls : plan.includedCalls
    return (
      <div className="flex items-center justify-between gap-3 rounded-xl border-2 border-brand-ink bg-card px-4 py-3">
        <span className="grid min-w-0 gap-0.5">
          <span className="text-[13px] font-semibold text-muted-foreground">Your plan</span>
          <strong className="text-[17px] font-semibold text-balance">{planName(plan, withAddOn)}</strong>
          <span className="text-[15px] text-muted-foreground"><span className="tabular font-semibold text-brand-ink">{calls.toLocaleString("en-US")}</span> answered calls a month, then {perCall(plan.overageCentsPerCall)} each</span>
          <span className="text-[13px] text-muted-foreground text-pretty">{COUNT_NOTE}</span>
        </span>
        {plans.length > 1 || plan.unlimited
          ? <button type="button" aria-expanded={false} onClick={() => setOpen(true)} className="inline-flex min-h-11 shrink-0 items-center rounded-md px-2 text-[15px] font-semibold text-brand-ink underline underline-offset-4 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">Change</button>
          : null}
      </div>
    )
  }
  return (
    <>
      <PlanCards plans={plans} picked={picked} onPick={onPick} today={{ unlimited }} />
      {!withAddOn && <p className="-mt-1 pl-1 text-[14px] text-muted-foreground">Extra calls {perCall(plan.overageCentsPerCall)} each.</p>}
      {plan.unlimited && <UnlimitedAddOn id="card-unlimited" plan={plan} checked={unlimited} onCheckedChange={onUnlimited} />}
    </>
  )
}

/**
 * The one price summary. Pinned (Plan and billing): at the bottom of the screen above its button on a phone and in
 * the same spot on a computer. Not pinned (setup's card step, iPhone walk 12-03: a pinned bar over a scrolling page
 * read as "two parallaxes"): a box in the page's own flow. Either way: the big number, the full price struck through beside it, and one line under it. It changes with
 * every pick; the button lives inside it, so the two can never disagree.
 */
export function PriceSummary({ label, big, struck, line, children, live = true, pinned = true }: { label: ReactNode; big: ReactNode; struck?: string | null; line: ReactNode; children?: ReactNode; live?: boolean; pinned?: boolean }) {
  return (
    <div className={cn(pinned
      ? "sticky bottom-0 z-10 -mx-4 border-t-2 border-brand-ink/10 bg-brand-paper/95 px-4 pt-3 pb-[max(12px,env(safe-area-inset-bottom))] backdrop-blur md:bottom-4 md:mx-0 md:rounded-xl md:border-2 md:border-brand-ink/15 md:bg-card md:px-5 md:py-4 md:backdrop-blur-none"
      // In the page's own flow (setup's card step): one scroll, the total and its button in one box.
      : "rounded-xl border-2 border-brand-ink/15 bg-card px-4 py-4 md:px-5")} data-pinned={pinned}>
      <div className="mx-auto grid max-w-xl gap-3 md:max-w-none md:grid-cols-[1fr_auto] md:items-center md:gap-6">
        <div className="grid gap-0.5" aria-live={live ? "polite" : undefined}>
          <span className="text-[13px] font-semibold text-muted-foreground">{label}</span>
          <span className="flex flex-wrap items-baseline gap-x-2.5">
            <strong className="tabular text-[32px] leading-none font-semibold tracking-tight">{big}</strong>
            {struck && <s className="tabular text-[18px] font-medium text-muted-foreground decoration-2">{struck}</s>}
          </span>
          <span className="text-[15px] font-medium text-pretty text-brand-ink">{line}</span>
        </div>
        {children}
      </div>
    </div>
  )
}
