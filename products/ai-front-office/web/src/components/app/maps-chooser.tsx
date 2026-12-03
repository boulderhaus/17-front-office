import { useEffect, useState } from "react"
import { MapPin } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { MAPS_LABEL, rememberedMapsApp, rememberMapsApp } from "@/lib/maps"
import { openAddressWith, type MapsChoiceRequest } from "@/lib/maps-native"
import { nativePlatform } from "@/lib/native"

/** The first Map tap in the iPhone app: which maps app. The pick is remembered on this phone. */
export function MapsChooserHost() {
  const [request, setRequest] = useState<MapsChoiceRequest | null>(null)
  useEffect(() => {
    const open = (event: Event) => setRequest((event as CustomEvent<MapsChoiceRequest>).detail)
    window.addEventListener("otto:maps-choose", open)
    return () => window.removeEventListener("otto:maps-choose", open)
  }, [])
  return (
    <Sheet open={request !== null} onOpenChange={(open) => { if (!open) setRequest(null) }}>
      <SheetContent side="bottom" className="gap-3 rounded-t-2xl px-4 pt-5 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <SheetHeader className="p-0">
          <SheetTitle className="text-lg">Open the address in</SheetTitle>
          <SheetDescription>We’ll remember your pick. Change it in Settings › Alerts.</SheetDescription>
        </SheetHeader>
        <div className="grid gap-2">
          {request?.choices.map(({ app }) => (
            <Button key={app} type="button" size="tap" variant="outline" className="h-14 w-full justify-start gap-3 bg-card text-base" onClick={() => { const current = request; setRequest(null); void openAddressWith(app, current.address, current.installed) }}>
              <MapPin />{MAPS_LABEL[app]}
            </Button>
          ))}
        </div>
      </SheetContent>
    </Sheet>
  )
}

/** Settings › Alerts in the iPhone app: the maps app Map opens, and a way to pick again. */
export function MapsAppSetting({ className }: { className?: string }) {
  const [picked, setPicked] = useState(() => rememberedMapsApp())
  if (nativePlatform() !== "ios") return null
  return (
    <div className={className}>
      <div className="flex min-h-14 items-center justify-between gap-3 rounded-xl border bg-card px-4 py-3">
        <div className="grid gap-0.5">
          <strong className="text-[15px] font-semibold">Maps on this phone</strong>
          <span className="text-[14px] text-muted-foreground">{picked ? MAPS_LABEL[picked] : "You’ll pick the first time you tap Map."}</span>
        </div>
        {picked && <Button type="button" variant="link" className="h-11 px-0" onClick={() => { rememberMapsApp(null); setPicked(null) }}>Change</Button>}
      </div>
    </div>
  )
}
