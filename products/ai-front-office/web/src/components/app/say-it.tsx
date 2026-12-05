import { useEffect, useRef, useState } from "react"
import { CheckCircle2, Loader2, Mic, Play, Plus, Square, X } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { api } from "@/lib/api"
import type { ApiSettings } from "@/lib/types"
import { cn } from "@/lib/utils"
import { isNativeApp } from "@/lib/native"
import { canRecordHere, cantRecordLine } from "@/lib/recording"
import { blankRow, mergeRows, pendingWords, readPendingWords, rowsFrom, textFrom, withHeard, withLine, WORD_NEEDS_SOUND, wordKey, writePendingWords, type WordRow } from "@/lib/words"

const sessionStore = (): Storage | null => { try { return window.sessionStorage } catch { return null } }

/** The app stops recording by itself after this long (the server caps the bytes). */
const MAX_MS = 5_000
type Clip = NonNullable<ApiSettings["wordClips"]>[number]
/**
 * suggestion: a syllable respelling of what was heard ("my-AK-ka"). It is only offered: the rule gets ordinary
 * words wrong, so it reaches Otto only when the owner takes it and taps Save.
 */
type SaidResult = { term: string; heard: string | null; suggestion?: string | null; savedAt: string; pronunciations: string | null }

/** What this browser records in that the server takes: Chrome webm/Opus, iPhone Safari mp4/AAC, Firefox ogg. */
function recordType(): string | undefined {
  const recorder = typeof window !== "undefined" ? window.MediaRecorder : undefined
  if (!recorder?.isTypeSupported) return undefined
  return ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find((type) => recorder.isTypeSupported(type))
}
const canRecord = () => typeof window !== "undefined" && canRecordHere({ inApp: isNativeApp(), getUserMedia: Boolean(navigator.mediaDevices?.getUserMedia), mediaRecorder: typeof window.MediaRecorder === "function" })

function base64Of(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "")
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

export interface SayItProps {
  /** The saved "Word: sounds like" lines (the form value). */
  text: string
  onText: (text: string) => void
  clips: Clip[]
  /** The server saved this clip (and maybe its "sounds like"): show it as saved. local is the list with what was heard. */
  onSaid: (result: SaidResult, local: string) => void
  onUnsaid: (term: string) => void
  /** The shop these words belong to: words still waiting on how they sound are kept on this phone per shop. */
  shop: string
}

/**
 * Settings > Names and words (walk 11-26, SET-05): the owner says the word, we keep it and turn it into the
 * "sounds like" text Otto reads (Otto's voice can't play a clip). The typed "sounds like" stays as the fallback.
 */
