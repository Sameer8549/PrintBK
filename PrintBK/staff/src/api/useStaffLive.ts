import { useEffect, useRef, useState, useCallback } from "react"
import { fetchLiveFeed, isStaffPaired, getStaffToken } from "./client"

export interface LiveShop {
  open: boolean
  effectiveOpen?: boolean
  reason?: string
  overrideActive?: boolean
  overrideUntil?: string | null
  reopenAt?: string | null
  closedSince?: number | null
  closed_since?: number | null
  version?: number
  announcement?: string
  rates?: Record<string, number>
  mixed_colour_mode?: string
  delete_delay_minutes?: number
  name?: string
  phone?: string
  address?: string
  hours?: string
  services?: Record<string, { available: boolean; reason?: string }>
  shop_info?: any
}

export interface LivePrinter {
  id: string
  name: string
  role?: string
  online: boolean
  status?: string
  paper_level?: string
  last_seen?: string
}

export interface LiveCounters {
  waiting: number
  cashToCollect: number
  upiToVerify: number
  printedToday: number
  collectedToday: number
}

export interface LiveItem {
  id: string
  key?: string
  order?: number
  order_id: number | string
  order_number: number
  pickup_code: string
  kind: string
  status: string
  payment_status: "paid_online" | "upi_claimed" | "pending_cash" | "cash_collected"
  price: number
  pages_done: number
  pages_total: number
  created_at: string
  printed_at?: string
  delete_after?: string
  files_deleted_at?: string
  payload?: any
  linked_print_item_id?: string
  printer_role?: string
}

export interface LiveRecentlyPrinted {
  item_id: string
  order_number: number
  pickup_code: string
  kind: string
  printed_at: string
  delete_after?: string
  files_deleted_at?: string
}

export interface UseStaffLiveReturn {
  items: LiveItem[]
  setItems: React.Dispatch<React.SetStateAction<LiveItem[]>>
  printers: LivePrinter[]
  shop: LiveShop
  counters: LiveCounters
  recentlyPrinted: LiveRecentlyPrinted[]
  online: boolean
  error: Error | null
  refresh: () => Promise<void>
  refreshing: boolean
}

