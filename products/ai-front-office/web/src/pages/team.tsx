import { useEffect, useState, type ReactNode } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { CalendarDays, Check, Copy, Loader2, MailCheck, UserPlus } from "lucide-react"
import { toast } from "sonner"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { ToneBadge } from "@/components/app/bits"
import { api, useApi } from "@/lib/api"
import { useMode } from "@/lib/mode"
import { JUMP } from "@/lib/nav"
import { initials, personLabel } from "@/lib/team"
import { cn } from "@/lib/utils"
import { isNativeApp } from "@/lib/native"
import { CALENDAR_IN_BROWSER, CALENDAR_RECONNECT_IN_BROWSER } from "@/lib/calendar-connect"

interface TeamData {
  csrf: string
  role: "owner" | "member"
  emailConfirmed: boolean
  emailEnabled: boolean
  calendarConnected: boolean
  inRotation: boolean
  /** A teammate's own hours (they have no Settings); null for the owner, whose hours are Settings › Hours. */
  hours: { weekdayStart: string; weekdayEnd: string; weekends: boolean } | null
  timezone: string
  people: Array<{ id: string; name: string; email?: string | null; role: "owner" | "member"; active: boolean; you: boolean }>
  /** Invitations not yet accepted (owner only). */
  invites?: PendingInvite[]
}
interface PendingInvite { email: string; expiresAt: string; emailedAt: string | null }

/** Same widths as Settings: full on a phone, one width on a computer. */
const ACTION = "w-full sm:w-60"
const FIELD = "h-12 bg-card text-[17px] font-medium"

/**
 * Team: a page of the owner app like every other (same shell, same parts). Who is in the shop, whether you take
 * booked jobs on your calendar, and inviting someone. The owner's hours are set once, in Hours and Google Calendar.
 */
export function TeamPage() {
  const team = useApi<TeamData>("/api/app/team")
  useConfirmResult()
  if (team.error && !team.data) return <p className="rounded-xl border bg-card p-4 text-[15px]">{team.error}</p>
  if (!team.data) return <div className="grid max-w-3xl gap-4"><Skeleton className="h-28 rounded-xl" /><Skeleton className="h-40 rounded-xl" /></div>
  const data = team.data
  const reload = () => void team.reload()
  return (
    <div className="grid max-w-3xl grid-cols-[minmax(0,1fr)] gap-8">
      {/* A shop with no teammates yet: the owner's calendar is the only one, so there is no switch to show. */}
      <You data={data} onSaved={reload} alone={data.role === "owner" && data.people.filter((person) => person.active).length <= 1 && data.inRotation} />
      {data.role === "owner" && <People data={data} onChanged={reload} />}
      {data.role === "owner" && <Invite data={data} onInvited={reload} />}
    </div>
  )
}

/** Back from the "Confirm my email" link: say how it went once, then drop it from the address. */
function useConfirmResult() {
  const [params, setParams] = useSearchParams()
  const result = params.get("confirm")
  useEffect(() => {
    if (!result) return
    if (result === "done") toast.success("Email confirmed. You can invite people now.")
    else toast.error("That link expired or was already used. Tap Confirm my email again.")
    setParams({}, { replace: true })
  }, [result, setParams])
}

/** "America/New_York" → "Eastern Time", as people say it. */
function zoneName(zone: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longGeneric" }).formatToParts(new Date()).find((part) => part.type === "timeZoneName")?.value ?? zone
  } catch {
    return zone.replace(/_/g, " ")
  }
}

function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3">
      <div className="flex min-h-9 items-center justify-between gap-3">
        <h2 className="text-[17px] font-semibold tracking-tight">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  )
}

