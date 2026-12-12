// Real API client for PrintBK Staff Counter App
// Zero mock data. Strictly connects to Zoho Catalyst backend at /server/api/staff/*

const TOKEN_KEY = "printbk_staff_token"
const DEVICE_ID_KEY = "printbk_staff_device_id"

export function getStaffToken(): string | null {
  try {
    if (typeof localStorage !== "undefined" && localStorage.getItem("printbk_unpaired") === "true") {
      return null
    }
    const local = localStorage.getItem(TOKEN_KEY)
    if (local) {
      if (local.includes("9021")) {
        clearStaffCredentials()
        return null
      }
      return local
    }
    if (typeof window !== "undefined" && (window as any).printbkCounter?.getStaffTokenSync) {
      if (localStorage.getItem("printbk_unpaired") === "true") {
        return null
      }
      const token = (window as any).printbkCounter.getStaffTokenSync()
      if (token && !token.includes("9021")) {
        try {
          localStorage.setItem(TOKEN_KEY, token)
          localStorage.setItem("printbk-paired", "true")
        } catch (_) {}
        return token
      }
    }
    return null
  } catch {
    return null
  }
}

export function setStaffCredentials(deviceId: string, token: string): void {
  try {
    localStorage.removeItem("printbk_unpaired")
    localStorage.setItem(DEVICE_ID_KEY, deviceId)
    localStorage.setItem(TOKEN_KEY, token)
    localStorage.setItem("printbk-paired", "true")
  } catch {
    // Ignore storage errors in private browsing
  }
}

export function clearStaffCredentials(): void {
  try {
    localStorage.setItem("printbk_unpaired", "true")
    localStorage.removeItem(TOKEN_KEY)
    localStorage.removeItem(DEVICE_ID_KEY)
    localStorage.removeItem("printbk-paired")
    if (typeof window !== "undefined" && (window as any).printbkCounter?.invalidateCredentials) {
      (window as any).printbkCounter.invalidateCredentials().catch(() => {})
    }
  } catch {
    // Ignore
  }
}

export function isDesktopCounterApp(): boolean {
  try {
    if (typeof window === "undefined") return false
    const hasPreload = Boolean((window as any).printbkCounter)
    const hasUserAgent = typeof navigator !== "undefined" && navigator.userAgent.includes("PrintBKCounter")
    return hasPreload || hasUserAgent
  } catch {
    return false
  }
}

export function isStaffPaired(): boolean {
  try {
    if (typeof localStorage !== "undefined" && localStorage.getItem("printbk_unpaired") === "true") {
      return false
    }
    const token = getStaffToken()
    if (token && !token.includes("9021")) return true
    if (typeof window !== "undefined" && (window as any).printbkCounter?.isCounterApp) {
      if (localStorage.getItem("printbk_unpaired") === "true") return false
      const bridgeToken = (window as any).printbkCounter?.getStaffTokenSync?.()
      if (bridgeToken && !bridgeToken.includes("9021")) return true
    }
    const paired = localStorage.getItem("printbk-paired") === "true"
    return paired && !!token && !token.includes("9021")
  } catch {
    return false
  }
}

export class StaffApiError extends Error {
  status: number
  data?: any
  constructor(message: string, status: number, data?: any) {
    super(message)
    this.name = "StaffApiError"
    this.status = status
    this.data = data
  }
}

async function staffFetch(endpoint: string, options: RequestInit = {}): Promise<Response> {
  const token = getStaffToken()
  const headers = new Headers(options.headers || {})
  
  if (token && !headers.has("X-Staff-Device-Token")) {
    headers.set("X-Staff-Device-Token", token)
  }
  try {
    const devId = typeof localStorage !== "undefined" ? localStorage.getItem(DEVICE_ID_KEY) : null
    if (devId && !headers.has("X-Staff-Device-Id")) {
      headers.set("X-Staff-Device-Id", devId)
    }
    const counterId = typeof localStorage !== "undefined" ? localStorage.getItem("printbk_counter_id") : null
    if (counterId && !headers.has("X-Counter-Id")) {
      headers.set("X-Counter-Id", counterId)
    }
  } catch (_) {}
  if (typeof localStorage !== 'undefined' && localStorage.getItem("printbk_include_test") === "true") {
    headers.set("X-Include-Test", "true")
  }
  if (!headers.has("Content-Type") && options.body && typeof options.body === "string") {
    headers.set("Content-Type", "application/json")
  }

  // Prepend /server/api if not present
  const url = endpoint.startsWith("/server/api") ? endpoint : `/server/api${endpoint}`
  const method = String(options.method || "GET").toUpperCase()
  const maxAttempts = method === "GET" ? 3 : 2

  let lastErr: any = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Allow up to 20s on degraded campus/cellular links before aborting
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 20000)
    const signal = options.signal || controller.signal

    try {
      const response = await fetch(url, {
        ...options,
        headers,
        signal
      })

      if (response.status === 401 || response.status === 403) {
        clearStaffCredentials()
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("printbk-unauthorized"))
        }
        const data = await response.clone().json().catch(() => ({}))
        throw new StaffApiError(data?.error || "Unauthorized: Staff device credentials rejected or expired.", response.status, data)
      }

      if (response.status >= 500 && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 400 * attempt))
        continue
      }

      if (response.ok && typeof window !== "undefined") {
        if (method !== "GET" && !endpoint.includes("/pair")) {
          window.dispatchEvent(new CustomEvent("printbk-staff-mutated"))
        }
      }

      return response
    } catch (err: any) {
      lastErr = err
      if (err?.name === "StaffApiError") throw err
      if (options.signal?.aborted) throw err
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 450 * attempt))
        continue
      }
      throw err
    } finally {
      clearTimeout(timeoutId)
    }
  }
  throw lastErr || new Error("Network request failed")
}

