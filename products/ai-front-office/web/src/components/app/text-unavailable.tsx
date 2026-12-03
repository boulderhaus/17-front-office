import { useEffect, useState } from "react"
import { Copy } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { formatPhone } from "@/lib/format"
import type { TextRequest } from "@/lib/sms-native"

/** "Text" where this device can't send texts: say so, and keep the draft one tap from the clipboard. */
export function TextUnavailableHost() {
  const [request, setRequest] = useState<TextRequest | null>(null)
  useEffect(() => {
    const open = (event: Event) => setRequest((event as CustomEvent<TextRequest>).detail)
    window.addEventListener("otto:text-unavailable", open)
    return () => window.removeEventListener("otto:text-unavailable", open)
  }, [])
  const copy = async () => {
    if (!request) return
    try {
      await navigator.clipboard.writeText(request.body)
      toast.success("Copied. Paste it in a text to " + formatPhone(request.to) + ".")
    } catch {
      toast.error("Couldn’t copy. Select the text and copy it.")
    }
  }
  return (
    <Sheet open={request !== null} onOpenChange={(open) => { if (!open) setRequest(null) }}>
      <SheetContent side="bottom" className="gap-3 rounded-t-2xl px-4 pt-5 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <SheetHeader className="p-0">
          <SheetTitle className="text-lg">Texting isn’t available on this device</SheetTitle>
          <SheetDescription>Here’s the text for {request ? formatPhone(request.to) : "them"}.</SheetDescription>
        </SheetHeader>
        <p className="ph-no-capture rounded-xl border bg-card px-4 py-3 text-[16px] leading-relaxed select-text">{request?.body}</p>
        <Button type="button" size="tap" variant="outline" className="h-12 w-full bg-card text-base" onClick={() => void copy()}><Copy />Copy text</Button>
      </SheetContent>
    </Sheet>
  )
}