/** Your calendar and whether booked jobs land on it. */
function You({ data, onSaved, alone }: { data: TeamData; onSaved: () => void; alone: boolean }) {
  const { base } = useMode()
  const [busy, setBusy] = useState(false)
  const [hours, setHours] = useState(data.hours)
  const member = data.role === "member"
  const on = data.inRotation && data.calendarConnected
  // The switch saves only itself (with the hours already saved); Save my hours saves the hours with the switch as shown.
  const save = async (enabled: boolean, next: TeamData["hours"]) => {
    setBusy(true)
    try {
      await api("/api/app/team/rotation", { method: "POST", body: { enabled, ...(member && next ? { start: next.weekdayStart, end: next.weekdayEnd, weekends: next.weekends } : {}) } })
      toast.success(enabled === on ? "Hours saved." : enabled ? "Booked jobs can go on your calendar." : "No booked jobs on your calendar.")
      onSaved()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "That didn’t save. Please try again.")
    } finally {
      setBusy(false)
    }
  }
  const changedHours = member && hours && data.hours && (hours.weekdayStart !== data.hours.weekdayStart || hours.weekdayEnd !== data.hours.weekdayEnd || hours.weekends !== data.hours.weekends)
  return (
    <Section title="You">
      <div className="divide-y overflow-hidden rounded-xl border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <span className="flex min-w-0 items-center gap-3">
            <CalendarDays className="size-5 shrink-0 text-muted-foreground" />
            <span className="grid">
              <strong className="text-[15px] font-semibold">Google Calendar</strong>
              <span className={cn("text-sm", data.calendarConnected ? "font-medium text-emerald-800" : "text-muted-foreground")}>{data.calendarConnected ? "Connected" : "Not connected"}</span>
            </span>
          </span>
          {/* The app can't finish Google's sign-in (lib/calendar-connect.ts), the owner's or a teammate's: it says where
              to connect instead, never a button that jumps elsewhere (walk 12-03: the owner's went to Hours). */}
          {isNativeApp() && (member || !data.calendarConnected)
            ? <p className="w-full rounded-md bg-secondary px-3 py-2.5 text-[15px] text-pretty">{data.calendarConnected ? CALENDAR_RECONNECT_IN_BROWSER : CALENDAR_IN_BROWSER}</p>
            : member
            ? <Button size="tap" variant={data.calendarConnected ? "outline" : "brand"} className={ACTION} asChild><a href="/app/integrations/google/start">{data.calendarConnected ? "Reconnect" : "Connect Google Calendar"}</a></Button>
            : !data.calendarConnected && <Button size="tap" variant="outline" className={ACTION} asChild><Link to={`${base}/settings/calendar`} state={JUMP}>Connect Google Calendar</Link></Button>}
          {member && <a href="/privacy#google-calendar" className="w-full text-sm text-muted-foreground underline underline-offset-2 hover:text-foreground">How we use your calendar</a>}
        </div>
        {!alone && <label htmlFor="rotation" className="flex min-h-16 cursor-pointer items-center justify-between gap-4 px-4 py-3">
          <span className="grid gap-0.5">
            <span className="text-[15px] font-semibold">Take booked jobs</span>
            <span className="text-sm text-muted-foreground">{data.calendarConnected ? "Otto books jobs into your open times." : "Connect Google Calendar first."}</span>
          </span>
          <Switch id="rotation" checked={on} disabled={busy || !data.calendarConnected} onCheckedChange={(value) => void save(value, data.hours)} />
        </label>}
        {!member && (
          <Link to={`${base}/settings/calendar`} state={JUMP} className="flex min-h-12 items-center justify-between gap-3 px-4 py-3 text-[15px] hover:bg-muted/50">
            <span className="font-semibold">Change your hours</span>
            <span aria-hidden className="text-muted-foreground">›</span>
          </Link>
        )}
      </div>
      {member && hours && (
        <form className="grid gap-4 rounded-xl border bg-card p-4" onSubmit={(event) => { event.preventDefault(); void save(on, hours) }}>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5"><Label htmlFor="start" className="text-[15px]">First job</Label><Input id="start" type="time" className={FIELD} value={hours.weekdayStart} onChange={(event) => setHours({ ...hours, weekdayStart: event.target.value })} /></div>
            <div className="grid gap-1.5"><Label htmlFor="end" className="text-[15px]">Finish by</Label><Input id="end" type="time" className={FIELD} value={hours.weekdayEnd} onChange={(event) => setHours({ ...hours, weekdayEnd: event.target.value })} /></div>
          </div>
          <p className="-mt-1 text-sm text-muted-foreground">Times are in {zoneName(data.timezone)}, the shop’s time.</p>
          <label htmlFor="weekends" className="flex min-h-11 cursor-pointer items-center justify-between gap-4">
            <span className="text-[15px] font-semibold">Weekends too</span>
            <Switch id="weekends" checked={hours.weekends} onCheckedChange={(value) => setHours({ ...hours, weekends: value })} />
          </label>
          {changedHours && <Button size="tap" type="submit" className={ACTION} disabled={busy}>{busy && <Loader2 className="animate-spin" />}Save my hours</Button>}
        </form>
      )}
    </Section>
  )
}

/** Active accounts a shop can have, owner included (src/application/team-service.ts). */
const TEAM_CAP = 10