export function NamesAndWords({ text, onText, clips, onSaid, onUnsaid, shop }: SayItProps) {
  const clipTerms = clips.map((clip) => clip.term)
  // Words still waiting on how they sound come back too (kept on this phone), each saying what it needs.
  const [rows, setRows] = useState<WordRow[]>(() => withOneRow(rowsFrom(text, [...clipTerms, ...readPendingWords(sessionStore(), shop)])))
  const pending = pendingWords(rows, clipTerms)
  useEffect(() => { writePendingWords(sessionStore(), pending, shop) }, [pending.join("\n"), shop]) // eslint-disable-line react-hooks/exhaustive-deps
  // The rows as they are now, for answers that arrive later (a clip saving, a recording removed).
  const latest = useRef(rows)
  latest.current = rows
  // A saved value from outside (Save, Discard, a clip filling its row) wins over the rows on screen; a row being
  // typed keeps its place and focus.
  useEffect(() => {
    setRows((current) => (textFrom(current) === text ? current : withOneRow(mergeRows(current, text, clipTerms))))
  }, [text, clipTerms.join("\n")]) // eslint-disable-line react-hooks/exhaustive-deps
  // A browser that can't record at all turns Say it off; a blocked microphone only says so, and the next tap asks again.
  const [unsupported] = useState(() => !canRecord())
  const [problem, setProblem] = useState<string | null>(() => (unsupported ? cantRecordLine(isNativeApp()) : null))
  const player = useRef<HTMLAudioElement | null>(null)
  // The respelling offered for a word just recorded, by word. Nothing is saved until the owner takes it.
  const [suggested, setSuggested] = useState<Record<string, string>>({})

  const change = (next: WordRow[]) => { latest.current = next; setRows(next); onText(textFrom(next)) }
  const edit = (id: string, patch: Partial<WordRow>) => change(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  const clipFor = (term: string) => clips.find((clip) => wordKey(clip.term) === wordKey(term) && term.trim())

  const removeRecording = async (term: string) => {
    try {
      await api("/api/app/words/clip", { method: "DELETE", body: { term } })
      onUnsaid(term)
      toast.success("Recording removed.")
      return true
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "That didn’t change. Please try again.")
      return false
    }
  }
  const removeRow = async (row: WordRow) => {
    if (clipFor(row.term) && !(await removeRecording(row.term))) return
    change(withOneRow(latest.current.filter((item) => item.id !== row.id)))
  }
  const play = (clip: Clip) => {
    player.current?.pause()
    const audio = new Audio(`/api/app/words/clip?term=${encodeURIComponent(clip.term)}&v=${encodeURIComponent(clip.savedAt)}`)
    player.current = audio
    void audio.play().catch(() => toast.error("That didn’t play. Turn the sound up and try again."))
  }

  return (
    <div className="grid gap-3">
      <p className={cn("text-[15px] text-pretty", problem ? "font-medium text-amber-900" : "text-muted-foreground")} role={problem ? "status" : undefined}>{problem ?? "For each word, type how it sounds, or tap Record and say it. Otto writes down what it hears, and you can fix it."}</p>
      <ul className="grid gap-3">
        {rows.map((row) => {
          const clip = clipFor(row.term)
          const word = row.term.trim()
          // Offered only while it would change something: gone once the owner takes it or types the same.
          const offered = word ? suggested[wordKey(word)] : undefined
          const suggestion = offered && offered !== row.soundsLike.trim() ? offered : null
          return (
            <li key={row.id} className="grid gap-3 rounded-xl border bg-card p-3">
              <div className="flex items-end gap-2">
                <label className="grid min-w-0 flex-1 gap-1.5">
                  <span className="text-[15px] font-medium">Word or name</span>
                  <Input id={`word-${row.id}`} placeholder="Myakka" className="h-12 bg-card" value={row.term} maxLength={120} onChange={(event) => edit(row.id, { term: event.target.value.replace(/:/g, "") })} />
                </label>
                <Button type="button" variant="ghost" className="size-12 shrink-0 text-muted-foreground lg:pointer-fine:size-11" aria-label={word ? `Remove ${word}` : "Remove this word"} onClick={() => void removeRow(row)}><X className="size-5" /></Button>
              </div>
              <div className="grid gap-1.5">
                <label htmlFor={`sounds-${row.id}`} className="text-[15px] font-medium">How Otto says it</label>
                <div className="flex items-center gap-2">
                  <Input id={`sounds-${row.id}`} aria-describedby={`sounds-${row.id}-help`} placeholder="Type it, like my-AK-ka" className="h-12 min-w-0 flex-1 bg-card" value={row.soundsLike} maxLength={240}
                    onChange={(event) => edit(row.id, { soundsLike: event.target.value })} />
                  <span className="shrink-0 text-sm text-muted-foreground">or</span>
                  <SayItButton term={row.term} disabled={unsupported} said={Boolean(clip)}
                    onProblem={setProblem}
                    onSaid={(result) => {
                      const heard = result.heard
                      setSuggested((current) => {
                        const { [wordKey(result.term)]: _old, ...rest } = current
                        return result.suggestion ? { ...rest, [wordKey(result.term)]: result.suggestion } : rest
                      })
                      // Recorded before the word was typed: the word comes back from the server, on this same row.
                      const here = latest.current.find((item) => item.id === row.id)
                      const next = here && !here.term.trim()
                        ? latest.current.map((item) => (item.id === row.id ? { ...item, term: result.term, soundsLike: heard ?? item.soundsLike } : item))
                        : heard ? withHeard(latest.current, result.term, heard) : latest.current
                      if (next !== latest.current) { latest.current = next; setRows(next) }
                      onSaid(result, textFrom(next))
                      toast.success(result.pronunciations !== null && heard ? `Saved. Otto says it “${heard}”.` : heard ? "Recording saved. Tap Save to keep how it sounds." : "Recording saved. Type how it sounds, too.")
                    }} />
                </div>
                {/* A word with nothing to say yet isn't saved: say so on the row, at once, instead of dropping it quietly. */}
                {word && !row.soundsLike.trim() && !clip
                  ? <p id={`sounds-${row.id}-help`} role="status" className="text-sm font-medium text-amber-900 text-pretty">{WORD_NEEDS_SOUND}</p>
                  : (
                    <p id={`sounds-${row.id}-help`} className="text-sm text-muted-foreground text-pretty">
                      {clip?.heard ? <>Otto heard “{clip.heard}”. Fix the spelling if it’s off: capitals for the loud part.</> : "Capitals for the loud part, dashes between parts."}
                    </p>
                  )}
                {suggestion && (
                  <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
                    <span>Or try “{suggestion}”.</span>
                    <button type="button" className="inline-flex min-h-11 items-center text-[15px] font-semibold text-foreground underline underline-offset-4"
                      onClick={() => { edit(row.id, { soundsLike: suggestion }); toast.success("Tap Save to keep it.") }}>Use it</button>
                  </p>
                )}
              </div>
              {clip && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t pt-2">
                  <span className="inline-flex items-center gap-1.5 text-[15px] font-semibold text-emerald-800"><CheckCircle2 className="size-5 shrink-0" />Recorded</span>
                  <button type="button" className="inline-flex min-h-11 items-center gap-1.5 text-[15px] font-semibold underline underline-offset-4" onClick={() => play(clip)}><Play className="size-4" />Play</button>
                  <button type="button" className="inline-flex min-h-11 items-center text-[15px] text-muted-foreground underline underline-offset-4" onClick={() => void removeRecording(clip.term)}>Remove recording</button>
                </div>
              )}
            </li>
          )
        })}
      </ul>
      <Button type="button" size="tap" variant="outline" className="w-full bg-card sm:w-60" onClick={() => setRows([...rows, blankRow()])}><Plus />Add a word</Button>
    </div>
  )
}

