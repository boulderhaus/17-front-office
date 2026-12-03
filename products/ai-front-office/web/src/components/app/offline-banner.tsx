import { WifiOff } from "lucide-react"
import { useOffline } from "@/lib/api"
import { OFFLINE_BANNER } from "@/lib/connection"

/**
 * Walk 12-02: with the server down the page kept showing old calls as if live. While requests get no answer, one
 * bar along the bottom says so; the next answer clears it.
 */
export function OfflineBanner() {
  const offline = useOffline()
  if (!offline) return null
  return (
    <div role="status" aria-live="polite" className="fixed inset-x-3 bottom-[calc(0.75rem+env(safe-area-inset-bottom))] z-50 mx-auto flex max-w-xl items-start gap-2.5 rounded-xl bg-brand-ink px-4 py-3 text-[15px] font-medium text-white shadow-lg">
      <WifiOff aria-hidden className="mt-0.5 size-4.5 shrink-0" />
      <span>{OFFLINE_BANNER}</span>
    </div>
  )
}