function People({ data, onChanged }: { data: TeamData; onChanged: () => void }) {
  const active = data.people.filter((person) => person.active)
  return (
    // The 10-account cap is the same on every plan, so it shows only near it: "1 of 10" on Solo ("One person") read wrong.
    <Section title="People" action={active.length >= TEAM_CAP - 2 ? <span className="tabular text-[15px] text-muted-foreground">{active.length} of {TEAM_CAP}</span> : undefined}>
      <ul className="divide-y overflow-hidden rounded-xl border bg-card">
        {active.map((person) => (
          <li key={person.id} className="flex min-h-16 items-center justify-between gap-3 px-4 py-3">
            <span className="flex min-w-0 items-center gap-3">
              {/* Their name, or their email when no name is on file, with its initials. */}
              <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-full bg-secondary text-[14px] font-semibold">{initials(personLabel(person))}</span>
              <span className="grid min-w-0">
                <strong className="ph-no-capture truncate text-[15px] font-semibold">{personLabel(person)}{person.you && <span className="font-normal text-muted-foreground"> (you)</span>}</strong>
                {person.role === "member" && <span className="text-sm text-muted-foreground">Teammate</span>}
              </span>
            </span>
            {person.role === "member" ? <RemoveButton person={person} onRemoved={onChanged} /> : <ToneBadge tone="neutral">Owner</ToneBadge>}
          </li>
        ))}
      </ul>
    </Section>
  )
}

