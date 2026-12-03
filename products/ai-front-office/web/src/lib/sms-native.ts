import { registerPlugin } from "@capacitor/core"

/** The iPhone app's own plugin (products/owner-mobile/ios/App/App/SmsComposerPlugin.swift): the Messages sheet. */
interface SmsComposerPlugin {
  canSend(): Promise<{ value: boolean }>
  compose(options: { to: string; body: string }): Promise<{ status: "sent" | "cancelled" | "failed" }>
}

const SmsComposer = registerPlugin<SmsComposerPlugin>("SmsComposer")

export interface TextRequest { to: string; body: string }

/**
 * "Text" on a call in the iPhone app: the Messages sheet with the number and the draft; the owner taps Send. Where
 * this phone can't text (simulator, iPad), the draft shows with a Copy button instead (TextUnavailableHost).
 */
export async function textFromThisPhone(request: TextRequest): Promise<void> {
  const can = await SmsComposer.canSend().catch(() => ({ value: false }))
  if (!can.value) {
    window.dispatchEvent(new CustomEvent<TextRequest>("otto:text-unavailable", { detail: request }))
    return
  }
  await SmsComposer.compose(request).catch(() => window.dispatchEvent(new CustomEvent<TextRequest>("otto:text-unavailable", { detail: request })))
}