const withOneRow = (rows: WordRow[]) => (rows.length ? rows : [blankRow()])

/** Tap, say the word, tap again (or it stops by itself after 5 seconds); the clip goes to the server. */
function SayItButton({ term, disabled, said, onSaid, onProblem }: { term: string; disabled: boolean; said: boolean; onSaid: (result: SaidResult) => void; onProblem: (line: string | null) => void }) {
  const [state, setState] = useState<"idle" | "recording" | "saving">("idle")
  const [left, setLeft] = useState(MAX_MS / 1000)
  const recorder = useRef<MediaRecorder | null>(null)
  const timers = useRef<number[]>([])
  // The newest onSaid: a clip answers up to 15 s later, after more typing, and must not bring back older text.
  const latestOnSaid = useRef(onSaid)
  latestOnSaid.current = onSaid
  // busy: asking for the microphone, recording or saving (a second tap does nothing). gone: the row was removed.
  const busy = useRef(false)
  const gone = useRef(false)
  const clear = () => { for (const timer of timers.current) window.clearTimeout(timer); timers.current = [] }
  useEffect(() => {
    gone.current = false
    return () => { gone.current = true; clear(); if (recorder.current?.state === "recording") recorder.current.stop() }
  }, [])

  const start = async () => {
    if (busy.current) return
    // No word typed yet is fine (walk 11-30): the server names the word from what it hears.
    busy.current = true
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (error) {
      busy.current = false
      const name = error instanceof DOMException ? error.name : ""
      onProblem(name === "NotAllowedError" || name === "SecurityError" ? "Microphone not allowed. Tap Record to ask again, or type how it sounds." : "We couldn’t find a microphone. Type how it sounds.")
      return
    }
    // The row went away while the browser asked: let go of the microphone.
    if (gone.current) { for (const track of stream.getTracks()) track.stop(); busy.current = false; return }
    onProblem(null)
    const type = recordType()
    let media: MediaRecorder
    try { media = new MediaRecorder(stream, type ? { mimeType: type } : undefined) } catch {
      for (const track of stream.getTracks()) track.stop()
      busy.current = false
      onProblem(cantRecordLine(isNativeApp()))
      return
    }
    const chunks: Blob[] = []
    const began = Date.now()
    media.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data) }
    media.onstop = async () => {
      clear()
      for (const track of stream.getTracks()) track.stop()
      // Removed while recording: nothing is saved, so the word doesn't come back.
      if (gone.current) { busy.current = false; return }
      setState("saving")
      try {
        const blob = new Blob(chunks, { type: media.mimeType || type || "audio/webm" })
        const result = await api<SaidResult>("/api/app/words/clip", { method: "POST", body: { term: term.trim(), mimeType: blob.type, audio: await base64Of(blob), durationMs: Date.now() - began } })
        latestOnSaid.current(result)
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "That didn’t save. Please try again.")
      } finally {
        busy.current = false
        setState("idle")
      }
    }
    recorder.current = media
    media.start()
    setState("recording")
    setLeft(MAX_MS / 1000)
    for (let second = 1; second < MAX_MS / 1000; second += 1) timers.current.push(window.setTimeout(() => setLeft(MAX_MS / 1000 - second), second * 1000))
    timers.current.push(window.setTimeout(() => { if (media.state === "recording") media.stop() }, MAX_MS))
  }
  const stop = () => { if (recorder.current?.state === "recording") recorder.current.stop() }

  const recording = state === "recording"
  const label = recording ? `Stop (${left})` : state === "saving" ? "Saving" : said ? "Record again" : "Record"
  return (
    <Button type="button" variant={recording ? "destructive" : "outline"} disabled={disabled || state === "saving"} aria-label={term.trim() ? `${label}: ${term.trim()}` : label} aria-pressed={recording}
      className={cn("h-12 w-28 shrink-0 rounded-full px-3 text-[15px] font-semibold lg:pointer-fine:h-11", !recording && "bg-card")}
      onClick={() => void (recording ? stop() : start())}>
      {state === "saving" ? <Loader2 className="size-4.5 animate-spin" /> : recording ? <Square className="size-4 fill-current" /> : <Mic className="size-4.5" />}
      <span>{recording ? `Stop ${left}` : state === "saving" ? "Saving" : said ? "Again" : "Record"}</span>
    </Button>
  )
}

export { withLine }