function RemoveButton({ person, onRemoved }: { person: TeamData["people"][number]; onRemoved: () => void }) {
  const [busy, setBusy] = useState(false)
  const remove = async () => {
    setBusy(true)
    try {
      await api("/api/app/team/remove", { method: "POST", body: { accountId: person.id } })
      toast.success(`${person.name} can’t sign in anymore.`)
      onRemoved()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "That didn’t work. Please try again.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild><Button variant="ghost" className="h-11 px-3 text-[15px] font-semibold text-red-700 hover:bg-red-50 hover:text-red-800" disabled={busy}>Remove</Button></AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {person.name}?</AlertDialogTitle>
          <AlertDialogDescription>They’re signed out and their calendar stops getting jobs.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className="h-11">Keep</AlertDialogCancel>
          <AlertDialogAction className="h-11 bg-red-600 text-white hover:bg-red-700" onClick={() => void remove()}>Remove</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * Invite someone: we email them the link (walk 11-30: "we should do both") and the link stays here to copy.
 * An owner who signed up with a password confirms the email first, with one tap.
 */
function Invite({ data, onInvited }: { data: TeamData; onInvited: () => void }) {
  const [email, setEmail] = useState("")
  const [busy, setBusy] = useState(false)
  const [link, setLink] = useState<string | null>(null)
  const [sentTo, setSentTo] = useState<{ email: string; emailed: boolean } | null>(null)
  const [copied, setCopied] = useState(false)
  const [sent, setSent] = useState(false)
  // One waiting invitation being resent or cancelled at a time. (Every hook sits above the early return below.)
  const [rowBusy, setRowBusy] = useState<string | null>(null)
  if (!data.emailConfirmed) {
    const confirm = async () => {
      setBusy(true)
      try {
        await api("/api/app/team/confirm-email", { method: "POST", body: {} })
        if (sent) toast.success("Sent again. Check your email.")
        setSent(true)
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "That didn’t send. Please try again.")
      } finally {
        setBusy(false)
      }
    }
    const mine = data.people.find((person) => person.you)?.email ?? null
    return (
      <Section title="Invite a teammate">
        {/* A clear notice, not one quiet line (walk 11-30), and the email can always be sent again. */}
        <div role="status" className={cn("grid gap-3 rounded-xl border p-4", sent ? "border-emerald-200 bg-emerald-50 text-emerald-950" : "border-amber-200 bg-amber-50 text-amber-950")}>
          <p className="flex items-start gap-2.5 text-[15px]">
            <MailCheck className="mt-0.5 size-5 shrink-0" />
            {sent
              ? <span><strong className="font-semibold">Check your email.</strong> We sent a link{mine ? <> to <span className="ph-no-capture break-all">{mine}</span></> : null}. Tap it, then come back here.</span>
              : <span><strong className="font-semibold">Confirm your email first.</strong> Then you can invite people. It keeps anyone else from adding people to your shop.</span>}
          </p>
          {data.emailEnabled
            ? <Button size="tap" variant={sent ? "outline" : "brand"} className={cn(ACTION, sent && "bg-card")} disabled={busy} onClick={() => void confirm()}>{busy ? <Loader2 className="animate-spin" /> : <MailCheck />}{sent ? "Send the confirmation email again" : "Send the confirmation email"}</Button>
            : <p className="text-sm">Email isn’t switched on yet. Try again soon.</p>}
        </div>
      </Section>
    )
  }
  // Resend is the same send as a new invite to that email (a fresh link, the same limits).
  const sendInvite = async (to = email, again = false) => {
    if (again) setRowBusy(to); else setBusy(true)
    try {
      const result = await api<{ inviteUrl: string; email: string; emailed: boolean }>("/api/app/team/invite", { method: "POST", body: { email: to } })
      setLink(result.inviteUrl)
      setSentTo({ email: result.email, emailed: result.emailed })
      if (!again) setEmail("")
      setCopied(false)
      if (again) toast.success(result.emailed ? `Invite sent again to ${result.email}.` : "New link ready. Copy it below.")
      onInvited()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "That didn’t work. Please try again.")
    } finally {
      setBusy(false)
      setRowBusy(null)
    }
  }
  const cancelInvite = async (to: string) => {
    setRowBusy(to)
    try {
      await api("/api/app/team/invite/cancel", { method: "POST", body: { email: to } })
      if (sentTo?.email === to) { setLink(null); setSentTo(null) }
      toast.success(`Invite to ${to} cancelled. Its link no longer works.`)
      onInvited()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "That didn’t work. Please try again.")
    } finally {
      setRowBusy(null)
    }
  }
  const copy = async () => {
    if (!link) return
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
    } catch {
      toast.error("Couldn’t copy. Press and hold the link to copy it.")
    }
  }
  return (
    <Section title="Invite a teammate">
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 rounded-xl border bg-card p-4">
        <form className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end" onSubmit={(event) => { event.preventDefault(); void sendInvite() }}>
          <div className="grid gap-1.5">
            <Label htmlFor="invite-email" className="text-[15px]">Their email</Label>
            <Input id="invite-email" type="email" required autoComplete="off" spellCheck={false} autoCapitalize="none" inputMode="email" placeholder="name@yourshop.com" className={FIELD} value={email} onChange={(event) => setEmail(event.target.value)} />
          </div>
          <Button size="tap" type="submit" className="w-full sm:w-auto" disabled={busy || !email.trim()}>{busy ? <Loader2 className="animate-spin" /> : <UserPlus />}{data.emailEnabled ? "Send invite" : "Get invite link"}</Button>
        </form>
        {link && sentTo && (
          <div role="status" className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2 rounded-lg bg-secondary p-3">
            {sentTo.emailed
              ? <span className="flex items-start gap-2.5"><MailCheck className="mt-0.5 size-5 shrink-0 text-emerald-700" /><span className="grid min-w-0"><span className="text-[15px] font-semibold">Invite sent</span><span className="ph-no-capture truncate text-[15px]" title={sentTo.email}>{sentTo.email}</span><span className="text-sm text-muted-foreground">Or copy the link and text it. It works once, for 2 days.</span></span></span>
              : <span className="grid"><span className="text-[15px] font-semibold">Send them this link</span><span className="text-sm text-muted-foreground">We couldn’t email it. It works once, for 2 days.</span></span>}
            <div className="flex min-w-0 items-center gap-2">
              <code className="ph-no-capture min-w-0 flex-1 truncate rounded-md bg-card px-3 py-2.5 text-sm">{link}</code>
              <Button type="button" size="tap" variant="outline" className="bg-card" onClick={() => void copy()}>{copied ? <Check /> : <Copy />}{copied ? "Copied" : "Copy"}</Button>
            </div>
          </div>
        )}
        {(data.invites?.length ?? 0) > 0 && (
          <div className="grid gap-2">
            <h3 className="text-[15px] font-semibold">Waiting to join</h3>
            <ul className="divide-y rounded-lg border">
              {data.invites!.map((invite) => (
                // Walk 13 (iPhone 16): the email alone on its first line (cut with "…" if it's long, never wrapped), how
                // it was sent and when it expires on the next, then Resend and Cancel as full-size buttons on their own
                // row. A computer has room for the buttons on the right.
                <li key={invite.email} className="grid gap-3 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-4">
                  <span className="grid min-w-0 gap-0.5">
                    <span className="ph-no-capture truncate text-[15px] font-medium" title={invite.email}>{invite.email}</span>
                    <span className="text-sm text-muted-foreground">{invite.emailedAt ? "Emailed" : "Link only"} · Expires {new Intl.DateTimeFormat("en-US", { timeZone: data.timezone, month: "short", day: "numeric" }).format(new Date(invite.expiresAt))}</span>
                  </span>
                  <span className="grid grid-cols-2 gap-2 sm:flex">
                    <Button type="button" variant="outline" size="tap" className="w-full sm:w-28" disabled={rowBusy !== null || busy} aria-label={`Resend the invite to ${invite.email}`} onClick={() => void sendInvite(invite.email, true)}>{rowBusy === invite.email ? <Loader2 className="animate-spin" /> : null}Resend</Button>
                    <Button type="button" variant="outline" size="tap" className="w-full border-red-200 text-red-700 hover:bg-red-50 hover:text-red-800 sm:w-28" disabled={rowBusy !== null || busy} aria-label={`Cancel the invite to ${invite.email}`} onClick={() => void cancelInvite(invite.email)}>Cancel</Button>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Section>
  )
}
