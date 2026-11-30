/**
 * The page never calls the push manager while it loads. In WebKit, `pushManager.getSubscription()` on the page
 * can freeze the page for good when the phone's push service doesn't answer: the call returns, then no timer,
 * frame or tap runs again, so a timeout on the promise never fires (walk 11-30: setup "All set" and Settings >
 * Notifications froze whenever PushManager existed, which on an iPhone is the Home Screen app). So the page asks
 * the service worker instead. The worker runs off the page; if its push manager never answers, only the
 * question times out and the page stays alive.
 */
import { SlowCheck, withinTime } from "./install.js"

export interface PushAnswer { ok: boolean; subscription: { endpoint?: string; keys?: Record<string, string> } | null }
export type PushOp = "state" | "unsubscribe"

// Methods, not arrow properties: a real ServiceWorker fits, and the server-side tests need no DOM types.
interface WorkerLike { state?: string; postMessage(message: unknown, transfer: object[]): void; addEventListener?(type: "statechange", listener: () => void): void }
interface RegistrationLike { active: WorkerLike | null; installing: WorkerLike | null; waiting: WorkerLike | null; update?: () => Promise<unknown> }

export const ASK_MS = 4_000

/** One question to the worker, answered on a private channel. SlowCheck when it doesn't answer in time. */
export function askWorker(worker: WorkerLike, op: PushOp, ms = ASK_MS, channel: () => MessageChannel = () => new MessageChannel()): Promise<PushAnswer> {
  const { port1, port2 } = channel()
  const answer = new Promise<PushAnswer>((resolve, reject) => {
    port1.onmessage = (event: MessageEvent) => {
      const data = event.data as Partial<PushAnswer> | null
      if (data && data.ok === true) resolve({ ok: true, subscription: data.subscription ?? null })
      // The worker reached its push manager and it refused: the same as no answer, for the page.
      else reject(new SlowCheck("refused"))
    }
  })
  worker.postMessage({ type: "otto-push", op }, [port2])
  return withinTime(answer, ms).finally(() => port1.close())
}

/**
 * The newest worker, once it is running. A phone that installed the app before the worker could answer questions
 * still has the old one: wait for the update to take over, so the question reaches a worker that knows it.
 */
export async function currentWorker(registration: RegistrationLike, ms = ASK_MS): Promise<WorkerLike> {
  if (registration.update) await withinTime(registration.update(), ms).catch(() => undefined)
  const next = registration.installing ?? registration.waiting
  if (next && next.state !== "activated" && next.addEventListener) {
    await withinTime(new Promise<void>((resolve) => {
      next.addEventListener!("statechange", () => { if (next.state === "activated" || next.state === "redundant") resolve() })
    }), ms).catch(() => undefined)
  }
  const worker = registration.active ?? next
  if (!worker) throw new SlowCheck("no worker")
  return worker
}

export type PushCardState = "blocked" | "off" | "on"

/**
 * What the card shows as it loads. No permission means off, with no question asked at all. With permission, the
 * worker says whether this phone is subscribed; if it doesn't answer, the card goes by what this phone last did.
 */
export async function pushCardState(input: { permission: string; ask: () => Promise<PushAnswer>; remembered: boolean }): Promise<PushCardState> {
  if (input.permission === "denied") return "blocked"
  if (input.permission !== "granted") return "off"
  try {
    return (await input.ask()).subscription?.endpoint ? "on" : "off"
  } catch {
    return input.remembered ? "on" : "off"
  }
}

const KEY = "otto.push.endpoint"
export function rememberedEndpoint(storage: Pick<Storage, "getItem"> | null): string | null {
  try { return storage?.getItem(KEY) ?? null } catch { return null }
}
export function rememberEndpoint(storage: Pick<Storage, "setItem" | "removeItem"> | null, endpoint: string | null): void {
  try { if (endpoint) storage?.setItem(KEY, endpoint); else storage?.removeItem(KEY) } catch { /* private mode */ }
}
