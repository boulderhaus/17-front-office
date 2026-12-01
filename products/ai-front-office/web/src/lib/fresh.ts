import { useEffect, useRef } from "react"
import { useMode } from "./mode"
import { nextRefreshAt, refreshDelay } from "./waiting"

/**
 * Calls, Jobs and Calendar stay current without a reload (walk 12): a waiting call comes back to Needs reply when its
 * time comes, and a page restored by Back (iPhone Safari keeps the old page) or reopened after a while loads again.
 */
export function useFreshDashboard() {
  const { dashboard, reload } = useMode()
  // When the data was made (the server's clock): another page may have loaded it long before this one opened.
  const madeAt = useRef(0)
  madeAt.current = dashboard ? Date.parse(dashboard.now) : 0
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) void reload() }
    const onVisible = () => { if (document.visibilityState === "visible" && Date.now() - madeAt.current > 60_000) void reload() }
    window.addEventListener("pageshow", onShow)
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      window.removeEventListener("pageshow", onShow)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [reload])
  const at = dashboard ? nextRefreshAt(dashboard.tasks, Date.parse(dashboard.now)) : null
  const loaded = dashboard?.now
  // Armed again after every load: if this device's clock ran ahead of the server's, the next try is 5 seconds later.
  useEffect(() => {
    const delay = at === null ? null : refreshDelay(at, Date.now())
    if (delay === null) return
    const timer = window.setTimeout(() => void reload(), delay)
    return () => window.clearTimeout(timer)
  }, [at, loaded, reload])
}