export function useStaffLive(): UseStaffLiveReturn {
  const [items, setItems] = useState<LiveItem[]>([])
  const [refreshing, setRefreshing] = useState<boolean>(false)
  const [printers, setPrinters] = useState<LivePrinter[]>([])
  const [shop, setShop] = useState<LiveShop>({ open: true })
  const [counters, setCounters] = useState<LiveCounters>({
    waiting: 0,
    cashToCollect: 0,
    upiToVerify: 0,
    printedToday: 0,
    collectedToday: 0,
  })
  const [recentlyPrinted, setRecentlyPrinted] = useState<LiveRecentlyPrinted[]>([])
  const [online, setOnline] = useState<boolean>(true)
  const onlineRef = useRef<boolean>(true)
  const consecutiveErrorsRef = useRef<number>(0)
  const setOnlineState = useCallback((val: boolean) => {
    onlineRef.current = val
    setOnline(val)
  }, [])
  const [error, setError] = useState<Error | null>(null)

  const cursorRef = useRef<string | undefined>(undefined)
  const lastEtagRef = useRef<string | undefined>(undefined)
  const isPollingRef = useRef<boolean>(false)
  const timeoutIdRef = useRef<number | null>(null)
  const shopOpenRef = useRef<boolean>(true)
  const itemsRef = useRef<LiveItem[]>([])
  const lastActivityRef = useRef<number>(Date.now())

  const poll = useCallback(async (force = false) => {
    if (!isStaffPaired() || (isPollingRef.current && !force)) return
    isPollingRef.current = true
    if (force) {
      setRefreshing(true)
      lastEtagRef.current = undefined
    }

    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setOnlineState(false)
        consecutiveErrorsRef.current = Math.max(1, consecutiveErrorsRef.current)
        return
      }
      const res = await fetchLiveFeed(force ? undefined : cursorRef.current, lastEtagRef.current, force)
      consecutiveErrorsRef.current = 0
      setOnlineState(true)
      setError(null)

      if (res.notModified) {
        // Nothing changed on the server (< 1ms 304)
      } else {
        lastEtagRef.current = res.etag
        const data = res.data

        if (data.cursor) {
          cursorRef.current = data.cursor
        }
        if (data.shop) {
          shopOpenRef.current = data.shop.open !== false
          setShop(data.shop)
        }
        if (Array.isArray(data.printers)) {
          setPrinters(data.printers)
        }
        if (data.counters) {
          setCounters(data.counters)
        }
        if (Array.isArray(data.recentlyPrinted)) {
          setRecentlyPrinted(data.recentlyPrinted)
        }

        if (Array.isArray(data.items)) {
          const removedSet = new Set(Array.isArray(data.removedItemIds) ? data.removedItemIds : [])
          const updated = data.items.filter((it: any) => !removedSet.has(it.id))
          updated.sort((a: any, b: any) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
          itemsRef.current = updated
          setItems(updated)

          // If any item is queued/sending for counter print (e.g. approved from another terminal), wake local print agent immediately
          if (updated.some((it: any) => it.status === 'sending' || it.status === 'queued')) {
            ;(window as any)?.printbkCounter?.wakeAgent?.().catch?.(() => {})
          }
        }
      }
    } catch (err: any) {
      if (err.name === "StaffApiError" && err.status === 401) {
        // Handled by client, will trigger printbk-unauthorized
      } else {
        consecutiveErrorsRef.current += 1
        // Only mark offline if 3 consecutive polls fail to prevent UI flashing
        if (consecutiveErrorsRef.current >= 3) {
          setOnlineState(false)
        }
        setError(err)
      }
    } finally {
      isPollingRef.current = false
      if (force) setRefreshing(false)

      // Cost-free adaptive polling schedule (fast when active, zero-waste when idle/hidden/closed)
      const activeItems = itemsRef.current
      const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
      const idleAgeMs = Date.now() - lastActivityRef.current
      const hasBusyPrintOrUpi = activeItems.some(it =>
        it.status === 'sending' || it.status === 'printing' || it.status === 'processing' || it.payment_status === 'upi_claimed'
      )

      let delay = 10000
      if (consecutiveErrorsRef.current > 0) {
        delay = Math.min(2500 + consecutiveErrorsRef.current * 2000, 15000)
      } else if (isHidden || !shopOpenRef.current) {
        delay = 60000 // Window hidden or shop closed: minimal 60s keepalive
      } else if (hasBusyPrintOrUpi) {
        delay = 1200 // Snappy 1.2s updates while jobs are actively printing/claimed
      } else if (activeItems.length > 0) {
        delay = 2200 // Active awaiting cash/collection: 2.2s
      } else if (idleAgeMs < 120000) {
        delay = 3000 // Recently active operator: 3s response
      } else {
        delay = 10000 // Quiet open counter cap: 10s max wait (0-DB ETag 304)
      }

      if (timeoutIdRef.current) {
        window.clearTimeout(timeoutIdRef.current)
      }
      timeoutIdRef.current = window.setTimeout(() => poll(false), delay)
    }
  }, [setOnlineState])

  // Instant refresh callback bypassing ETag cache when manually triggered
  const refresh = useCallback(async () => {
    if (timeoutIdRef.current) {
      window.clearTimeout(timeoutIdRef.current)
    }
    await poll(true)
  }, [poll])

  const pollRef = useRef(poll)
  pollRef.current = poll
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh

  useEffect(() => {
    // Initial fetch
    pollRef.current()

    // Instant refresh on window focus, tab visibility restore, mutation, and online events
    const handleFocus = () => {
      lastActivityRef.current = Date.now()
      refreshRef.current()
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        lastActivityRef.current = Date.now()
        refreshRef.current()
      }
    }
    const handleMutated = () => {
      lastActivityRef.current = Date.now()
      refreshRef.current()
    }
    const handleActivity = () => {
      const prev = lastActivityRef.current
      const now = Date.now()
      lastActivityRef.current = now
      // If returning from deep idle (> 60s quiet), immediately pull fresh state
      if (now - prev > 60000) {
        refreshRef.current()
      }
    }
    const handleOnline = () => {
      lastActivityRef.current = Date.now()
      setOnlineState(true)
      refreshRef.current()
    }
    const handleOffline = () => {
      setOnlineState(false)
    }

    window.addEventListener("focus", handleFocus)
    document.addEventListener("visibilitychange", handleVisibility)
    window.addEventListener("printbk-staff-mutated", handleMutated)
    window.addEventListener("pointerdown", handleActivity, { passive: true })
    window.addEventListener("keydown", handleActivity, { passive: true })
    window.addEventListener("online", handleOnline)
    window.addEventListener("offline", handleOffline)

    return () => {
      if (timeoutIdRef.current) {
        window.clearTimeout(timeoutIdRef.current)
      }
      window.removeEventListener("focus", handleFocus)
      document.removeEventListener("visibilitychange", handleVisibility)
      window.removeEventListener("printbk-staff-mutated", handleMutated)
      window.removeEventListener("pointerdown", handleActivity)
      window.removeEventListener("keydown", handleActivity)
      window.removeEventListener("online", handleOnline)
      window.removeEventListener("offline", handleOffline)
    }
  }, [setOnlineState])

  return {
    items,
    setItems,
    printers,
    shop,
    counters,
    recentlyPrinted,
    online,
    error,
    refresh,
    refreshing,
  }
}
