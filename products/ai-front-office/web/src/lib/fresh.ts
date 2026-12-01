import { useEffect, useRef } from "react"
import { useMode } from "./mode"
import { nextRefreshDelay } from "./waiting"

/**
 * Calls, Jobs and Calendar stay current without a reload (walk 12): a waiting call comes back to Needs reply when its
 * time comes, and a page restored by Back (iPhone Safari keeps the old page) or reopened after a while loads again.
 */
export function useFreshDashboard() {
  const { dashboard, reload } = useMode()
  const loadedAt = useRef(Date.now())
  useEffect(() => { loadedAt.current = Date.now() }, [dashboard])
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) void reload() }
    const onVisible = () => { if (document.visibilityState === "visible" && Date.now() - loadedAt.current > 60_000) void reload() }
    window.addEventListener("pageshow", onShow)
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      window.removeEventListener("pageshow", onShow)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [reload])
  const delay = dashboard ? nextRefreshDelay(dashboard.tasks, Date.parse(dashboard.now)) : null
  useEffect(() => {
    if (delay === null) return
    const timer = window.setTimeout(() => void reload(), delay)
    return () => window.clearTimeout(timer)
  }, [delay, reload])
}
