import { useCallback, useEffect, useRef, useState } from "react"
import { latestOnly } from "@/lib/latest"
import { loginReturningHere } from "@/lib/login-next"
import { createConnection, isNetworkFailure, OFFLINE_MESSAGE } from "@/lib/connection"
import { onSheetPage } from "@/lib/sheet-mode"

export class ApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

/** The app's one connection state. While offline it asks /healthz (no sign-in, no data) whether we're back. */
export const connection = createConnection({
  probe: async () => {
    try {
      return (await fetch("/healthz", { cache: "no-store", credentials: "omit" })).ok
    } catch {
      return false
    }
  },
  every: (run, ms) => {
    const id = window.setInterval(run, ms)
    return () => window.clearInterval(id)
  },
  onOnline: (run) => {
    window.addEventListener("online", run)
    return () => window.removeEventListener("online", run)
  },
})

let csrfToken = ""
export function setCsrf(token: string) {
  if (token) csrfToken = token
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const method = init.method ?? "GET"
  // The billing page (lib/sheet-mode.ts): every call under its billing session (src/http/app.ts ownerAuth).
  const sheet = onSheetPage(window.location.pathname)
  let response: Response
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: {
        ...(method === "GET" ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json", "x-csrf-token": csrfToken }),
        ...(sheet ? { "x-callotto-billing": "1" } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    })
  } catch (caught) {
    // Walk 12-02: never the browser's "Failed to fetch". Status 0: no answer came back.
    if (!isNetworkFailure(caught)) throw caught
    connection.failed()
    throw new ApiError(OFFLINE_MESSAGE, 0)
  }
  connection.reached()
  if (response.status === 401) {
    // The billing page's session ended (Done, or 30 minutes): never a sign-in page here, only the way back.
    if (sheet) throw new ApiError("This page has expired. Go back to the Call Otto app and open it again.", 401)
    window.location.assign(loginReturningHere(window.location))
    throw new ApiError("Sign in again", 401)
  }
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new ApiError(typeof payload.error === "string" ? payload.error : "Something went wrong. Please try again.", response.status)
  return payload as T
}

export function useApi<T extends { csrf?: string }>(path: string | null) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(Boolean(path))
  const order = useRef(latestOnly())
  const load = useCallback(async () => {
    if (!path) return
    const ticket = order.current.next()
    setLoading(true)
    try {
      const next = await api<T>(path)
      if (!order.current.isLatest(ticket)) return
      if (next.csrf) setCsrf(next.csrf)
      setData(next)
      setError(null)
    } catch (caught) {
      if (!order.current.isLatest(ticket)) return
      setError(caught instanceof Error ? caught.message : "Could not load")
    } finally {
      if (order.current.isLatest(ticket)) setLoading(false)
    }
  }, [path])
  useEffect(() => {
    void load()
  }, [load])
  return { data, error, loading, reload: load, setData }
}

/** True while requests to Call Otto are getting no answer (lib/connection). */
export function useOffline(): boolean {
  const [offline, setOffline] = useState(connection.isOffline())
  useEffect(() => connection.subscribe(setOffline), [])
  return offline
}
