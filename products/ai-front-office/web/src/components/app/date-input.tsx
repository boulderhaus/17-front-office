import type * as React from "react"
import { CalendarDays } from "lucide-react"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"

/**
 * iPhone draws a date or time box at its own width and ignores the column it sits in, so a Day and Time pair spilled
 * out of its card (walk 13). Without the native look (appearance-none) and with no minimum width, each box fits its
 * column; the value sits at the left like any other field.
 */
export const PICKER_BOX = "block w-full min-w-0 appearance-none [&::-webkit-date-and-time-value]:text-left [&::-webkit-date-and-time-value]:min-h-[1.5em]"

/**
 * A date box that says what it wants while empty: iPhone shows an empty date field as a blank white box (walk 11-26),
 * so "Pick a day" and a calendar sit inside it until a day is picked. The phone's own picker opens on tap.
 */
export function DateInput({ className, value, ...props }: React.ComponentProps<"input">) {
  return (
    <span className="relative block min-w-0">
      {/* Chrome's own calendar button is stretched over the box (invisible), so a click anywhere opens the picker. */}
      <Input type="date" className={cn("peer relative", PICKER_BOX, "[&::-webkit-calendar-picker-indicator]:absolute [&::-webkit-calendar-picker-indicator]:inset-0 [&::-webkit-calendar-picker-indicator]:size-full [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-0", className, !value && "text-transparent focus:text-foreground")} value={value} {...props} />
      {!value && <span aria-hidden className="pointer-events-none absolute inset-y-0 left-3.5 flex items-center text-base text-muted-foreground peer-focus:hidden">Pick a day</span>}
      <CalendarDays aria-hidden className="pointer-events-none absolute top-1/2 right-3.5 size-5 -translate-y-1/2 text-muted-foreground" />
    </span>
  )
}