export async function pairStaffDevice(setupCode: string, label = "Counter PC") {
  const res = await fetch("/server/api/staff/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ setupCode: setupCode.trim(), label }),
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to pair device", res.status, data)
  }
  if (data.deviceToken && data.deviceId) {
    setStaffCredentials(data.deviceId, data.deviceToken)
  }
  return data
}

export async function fetchLiveFeed(cursor?: string, lastEtag?: string, forceRefresh?: boolean) {
  const headers: Record<string, string> = {}
  if (lastEtag && !forceRefresh) {
    headers["If-None-Match"] = lastEtag
  }
  if (forceRefresh) {
    headers["X-Refresh"] = "true"
  }
  const params = new URLSearchParams()
  if (cursor && !forceRefresh) params.set("cursor", cursor)
  if (forceRefresh) params.set("refresh", "true")
  const query = params.toString() ? `?${params.toString()}` : ""
  const res = await staffFetch(`/staff/live${query}`, {
    method: "GET",
    headers,
  })

  if (res.status === 304) {
    return { notModified: true as const, etag: lastEtag }
  }

  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to fetch live feed", res.status, data)
  }
  const etag = res.headers.get("ETag") || undefined
  return { notModified: false as const, data, etag }
}

export async function collectCash(orderId: number | string) {
  const res = await staffFetch(`/staff/orders/${orderId}/collect-cash`, {
    method: "POST",
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to collect cash", res.status, data)
  }
  return data
}

export async function approvePrintItem(
  itemId: string,
  orderId?: string | number,
  targetPrinter?: string,
  printerMapping?: Record<string, string>
) {
  const deviceId = typeof localStorage !== "undefined" ? (localStorage.getItem(DEVICE_ID_KEY) || undefined) : undefined
  const counterId = typeof localStorage !== "undefined" ? (localStorage.getItem("printbk_counter_id") || undefined) : undefined
  const res = await staffFetch(`/staff/items/${itemId}/approve-print`, {
    method: "POST",
    body: (orderId || targetPrinter || printerMapping || deviceId || counterId)
      ? JSON.stringify({ orderId, targetPrinter, printerMapping, device_id: deviceId, counterId })
      : undefined,
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to approve print", res.status, data)
  }
  ;(window as any)?.printbkCounter?.wakeAgent?.().catch?.(() => {})
  return data
}

export async function retryPrintItem(itemId: string, manualReprint = false) {
  const res = await staffFetch(`/staff/items/${itemId}/retry`, {
    method: "POST",
    body: JSON.stringify({ manualReprint: Boolean(manualReprint) }),
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to retry print", res.status, data)
  }
  ;(window as any)?.printbkCounter?.wakeAgent?.().catch?.(() => {})
  return data
}

export async function markItemDone(itemId: string) {
  const res = await staffFetch(`/staff/items/${itemId}/done`, {
    method: "POST",
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to mark item done", res.status, data)
  }
  return data
}

export async function quoteItem(itemId: string, price: number) {
  const res = await staffFetch(`/staff/items/${itemId}/quote`, {
    method: "POST",
    body: JSON.stringify({ price }),
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to send quote", res.status, data)
  }
  return data
}

export async function rejectOrder(orderId: number | string, reason: string) {
  const res = await staffFetch(`/staff/orders/${orderId}/reject`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to reject order", res.status, data)
  }
  return data
}

export async function undoAction(actionId: string) {
  const res = await staffFetch("/staff/undo", {
    method: "POST",
    body: JSON.stringify({ actionId }),
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to undo action", res.status, data)
  }
  return data
}

export async function fetchTodayAnalytics() {
  const res = await staffFetch("/staff/today", { method: "GET" })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to fetch today analytics", res.status, data)
  }
  return data
}

export async function fetchHistoryOrders(params?: {
  search?: string
  limit?: number
  offset?: number
  date?: string
  payment?: string
}) {
  const query = new URLSearchParams()
  if (params?.search) query.set("search", params.search)
  if (params?.limit) query.set("limit", String(params.limit))
  if (params?.offset) query.set("offset", String(params.offset))
  if (params?.date) query.set("date", params.date)
  if (params?.payment && params.payment !== "All payments") query.set("payment", params.payment)

  const res = await staffFetch(`/staff/history?${query.toString()}`, { method: "GET" })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to fetch order history", res.status, data)
  }
  return data
}

export async function fetchShopSettings() {
  const res = await staffFetch("/staff/settings", { method: "GET" })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to fetch shop settings", res.status, data)
  }
  return data.settings
}

export async function updateShopSettings(settings: Record<string, any>) {
  const res = await staffFetch("/staff/settings", {
    method: "PUT",
    body: JSON.stringify(settings),
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to update shop settings", res.status, data)
  }
  return data
}

export async function fetchPairedDevices() {
  const res = await staffFetch("/staff/devices", { method: "GET" })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to fetch paired devices", res.status, data)
  }
  return data
}

export async function revokeDevice(deviceId: string) {
  const res = await staffFetch(`/staff/devices/${deviceId}/revoke`, {
    method: "POST",
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to revoke device", res.status, data)
  }
  return data
}

export async function testPrintPrinter(printerId: string, printerName?: string) {
  const res = await staffFetch(`/staff/printers/${encodeURIComponent(printerId)}/test-print`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ printerName: printerName || printerId }),
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to trigger test print", res.status, data)
  }
  return data
}

export async function printQrPrinter(printerId: string, printerName?: string) {
  const res = await staffFetch(`/staff/printers/${encodeURIComponent(printerId)}/print-qr`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ printerName: printerName || printerId }),
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to trigger QR print", res.status, data)
  }
  return data
}

