import { useEffect, useRef, useState } from "react"
import { Play, Square } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { DEFAULT_VOICE_CHOICE, OTTO_VOICE_CHOICES, type OttoVoiceChoice } from "@/lib/voices"
import tessa from "@/assets/voices/tessa.mp3"
import katie from "@/assets/voices/katie.mp3"
import keith from "@/assets/voices/keith.mp3"
import joey from "@/assets/voices/joey.mp3"

/** Each voice saying the same short hello, rendered once from its Telnyx voice and shipped with the app. */
const CLIPS: Record<OttoVoiceChoice, string> = { tessa, katie, keith, joey }

/**
 * The voices as one radio list (the same rows as "When customers call"), each with Play on the right. Play is outside
 * the row's label, so playing a voice never picks it. One clip at a time; Play again stops it.
 */
export function VoicePicker({ value, disabled, onPick }: { value: OttoVoiceChoice | null; disabled: boolean; onPick: (key: OttoVoiceChoice) => void }) {
  const player = useRef<HTMLAudioElement | null>(null)
  const [playing, setPlaying] = useState<OttoVoiceChoice | null>(null)
  useEffect(() => () => player.current?.pause(), [])
  const toggle = (key: OttoVoiceChoice) => {
    player.current?.pause()
    if (playing === key) { setPlaying(null); return }
    const audio = new Audio(CLIPS[key])
    player.current = audio
    setPlaying(key)
    audio.onended = () => setPlaying((current) => (current === key ? null : current))
    void audio.play().catch(() => {
      setPlaying(null)
      toast.error("That didn’t play. Turn the sound up and try again.")
    })
  }
  return (
    // Each row's own click (tap, label, Space, arrow keys) is the pick, so the row already shown still saves.
    <RadioGroup value={value ?? ""} disabled={disabled} aria-label="Otto’s voice" className="gap-0">
      {OTTO_VOICE_CHOICES.map((voice) => (
        <div key={voice.key} className="flex items-center justify-between gap-3 border-t py-2 first:border-t-0 first:pt-0">
          <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-start gap-3 py-1.5">
            <RadioGroupItem value={voice.key} onClick={() => onPick(voice.key)} className="mt-0.5 size-5 bg-card" aria-labelledby={`voice-${voice.key}`} aria-describedby={`voice-${voice.key}-line`} />
            <span className="grid gap-0.5">
              <span id={`voice-${voice.key}`} className="text-[15px] font-medium">{voice.name}{voice.key === DEFAULT_VOICE_CHOICE && <span className="ml-2 text-sm font-normal text-muted-foreground">Default</span>}</span>
              <span id={`voice-${voice.key}-line`} className="text-sm text-muted-foreground">{voice.line}</span>
            </span>
          </label>
          <Button type="button" size="tap" variant="outline" className="w-24 shrink-0 bg-card" aria-label={`${playing === voice.key ? "Stop" : "Play"} ${voice.name}`} onClick={() => toggle(voice.key)}>
            {playing === voice.key ? <Square className="size-4 fill-current" /> : <Play />}{playing === voice.key ? "Stop" : "Play"}
          </Button>
        </div>
      ))}
    </RadioGroup>
  )
}