export async function addStaffPrinter(name: string, role: string = "both", ip?: string, port?: number, protocol?: string, deviceId?: string) {
  const resolvedDeviceId = deviceId || (typeof localStorage !== "undefined" ? localStorage.getItem(DEVICE_ID_KEY) : null) || undefined
  const res = await staffFetch("/staff/printers/add", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, role, ip, port, protocol, ...(resolvedDeviceId ? { device_id: resolvedDeviceId } : {}) }),
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to add printer", res.status, data)
  }
  return data
}

export async function purgeStaleOrders(all = false) {
  const res = await staffFetch(all ? "/staff/orders/purge-all" : "/staff/orders/purge-stale", {
    method: "POST",
    body: JSON.stringify({ all })
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to purge stale orders", res.status, data)
  }
  return data
}

export async function getPairedCounters() {
  const res = await staffFetch("/staff/counters")
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to fetch paired counters", res.status, data)
  }
  return data.counters || []
}

export async function revokePairedCounter(counterId: string) {
  const res = await staffFetch(`/staff/counters/${counterId}/revoke`, {
    method: "POST"
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to revoke counter", res.status, data)
  }
  return data
}

export async function resetAllCounters() {
  const res = await staffFetch("/staff/counters/reset-all", {
    method: "POST"
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to reset connected PCs", res.status, data)
  }
  return data
}

export async function getUnderReviewOrders() {
  const res = await staffFetch("/admin/orders/under-review")
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to fetch under-review orders", res.status, data)
  }
  return data.orders || []
}

export async function verifyAdminOrder(orderId: string, action: "approve" | "reject", notes?: string) {
  const res = await staffFetch("/admin/orders/verify", {
    method: "POST",
    body: JSON.stringify({ orderId, action, notes }),
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to verify order", res.status, data)
  }
  return data
}

export async function testUpilerifyConnection(upilerifyBaseUrl?: string, upilerifyApiKey?: string) {
  const res = await staffFetch("/upilerify/test-connection", {
    method: "POST",
    body: JSON.stringify({ upilerifyBaseUrl, upilerifyApiKey }),
  })
  const data = await res.json()
  if (!res.ok) {
    throw new StaffApiError(data.error || "Failed to test UPILerify connection", res.status, data)
  }
  return data
}



