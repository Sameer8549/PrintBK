import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import QRCode from "qrcode"
import {
  isStaffPaired,
  setStaffCredentials,
  isDesktopCounterApp,
  getStaffToken,
  pairStaffDevice,
  collectCash,
  approvePrintItem,
  retryPrintItem,
  markItemDone,
  quoteItem,
  rejectOrder,
  fetchTodayAnalytics,
  fetchHistoryOrders,
  fetchShopSettings,
  updateShopSettings,
  testPrintPrinter,
  printQrPrinter,
  addStaffPrinter,
  purgeStaleOrders,
  getPairedCounters,
  revokePairedCounter,
  resetAllCounters,
  getUnderReviewOrders,
  verifyAdminOrder,
  testUpilerifyConnection,
} from "./api/client"
import { useStaffLive, LiveItem, LivePrinter, LiveShop, LiveRecentlyPrinted } from "./api/useStaffLive"
import { downloadQrPdf, previewQrPdf } from "./qrPosterPdf"
import { downloadStaffReceiptPdf, computeStapleSheetMetrics, downloadFullReportsForJob, resolveStaffSelectedPagesCount } from "./staffReceiptPdf"
import { DownloadPage } from "./DownloadPage"

export type Payment = "paid" | "upi" | "cash_due" | "cash_collected"
export type Service =
  | "bw"
  | "colour"
  | "passport"
  | "photos"
  | "report"

export type Job = {
  key: string
  order: number
  orderId: number | string
  service: Service
  uploaded: string
  payment: Payment
  amount: number
  itemPrice?: number
  state: string
  linked?: boolean
  disabled?: boolean
  values: string[]
  detail: string
  pickup_code: string
  utrNumber?: string
  utr?: string
  rawStatus: string
  created_at?: string
  payment_time?: string
  printed_at?: string
  delete_after?: string
  files_deleted_at?: string
  cloudId?: string
  payload?: any
}

type TableConfig = {
  id: Service
  title: string
  icon: string
  meta: string
  columns: string[]
  action: "print" | "done" | "quote"
}

type RecentPrint = {
  key: string
  order: number
  pickup: string
  printedAt: string
  expiresAt: number
  deleted: boolean
  job: Job
}

const tables: TableConfig[] = [
  {
    id: "bw",
    title: "Black & White Documents",
    icon: "printer",
    meta: "B&W PRINTER",
    columns: ["Pages", "B&W", "Colour"],
    action: "print",
  },
  {
    id: "colour",
    title: "Colour Documents",
    icon: "colour",
    meta: "COLOUR PRINTER",
    columns: ["Pages", "B&W", "Colour"],
    action: "print",
  },
  {
    id: "passport",
    title: "Passport",
    icon: "photo",
    meta: "4×6 PASSPORT PRINTER",
    columns: ["Pages", "B&W", "Colour"],
    action: "print",
  },
  {
    id: "photos",
    title: "A4 Photos",
    icon: "photo",
    meta: "A4 PHOTO PRINTER",
    columns: ["Pages", "B&W", "Colour"],
    action: "print",
  },
  {
    id: "report",
    title: "Reports",
    icon: "copy",
    meta: "B&W + COLOUR PRINTERS",
    columns: ["Pages", "B&W", "Colour"],
    action: "print",
  },
]

const paymentLabel: Record<Payment, string> = {
  paid: "PAID ONLINE",
  upi: "UPI PAID, VERIFY",
  cash_due: "COLLECT",
  cash_collected: "CASH COLLECTED",
}

function mapKindToService(kind: string): Service {
  switch (kind) {
    case "document_bw":
    case "bw":
      return "bw"
    case "document_colour":
    case "colour":
      return "colour"
    case "photo":
    case "photos":
      return "photos"
    case "report":
    case "reports":
      return "report"
    default:
      return "bw"
  }
}

function mapPaymentStatus(status: string): Payment {
  switch (status) {
    case "paid_online":
    case "paid_verified":
    case "paid":
    case "PAID":
      return "paid"
    case "UNDER_REVIEW":
    case "upi_claimed":
    case "upi_started":
    case "upi":
      return "upi"
    case "pending_cash":
    case "cash_due":
      return "cash_due"
    case "cash_collected":
      return "cash_collected"
    default:
      return "cash_due"
  }
}

function formatUploadedWait(isoDate?: string): string {
  if (!isoDate) return "Just now"
  try {
    const d = new Date(isoDate)
    const timeStr = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
    const diffMinutes = Math.max(0, Math.floor((Date.now() - d.getTime()) / 60000))
    if (diffMinutes === 0) return `${timeStr} · just now`
    return `${timeStr} · waiting ${diffMinutes}m`
  } catch {
    return "Just now"
  }
}

function formatTimeAgo(isoDate?: string): string {
  if (!isoDate) return "Just now"
  try {
    const d = new Date(isoDate)
    const diffMinutes = Math.max(0, Math.floor((Date.now() - d.getTime()) / 60000))
    if (diffMinutes === 0) return "Just now"
    return `${diffMinutes}m ago`
  } catch {
    return "Just now"
  }
}

function formatTimeOnly(isoDate?: string): string {
  if (!isoDate) return "—"
  try {
    const d = new Date(isoDate)
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
  } catch {
    return "—"
  }
}

function mapStatusToDisplay(item: LiveItem): string {
  switch (item.status) {
    case "preparing":
      return "Preparing"
    case "ready_to_print":
      return "Ready to print"
    case "sending":
      return "Sending to printer"
    case "printing":
      return item.pages_total ? `Printing ${item.pages_done}/${item.pages_total}` : "Printing"
    case "printed":
      return "PRINTED ✓"
    case "failed":
      return item.payload?.errorCode ? `Error: ${item.payload.errorCode}` : "Printer error"
    case "waiting_for_print":
      return "Waiting for print"
    case "ready_to_bind":
      return "Ready to bind"
    case "done":
      return "DONE ✓"
    case "quote_waiting":
      return "Waiting for quote"
    case "quote_sent":
      return "Quote sent"
    case "quote_accepted":
      return "Quote accepted"
    case "expired":
      return "Expired"
    case "cancelled":
      return "Cancelled"
    case "rejected":
      return "Rejected"
    default:
      return item.status
  }
}

function isPassportPhotoPayload(pld: any): boolean {
  const fileMetaTxt = Array.isArray(pld?.files)
    ? pld.files.map((f: any) => `${f?.photoLayout || ""} ${f?.settings?.photoLayout || ""} ${f?.photoSize || ""} ${f?.settings?.photoSize || ""}`).join(" ")
    : ""
  const layoutTxt = `${String(pld?.photoLayout || pld?.layout || pld?.photoSize || "")} ${fileMetaTxt}`.toLowerCase()
  const paperTxt = String(
    pld?.paper
    || pld?.size
    || (Array.isArray(pld?.files) && (pld.files.find((f: any) => f?.settings?.paper)?.settings?.paper || pld.files.find((f: any) => f?.paper)?.paper))
    || ""
  ).toLowerCase()
  const isExplicitA4 = paperTxt === "a4" && String(pld?.size || "").toLowerCase() !== "passport" && String(pld?.photoSize || "").toLowerCase() !== "passport"
  return !isExplicitA4 && (String(pld?.size || "").toLowerCase() === "passport" || layoutTxt.includes("passport"))
}

function mapLiveItemToJob(item: LiveItem): Job {
  const rawService = mapKindToService(item.kind)
  const payment = mapPaymentStatus(item.payment_status)
  const state = mapStatusToDisplay(item)
  const pld = item.payload || {}
  const service: Service = rawService === "photos" && isPassportPhotoPayload(pld) ? "passport" : rawService

  // If item already contains structured values array (e.g. injected in test fixtures), use it
  let values: string[] = []
  if (Array.isArray(pld.values) && pld.values.length > 0) {
    values = pld.values
  } else {
    const docPages = resolveStaffSelectedPagesCount(pld)
    const copiesMult = Math.max(1, Number(pld.copies || 1))

    switch (service) {
      case "bw": {
        const bwCnt = Number(pld.bwPagesCount ?? docPages) || 0
        const tot = docPages || bwCnt || 1
        values = [`${tot} page${tot === 1 ? "" : "s"}`, `${bwCnt} page${bwCnt === 1 ? "" : "s"}`, "0"]
        break
      }
      case "colour": {
        const colCnt = Number(pld.colourPagesCount ?? docPages) || 0
        const bwCnt = Number(pld.bwPagesCount ?? Math.max(0, (docPages || colCnt) - colCnt)) || 0
        const tot = docPages || (bwCnt + colCnt) || 1
        values = [`${tot} page${tot === 1 ? "" : "s"}`, `${bwCnt} page${bwCnt === 1 ? "" : "s"}`, `${colCnt} page${colCnt === 1 ? "" : "s"}`]
        break
      }
      case "passport":
      case "photos": {
        const sheetsCnt = Math.max(1, Number(pld.totalSheets || pld.pagesTotal || pld.pagesCount || copiesMult || 1))
        const isBwPhoto = String(pld.colourMode || pld.colorMode || "").toLowerCase().includes("bw") || String(pld.colourMode || "").toLowerCase().includes("b&w")
        const fileMetaTxt = Array.isArray(pld.files)
          ? pld.files.map((f: any) => `${f?.photoLayout || ""} ${f?.settings?.photoLayout || ""} ${f?.photoSize || ""} ${f?.settings?.photoSize || ""}`).join(" ")
          : ""
        const layoutTxt = `${String(pld.photoLayout || pld.layout || pld.photoSize || "")} ${fileMetaTxt}`.toLowerCase()
        const paperTxt = String(
          pld.paper
          || pld.size
          || (Array.isArray(pld.files) && (pld.files.find((f: any) => f?.settings?.paper)?.settings?.paper || pld.files.find((f: any) => f?.paper)?.paper))
          || ""
        ).toLowerCase()
        const isExplicitA4 = paperTxt === "a4" && String(pld.size || "").toLowerCase() !== "passport" && String(pld.photoSize || "").toLowerCase() !== "passport"
        const isPassportPhoto = service === "passport"
        const is4x6Photo = isPassportPhoto || (!isExplicitA4 && (paperTxt === "4x6" || layoutTxt.includes("4x6") || layoutTxt.includes("4×6")))
        const sheetLabel = isPassportPhoto ? "Passport 4×6" : (is4x6Photo ? "4×6" : "A4")
        values = [
          `${sheetsCnt} ${sheetLabel} sheet${sheetsCnt === 1 ? "" : "s"}`,
          isBwPhoto ? String(sheetsCnt) : "0",
          isBwPhoto ? "0" : String(sheetsCnt),
        ]
        break
      }
      case "report": {
        const repBw = Number(pld.bwPagesCount || 0)
        const repCol = Number(pld.colourPagesCount || 0)
        const tot = docPages || (repBw + repCol) || 1
        values = [
          `${tot} page${tot === 1 ? "" : "s"}`,
          `${repBw} page${repBw === 1 ? "" : "s"}`,
          `${repCol} page${repCol === 1 ? "" : "s"}`,
        ]
        break
      }
    }
  }

  const detail = pld.detail || `Order #${item.order_number}. Pickup code ${item.pickup_code}.`

  return {
    key: item.id,
    order: item.order_number,
    orderId: item.order_id,
    service,
    uploaded: formatUploadedWait(item.created_at),
    payment,
    amount: Number((item as any).order_total ?? (item as any).orderTotal ?? item.price ?? 0) || 0,
    itemPrice: Number(item.price ?? 0) || 0,
    state,
    linked: !!item.linked_print_item_id,
    disabled: item.status === "waiting_for_print",
    values,
    detail,
    pickup_code: item.pickup_code,
    utrNumber: (item as any).utrNumber || (item as any).utr || pld.utrNumber || pld.utr || null,
    utr: (item as any).utrNumber || (item as any).utr || pld.utrNumber || pld.utr || null,
    rawStatus: item.status,
    created_at: item.created_at,
    printed_at: item.printed_at,
    delete_after: item.delete_after,
    files_deleted_at: item.files_deleted_at,
    cloudId: (item as any).cloudId || (item as any).cloud_id || (item as any).specifications?.cloudId || pld.cloudId || pld.cloud_id || pld.specifications?.cloudId || (pld.files && pld.files[0]?.cloudId) || (Array.isArray(pld.fileRefs) ? pld.fileRefs[0] : undefined) || (Array.isArray((item as any).file_refs) ? (item as any).file_refs[0] : undefined) || (typeof (item as any).file_refs === 'string' && (() => { try { return JSON.parse((item as any).file_refs)[0] } catch(_) { return undefined } })()),
    payload: pld,
  }
}

function Icon({ name, size = 20 }: { name: string; size?: number }) {
  const paths: Record<string, React.ReactNode> = {
    check: <path d="m5 12 4 4L19 6" />,
    eye: <><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" /><circle cx="12" cy="12" r="2.5" /></>,
    cash: <><path d="M8 4h5a4 4 0 0 1 0 8H8m0-4h8M8 12l7 8" /></>,
    printer: <><path d="M7 8V3h10v5M7 17H5a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" /><path d="M7 14h10v7H7z" /></>,
    colour: <><circle cx="12" cy="12" r="9" /><path d="M12 3v18M3 12h18M5.5 5.5l13 13" /></>,
    photo: <><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="9" r="2" /><path d="m3 17 5-5 4 4 3-3 6 6" /></>,
    bind: <><path d="M6 3v18M10 4h9v16h-9" /><path d="M3 7h6M3 12h6M3 17h6" /></>,
    layers: <><path d="m12 2 9 5-9 5-9-5 9-5Z" /><path d="m3 12 9 5 9-5M3 17l9 5 9-5" /></>,
    scan: <><path d="M4 7V4h3M17 4h3v3M20 17v3h-3M7 20H4v-3M7 12h10" /></>,
    copy: <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></>,
    type: <><path d="M4 5V3h16v2M9 21h6M12 3v18" /></>,
    volume: <><path d="M11 5 6 9H3v6h3l5 4V5Z" /><path d="M15 9a4 4 0 0 1 0 6M18 6a8 8 0 0 1 0 12" /></>,
    calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M16 3v4M8 3v4M3 10h18" /></>,
    analytics: <><path d="M4 20V10M10 20V4M16 20v-7M22 20H2" /></>,
    settings: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M4.9 4.9 7 7M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1" /></>,
    search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
    receipt: <><path d="M5 3v18l2.5-1.5L10 21l2-1.5L14 21l2.5-1.5L19 21V3H5Z" /><path d="M8 8h8M8 12h8M8 16h5" /></>,
    download: <><path d="M12 3v12m0 0-4-4m4 4 4-4" /><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" /></>,
    close: <><path d="M18 6 6 18M6 6l12 12" /></>,
  }
  return <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>
}

function Button({ children, onClick, kind = "plain", disabled = false, className = "", style, title }: { children: React.ReactNode; onClick?: (event: React.MouseEvent) => void; kind?: "primary" | "plain" | "ghost" | "danger" | "receipt" | "report" | "reject"; disabled?: boolean; className?: string; style?: React.CSSProperties; title?: string }) {
  return <button className={`button button--${kind} ${className}`} type="button" onClick={onClick} disabled={disabled} style={style} title={title}>{children}</button>
}

function LiveIndicator({ offline = false }: { offline?: boolean }) {
  return <div className={`live-status ${offline ? "is-offline" : ""}`}><i /><span><b>{offline ? "OFFLINE" : "LIVE"}</b><small>{offline ? "Waiting to reconnect" : "Connected"}</small></span></div>
}

function PrinterPill({ role, name, online = true }: { role: string; name: string; online?: boolean }) {
  return <div className={`printer-pill ${online ? "" : "is-offline"}`}><i /><span><small>{role}</small>{name}</span></div>
}

function TableTitleBar({ config, count, meta }: { config: TableConfig; count: number; meta?: string }) {
  return <div className="service-title"><div className="service-symbol"><Icon name={config.icon} size={24} /></div><div><strong>{config.title}</strong><span>{meta || config.meta}</span></div><b>{count}</b></div>
}

function Countdown({ expiresAt, deleted = false, compact = false }: { expiresAt: number; deleted?: boolean; compact?: boolean }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  if (deleted || expiresAt <= now) return <span>FILES DELETED</span>
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
  return <span>{compact ? time : `FILES DELETE IN ${time}`}</span>
}

function ActionButton({
  action,
  primary = false,
  disabled = false,
  pressed = false,
  loading = false,
  onClick,
}: {
  action: "cash" | "print" | "retry" | "done" | "quote"
  primary?: boolean
  disabled?: boolean
  pressed?: boolean
  loading?: boolean
  onClick?: (event: React.MouseEvent) => void
}) {
  const labels = { cash: "COLLECT CASH", print: "APPROVE & PRINT", retry: "RETRY PRINT", done: "DONE", quote: "SEND QUOTE" }
  return (
    <Button
      kind={primary ? "primary" : "plain"}
      disabled={disabled || loading}
      className={pressed ? "is-forced-pressed" : ""}
      onClick={onClick}
    >
      {loading ? "WORKING…" : labels[action]}
      {!loading && action === "cash" && <kbd>C</kbd>}
      {!loading && (action === "print" || action === "retry") && <kbd>↵</kbd>}
    </Button>
  )
}

function PageChip({ page, colour = false }: { page: number; colour?: boolean }) {
  return <span className={colour ? "colour-page" : ""}>P{page}</span>
}

function OrientationNote({ title = "Standard layout", note = "Fitted automatically based on student document layout." }: { title?: string; note?: string }) {
  return <div className="orientation-card"><div className="sheet-illustration"><span>1</span><i /></div><div><span>ORIENTATION PER PAGE</span><b>{title}</b><p>{note}</p></div></div>
}

function Banner({ tone, children }: { tone: "warning" | "error" | "info"; children: React.ReactNode }) {
  return <div className={`component-banner ${tone}`}><Icon name={tone === "warning" ? "eye" : tone === "error" ? "settings" : "check"} />{children}</div>
}

function Skeleton({ rows = 3 }: { rows?: number }) {
  return <div className="component-skeleton">{Array.from({ length: rows }, (_, index) => <i key={index} />)}</div>
}

function SettingRow({ title, help, checked, onChange, disabled = false }: { title: string; help: string; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) {
  return <div className={`toggle-row ${disabled ? "disabled" : ""}`}><div><strong>{title}</strong><span>{help}</span></div><Toggle checked={checked} disabled={disabled} onChange={onChange} /></div>
}

function PrinterDropdownRow({
  value,
  printers = [],
  onSelect,
  onTest,
  role = "both",
  allowEmpty = false,
  emptyLabel = "— Select printer —",
}: {
  value: string
  printers?: LivePrinter[]
  onSelect?: (printerName: string) => void
  onTest: () => void
  role?: "bw" | "bw_small" | "colour" | "colour_small" | "photo" | "photo_bw" | "passport_photo" | "both"
  allowEmpty?: boolean
  emptyLabel?: string
}) {
  const [mode, setMode] = useState<"idle" | "custom" | "ip">("idle")
  const [customName, setCustomName] = useState("")
  const [ipAddress, setIpAddress] = useState("")
  const [ipPort, setIpPort] = useState("9100")
  const [ipProtocol, setIpProtocol] = useState<"raw" | "lpr">("raw")
  const [ipBusy, setIpBusy] = useState(false)
  const [ipStatus, setIpStatus] = useState<string | null>(null)

  const handleCustomSubmit = () => {
    if (customName.trim()) {
      onSelect?.(customName.trim())
      setMode("idle")
      setCustomName("")
    }
  }

  const handleIpSubmit = async () => {
    const cleanIp = ipAddress.trim()
    if (!cleanIp) {
      setIpStatus("Enter a valid IP address or hostname (e.g. 192.168.1.100)")
      return
    }
    const port = Number(ipPort) || (ipProtocol === "lpr" ? 515 : 9100)
    const name = customName.trim() || `Network Printer (${cleanIp}:${port})`
    setIpBusy(true)
    setIpStatus(null)
    try {
      if (typeof window !== "undefined" && (window as any).printbkCounter?.addIpPrinter) {
        const res = await (window as any).printbkCounter.addIpPrinter({
          name,
          role,
          ip: cleanIp,
          port,
          protocol: ipProtocol,
        })
        if (res && res.ok === false) {
          throw new Error(res.error || "Could not connect to IP printer")
        }
      }
      await addStaffPrinter(name, role, cleanIp, port, ipProtocol)
      onSelect?.(name)
      setIpStatus(`Connected ${name} (${cleanIp}:${port})`)
      setMode("idle")
      setCustomName("")
      setIpAddress("")
    } catch (err: any) {
      setIpStatus(`Error: ${err?.message || "Failed to connect IP printer"}`)
    } finally {
      setIpBusy(false)
    }
  }

  return (
    <div className="printer-select-row-wrap" style={{ width: "100%" }}>
      <div className="printer-select-row">
        <select
          value={value}
          onChange={(e) => {
            if (e.target.value === "__custom__") {
              setMode("custom")
              setIpStatus(null)
            } else if (e.target.value === "__ip__") {
              setMode("ip")
              setIpStatus(null)
            } else if (e.target.value) {
              setMode("idle")
              setIpStatus(null)
              onSelect?.(e.target.value)
            } else if (allowEmpty) {
              setMode("idle")
              setIpStatus(null)
              onSelect?.("")
            }
          }}
        >
          <option value="">{emptyLabel}</option>
          {printers.map((p) => (
            <option key={p.id || p.name} value={p.name}>
              {p.name} ({p.online ? "Online" : "Ready / Spooler"})
            </option>
          ))}
          {value && !printers.some((p) => p.name === value) && (
            <option value={value}>{value} (Configured)</option>
          )}
          <option value="__ip__">🌐 Connect via IP Address (Network / LAN)…</option>
          <option value="__custom__">+ Add / Type printer name…</option>
        </select>
        <Button onClick={onTest}>TEST PRINT</Button>
      </div>
      {ipStatus && mode === "idle" && (
        <div style={{ marginTop: 6, fontSize: 12, fontWeight: 700, color: ipStatus.startsWith("Error") ? "#dc2626" : "#15803d" }}>
          {ipStatus}
        </div>
      )}

      {mode === "custom" && (
        <div className="custom-printer-input" style={{ display: "flex", gap: 8, marginTop: 10 }}>
          <input
            type="text"
            placeholder="Type printer name (e.g. EPSON L3110 Series, Canon G3010)"
            value={customName}
            onChange={(e) => setCustomName(e.target.value)}
            style={{ flex: 1, padding: "8px 12px", border: "2px solid var(--ink)", borderRadius: 8, fontSize: 14 }}
            autoFocus
            onKeyDown={(e) => {
              if (e.key === "Enter") handleCustomSubmit()
              if (e.key === "Escape") setMode("idle")
            }}
          />
          <Button kind="primary" onClick={handleCustomSubmit} style={{ minHeight: 44, padding: "0 14px" }}>SAVE</Button>
          <Button kind="ghost" onClick={() => setMode("idle")} style={{ minHeight: 44, padding: "0 12px" }}>CANCEL</Button>
        </div>
      )}

      {mode === "ip" && (
        <div className="ip-printer-input" style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 10, background: "#f8fafc", padding: 12, borderRadius: 10, border: "1.5px solid #cbd5e1" }}>
          <strong style={{ fontSize: 12, color: "#0f172a", textTransform: "uppercase", letterSpacing: 0.5 }}>Connect Network / IP Printer</strong>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input
              type="text"
              placeholder="IP Address (e.g. 192.168.1.100)"
              value={ipAddress}
              onChange={(e) => setIpAddress(e.target.value)}
              style={{ flex: 2, minWidth: 160, padding: "8px 12px", border: "1.5px solid #94a3b8", borderRadius: 8, fontSize: 13 }}
              autoFocus
            />
            <input
              type="text"
              placeholder="Port (9100 RAW / 515 LPR)"
              value={ipPort}
              onChange={(e) => setIpPort(e.target.value)}
              style={{ flex: 1, minWidth: 100, padding: "8px 12px", border: "1.5px solid #94a3b8", borderRadius: 8, fontSize: 13 }}
            />
            <select
              value={ipProtocol}
              onChange={(e) => setIpProtocol(e.target.value as any)}
              style={{ padding: "8px 12px", border: "1.5px solid #94a3b8", borderRadius: 8, fontSize: 13, background: "#fff" }}
            >
              <option value="raw">RAW (Port 9100)</option>
              <option value="lpr">LPR / LPD (Port 515)</option>
            </select>
          </div>
          <input
            type="text"
            placeholder="Display name (optional, e.g. HP LaserJet 1020 - Counter)"
            value={customName}
            onChange={(e) => setCustomName(e.target.value)}
            style={{ padding: "8px 12px", border: "1.5px solid #94a3b8", borderRadius: 8, fontSize: 13 }}
            onKeyDown={(e) => {
              if (e.key === "Enter") handleIpSubmit()
              if (e.key === "Escape") setMode("idle")
            }}
          />
          {ipStatus && (
            <div style={{ fontSize: 12, fontWeight: 700, color: ipStatus.startsWith("Error") ? "#dc2626" : "#15803d" }}>
              {ipStatus}
            </div>
          )}
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <Button kind="ghost" onClick={() => { setMode("idle"); setIpStatus(null); }} style={{ minHeight: 36, padding: "0 12px" }}>CANCEL</Button>
            <Button kind="primary" disabled={ipBusy} onClick={handleIpSubmit} style={{ minHeight: 36, padding: "0 16px" }}>{ipBusy ? "CONNECTING…" : "CONNECT IP PRINTER"}</Button>
          </div>
        </div>
      )}
    </div>
  )
}

function KpiTile({ label, value, change, spark, lime = false }: { label: string; value: string; change: string; spark: number[]; lime?: boolean }) {
  return <article className={`kpi-tile ${lime ? "lime" : ""}`}><span>{label}</span><strong>{value}</strong><Sparkline values={spark} /><b>{change} <small>vs yesterday</small></b></article>
}

function Header({
  open,
  setOpen,
  closedSince,
  printers,
  shop,
  online,
  refreshing = false,
  onRefresh,
  updateInfo,
  onOpenUpdate,
  view,
  onPrinters,
  onSettings,
  onToday,
  onOrders,
}: {
  open: boolean
  setOpen: (open: boolean) => void
  closedSince?: number | null
  printers: LivePrinter[]
  shop?: LiveShop
  online: boolean
  refreshing?: boolean
  onRefresh?: () => void
  updateInfo?: any
  onOpenUpdate?: () => void
  view?: string
  onPrinters: () => void
  onSettings: () => void
  onToday: () => void
  onOrders: () => void
}) {
  const [sound, setSound] = useState(true)
  const mappedBwName = (shop as any)?.printer_mapping?.bw || (shop as any)?.shop_info?.printer_mapping?.bw || ""
  const mappedBwSmallName = (shop as any)?.printer_mapping?.bw_small || (shop as any)?.shop_info?.printer_mapping?.bw_small || ""
  const mappedColourName = (shop as any)?.printer_mapping?.colour || (shop as any)?.shop_info?.printer_mapping?.colour || ""
  const mappedColourSmallName = (shop as any)?.printer_mapping?.colour_small || (shop as any)?.shop_info?.printer_mapping?.colour_small || ""
  const bwMatched = mappedBwName
    ? printers.find((p) => p.name.toLowerCase() === mappedBwName.toLowerCase()) || { id: mappedBwName, name: mappedBwName, role: "bw", online: online }
    : printers.find((p) => p.role === "bw") || printers[0]
  const bwSmallMatched = mappedBwSmallName
    ? printers.find((p) => p.name.toLowerCase() === mappedBwSmallName.toLowerCase()) || { id: mappedBwSmallName, name: mappedBwSmallName, role: "bw_small", online: online }
    : null
  const colourMatched = mappedColourName
    ? printers.find((p) => p.name.toLowerCase() === mappedColourName.toLowerCase()) || { id: mappedColourName, name: mappedColourName, role: "colour", online: online }
    : printers.find((p) => p.role === "colour") || printers.find((p) => p.name !== bwMatched?.name) || bwMatched
  const colourSmallMatched = mappedColourSmallName
    ? printers.find((p) => p.name.toLowerCase() === mappedColourSmallName.toLowerCase()) || { id: mappedColourSmallName, name: mappedColourSmallName, role: "colour_small", online: online }
    : null
  const bwPrinter = bwMatched
  const bwSmallPrinter = bwSmallMatched
  const colourPrinter = colourMatched
  const colourSmallPrinter = colourSmallMatched

  const closedText = closedSince
    ? `CLOSED SINCE ${new Date(closedSince * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : "SHOP CLOSED"

  return (
    <header className="topbar">
      <div className="brand" role="button" tabIndex={0} onClick={onOrders}>
        <img src="./hkbk-logo.jpg" alt="HKBK Group of Institutions" />
        <div><strong>PrintBK</strong><span>COUNTER</span></div>
      </div>
      <button className={`shop-switch ${open ? "is-open" : ""}`} type="button" onClick={() => setOpen(!open)} title={open ? "Click to pause/close shop" : "Click to open shop"}>
        <span className="switch-track"><span /></span><b>{open ? "SHOP OPEN" : closedText}</b>
      </button>
      <LiveIndicator offline={!online} />
      <div className="printer-pills">
        {bwPrinter && <PrinterPill role="B&W" name={bwPrinter.name} online={bwPrinter.online} />}
        {bwSmallPrinter && <PrinterPill role="≤10P" name={bwSmallPrinter.name} online={bwSmallPrinter.online} />}
        {colourPrinter && <PrinterPill role="COLOUR" name={colourPrinter.name} online={colourPrinter.online} />}
        {colourSmallPrinter && <PrinterPill role="CLR≤10" name={colourSmallPrinter.name} online={colourSmallPrinter.online} />}
      </div>
      <nav className="nav-actions">
        {updateInfo?.updateAvailable && onOpenUpdate && (
          <Button
            kind="primary"
            onClick={onOpenUpdate}
            title={`New Counter App update v${updateInfo.latestVersion} available`}
            style={{ background: "#c8f031", color: "#0b1020", fontWeight: 900, borderColor: "#0b1020", width: "auto", minHeight: 38, padding: "0 12px", whiteSpace: "nowrap" }}
          >
            <b style={{ fontSize: 12, fontWeight: 900, letterSpacing: "0.02em" }}>{updateInfo.status === "downloaded" ? `⬆ Restart v${updateInfo.latestVersion}` : `⬆ Update v${updateInfo.latestVersion}`}</b>
          </Button>
        )}
        {onRefresh && (
          <Button kind="ghost" onClick={onRefresh} disabled={refreshing} title="Sync incoming orders immediately">
            <span style={{ display: "inline-block", animation: refreshing ? "spin 0.8s linear infinite" : undefined }}>⟳</span>
            <span>{refreshing ? "Syncing…" : "Refresh"}</span>
          </Button>
        )}
        <Button kind="ghost" className={sound ? "is-active" : ""} onClick={() => setSound(!sound)}>
          <Icon name="volume" /><span>{sound ? "Sound on" : "Sound off"}</span>
        </Button>
        <Button kind="ghost" className={view === "printers" ? "is-active" : ""} onClick={onPrinters}>
          <Icon name="printer" /><span>Printers</span>
        </Button>
        <Button kind="ghost" className={view === "today" || view === "history" ? "is-active" : ""} onClick={onToday}><Icon name="analytics" /><span>Today</span></Button>
        <Button kind="ghost" onClick={onSettings}><Icon name="settings" /><span>Settings</span></Button>
      </nav>
    </header>
  )
}

function Toggle({ checked, onChange, disabled = false }: { checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      disabled={disabled}
      className={`setting-toggle ${checked ? "on" : ""}`}
      onClick={() => onChange(!checked)}
      aria-pressed={checked}
    >
      <span className="toggle-label">{checked ? "ON" : "OFF"}</span>
      <span className="toggle-knob" />
    </button>
  )
}

function RealQRCode({ text, size = 180, className = "", showCredit = true }: { text: string; size?: number; className?: string; showCredit?: boolean }) {
  const [dataUrl, setDataUrl] = useState<string>("")

  useEffect(() => {
    QRCode.toDataURL(text, {
      margin: 1,
      width: size * 2,
      errorCorrectionLevel: "H",
      color: { dark: "#0b1020", light: "#c8f031" },
    })
      .then((url) => setDataUrl(url))
      .catch(() => {})
  }, [text, size])

  if (!dataUrl) {
    return <div className={`qr-preview ${className}`} style={{ width: size, height: size }} />
  }

  const isCompact = size <= 90
  const isMedium = size > 90 && size <= 170
  return (
    <div
      className={`real-qr-wrap ${className}`}
      style={{
        width: size,
        maxWidth: "100%",
        display: "inline-flex",
        flexDirection: "column",
        alignItems: "center",
      }}
    >
      <img src={dataUrl} alt="Scan to start order" style={{ width: size, height: size, display: "block", borderRadius: 8 }} />
      {showCredit && (
        <div
          className="qr-credit-text"
          style={{
            marginTop: isCompact ? 4 : 8,
            padding: isCompact ? "3px 6px" : isMedium ? "5px 8px" : "6px 13px",
            background: "linear-gradient(135deg, #0b1020 0%, #162038 100%)",
            border: "1.5px solid #0b1020",
            borderRadius: isMedium || isCompact ? 10 : 999,
            boxShadow: isCompact ? "1.5px 1.5px 0 #c8f031" : "2.5px 2.5px 0 #c8f031",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            flexWrap: "wrap",
            columnGap: isCompact ? 3 : 5,
            rowGap: 3,
            lineHeight: 1.15,
            maxWidth: "100%",
            boxSizing: "border-box",
          }}
        >
          <span
            style={{
              fontSize: isCompact ? 7 : isMedium ? 8.5 : 9.5,
              fontStyle: "italic",
              fontWeight: 500,
              color: "#cbd5e1",
              letterSpacing: "0.02em",
            }}
          >
            Made By
          </span>
          <span
            style={{
              fontSize: isCompact ? 7.5 : isMedium ? 10 : 11.5,
              fontWeight: 800,
              fontFamily: '"Space Grotesk", system-ui, sans-serif',
              color: "#ffffff",
              letterSpacing: "-0.01em",
            }}
          >
            Abdul Sameer
          </span>
          <span
            style={{
              fontSize: isCompact ? 6.5 : isMedium ? 7.5 : 8.5,
              fontWeight: 800,
              fontFamily: '"Space Grotesk", system-ui, sans-serif',
              background: "#c8f031",
              color: "#0b1020",
              padding: isCompact ? "1px 4px" : "1.5px 7px",
              borderRadius: 999,
              letterSpacing: "0.03em",
            }}
          >
            ISE department
          </span>
        </div>
      )}
    </div>
  )
}

function QrPosterModal({
  open,
  onClose,
  shopName = "HKBK Student Point",
  address = "HKBK College Campus, Bengaluru",
  studentUrl,
  printers = [],
  rates = {},
}: {
  open: boolean
  onClose: () => void
  shopName?: string
  address?: string
  studentUrl: string
  printers?: LivePrinter[]
  rates?: any
}) {
  const [copied, setCopied] = useState(false)
  const [selectedPrinterId, setSelectedPrinterId] = useState<string>("")
  const [printingStatus, setPrintingStatus] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (printers && printers.length > 0) {
      const onlinePrinter = printers.find((p) => p.online)
      setSelectedPrinterId(onlinePrinter ? String(onlinePrinter.id) : String(printers[0].id))
    }
  }, [printers])

  if (!open) return null

  const handleCopy = () => {
    navigator.clipboard.writeText(studentUrl)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handlePrintToPrinter = async () => {
    if (!selectedPrinterId) {
      alert("No printer selected. You can download or preview the A4 vector PDF directly.")
      return
    }
    try {
      setBusy(true)
      setPrintingStatus("Sending print job to counter printer via agent...")
      await printQrPrinter(selectedPrinterId)
      setPrintingStatus("Sent to printer successfully! ✓")
      setTimeout(() => setPrintingStatus(null), 4000)
    } catch (err: any) {
      setPrintingStatus(`Printing error: ${err.message}`)
    } finally {
      setBusy(false)
    }
  }

  const handleDownloadPdf = async () => {
    try {
      setBusy(true)
      await downloadQrPdf(studentUrl, { name: shopName, address, rates })
    } catch (err: any) {
      alert("Failed to download PDF: " + err.message)
    } finally {
      setBusy(false)
    }
  }

  const handlePreviewPdf = async () => {
    try {
      setBusy(true)
      await previewQrPdf(studentUrl, { name: shopName, address, rates })
    } catch (err: any) {
      alert("Failed to preview PDF: " + err.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="qr-modal-scrim" onClick={onClose} />
      <div className="qr-modal-container">
        {/* Top Control Bar with 1-click Browser Print & Actions */}
        <div className="qr-modal-top-bar">
          <div className="qr-bar-heading">
            <strong>Shop QR Poster (1-Page A4)</strong>
            <span>Print immediately on any printer or export vector PDF</span>
          </div>
          <div className="qr-poster-actions">
            <Button
              kind="primary"
              onClick={() => window.print()}
              className="print-poster-btn"
              title="Print 1-page A4 poster immediately on counter printer"
            >
              <Icon name="printer" />
              <span>PRINT 1-PAGE POSTER</span>
            </Button>
            <Button kind="plain" onClick={handleDownloadPdf} disabled={busy}>
              <span>DOWNLOAD A4 PDF</span>
            </Button>
            <Button kind="plain" onClick={handlePreviewPdf} disabled={busy}>
              <span>PREVIEW PDF</span>
            </Button>
            <Button kind="plain" onClick={handleCopy}>
              <span>{copied ? "COPIED ✓" : "COPY LINK"}</span>
            </Button>
            {printers && printers.length > 0 && selectedPrinterId && (
              <Button
                kind="plain"
                onClick={handlePrintToPrinter}
                disabled={busy}
                title="Send directly to local Windows print agent"
              >
                <span>PRINT VIA AGENT</span>
              </Button>
            )}
            <Button kind="ghost" onClick={onClose} className="qr-close-btn">
              <span>✕ CLOSE</span>
            </Button>
          </div>
        </div>

        {printers && printers.length > 0 && (
          <div className="qr-printer-select-row">
            <label>Agent Target Printer:</label>
            <select
              value={selectedPrinterId}
              onChange={(e) => setSelectedPrinterId(e.target.value)}
            >
              {printers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({(p.role || "bw").toUpperCase()}) — {p.online ? "Online" : "Offline"}
                </option>
              ))}
            </select>
          </div>
        )}

        {printingStatus && (
          <div
            style={{
              margin: "8px 0",
              fontSize: 13,
              fontWeight: 700,
              color: printingStatus.includes("error") ? "red" : "green",
            }}
          >
            {printingStatus}
          </div>
        )}

        {/* 1-Page Printable Poster Sheet */}
        <div className="qr-poster-printable">
          {/* 1. Header with single canonical logo */}
          <div className="poster-header">
            <div className="poster-logos">
              <img src="./hkbk-logo.jpg" alt="HKBK" className="poster-hkbk-logo" />
            </div>
            <div className="poster-venue">
              <strong>{shopName}</strong>
              <span>CAMPUS DIGITAL PRINT COUNTER</span>
            </div>
          </div>

          {/* 2. Hero banner */}
          <div className="poster-hero">
            <div className="poster-headline-badge">FAST SELF-SERVICE PRINTING · APP v1.0.7</div>
            <h1 className="poster-title">Scan this QR for Fast Printing</h1>
            <p className="poster-subtitle">Upload PDFs, docs, and photos directly from your phone — no app or signup required!</p>
          </div>

          {/* 3. Clean high-contrast App-Coloured CSS-Styled QR code */}
          <div className="poster-qr-frame" style={{ paddingBottom: 28 }}>
            <RealQRCode text={studentUrl} size={240} />
            <div className="qr-scan-badge">SCAN TO PRINT</div>
          </div>

          {/* 4. 3 Simple steps */}
          <div className="poster-steps">
            <div className="step-card">
              <div className="step-num">1</div>
              <div className="step-content">
                <strong>Scan QR Code</strong>
                <span>Open any Camera, Google Lens, or UPI App</span>
              </div>
            </div>
            <div className="step-card">
              <div className="step-num">2</div>
              <div className="step-content">
                <strong>Upload &amp; Set Options</strong>
                <span>PDFs, DOCX, Photos · Pick B&amp;W or Colour</span>
              </div>
            </div>
            <div className="step-card">
              <div className="step-num">3</div>
              <div className="step-content">
                <strong>Pick Up at Counter</strong>
                <span>Pay UPI or Cash · Collect with 4-digit code</span>
              </div>
            </div>
          </div>

          {/* 6. Direct link and privacy note */}
          <div className="poster-footer">
            <div className="footer-url">
              <span>Direct Link: </span>
              <strong>{studentUrl}</strong>
            </div>
            <div className="footer-secure">
              <span>High-speed campus network · Files deleted 5 minutes after printing</span>
            </div>
          </div>
        </div>
      </div>
    </>
  )
}

function SettingsField({ label, value, type = "text", suffix, placeholder, onChange }: { label: string; value: string; type?: string; suffix?: string; placeholder?: string; onChange: (value: string) => void }) {
  return <label className="settings-field"><span>{label}</span><div><input type={type} value={value} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />{suffix && <b>{suffix}</b>}</div></label>
}

function ToggleRow({
  title,
  subtitle,
  checked,
  disabled = false,
  onChange,
}: {
  title: string
  subtitle: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <div className={`toggle-row ${disabled ? "disabled" : ""}`}>
      <div>
        <strong>{title}</strong>
        <span>{subtitle}</span>
      </div>
      <button
        type="button"
        disabled={disabled}
        className={`setting-toggle ${checked ? "on" : ""}`}
        onClick={() => onChange(!checked)}
        aria-pressed={checked}
      >
        <span className="toggle-label">{checked ? "ENABLED" : "DISABLED"}</span>
        <span className="toggle-knob" />
      </button>
    </div>
  )
}

function PrintersSelectionPage({
  printers,
  shop,
  onBack,
  onRefreshLive,
  onLocalPrintersUpdated,
}: {
  printers: LivePrinter[]
  shop: LiveShop
  onBack: () => void
  onRefreshLive: () => void
  onLocalPrintersUpdated?: () => void
}) {
  const configuredBw = (shop as any)?.printer_mapping?.bw || (shop as any)?.shop_info?.printer_mapping?.bw || ""
  const configuredBwSmall = (shop as any)?.printer_mapping?.bw_small || (shop as any)?.shop_info?.printer_mapping?.bw_small || ""
  const configuredColour = (shop as any)?.printer_mapping?.colour || (shop as any)?.shop_info?.printer_mapping?.colour || ""
  const configuredColourSmall = (shop as any)?.printer_mapping?.colour_small || (shop as any)?.shop_info?.printer_mapping?.colour_small || ""
  const configuredPhoto = (shop as any)?.printer_mapping?.photo || (shop as any)?.shop_info?.printer_mapping?.photo || ""
  const configuredPhotoBw = (shop as any)?.printer_mapping?.photo_bw || (shop as any)?.shop_info?.printer_mapping?.photo_bw || ""
  const configuredPassportPhoto = (shop as any)?.printer_mapping?.passport_photo || (shop as any)?.shop_info?.printer_mapping?.passport_photo || ""

  const [selectedBw, setSelectedBw] = useState<string>(configuredBw)
  const [selectedBwSmall, setSelectedBwSmall] = useState<string>(configuredBwSmall)
  const [selectedColour, setSelectedColour] = useState<string>(configuredColour)
  const [selectedColourSmall, setSelectedColourSmall] = useState<string>(configuredColourSmall)
  const [selectedPhoto, setSelectedPhoto] = useState<string>(configuredPhoto)
  const [selectedPhotoBw, setSelectedPhotoBw] = useState<string>(configuredPhotoBw)
  const [selectedPassportPhoto, setSelectedPassportPhoto] = useState<string>(configuredPassportPhoto)
  const [mixedMode, setMixedMode] = useState(shop.mixed_colour_mode || "split")
  const [localSystemPrinters, setLocalSystemPrinters] = useState<LivePrinter[]>([])
  const [scanningSystem, setScanningSystem] = useState(false)
  const [testStatus, setTestStatus] = useState<Record<string, string>>({})
  const [saveBanner, setSaveBanner] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const scanSystemPrinters = async () => {
    setScanningSystem(true)
    try {
      if (typeof window !== "undefined" && (window as any).printbkCounter?.getDiscoveredPrinters) {
        const sys = await (window as any).printbkCounter.getDiscoveredPrinters()
        if (Array.isArray(sys) && sys.length > 0) {
          const mapped: LivePrinter[] = sys.map((p: any) => ({
            id: p.name,
            name: p.name,
            role: p.role || "both",
            online: p.online !== false,
            status: p.status || "ready",
            paper_info: p.paper_info || { A4: true, Legal: true, A3: false },
          }))
          setLocalSystemPrinters(mapped)
        }
      }
    } catch (e) {
      console.warn("Scan system printers warning:", e)
    } finally {
      setScanningSystem(false)
    }
  }

  useEffect(() => {
    scanSystemPrinters()
  }, [])

  useEffect(() => {
    if (configuredBw !== undefined) setSelectedBw(configuredBw)
  }, [configuredBw])
  useEffect(() => {
    if (configuredBwSmall !== undefined) setSelectedBwSmall(configuredBwSmall)
  }, [configuredBwSmall])
  useEffect(() => {
    if (configuredColour !== undefined) setSelectedColour(configuredColour)
  }, [configuredColour])
  useEffect(() => {
    if (configuredColourSmall !== undefined) setSelectedColourSmall(configuredColourSmall)
  }, [configuredColourSmall])
  useEffect(() => {
    if (configuredPhoto !== undefined) setSelectedPhoto(configuredPhoto)
  }, [configuredPhoto])
  useEffect(() => {
    if (configuredPhotoBw !== undefined) setSelectedPhotoBw(configuredPhotoBw)
  }, [configuredPhotoBw])
  useEffect(() => {
    if (configuredPassportPhoto !== undefined) setSelectedPassportPhoto(configuredPassportPhoto)
  }, [configuredPassportPhoto])
  useEffect(() => {
    if (shop.mixed_colour_mode) setMixedMode(shop.mixed_colour_mode)
  }, [shop.mixed_colour_mode])

  const mergedPrintersMap = new Map<string, LivePrinter>()
  for (const p of printers) {
    if (p && p.name) mergedPrintersMap.set(p.name, p)
  }
  for (const p of localSystemPrinters) {
    if (p && p.name && !mergedPrintersMap.has(p.name)) {
      mergedPrintersMap.set(p.name, p)
    }
  }
  const allPrinters = Array.from(mergedPrintersMap.values())

  const bwPrinter = selectedBw ? (allPrinters.find((p) => p.name === selectedBw) || { id: selectedBw, name: selectedBw, role: "bw", online: true }) : allPrinters.find((p) => p.role === "bw")
  const bwSmallPrinter = selectedBwSmall ? (allPrinters.find((p) => p.name === selectedBwSmall) || { id: selectedBwSmall, name: selectedBwSmall, role: "bw_small", online: true }) : null
  const colourPrinter = selectedColour ? (allPrinters.find((p) => p.name === selectedColour) || { id: selectedColour, name: selectedColour, role: "colour", online: true }) : allPrinters.find((p) => p.role === "colour")
  const colourSmallPrinter = selectedColourSmall ? (allPrinters.find((p) => p.name === selectedColourSmall) || { id: selectedColourSmall, name: selectedColourSmall, role: "colour_small", online: true }) : null
  const photoPrinter = selectedPhoto ? (allPrinters.find((p) => p.name === selectedPhoto) || { id: selectedPhoto, name: selectedPhoto, role: "photo", online: true }) : allPrinters.find((p) => p.role === "photo")
  const photoBwPrinter = selectedPhotoBw ? (allPrinters.find((p) => p.name === selectedPhotoBw) || { id: selectedPhotoBw, name: selectedPhotoBw, role: "photo_bw", online: true }) : null
  const passportPhotoPrinter = selectedPassportPhoto ? (allPrinters.find((p) => p.name === selectedPassportPhoto) || { id: selectedPassportPhoto, name: selectedPassportPhoto, role: "passport_photo", online: true }) : null

  const handleAssignPrinter = async (role: "bw" | "bw_small" | "colour" | "colour_small" | "photo" | "photo_bw" | "passport_photo", name: string) => {
    const cleanName = String(name || "").trim()
    const isOptionalRole = role === "bw_small" || role === "colour_small" || role === "photo_bw" || role === "passport_photo"
    if (!cleanName && !isOptionalRole) return
    if (role === "bw") setSelectedBw(cleanName)
    if (role === "bw_small") setSelectedBwSmall(cleanName)
    if (role === "colour") setSelectedColour(cleanName)
    if (role === "colour_small") setSelectedColourSmall(cleanName)
    if (role === "photo") setSelectedPhoto(cleanName)
    if (role === "photo_bw") setSelectedPhotoBw(cleanName)
    if (role === "passport_photo") setSelectedPassportPhoto(cleanName)

    const partialUpdate: { bw?: string; bw_small?: string; colour?: string; colour_small?: string; photo?: string; photo_bw?: string; passport_photo?: string } = { [role]: cleanName }
    const nextMapping: Record<string, string> = {
      bw: role === "bw" ? cleanName : (selectedBw || configuredBw || bwPrinter?.name || ""),
      bw_small: role === "bw_small" ? cleanName : (selectedBwSmall || configuredBwSmall || ""),
      colour: role === "colour" ? cleanName : (selectedColour || configuredColour || colourPrinter?.name || ""),
      colour_small: role === "colour_small" ? cleanName : (selectedColourSmall || configuredColourSmall || ""),
      photo: role === "photo" ? cleanName : (selectedPhoto || configuredPhoto || photoPrinter?.name || ""),
      photo_bw: role === "photo_bw" ? cleanName : (selectedPhotoBw || configuredPhotoBw || ""),
      passport_photo: role === "passport_photo" ? cleanName : (selectedPassportPhoto || configuredPassportPhoto || ""),
    }

    let localAssigned = false
    let settingsSaved = false
    setErrorMsg(null)
    try {
      const localCfg = await (window as any).printbkCounter?.getLocalPrintersConfig?.().catch?.(() => null)
      const deviceId = localCfg?.staffDeviceId || (typeof localStorage !== "undefined" ? localStorage.getItem("printbk_staff_device_id") : null) || undefined
      if (typeof (window as any).printbkCounter?.updatePrinters === "function") {
        await (window as any).printbkCounter.updatePrinters(partialUpdate)
        localAssigned = true
        onLocalPrintersUpdated?.()
      }
      try {
        await updateShopSettings({
          ...(deviceId ? { device_id: deviceId, device_printer_mapping: nextMapping } : { printer_mapping: nextMapping })
        })
        settingsSaved = true
      } catch (settingsErr: any) {
        if (!localAssigned) throw settingsErr
      }
      if (cleanName && !isOptionalRole && settingsSaved) {
        await addStaffPrinter(cleanName, role, undefined, undefined, undefined, deviceId).catch(() => {})
      }
      if (localAssigned || settingsSaved) {
        setSaveBanner(cleanName ? `✓ Saved "${cleanName}" for ${role.replace("_", " ").toUpperCase()} on this PC` : `✓ Cleared optional slot ${role.replace("_", " ").toUpperCase()}`)
        setTimeout(() => setSaveBanner(null), 3500)
        onRefreshLive()
        return
      }
      throw new Error("Could not save printer mapping")
    } catch (err: any) {
      if (!localAssigned && !settingsSaved) {
        setErrorMsg("Failed to assign printer: " + (err?.message || "Unknown error"))
      }
    }
  }

  const handleTestPrint = async (printerIdOrName?: string, role: "bw" | "bw_small" | "colour" | "colour_small" | "photo" | "photo_bw" | "passport_photo" = "bw") => {
    const target = printerIdOrName || (allPrinters[0]?.name || allPrinters[0]?.id)
    if (!target) {
      setErrorMsg("No printer selected to test. Choose a printer from the dropdown first.")
      return
    }
    try {
      setTestStatus((prev) => ({ ...prev, [target]: "Sending test print…" }))
      if (typeof window !== "undefined" && (window as any).printbkCounter?.triggerTestPrint) {
        const desktopRes = await (window as any).printbkCounter.triggerTestPrint(role, target)
        if (desktopRes && (desktopRes.success || desktopRes.ok)) {
          setTestStatus((prev) => ({ ...prev, [target]: "Sent to local printer queue successfully" }))
          return
        }
      }
      await testPrintPrinter(target, target)
      setTestStatus((prev) => ({ ...prev, [target]: "Sent to printer successfully" }))
    } catch (err: any) {
      setTestStatus((prev) => ({ ...prev, [target]: err.message || "Test print failed" }))
    }
  }

  const handleMixedModeChange = async (mode: "split" | "colour") => {
    setMixedMode(mode)
    try {
      await updateShopSettings({ mixed_colour_mode: mode })
      setSaveBanner(mode === "split" ? "✓ Mixed documents split between Colour & B&W printers" : "✓ Mixed documents routed completely to Colour printer")
      setTimeout(() => setSaveBanner(null), 3500)
      onRefreshLive()
    } catch (err: any) {
      setErrorMsg(err?.message || "Failed to update mixed colour mode")
    }
  }

  const effBwBig = selectedBw || bwPrinter?.name || "Not selected"
  const effBwSmall = selectedBwSmall || effBwBig
  const effColBig = selectedColour || colourPrinter?.name || "Not selected"
  const effColSmall = selectedColourSmall || effColBig
  const effPhotoA4 = selectedPhoto || effColSmall || effColBig
  const effPhotoBw = selectedPhotoBw || effBwSmall
  const effPassport = selectedPassportPhoto || effPhotoA4 || effColSmall || effColBig

  return (
    <main className="printers-page" style={{ maxWidth: 1180, margin: "0 auto", padding: "22px 24px 48px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 16, flexWrap: "wrap", marginBottom: 18 }}>
        <div>
          <span className="eyebrow">DEDICATED PRINTER SELECTION · ZERO CROSS-ROUTING</span>
          <h1 className="page-title" style={{ margin: "4px 0 6px" }}>Counter Printers &amp; Strict Routing</h1>
          <p style={{ margin: 0, color: "var(--muted, #64748b)", fontSize: 13.5 }}>
            Only the printers selected below are used on this Counter PC. Changes apply strictly to this PC — other connected counter PCs keep their own printer selections.
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <Button kind="plain" onClick={() => { onRefreshLive(); scanSystemPrinters(); }}>
            {scanningSystem ? "SCANNING…" : "⟳ REFRESH PRINTERS"}
          </Button>
          {typeof window !== "undefined" && (window as any).printbkCounter?.openWindowsPrinterSettings && (
            <Button kind="ghost" onClick={() => (window as any).printbkCounter.openWindowsPrinterSettings()}>
              WINDOWS PRINTERS
            </Button>
          )}
          <Button kind="primary" onClick={onBack}>← BACK TO ORDERS</Button>
        </div>
      </div>

      {saveBanner && (
        <div role="status" style={{ background: "#ecfdf5", border: "1.5px solid #10b981", color: "#065f46", padding: "10px 14px", borderRadius: 10, fontSize: 13, fontWeight: 700, marginBottom: 14 }}>
          {saveBanner}
        </div>
      )}
      {errorMsg && (
        <div role="alert" style={{ background: "#fef2f2", border: "1.5px solid #ef4444", color: "#991b1b", padding: "10px 14px", borderRadius: 10, fontSize: 13, fontWeight: 700, marginBottom: 14, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span>⚠ {errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg(null)} style={{ background: "none", border: "none", color: "#991b1b", fontWeight: 800, cursor: "pointer" }}>✕</button>
        </div>
      )}

      <div className={`printer-agent-status ${printers.some((p) => p.online) ? "online" : "offline"}`} style={{ marginBottom: 18 }}>
        <span className={`status-badge ${printers.some((p) => p.online) ? "live" : "offline"}`}>
          {printers.some((p) => p.online) ? "● PRINT AGENT ONLINE" : "● PRINT AGENT OFFLINE"}
        </span>
        <p style={{ margin: "4px 0 0" }}>
          {printers.some((p) => p.online)
            ? `${allPrinters.length} printer${allPrinters.length === 1 ? "" : "s"} detected on this workstation. Jobs dispatch strictly to the assigned slots below.`
            : "Print agent is offline or awaiting heartbeat. Detected Windows printers still save locally and sync automatically when online."}
        </p>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))", gap: 14, marginBottom: 18 }}>
        <section className="setting-card printer-choice">
          <div className="setting-card-title">
            <div>
              <span>Black &amp; White (&gt;10 Pages) printer</span>
              <strong><i className="status-dot" /> {bwPrinter ? (bwPrinter.online ? "Online · Main B&W" : "Ready · Main B&W") : selectedBw ? "Configured" : "None"}</strong>
              <small style={{ display: "block", fontSize: 11.5, color: "#64748b", marginTop: 2 }}>B&amp;W Docs &gt;10p · B&amp;W Reports &gt;10p · A4 B&amp;W Photo &gt;10p</small>
            </div>
            <Icon name="printer" size={28} />
          </div>
          <PrinterDropdownRow
            value={selectedBw || bwPrinter?.name || ""}
            printers={allPrinters}
            role="bw"
            onSelect={(name) => handleAssignPrinter("bw", name)}
            onTest={() => handleTestPrint(selectedBw || bwPrinter?.name || bwPrinter?.id, "bw")}
          />
          {(selectedBw || bwPrinter?.name || bwPrinter?.id) && testStatus[selectedBw || bwPrinter?.name || bwPrinter?.id || ""] && (
            <div className="test-result success"><Icon name="check" />{testStatus[selectedBw || bwPrinter?.name || bwPrinter?.id || ""]}</div>
          )}
        </section>

        <section className="setting-card printer-choice">
          <div className="setting-card-title">
            <div>
              <span>Black &amp; White (≤10 Pages) printer</span>
              <strong><i className="status-dot" /> {bwSmallPrinter ? (bwSmallPrinter.online ? "Online · ≤10p B&W" : "Ready · ≤10p B&W") : "Optional (uses main B&W printer)"}</strong>
              <small style={{ display: "block", fontSize: 11.5, color: "#64748b", marginTop: 2 }}>B&amp;W Docs ≤10p · B&amp;W Custom Range ≤10p · A4 B&amp;W Photo ≤10p</small>
            </div>
            <Icon name="printer" size={28} />
          </div>
          <PrinterDropdownRow
            value={selectedBwSmall || ""}
            printers={allPrinters}
            role="bw_small"
            allowEmpty={true}
            emptyLabel="— None (use main B&W printer) —"
            onSelect={(name) => handleAssignPrinter("bw_small", name)}
            onTest={() => handleTestPrint(selectedBwSmall || bwPrinter?.name, "bw_small")}
          />
          {selectedBwSmall && testStatus[selectedBwSmall] && (
            <div className="test-result success"><Icon name="check" />{testStatus[selectedBwSmall]}</div>
          )}
        </section>

        <section className="setting-card printer-choice">
          <div className="setting-card-title">
            <div>
              <span>Colour (&gt;10 Pages) printer</span>
              <strong><i className="status-dot" /> {colourPrinter ? (colourPrinter.online ? "Online · Main Colour" : "Ready · Main Colour") : selectedColour ? "Configured" : "None"}</strong>
              <small style={{ display: "block", fontSize: 11.5, color: "#64748b", marginTop: 2 }}>Colour Docs &gt;10p · Colour Reports &gt;10p · Colour Split Parts</small>
            </div>
            <Icon name="colour" size={28} />
          </div>
          <PrinterDropdownRow
            value={selectedColour || colourPrinter?.name || ""}
            printers={allPrinters}
            role="colour"
            onSelect={(name) => handleAssignPrinter("colour", name)}
            onTest={() => handleTestPrint(selectedColour || colourPrinter?.name || colourPrinter?.id, "colour")}
          />
          {(selectedColour || colourPrinter?.name || colourPrinter?.id) && testStatus[selectedColour || colourPrinter?.name || colourPrinter?.id || ""] && (
            <div className="test-result success"><Icon name="check" />{testStatus[selectedColour || colourPrinter?.name || colourPrinter?.id || ""]}</div>
          )}
        </section>

        <section className="setting-card printer-choice">
          <div className="setting-card-title">
            <div>
              <span>Colour (≤10 Pages) printer</span>
              <strong><i className="status-dot" /> {colourSmallPrinter ? (colourSmallPrinter.online ? "Online · ≤10p Colour" : "Ready · ≤10p Colour") : "Optional (uses main Colour printer)"}</strong>
              <small style={{ display: "block", fontSize: 11.5, color: "#64748b", marginTop: 2 }}>Colour Docs ≤10p · Colour Custom Range ≤10p</small>
            </div>
            <Icon name="colour" size={28} />
          </div>
          <PrinterDropdownRow
            value={selectedColourSmall || ""}
            printers={allPrinters}
            role="colour_small"
            allowEmpty={true}
            emptyLabel="— None (use main Colour printer) —"
            onSelect={(name) => handleAssignPrinter("colour_small", name)}
            onTest={() => handleTestPrint(selectedColourSmall || colourPrinter?.name, "colour_small")}
          />
          {selectedColourSmall && testStatus[selectedColourSmall] && (
            <div className="test-result success"><Icon name="check" />{testStatus[selectedColourSmall]}</div>
          )}
        </section>

        <section className="setting-card printer-choice">
          <div className="setting-card-title">
            <div>
              <span>A4 Photo (Colour) printer</span>
              <strong><i className="status-dot" /> {photoPrinter ? (photoPrinter.online ? "Online · A4 Photo Colour" : "Ready · A4 Photo Colour") : selectedPhoto ? "Configured" : "None (uses Colour printer)"}</strong>
              <small style={{ display: "block", fontSize: 11.5, color: "#64748b", marginTop: 2 }}>A4 Colour Photo Sheets (B&amp;W A4 Photos use A4 Photo B&amp;W printer)</small>
            </div>
            <Icon name="photo" size={28} />
          </div>
          <PrinterDropdownRow
            value={selectedPhoto || photoPrinter?.name || ""}
            printers={allPrinters}
            role="photo"
            onSelect={(name) => handleAssignPrinter("photo", name)}
            onTest={() => handleTestPrint(selectedPhoto || photoPrinter?.name || photoPrinter?.id, "photo")}
          />
          {(selectedPhoto || photoPrinter?.name || photoPrinter?.id) && testStatus[selectedPhoto || photoPrinter?.name || photoPrinter?.id || ""] && (
            <div className="test-result success"><Icon name="check" />{testStatus[selectedPhoto || photoPrinter?.name || photoPrinter?.id || ""]}</div>
          )}
        </section>

        <section className="setting-card printer-choice">
          <div className="setting-card-title">
            <div>
              <span>A4 Photo (B&amp;W) printer</span>
              <strong><i className="status-dot" /> {photoBwPrinter ? (photoBwPrinter.online ? "Online · A4 Photo B&W" : "Ready · A4 Photo B&W") : "Optional (uses B&W printer)"}</strong>
              <small style={{ display: "block", fontSize: 11.5, color: "#64748b", marginTop: 2 }}>A4 Black &amp; White Photo Sheets (strictly separated from Photo Colour)</small>
            </div>
            <Icon name="photo" size={28} />
          </div>
          <PrinterDropdownRow
            value={selectedPhotoBw || ""}
            printers={allPrinters}
            role="photo_bw"
            allowEmpty={true}
            emptyLabel="— None (use B&W printer) —"
            onSelect={(name) => handleAssignPrinter("photo_bw", name)}
            onTest={() => handleTestPrint(selectedPhotoBw || bwSmallPrinter?.name || bwPrinter?.name, "photo_bw")}
          />
          {selectedPhotoBw && testStatus[selectedPhotoBw] && (
            <div className="test-result success"><Icon name="check" />{testStatus[selectedPhotoBw]}</div>
          )}
        </section>

        <section className="setting-card printer-choice">
          <div className="setting-card-title">
            <div>
              <span>Passport Photo (4×6&quot; / 10×15 cm) printer</span>
              <strong><i className="status-dot" /> {passportPhotoPrinter ? (passportPhotoPrinter.online ? "Online · 4×6 Passport" : "Ready · 4×6 Passport") : "Optional (uses Photo printer)"}</strong>
              <small style={{ display: "block", fontSize: 11.5, color: "#64748b", marginTop: 2 }}>Passport 8-up 4×6&quot; Colour Sheets (B&amp;W Passport goes to B&amp;W)</small>
            </div>
            <Icon name="photo" size={28} />
          </div>
          <PrinterDropdownRow
            value={selectedPassportPhoto || ""}
            printers={allPrinters}
            role="passport_photo"
            allowEmpty={true}
            emptyLabel="— None (use A4 Photo printer) —"
            onSelect={(name) => handleAssignPrinter("passport_photo", name)}
            onTest={() => handleTestPrint(selectedPassportPhoto || photoPrinter?.name || colourPrinter?.name, "passport_photo")}
          />
          {selectedPassportPhoto && testStatus[selectedPassportPhoto] && (
            <div className="test-result success"><Icon name="check" />{testStatus[selectedPassportPhoto]}</div>
          )}
        </section>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))", gap: 14 }}>
        <section className="setting-card">
          <div className="setting-card-title"><div><span>MIXED COLOUR DOCUMENTS &amp; REPORTS</span><strong>Choose how mixed pages are routed</strong></div></div>
          <label className={`choice-card ${mixedMode === "split" ? "selected" : ""}`}>
            <input type="radio" checked={mixedMode === "split"} onChange={() => handleMixedModeChange("split")} />
            <div><strong>Split between Colour &amp; B&amp;W printers</strong><span>Colour pages go ONLY to Colour printer; B&amp;W pages go ONLY to B&amp;W printer.</span></div>
          </label>
          <label className={`choice-card ${mixedMode === "colour" ? "selected" : ""}`}>
            <input type="radio" checked={mixedMode === "colour"} onChange={() => handleMixedModeChange("colour")} />
            <div><strong>Print whole mixed file on Colour printer</strong><span>Document stays together on the selected Colour printer.</span></div>
          </label>
        </section>

        <section className="setting-card">
          <div className="setting-card-title"><div><span>ACTIVE STRICT ROUTING TABLE</span><strong>Guaranteed destination per order type</strong></div></div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px 12px", fontSize: 12.5 }}>
            <div><strong>A4 Photo B&amp;W:</strong></div><div style={{ color: "#0f172a", fontWeight: 700 }}>{effPhotoBw}</div>
            <div><strong>A4 Photo Colour:</strong></div><div style={{ color: "#0f172a", fontWeight: 700 }}>{effPhotoA4}</div>
            <div><strong>Passport Colour (4×6&quot;):</strong></div><div style={{ color: "#0f172a", fontWeight: 700 }}>{effPassport}</div>
            <div><strong>B&amp;W (≤10p / Custom):</strong></div><div style={{ color: "#0f172a", fontWeight: 700 }}>{effBwSmall}</div>
            <div><strong>B&amp;W (&gt;10p / Bulk):</strong></div><div style={{ color: "#0f172a", fontWeight: 700 }}>{effBwBig}</div>
            <div><strong>Colour (≤10p / Custom):</strong></div><div style={{ color: "#0f172a", fontWeight: 700 }}>{effColSmall}</div>
            <div><strong>Colour (&gt;10p):</strong></div><div style={{ color: "#0f172a", fontWeight: 700 }}>{effColBig}</div>
          </div>
        </section>
      </div>
    </main>
  )
}

function PrinterSettingsPanel({
  shop,
  studentUrl,
  onClose,
  onOpenQrModal,
  onRefreshLive,
}: {
  printers?: LivePrinter[]
  shop: LiveShop
  studentUrl: string
  onClose: () => void
  onOpenQrModal: () => void
  onRefreshLive: () => void
  onLocalPrintersUpdated?: () => void
}) {
  const [tab, setTab] = useState(0)
  const [saved, setSaved] = useState(false)
  const [mixedMode, setMixedMode] = useState(shop.mixed_colour_mode || "split")
  const [version, setVersion] = useState<number>(shop.version || 1)
  const [undoable, setUndoable] = useState<any | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [upilerifyConfigured, setUpilerifyConfigured] = useState(false)
  const [upilerifyBaseUrl, setUpilerifyBaseUrl] = useState("")
  const [upilerifyApiKey, setUpilerifyApiKey] = useState("")
  const [upilerifyWebhookSecret, setUpilerifyWebhookSecret] = useState("")
  const [upilerifyTestStatus, setUpilerifyTestStatus] = useState<string | null>(null)
  const [testingUpilerify, setTestingUpilerify] = useState(false)

  const [rates, setRates] = useState({
    bw: String(shop.rates?.bw ?? "1.50"),
    colour: String(shop.rates?.colour ?? "8.00"),
    duplex: String(shop.rates?.duplex ?? "0.85"),
    bulk: String(shop.rates?.bulk ?? "100"),
    a3: String(shop.rates?.a3 ?? (shop.rates?.paperMultipliers as any)?.A3 ?? "2"),
    legal: String(shop.rates?.legal ?? (shop.rates?.paperMultipliers as any)?.Legal ?? "1.25"),
    glossy: String(shop.rates?.glossy ?? (shop.rates?.paperMultipliers as any)?.Glossy ?? "2.0"),
    photoA4: String(shop.rates?.photoA4 ?? shop.rates?.photo4x6 ?? "30.00"),
    photo4x6: String(shop.rates?.photoA4 ?? shop.rates?.photo4x6 ?? "30.00"),
    photo8x10: String(shop.rates?.photoA4 ?? shop.rates?.photo8x10 ?? "30.00"),
    photoPassport: String(shop.rates?.photoPassport ?? "40.00"),
    bindingSpiral: String(shop.rates?.bindingSpiral ?? "35.00"),
    bindingComb: String(shop.rates?.bindingComb ?? shop.rates?.comb ?? "25.00"),
    bindingStaple: String(shop.rates?.bindingStaple ?? shop.rates?.staple ?? "5.00"),
    bindingSoft: String(shop.rates?.bindingSoft ?? "60.00"),
    bindingHard: String(shop.rates?.bindingHard ?? "150.00"),
    laminationA4: String(shop.rates?.laminationA4 ?? "25.00"),
    laminationA3: String(shop.rates?.laminationA3 ?? "50.00"),
    laminationID: String(shop.rates?.laminationID ?? "10.00"),
    laminationThickExtra: String(shop.rates?.laminationThickExtra ?? "5.00"),
    scanPerPage: String(shop.rates?.scanPerPage ?? "5.00"),
    copyBw: String(shop.rates?.copyBw ?? "1.50"),
    copyColour: String(shop.rates?.copyColour ?? "8.00"),
    typingBase: String(shop.rates?.typingBase ?? "50.00"),
    typingPerPage: String(shop.rates?.typingPerPage ?? "30.00"),
    upiVpa: String(shop.rates?.upiVpa ?? "Q098686787@ybl"),
    upiName: String(shop.rates?.upiName ?? "PrintBK HKBK"),
  })

  const [services, setServices] = useState<Record<string, { available: boolean; reason?: string }>>(() => ({
    bw: { available: true },
    colour: { available: true },
    document_bw: { available: true },
    document_colour: { available: true },
    photos: { available: true },
    report: { available: true },
    binding_spiral: { available: true },
    binding_comb: { available: true },
    binding_staple: { available: true },
    staple: { available: true },
    binding_soft: { available: true },
    binding_hard: { available: true },
    lamination: { available: true },
    scanning: { available: true },
    photocopy: { available: true },
    typing: { available: true },
    rush: { available: true },
    custom: { available: true },
    something_else: { available: true },
    ...((shop as any).services || {})
  }))

  const [payments, setPayments] = useState<{ cash: boolean; upi: boolean }>({
    cash: true,
    upi: true
  })

  const [shopDetails, setShopDetails] = useState({
    name: shop.name || "HKBK Student Point",
    address: shop.address || "HKBK College Campus, Bengaluru",
    phone: shop.shop_info?.phone || shop.phone || "",
    hours: "8:30 AM – 6:00 PM (Mon–Sat)",
    announcement: shop.announcement || "",
    delete: String(shop.delete_delay_minutes || 5),
  })

  const [hasPriceChanges, setHasPriceChanges] = useState(false)
  const [isUpdatingPrices, setIsUpdatingPrices] = useState(false)
  const [priceUpdateSuccess, setPriceUpdateSuccess] = useState(false)
  const hasPriceChangesRef = useRef(false)
  hasPriceChangesRef.current = hasPriceChanges

  // Guards against background live polls reverting optimistic toggle clicks while saving
  const pendingSaveCountRef = useRef(0)
  const lastLocalMutationAtRef = useRef(0)
  const latestVersionRef = useRef(version)
  latestVersionRef.current = version

  const handleRateChange = (field: string, val: string) => {
    setRates((prev) => ({ ...prev, [field]: val }))
    setHasPriceChanges(true)
    setPriceUpdateSuccess(false)
  }

  const handleUpdatePrices = async () => {
    setIsUpdatingPrices(true)
    setErrorMsg(null)
    try {
      await saveSettings(rates, services, payments, shopDetails)
      setHasPriceChanges(false)
      setPriceUpdateSuccess(true)
      setTimeout(() => setPriceUpdateSuccess(false), 4000)
    } catch (err: any) {
      setErrorMsg(err.message || "Failed to update prices")
    } finally {
      setIsUpdatingPrices(false)
    }
  }

  useEffect(() => {
    let mounted = true
    fetchShopSettings().then((s) => {
      if (!mounted || !s) return
      setVersion(s.version || 1)
      if (s.rates && !hasPriceChangesRef.current) {
        setRates((prev) => {
          const next = { ...prev }
          for (const [k, v] of Object.entries(s.rates)) {
            if (k === 'paperMultipliers' && typeof v === 'object' && v !== null) {
              const pm = v as Record<string, any>
              if (pm.A3 !== undefined) next.a3 = String(pm.A3)
              if (pm.Legal !== undefined) next.legal = String(pm.Legal)
              if (pm.Glossy !== undefined) next.glossy = String(pm.Glossy)
            } else if (typeof v === 'number' || typeof v === 'string') {
              (next as any)[k] = String(v)
            }
          }
          // Explicit mapping for synonyms and server keys to guarantee persistence
          if (s.rates.bw !== undefined) next.bw = String(s.rates.bw)
          if (s.rates.colour !== undefined || s.rates.color !== undefined) next.colour = String(s.rates.colour ?? s.rates.color)
          if (s.rates.duplex !== undefined || s.rates.doubleSideDiscount !== undefined) next.duplex = String(s.rates.duplex ?? s.rates.doubleSideDiscount)
          if (s.rates.bulk !== undefined || s.rates.bulkTierThreshold !== undefined) next.bulk = String(s.rates.bulk ?? s.rates.bulkTierThreshold)
          if (s.rates.bindingSpiral !== undefined || s.rates.spiral !== undefined) next.bindingSpiral = String(s.rates.bindingSpiral ?? s.rates.spiral)
          if (s.rates.bindingComb !== undefined || s.rates.comb !== undefined) next.bindingComb = String(s.rates.bindingComb ?? s.rates.comb)
          if (s.rates.bindingStaple !== undefined || s.rates.staple !== undefined) next.bindingStaple = String(s.rates.bindingStaple ?? s.rates.staple)
          if (s.rates.bindingSoft !== undefined || s.rates.soft !== undefined) next.bindingSoft = String(s.rates.bindingSoft ?? s.rates.soft)
          if (s.rates.bindingHard !== undefined || s.rates.hardCover !== undefined) next.bindingHard = String(s.rates.bindingHard ?? s.rates.hardCover)
          if (s.rates.scanPerPage !== undefined || s.rates.scan !== undefined) next.scanPerPage = String(s.rates.scanPerPage ?? s.rates.scan)
          if (s.rates.copyBw !== undefined || s.rates.photocopy !== undefined) next.copyBw = String(s.rates.copyBw ?? s.rates.photocopy)
          if (s.rates.copyColour !== undefined || s.rates.copyColor !== undefined) next.copyColour = String(s.rates.copyColour ?? s.rates.copyColor)
          if (s.rates.photoA4 !== undefined || s.rates.photo4x6 !== undefined) {
            const unifiedA4 = String(s.rates.photoA4 ?? s.rates.photo4x6)
            next.photoA4 = unifiedA4
            next.photo4x6 = unifiedA4
            next.photo8x10 = unifiedA4
          }
          if (s.rates.photoPassport !== undefined) {
            next.photoPassport = String(s.rates.photoPassport)
          }
          return next
        })
      }
      if (s.services) {
        setServices((prev) => ({ ...prev, ...s.services }))
      }
      if (s.payments) {
        setPayments({
          cash: s.payments.cash !== false,
          upi: s.payments.upi !== false
        })
        if (s.payments.upiVpa) setRates((r) => ({ ...r, upiVpa: s.payments.upiVpa }))
        if (s.payments.upiName) setRates((r) => ({ ...r, upiName: s.payments.upiName }))
        if (s.payments.upilerifyBaseUrl) setUpilerifyBaseUrl(s.payments.upilerifyBaseUrl)
        if (s.payments.upilerifyApiKey) setUpilerifyApiKey(s.payments.upilerifyApiKey)
        if (s.payments.upilerifyWebhookSecret) setUpilerifyWebhookSecret(s.payments.upilerifyWebhookSecret)
      }
      if (s.shop_info) {
        setShopDetails({
          name: s.shop_info.name || "HKBK Student Point",
          address: s.shop_info.address || "HKBK College Campus, Bengaluru",
          phone: s.shop_info.phone || "",
          hours: s.shop_info.hours || "8:30 AM – 6:00 PM (Mon–Sat)",
          announcement: s.announcement || "",
          delete: String(s.delete_delay_minutes || 5),
        })
      }
      if (s.mixed_colour_mode) setMixedMode(s.mixed_colour_mode)
      if (s.upilerify_configured) setUpilerifyConfigured(true)
      if (s.upilerify_base_url) setUpilerifyBaseUrl(s.upilerify_base_url)
    }).catch(() => {})
    return () => { mounted = false }
  }, [])

  // Sync services, payments, and version in real-time from live feed across workstations
  useEffect(() => {
    const recentlyMutated = pendingSaveCountRef.current > 0 || (Date.now() - lastLocalMutationAtRef.current < 3500)
    if (shop.services && !recentlyMutated) {
      setServices((prev) => ({ ...prev, ...shop.services }))
    }
  }, [shop.services])

  useEffect(() => {
    const recentlyMutated = pendingSaveCountRef.current > 0 || (Date.now() - lastLocalMutationAtRef.current < 3500)
    if ((shop as any).payments && !recentlyMutated) {
      const sp = (shop as any).payments
      setPayments({
        cash: sp.cash !== false,
        upi: sp.upi !== false,
      })
    }
  }, [(shop as any).payments?.cash, (shop as any).payments?.upi])

  useEffect(() => {
    if (shop.version && shop.version > latestVersionRef.current) {
      latestVersionRef.current = shop.version
      setVersion(shop.version)
    }
  }, [shop.version])

  const configuredBw = (shop as any)?.printer_mapping?.bw || (shop as any)?.shop_info?.printer_mapping?.bw || ""
  const configuredBwSmall = (shop as any)?.printer_mapping?.bw_small || (shop as any)?.shop_info?.printer_mapping?.bw_small || ""
  const configuredColour = (shop as any)?.printer_mapping?.colour || (shop as any)?.shop_info?.printer_mapping?.colour || ""
  const configuredColourSmall = (shop as any)?.printer_mapping?.colour_small || (shop as any)?.shop_info?.printer_mapping?.colour_small || ""
  const configuredPhoto = (shop as any)?.printer_mapping?.photo || (shop as any)?.shop_info?.printer_mapping?.photo || ""
  const configuredPhotoBw = (shop as any)?.printer_mapping?.photo_bw || (shop as any)?.shop_info?.printer_mapping?.photo_bw || ""
  const configuredPassportPhoto = (shop as any)?.printer_mapping?.passport_photo || (shop as any)?.shop_info?.printer_mapping?.passport_photo || ""

  const handleUndo = async () => {
    if (!undoable) return
    const prev = undoable
    setUndoable(null)
    setRates(prev.rates)
    setServices(prev.services)
    setPayments(prev.payments)
    setShopDetails(prev.shopDetails)
    await saveSettings(prev.rates, prev.services, prev.payments, prev.shopDetails, false)
  }

  const NUMERIC_RATE_KEYS = new Set([
    'bw', 'colour', 'duplex', 'bulk', 'a3', 'legal', 'glossy',
    'photoA4', 'photo4x6', 'photo8x10', 'photoPassport',
    'bindingSpiral', 'bindingComb', 'bindingStaple', 'bindingSoft', 'bindingHard',
    'laminationA4', 'laminationA3', 'laminationID', 'laminationThickExtra',
    'scanPerPage', 'copyBw', 'copyColour', 'typingBase', 'typingPerPage'
  ])

  const saveSettings = async (
    customRates?: typeof rates,
    customServices?: typeof services,
    customPayments?: typeof payments,
    customShopDetails?: typeof shopDetails,
    recordUndo = true,
    customMixedMode?: string
  ) => {
    const r = customRates || rates
    const sv = customServices || services
    const pm = customPayments || payments
    const sd = customShopDetails || shopDetails
    const effectiveMixedMode = customMixedMode || mixedMode

    // Validate only numeric rate inputs (skip metadata strings inherited from server rates)
    for (const [k, v] of Object.entries(r)) {
      if (!NUMERIC_RATE_KEYS.has(k)) continue
      const num = Number(v)
      if (isNaN(num) || num < 0) {
        setErrorMsg(`Rate "${k}" cannot be negative`)
        return
      }
    }
    const delMinutes = Number(sd.delete)
    if (isNaN(delMinutes) || delMinutes < 1 || delMinutes > 60) {
      setErrorMsg("File privacy delete delay must be between 1 and 60 minutes")
      return
    }
    setErrorMsg(null)

    if (recordUndo) {
      setUndoable({
        rates: { ...rates },
        services: { ...services },
        payments: { ...payments },
        shopDetails: { ...shopDetails }
      })
    }

    pendingSaveCountRef.current += 1
    lastLocalMutationAtRef.current = Date.now()
    try {
      const localCfg = await (window as any).printbkCounter?.getLocalPrintersConfig?.().catch?.(() => null)
      const deviceId = localCfg?.staffDeviceId || (typeof localStorage !== "undefined" ? localStorage.getItem("printbk_staff_device_id") : null) || undefined
      const currentPcMapping = {
        bw: configuredBw || "",
        bw_small: configuredBwSmall || "",
        colour: configuredColour || "",
        colour_small: configuredColourSmall || "",
        photo: configuredPhoto || "",
        photo_bw: configuredPhotoBw || "",
        passport_photo: configuredPassportPhoto || "",
      }
      const payload: any = {
        expected_version: latestVersionRef.current,
        ...(deviceId ? { device_id: deviceId, device_printer_mapping: currentPcMapping } : {}),
        rates: {
          bw: Number(r.bw),
          colour: Number(r.colour),
          duplex: Number(r.duplex),
          bulk: Number(r.bulk),
          a3: Number(r.a3),
          legal: Number(r.legal),
          paperMultipliers: {
            A4: 1.0,
            A3: Number(r.a3) || 2.0,
            Legal: Number(r.legal) || 1.25,
            Glossy: Number(r.glossy) || 2.0,
          },
          photoA4: Number(r.photoA4 || r.photo4x6 || 30),
          photo4x6: Number(r.photoA4 || r.photo4x6 || 30),
          photo8x10: Number(r.photoA4 || r.photo8x10 || 30),
          photoPassport: Number(r.photoPassport || 40),
          photoRates: {
            '1': Number(r.colour || 8),
            '2': Number(r.colour || 8),
            '4': Number(r.colour || 8),
            'Custom': Number(r.colour || 8),
            'Passport 8-up': Number(r.photoPassport || 40),
            'ID card': Number(r.photoA4 || 30),
            'Aadhaar': Number(r.photoA4 || 30),
            'Resume': Number(r.photoA4 || 30),
          },
          bindingSpiral: Number(r.bindingSpiral),
          bindingComb: Number(r.bindingComb || 25),
          bindingStaple: Number(r.bindingStaple || 5),
          bindingSoft: Number(r.bindingSoft),
          bindingHard: Number(r.bindingHard),
          laminationA4: Number(r.laminationA4),
          laminationA3: Number(r.laminationA3),
          laminationID: Number(r.laminationID || 10),
          laminationThickExtra: Number(r.laminationThickExtra || 5),
          scanPerPage: Number(r.scanPerPage),
          copyBw: Number(r.copyBw),
          copyColour: Number(r.copyColour),
          typingBase: Number(r.typingBase),
          typingPerPage: Number(r.typingPerPage),
          upiVpa: r.upiVpa,
          upiName: r.upiName,
          // Synonyms for full compatibility
          comb: Number(r.bindingComb || 25),
          staple: Number(r.bindingStaple || 5),
          spiral: Number(r.bindingSpiral || 35),
          hardCover: Number(r.bindingHard || 150),
          scan: Number(r.scanPerPage || 5),
          photocopy: Number(r.copyBw || 1.5),
        },
        services: sv,
        payments: {
          cash: pm.cash,
          upi: pm.upi,
          upiVpa: r.upiVpa,
          upiName: r.upiName,
          upilerifyBaseUrl: upilerifyBaseUrl.trim() || undefined,
          upilerifyApiKey: upilerifyApiKey.trim() || undefined,
          upilerifyWebhookSecret: upilerifyWebhookSecret.trim() || undefined,
        },
        shop_info: {
          name: sd.name,
          address: sd.address,
          phone: sd.phone,
          hours: sd.hours,
          payee: r.upiName,
          upi: r.upiVpa,
          ...(deviceId ? {} : { printer_mapping: currentPcMapping }),
        },
        announcement: sd.announcement,
        mixed_colour_mode: effectiveMixedMode,
        delete_delay_minutes: delMinutes,
      }

      const res = await updateShopSettings(payload)
      if (res.version) {
        latestVersionRef.current = res.version
        setVersion(res.version)
      }
      if (res.settings?.services) {
        setServices((prev) => ({ ...prev, ...res.settings.services }))
      }
      if (res.settings?.payments) {
        setPayments({
          cash: res.settings.payments.cash !== false,
          upi: res.settings.payments.upi !== false,
        })
      }
      lastLocalMutationAtRef.current = Date.now()
      setSaved(true)
      setTimeout(() => setSaved(false), 4000)
      onRefreshLive()
    } catch (err: any) {
      if (err?.conflict) {
        setErrorMsg("Settings were updated on another terminal. Re-fetching latest...");
        onRefreshLive();
      } else {
        setErrorMsg(err.message || "Failed to save settings");
      }
    } finally {
      pendingSaveCountRef.current = Math.max(0, pendingSaveCountRef.current - 1)
    }
  }

  const [counters, setCounters] = useState<any[]>([])
  const [loadingCounters, setLoadingCounters] = useState(false)

  useEffect(() => {
    if (tab === 3) {
      setLoadingCounters(true)
      getPairedCounters()
        .then(setCounters)
        .catch(() => {})
        .finally(() => setLoadingCounters(false))
    }
  }, [tab])

  const tabs = ["Pricing & payment", "Shop info", "QR & counter", "Paired PCs"]

  return (
    <>
      <div className="settings-scrim" onClick={onClose} />
      <aside className="printer-settings-panel">
        <header className="settings-header">
          <div><span>SETTINGS</span><strong>Counter settings</strong><small>Pricing, shop info, QR &amp; paired PCs (use Printers page for printer selection)</small></div>
          <button type="button" onClick={onClose} aria-label="Close printer settings">×</button>
        </header>
                <nav className="settings-tabs">{tabs.map((label, index) => <button type="button" className={tab === index ? "active" : ""} onClick={() => setTab(index)} key={label}>{label}</button>)}</nav>
        {errorMsg && (
          <div className="settings-error" style={{ background: "rgba(239, 68, 68, 0.12)", color: "#b91c1c", padding: "10px 14px", borderRadius: "8px", margin: "10px 18px 0", border: "1px solid rgba(239, 68, 68, 0.35)", display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 13, fontWeight: 700 }}>
            <span>{errorMsg}</span>
            <button type="button" onClick={() => setErrorMsg(null)} style={{ background: "none", border: "none", color: "#b91c1c", cursor: "pointer", fontWeight: "bold" }}>✕</button>
          </div>
        )}

        <div className="settings-content">
          {tab === 0 && (
            <div className="settings-tab">
              <div className="settings-intro"><span>PRICING &amp; PAYMENT</span><strong>All campus services rates</strong></div>

              {/* Explicit Update Prices Action Banner */}
              <div style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                background: hasPriceChanges ? "#eff6ff" : "#f8fafc",
                border: `1.5px solid ${hasPriceChanges ? "#2563eb" : "#cbd5e1"}`,
                borderRadius: 12,
                padding: "14px 18px",
                marginBottom: 20,
                boxShadow: hasPriceChanges ? "0 4px 12px rgba(37, 99, 235, 0.12)" : "none",
                transition: "all 0.2s ease"
              }}>
                <div>
                  <strong style={{ fontSize: 14, color: "#0f172a", display: "block" }}>
                    {hasPriceChanges ? "⚠️ Unsaved Price Changes" : priceUpdateSuccess ? "✓ Prices Updated & Locked" : "Store Rates Locked"}
                  </strong>
                  <span style={{ fontSize: 12, color: "#64748b" }}>
                    {hasPriceChanges ? "Click UPDATE PRICES to commit changes to the student app." : "Rates remain unchanged until you explicitly update them."}
                  </span>
                </div>
                <button
                  type="button"
                  className="button button--primary"
                  onClick={handleUpdatePrices}
                  disabled={!hasPriceChanges || isUpdatingPrices}
                  style={{
                    minWidth: 160,
                    height: 42,
                    fontSize: 13,
                    fontWeight: 800,
                    cursor: hasPriceChanges ? "pointer" : "default",
                    opacity: hasPriceChanges ? 1 : 0.6
                  }}
                >
                  {isUpdatingPrices ? "UPDATING..." : priceUpdateSuccess ? "✓ UPDATED" : "UPDATE PRICES"}
                </button>
              </div>

              <section className="setting-card">
                <div className="setting-card-title"><div><span>1. DOCUMENT PRINTS</span><strong>Black &amp; white and colour per page</strong></div></div>
                <div className="field-grid">
                  <SettingsField label="B&W per page" value={rates.bw} type="number" suffix="₹" onChange={(v) => handleRateChange('bw', v)} />
                  <SettingsField label="Colour per page" value={rates.colour} type="number" suffix="₹" onChange={(v) => handleRateChange('colour', v)} />
                  <SettingsField label="Double-sided rate" value={rates.duplex} type="number" suffix="₹" onChange={(v) => handleRateChange('duplex', v)} />
                  <SettingsField label="Bulk discount after" value={rates.bulk} type="number" suffix="pages" onChange={(v) => handleRateChange('bulk', v)} />
                  <SettingsField label="Glossy multiplier" value={rates.glossy} type="number" suffix="×" onChange={(v) => handleRateChange('glossy', v)} />
                </div>
              </section>

              <section className="setting-card">
                <div className="setting-card-title"><div><span>2. PHOTO PRINTS</span><strong>Passport 8-up sheet (default ₹40.00; B&amp;W 50% off) · Other grids bill ₹{rates.colour}/pg Color &amp; ₹{rates.bw}/pg B&amp;W</strong></div></div>
                <div className="field-grid">
                  <SettingsField label="Passport Photo (8 Photos)" value={rates.photoPassport} type="number" suffix="₹" onChange={(v) => handleRateChange('photoPassport', v)} />
                </div>
              </section>

              <section className="setting-card">
                <div className="setting-card-title"><div><span>3. COUNTER UPI DETAILS</span><strong>Merchant QR &amp; student payment</strong></div></div>
                <div className="field-grid">
                  <SettingsField label="UPI VPA (Virtual ID)" value={rates.upiVpa} onChange={(v) => handleRateChange('upiVpa', v)} />
                  <SettingsField label="Merchant Display Name" value={rates.upiName} onChange={(v) => handleRateChange('upiName', v)} />
                </div>
              </section>

              {/* Bottom Update Prices Action Bar */}
              {hasPriceChanges && (
                <div style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  background: "#eff6ff",
                  border: "1.5px solid #2563eb",
                  borderRadius: 12,
                  padding: "14px 18px",
                  marginBottom: 20
                }}>
                  <div>
                    <strong style={{ fontSize: 14, color: "#0f172a", display: "block" }}>You have unsaved price changes</strong>
                    <span style={{ fontSize: 12, color: "#64748b" }}>Click UPDATE PRICES to save changes to student app and database.</span>
                  </div>
                  <button
                    type="button"
                    className="button button--primary"
                    onClick={handleUpdatePrices}
                    disabled={isUpdatingPrices}
                    style={{ minWidth: 160, height: 42, fontSize: 13, fontWeight: 800 }}
                  >
                    {isUpdatingPrices ? "UPDATING..." : "UPDATE PRICES"}
                  </button>
                </div>
              )}

              <section className="setting-card">
                <div className="setting-card-title"><div><span>4. SERVICE AVAILABILITY</span><strong>Enable or disable print services</strong></div></div>
                <p style={{ marginBottom: "16px", color: "var(--muted)", fontSize: 14 }}>
                  Disabling a service instantly hides or marks it as "Not available today" in the student app with your custom explanation.
                </p>
                {[
                  { key: "bw", altKey: "document_bw", label: "Black & White Printing", desc: "A4 / A3 standard document printing" },
                  { key: "colour", altKey: "document_colour", label: "Colour Printing", desc: "Full colour document printing" },
                  { key: "photos", label: "Photo Printing", desc: "A4 glossy photo sheet printing" },
                  { key: "report", label: "Report Upload Printing", desc: "Per-file separate settings with B&W & Colour split" },
                  { key: "rush", label: "Express / Rush Priority", desc: "Priority queue processing for urgent deadlines" },
                ].map((s) => {
                  const primaryInfo = (services as any)[s.key]
                  const altInfo = s.altKey ? (services as any)[s.altKey] : undefined
                  const isAvailable = (primaryInfo?.available !== false) && (altInfo?.available !== false)
                  const sInfo = {
                    available: isAvailable,
                    reason: (!primaryInfo || primaryInfo.available === false)
                      ? (primaryInfo?.reason || altInfo?.reason || "")
                      : (altInfo?.reason || ""),
                  }
                  return (
                    <div key={s.key} style={{ borderBottom: "1px dotted var(--line)", paddingBottom: "12px", marginBottom: "12px" }}>
                      <ToggleRow
                        title={s.label}
                        subtitle={s.desc}
                        checked={isAvailable}
                        onChange={(checked) => {
                          const stateObj = {
                            available: checked,
                            reason: checked ? "" : (sInfo.reason || "Temporarily unavailable today")
                          }
                          lastLocalMutationAtRef.current = Date.now()
                          setServices((prev) => {
                            const updatedRec: Record<string, any> = {
                              ...prev,
                              [s.key]: stateObj,
                            };
                            if (s.altKey) {
                              updatedRec[s.altKey] = stateObj;
                            }
                            if (s.key === "bw" || s.key === "document_bw") {
                              updatedRec.bw = stateObj;
                              updatedRec.document_bw = stateObj;
                            }
                            if (s.key === "colour" || s.key === "document_colour") {
                              updatedRec.colour = stateObj;
                              updatedRec.document_colour = stateObj;
                            }
                            saveSettings(rates, updatedRec);
                            return updatedRec;
                          });
                        }}
                      />
                      {!isAvailable && (
                        <div style={{ marginTop: "8px" }}>
                          <SettingsField
                            label="Reason shown to students"
                            value={sInfo.reason || ""}
                            placeholder="e.g. Machine under maintenance, resumes 2 PM"
                            onChange={(reason) => {
                              const stateObj = { available: false, reason };
                              const updatedRec: Record<string, any> = {
                                ...services,
                                [s.key]: stateObj,
                              };
                              if (s.altKey) {
                                updatedRec[s.altKey] = stateObj;
                              }
                              if (s.key === "bw" || s.key === "document_bw") {
                                updatedRec.bw = stateObj;
                                updatedRec.document_bw = stateObj;
                              }
                              if (s.key === "colour" || s.key === "document_colour") {
                                updatedRec.colour = stateObj;
                                updatedRec.document_colour = stateObj;
                              }
                              if (s.key === "binding_staple" || s.key === "staple") {
                                updatedRec.binding_staple = stateObj;
                                updatedRec.staple = stateObj;
                              }
                              if (s.key === "custom" || s.key === "something_else") {
                                updatedRec.custom = stateObj;
                                updatedRec.something_else = stateObj;
                              }
                              setServices(updatedRec);
                              saveSettings(rates, updatedRec);
                            }}
                          />
                        </div>
                      )}
                    </div>
                  )
                })}
              </section>

              <section className="setting-card">
                <div className="setting-card-title"><div><span>9. PAYMENT METHODS &amp; GATEWAY</span><strong>Student checkout options</strong></div></div>
                <ToggleRow
                  title="Cash at Counter"
                  subtitle="Student places order and pays counter staff before collection"
                  checked={payments.cash}
                  onChange={(checked) => {
                    lastLocalMutationAtRef.current = Date.now()
                    setPayments((prev) => {
                      const updated = { ...prev, cash: checked }
                      saveSettings(rates, services, updated)
                      return updated
                    })
                  }}
                />
                <ToggleRow
                  title="Direct UPI Payment"
                  subtitle="Generates UPI QR with student reference ID, merchant UPI ID, and exact amount"
                  checked={payments.upi}
                  onChange={(checked) => {
                    lastLocalMutationAtRef.current = Date.now()
                    setPayments((prev) => {
                      const updated = { ...prev, upi: checked }
                      saveSettings(rates, services, updated)
                      return updated
                    })
                  }}
                />
                <div style={{ marginTop: "16px", padding: "16px", border: "1.5px solid #bfdbfe", borderRadius: "10px", background: "#eff6ff" }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" }}>
                    <div style={{ fontSize: "14px", fontWeight: 800, color: "#1e40af", display: "flex", alignItems: "center", gap: "6px" }}>
                      UPILerify Direct UPI Engine
                      <span style={{ background: "#dbeafe", color: "#1d4ed8", padding: "2px 8px", borderRadius: "6px", fontSize: "11px", fontWeight: 800 }}>
                        0% Gateway Fees
                      </span>
                    </div>
                    <span style={{ color: "#15803d", fontSize: "12px", fontWeight: 700 }}>
                      {upilerifyBaseUrl ? "● External UPILerify Instance" : "● Native Embedded Engine Active"}
                    </span>
                  </div>
                  <p style={{ fontSize: "12px", color: "#334155", margin: 0, lineHeight: 1.5 }}>
                    Self-hosted open-source UPI verification via IMAP bank credit alerts and unique paise offsets. 100% of student payments land directly in your merchant bank account without aggregator deductions.
                  </p>

                  <div style={{ marginTop: "14px", display: "grid", gap: "10px" }}>
                    <div>
                      <label style={{ fontSize: "11px", fontWeight: 700, color: "#1e3a8a", display: "block", marginBottom: "4px" }}>
                        Merchant UPI ID (VPA)
                      </label>
                      <input
                        type="text"
                        value={rates.upiVpa || ""}
                        placeholder="e.g. Q098686787@ybl"
                        onChange={(e) => {
                          const val = e.target.value
                          const nr = { ...rates, upiVpa: val }
                          setRates(nr)
                          saveSettings(nr, services, payments)
                        }}
                        style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                      />
                    </div>
                    <div>
                      <label style={{ fontSize: "11px", fontWeight: 700, color: "#1e3a8a", display: "block", marginBottom: "4px" }}>
                        Merchant Payee Name
                      </label>
                      <input
                        type="text"
                        value={rates.upiName || ""}
                        placeholder="e.g. HKBK Student Point"
                        onChange={(e) => {
                          const val = e.target.value
                          const nr = { ...rates, upiName: val }
                          setRates(nr)
                          saveSettings(nr, services, payments)
                        }}
                        style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                      />
                    </div>
                    <div>
                      <label style={{ fontSize: "11px", fontWeight: 700, color: "#1e3a8a", display: "block", marginBottom: "4px" }}>
                        External UPILerify Server URL (Optional)
                      </label>
                      <input
                        type="text"
                        value={upilerifyBaseUrl}
                        placeholder="e.g. http://localhost:3000 or https://upilerify.yourdomain.com"
                        onChange={(e) => {
                          const val = e.target.value
                          setUpilerifyBaseUrl(val)
                          saveSettings(rates, services, payments)
                        }}
                        style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px" }}
                      />
                      <span style={{ fontSize: "11px", color: "#64748b" }}>Leave empty to run in native embedded mode (zero setup required).</span>
                    </div>

                    <div style={{ display: "flex", gap: "8px", alignItems: "center", marginTop: "4px" }}>
                      <button
                        type="button"
                        disabled={testingUpilerify}
                        onClick={async () => {
                          setTestingUpilerify(true)
                          setUpilerifyTestStatus(null)
                          try {
                            const res = await testUpilerifyConnection(upilerifyBaseUrl, upilerifyApiKey)
                            setUpilerifyTestStatus(`✓ ${res.message || "Connected successfully!"}`)
                          } catch (err: any) {
                            setUpilerifyTestStatus(`✗ ${err.message || "Connection failed"}`)
                          } finally {
                            setTestingUpilerify(false)
                          }
                        }}
                        style={{ padding: "6px 14px", background: "#2563eb", color: "#fff", border: "none", borderRadius: "6px", fontSize: "12px", fontWeight: 700, cursor: "pointer" }}
                      >
                        {testingUpilerify ? "Testing..." : "Test UPILerify Engine"}
                      </button>
                      {upilerifyTestStatus && (
                        <span style={{ fontSize: "12px", fontWeight: 600, color: upilerifyTestStatus.startsWith("✓") ? "#15803d" : "#b91c1c" }}>
                          {upilerifyTestStatus}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </section>
            </div>
          )}

          {tab === 1 && (
            <div className="settings-tab">
              <div className="settings-intro"><span>SHOP INFO</span><strong>What students see before ordering</strong></div>
              <section className="setting-card shop-fields">
                <SettingsField label="Shop name" value={shopDetails.name} onChange={(v) => { const ns = { ...shopDetails, name: v }; setShopDetails(ns); saveSettings(rates, services, payments, ns) }} />
                <SettingsField label="Address" value={shopDetails.address} onChange={(v) => { const ns = { ...shopDetails, address: v }; setShopDetails(ns); saveSettings(rates, services, payments, ns) }} />
                <SettingsField label="Contact number" value={shopDetails.phone} onChange={(v) => { const ns = { ...shopDetails, phone: v }; setShopDetails(ns); saveSettings(rates, services, payments, ns) }} />
                <SettingsField
                  label="Shop announcement banner"
                  value={shopDetails.announcement}
                  placeholder="e.g. Closing early today at 4:00 PM for sports day"
                  onChange={(v) => { const ns = { ...shopDetails, announcement: v }; setShopDetails(ns); saveSettings(rates, services, payments, ns) }}
                />
              </section>
              <section className="setting-card precedence-info-card" style={{ background: "var(--paper-subtle, #f8fafc)", border: "1.5px solid var(--line, #e2e8f0)", borderRadius: 12, padding: "14px 16px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", color: "var(--muted, #64748b)", textTransform: "uppercase" }}>
                    OPERATIONAL PRECEDENCE &amp; STATUS
                  </div>
                  {shop.overrideActive ? (
                    <span style={{ background: "#fef3c7", color: "#92400e", border: "1px solid #f59e0b", padding: "3px 8px", borderRadius: 6, fontSize: 11, fontWeight: 700 }}>
                      ⚡ OVERRIDE: OPEN UNTIL {shop.overrideUntil || "CLOSING"}
                    </span>
                  ) : shop.open ? (
                    <span style={{ background: "#ecfdf5", color: "#065f46", border: "1px solid #10b981", padding: "3px 8px", borderRadius: 6, fontSize: 11, fontWeight: 700 }}>
                      ● OPEN (SCHEDULED)
                    </span>
                  ) : shop.reason === "paused" ? (
                    <span style={{ background: "#fff7ed", color: "#9a3412", border: "1px solid #f97316", padding: "3px 8px", borderRadius: 6, fontSize: 11, fontWeight: 700 }}>
                      ⏸️ PAUSED
                    </span>
                  ) : (
                    <span style={{ background: "#fef2f2", color: "#991b1b", border: "1px solid #ef4444", padding: "3px 8px", borderRadius: 6, fontSize: 11, fontWeight: 700 }}>
                      🔴 CLOSED ({shop.reason === "manual" ? "MANUAL SWITCH" : "HOURS"})
                    </span>
                  )}
                </div>
                <strong style={{ display: "block", fontSize: 14, color: "var(--ink, #0b1020)", marginBottom: 6 }}>
                  Precedence Rules: How Counter Open/Closed is decided
                </strong>
                <ol style={{ margin: "4px 0 0 18px", padding: 0, fontSize: 12.5, lineHeight: 1.6, color: "var(--ink-secondary, #334155)" }}>
                  <li><strong>1. Manual CLOSED (Always Wins):</strong> If counter staff sets the switch to CLOSED, ordering is shut down immediately across all apps, overriding scheduled hours and previous overrides.</li>
                  <li><strong>2. Temporary Pause:</strong> Counter pause toggle temporarily halts new incoming orders.</li>
                  <li><strong>3. Manual OPEN Override Outside Hours:</strong> Turning the switch OPEN outside scheduled hours activates an <em>&ldquo;Open Now&rdquo; override</em> that keeps the shop open until the next scheduled closing time ({shopDetails.hours ? "e.g. 6:00 PM" : "closing"}), or until manually switched off.</li>
                  <li><strong>4. Scheduled Operating Hours:</strong> During standard hours ({shopDetails.hours || "8:30 AM – 6:00 PM (Mon–Sat)"}), the shop automatically stays open.</li>
                </ol>
              </section>
              <section className="setting-card delete-setting">
                <div><span>FILE PRIVACY</span><strong>Files are deleted <b>{shopDetails.delete} minutes</b> after printing</strong><p>Configurable between 1 and 30 minutes. Hard maximum 60 minutes.</p></div>
                <input type="range" min="1" max="30" value={shopDetails.delete} onChange={(e) => { const ns = { ...shopDetails, delete: e.target.value }; setShopDetails(ns); saveSettings(rates, services, payments, ns) }} />
                <div className="range-labels"><span>1 min</span><b>{shopDetails.delete} min</b><span>30 min</span></div>
              </section>
            </div>
          )}

          {tab === 2 && (
            <div className="settings-tab">
              <div className="settings-intro"><span>QR &amp; COUNTER</span><strong>Make ordering obvious &amp; keep Counter updated</strong></div>
              <section className="setting-card" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 14, flexWrap: "wrap", background: "#f8fafc", border: "1.5px solid #cbd5e1", borderRadius: 12, padding: "14px 16px" }}>
                <div>
                  <span style={{ fontSize: 11, fontWeight: 800, letterSpacing: "0.08em", color: "#475569" }}>COUNTER APP SOFTWARE</span>
                  <strong style={{ display: "block", fontSize: 16, marginTop: 2 }}>
                    {(typeof window !== "undefined" && (window as any).printbkCounter?.version)
                      ? `Installed v${(window as any).printbkCounter.version}`
                      : "Counter Web Portal"}
                  </strong>
                  <p style={{ margin: "4px 0 0", fontSize: 12, color: "#64748b" }}>
                    In-app updater installs new releases automatically without uninstalling or losing printer settings.
                  </p>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <Button
                    kind="primary"
                    onClick={() => {
                      const bridge = typeof window !== "undefined" ? (window as any).printbkCounter : null;
                      if (bridge?.checkForUpdates) {
                        bridge.checkForUpdates({ silent: false }).catch(() => {});
                      } else {
                        window.open("/download", "_blank");
                      }
                    }}
                  >
                    ⟳ Check for Updates
                  </Button>
                </div>
              </section>
              <section className="setting-card shop-qr-card">
                <RealQRCode text={studentUrl} size={150} />
                <div>
                  <span>STUDENT APP LINK</span>
                  <strong>{studentUrl}</strong>
                  <p>Students scan this QR code or navigate to this link on their mobile devices to start an order.</p>
                  <div style={{ display: "flex", gap: "10px", marginTop: "14px", flexWrap: "wrap" }}>
                    <Button kind="primary" onClick={onOpenQrModal}><Icon name="printer" /> OPEN PRINTABLE A4 POSTER</Button>
                    <Button kind="plain" onClick={async () => {
                      if (window.confirm("Purge stale test orders older than 12 hours from queue?")) {
                        try {
                          const res = await purgeStaleOrders();
                          alert(`Purged ${res.purgedCount || 0} stale test orders.`);
                          onRefreshLive();
                        } catch (e: any) {
                          alert("Purge failed: " + e.message);
                        }
                      }
                    }}>CLEAR STALE ORDERS</Button>
                  </div>
                </div>
              </section>
            </div>
          )}
          {tab === 3 && (
            <div className="settings-tab">
              <div className="settings-intro">
                <span>CONNECTED WORKSTATIONS</span>
                <strong>Paired Counter PCs</strong>
                <p>Manage Windows shop PCs installed with PrintBK Counter. Revoking a PC severs both the counter window and background print agent immediately.</p>
              </div>

              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 8 }}>
                <span style={{ fontSize: 13, color: "var(--text-muted)" }}>
                  {counters.length} workstation{counters.length !== 1 ? "s" : ""} registered
                </span>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <Button kind="plain" onClick={() => {
                    setLoadingCounters(true)
                    getPairedCounters().then(setCounters).finally(() => setLoadingCounters(false))
                  }}>REFRESH PCS</Button>
                  <Button kind="secondary" onClick={() => {
                    if (window.confirm("Reset pairing on this workstation? This counter PC will disconnect and open the Setup Wizard immediately.")) {
                      clearStaffCredentials()
                      setIsPaired(false)
                      onClose()
                    }
                  }}>RESET THIS WORKSTATION</Button>
                  <Button kind="danger" onClick={async () => {
                    if (window.confirm("Disconnect and clear ALL connected PCs? This will revoke all workstations, print agents, and force all devices to re-pair with code 9022.")) {
                      try {
                        setLoadingCounters(true)
                        await resetAllCounters()
                        setCounters([])
                        clearStaffCredentials()
                        setIsPaired(false)
                        onClose()
                        alert("All connected PCs cleared successfully. Devices must now re-pair with code 9022.")
                      } catch (e: any) {
                        alert("Failed to reset: " + e.message)
                      } finally {
                        setLoadingCounters(false)
                      }
                    }
                  }}>CLEAR ALL CONNECTED PCS</Button>
                </div>
              </div>

              {loadingCounters ? (
                <div style={{ padding: 24, textAlign: "center", color: "var(--text-muted)" }}>Loading paired PCs…</div>
              ) : counters.length === 0 ? (
                <div className="setting-card" style={{ padding: 24, textAlign: "center", color: "var(--text-muted)" }}>
                  No paired Windows PCs found. Run the <strong>PrintBK-Counter-Setup.exe</strong> installer and enter the setup code once to pair.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {counters.map((pc: any) => (
                    <div key={pc.id} className="setting-card" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "14px 18px", opacity: pc.revoked ? 0.6 : 1 }}>
                      <div>
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <strong style={{ fontSize: 15 }}>{pc.label}</strong>
                          <span className={`status-badge ${pc.revoked ? "offline" : "live"}`} style={{ fontSize: 10, padding: "2px 6px" }}>
                            {pc.revoked ? "REVOKED" : "ACTIVE"}
                          </span>
                        </div>
                        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
                          App v{pc.app_version || "1.0.0"} · Agent v{pc.agent_version || "1.0.0"} · ID: {String(pc.id).slice(0, 8)}…
                        </div>
                      </div>
                      {!pc.revoked && (
                        <Button kind="danger" onClick={async () => {
                          if (window.confirm(`Revoke access for "${pc.label}"? Both the counter app and background print agent on this PC will be immediately disconnected.`)) {
                            try {
                              await revokePairedCounter(pc.id)
                              setCounters(counters.map((c: any) => c.id === pc.id ? { ...c, revoked: true } : c))
                            } catch (e: any) {
                              alert("Revocation failed: " + e.message)
                            }
                          }
                        }}>Revoke</Button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        {errorMsg && (
          <div className="settings-error" style={{ background: "rgba(239, 68, 68, 0.15)", color: "#ef4444", padding: "10px 16px", borderRadius: "8px", margin: "12px", border: "1px solid rgba(239, 68, 68, 0.3)", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span>{errorMsg}</span>
            <button type="button" onClick={() => setErrorMsg(null)} style={{ background: "none", border: "none", color: "#ef4444", cursor: "pointer", fontWeight: "bold" }}>✕</button>
          </div>
        )}
        {undoable && (
          <div className="settings-undo-bar" style={{ background: "rgba(59, 130, 246, 0.15)", color: "#3b82f6", padding: "10px 16px", borderRadius: "8px", margin: "12px", display: "flex", alignItems: "center", justifyContent: "space-between", border: "1px solid rgba(59, 130, 246, 0.3)" }}>
            <span>Settings updated.</span>
            <button type="button" onClick={handleUndo} style={{ background: "#3b82f6", color: "#fff", border: "none", padding: "4px 12px", borderRadius: "6px", cursor: "pointer", fontWeight: 600 }}>UNDO</button>
          </div>
        )}
      </aside>
    </>
  )
}

function PaymentBlock({ payment, amount, order }: { payment: Payment; amount: number; order: number }) {
  return (
    <div className={`row-payment row-payment--${payment}`}>
      <span className="payment-main"><Icon name={payment === "upi" ? "eye" : payment === "cash_due" ? "cash" : "check"} size={22} />{paymentLabel[payment]} {payment !== "cash_collected" && <b>₹{amount.toFixed(2)}</b>}</span>
      {payment === "upi" && <small>Check UPI app · ref #{order}</small>}
      {payment === "paid" && <small>Payment confirmed</small>}
      {payment === "cash_collected" && <small>₹{amount.toFixed(2)} received</small>}
      {payment === "cash_due" && <small>Cash before service</small>}
    </div>
  )
}

function StateChip({ state }: { state: string }) {
  return <span className={`state-chip state-chip--${state.toLowerCase().replaceAll(" ", "-").replace("/", "-")}`}>{state}</span>
}

function InlineOrderDetail({ job, onReject }: { job: Job; onReject?: (job: Job, reason: string) => void }) {
  const metrics = computeStapleSheetMetrics(job)
  const studentState = job.state.startsWith("Printing")
    ? job.state
    : job.state === "Printed" || job.state === "PRINTED ✓"
      ? `Printed, show code ${job.pickup_code}`
      : job.payment === "upi"
        ? "Waiting for the shop to confirm your UPI payment"
        : job.state

  return (
    <div className="inline-order-detail">
      <div><span>ORDER</span><strong>#{job.order}{job.service === "passport" ? " PASSPORT" : ""}</strong></div>
      <div><span>STAPLE SHEETS</span><b>{metrics.physicalSheets} sheet{metrics.physicalSheets !== 1 ? "s" : ""} ({metrics.contentPages} pg{metrics.contentPages !== 1 ? "s" : ""})</b></div>
      <div><span>PRINT PLAN</span><b>{job.payload?.printPlan || (job.service === "colour" ? "Colour document" : "Standard direct print")}</b></div>
      <div><span>STUDENT SEES</span><b>{studentState}</b></div>
      <div><span>FILES</span><b>{job.state.includes("PRINTED") ? "Delete scheduled automatically" : "Protected until 5 minutes after printing"}</b></div>
      {onReject && !job.state.startsWith("PRINTED") && !job.state.startsWith("DONE") && (
        <div className="reject-area" style={{ gridColumn: "1 / -1", marginTop: 12, padding: "12px 10px 6px", display: "flex", justifyContent: "flex-end" }}>
          <button
            type="button"
            className="button button--reject"
            onClick={(e) => {
              e.stopPropagation()
              onReject(job, "Rejected by counter staff")
            }}
          >
            <Icon name="close" size={16} />
            <span>REJECT ORDER</span>
          </button>
        </div>
      )}
    </div>
  )
}

function Timeline({ job }: { job: Job }) {
  const stages = [
    ["Uploaded", formatTimeOnly(job.created_at)],
    [job.payment === "upi" ? "UPI claimed" : job.payment === "cash_collected" ? "Cash collected" : "Paid", job.payment !== "cash_due" ? "Confirmed" : "—"],
    ["Approved", ["sending", "printing", "printed", "done"].includes(job.rawStatus) ? "Approved" : "—"],
    ["Printing", ["printing", "printed"].includes(job.rawStatus) ? "In progress" : "—"],
    ["Printed", job.rawStatus === "printed" ? (job.printed_at ? formatTimeOnly(job.printed_at) : "Complete") : "—"],
    ["Files deleted", job.files_deleted_at ? formatTimeOnly(job.files_deleted_at) : (job.rawStatus === "printed" ? "Scheduled" : "—")],
  ]
  return <div className="detail-timeline">{stages.map(([label, time], index) => <div className={time !== "—" ? "complete" : ""} key={label}><i>{time !== "—" ? <Icon name="check" size={13} /> : index + 1}</i><span>{label}</span><b>{time}</b></div>)}</div>
}

function SheetPeek({ colour = false }: { colour?: boolean }) {
  return (
    <div className="sheet-peek">
      {[1, 2, 3, 4].map((page) => <div className={colour && page === 1 ? "is-colour" : ""} key={page}><span>{page}</span><i /><i /><i /></div>)}
    </div>
  )
}

function UltraHdPreviewPanel({ job, isColour, isPhoto }: { job: Job; isColour: boolean; isPhoto: boolean }) {
  const [fileUrl, setFileUrl] = useState<string | null>(null)
  const [fileType, setFileType] = useState<'pdf' | 'image' | 'unknown'>('unknown')
  const [loading, setLoading] = useState(false)
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [zoomLevel, setZoomLevel] = useState<number>(1)
  const [canvasRendered, setCanvasRendered] = useState(false)
  const [resolvedCloudId, setResolvedCloudId] = useState<string | null>(null)
  const [fetchedOrderFiles, setFetchedOrderFiles] = useState<any[]>([])
  const [selectedFileIdx, setSelectedFileIdx] = useState<number>(0)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  const directCloudId = job.cloudId ||
    (job as any).cloud_id ||
    job.payload?.cloudId ||
    job.payload?.cloud_id ||
    job.payload?.specifications?.cloudId ||
    (job.payload?.files && job.payload.files[0]?.cloudId) ||
    (Array.isArray(job.payload?.fileRefs) && job.payload.fileRefs[0]) ||
    (typeof job.payload?.file_refs === 'string' && (() => { try { return JSON.parse(job.payload.file_refs)[0] } catch(_) { return undefined } })()) ||
    job.payload?.fileId

  useEffect(() => {
    setSelectedFileIdx(0)
  }, [job.key, job.orderId, job.order])

  useEffect(() => {
    const orderKey = job.orderId || job.order
    if (!orderKey || job.files_deleted_at) return
    let active = true

    async function lookupOrderFiles() {
      try {
        const token = getStaffToken()
        const headers: Record<string, string> = {}
        if (token) {
          headers['X-Staff-Device-Token'] = token
          headers['X-Staff-Token'] = token
        }
        const res = await fetch(`/server/api/orders/${orderKey}`, { headers })
        if (res.ok && active) {
          const ord = await res.json()
          const basket = ord?.basket || {}
          const files = basket.files || []
          if (Array.isArray(files) && files.length > 0 && active) {
            setFetchedOrderFiles(files)
          }
          const foundId = files[0]?.cloudId || basket.typedItems?.[0]?.specifications?.cloudId
          if (foundId && active) {
            setResolvedCloudId(foundId)
          }
        }
      } catch (_) {}
    }
    lookupOrderFiles()
    return () => { active = false }
  }, [directCloudId, job.orderId, job.order, job.files_deleted_at])

  const availableFiles: any[] = Array.isArray(job.payload?.files) && job.payload.files.length > 0
    ? job.payload.files
    : fetchedOrderFiles
  const currentFile = availableFiles[selectedFileIdx] || availableFiles[0]
  const cloudId = currentFile?.cloudId || resolvedCloudId || directCloudId

  useEffect(() => {
    if (!cloudId || job.files_deleted_at) {
      setFileUrl(null)
      setCanvasRendered(false)
      return
    }
    let active = true
    const token = getStaffToken()

    async function loadAsset() {
      setLoading(true)
      setCanvasRendered(false)
      try {
        const headers: Record<string, string> = {}
        if (token) {
          headers['X-Staff-Device-Token'] = token
          headers['X-Staff-Token'] = token
        }
        const res = await fetch(`/server/api/files/${cloudId}`, { headers })
        if (res.ok && active) {
          const rawBlob = await res.blob()
          const buffer = await rawBlob.slice(0, 16).arrayBuffer()
          const bytes = new Uint8Array(buffer)
          const isPdfMagic = bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46
          const isJpgMagic = bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF
          const isPngMagic = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47

          const targetName = (currentFile?.name || job.values[1] || '').toLowerCase()
          const isPdf = isPdfMagic || (!isPhoto && (targetName.includes('.pdf') || rawBlob.type.includes('pdf') || job.service === 'bw' || job.service === 'colour'))
          const mimeType = isPdf ? 'application/pdf' : (isPngMagic ? 'image/png' : 'image/jpeg')
          const typedBlob = new Blob([rawBlob], { type: mimeType })
          const url = URL.createObjectURL(typedBlob)
          setFileUrl(url)
          setFileType(isPdf ? 'pdf' : 'image')

          // If PDF, render canvas thumbnail with pdfjs if available
          if (isPdf && (window as any).pdfjsLib) {
            try {
              const pdfDoc = await (window as any).pdfjsLib.getDocument({ data: buffer.byteLength > 16 ? buffer : await rawBlob.arrayBuffer() }).promise
              if (active && canvasRef.current) {
                const page = await pdfDoc.getPage(1)
                const viewport = page.getViewport({ scale: 1.0 })
                const targetScale = Math.min(220 / viewport.height, 1.5)
                const scaledViewport = page.getViewport({ scale: targetScale })
                const canvas = canvasRef.current
                canvas.width = scaledViewport.width
                canvas.height = scaledViewport.height
                const ctx = canvas.getContext('2d')
                if (ctx) {
                  await page.render({ canvasContext: ctx, viewport: scaledViewport }).promise
                  if (active) setCanvasRendered(true)
                }
              }
            } catch (canvasErr) {
              console.warn('Canvas thumbnail render fallback to native viewer:', canvasErr)
            }
          }
        }
      } catch (err) {
        console.warn('Failed to fetch file asset:', err)
      } finally {
        if (active) setLoading(false)
      }
    }
    loadAsset()
    return () => {
      active = false
    }
  }, [cloudId, currentFile?.id, job.files_deleted_at])

  const handleDownload = () => {
    if (!fileUrl) return
    const a = document.createElement('a')
    a.href = fileUrl
    const effectiveName = currentFile?.name || job.values[1] || 'Asset'
    const ext = isPhoto ? 'jpg' : (effectiveName.toLowerCase().includes('.pdf') || fileType === 'pdf' ? 'pdf' : 'jpg')
    a.download = `Order_${job.order}_${effectiveName}.${ext}`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
  }

  const handleOpenDesktopViewer = async () => {
    if (!fileUrl) return
    try {
      if (typeof window !== 'undefined' && (window as any).printbkCounter?.openExternalDocument) {
        const resp = await fetch(fileUrl)
        const blob = await resp.blob()
        const reader = new FileReader()
        reader.onloadend = () => {
          const base64data = (reader.result as string)?.split(',')[1]
          if (base64data) {
            (window as any).printbkCounter.openExternalDocument({
              name: `Order_${job.order}_${currentFile?.name || 'document.pdf'}`,
              base64: base64data
            })
          }
        }
        reader.readAsDataURL(blob)
      } else {
        handleDownload()
      }
    } catch (_) {
      handleDownload()
    }
  }

  if (job.files_deleted_at) {
    return (
      <div className="sheet-peek" style={{ padding: '16px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', textAlign: 'center', color: '#64748b' }}>
        <Icon name="check" size={16} />
        <div style={{ fontSize: '12px', fontWeight: 700, marginTop: '4px' }}>Files purged per privacy retention policy</div>
        <small style={{ fontSize: '10px' }}>Deleted {formatTimeOnly(job.files_deleted_at)}</small>
      </div>
    )
  }

  return (
    <div className="ultra-hd-preview-container" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      {/* Multi-File Tab Bar for Counter Inspection */}
      {availableFiles.length > 1 && (
        <div style={{ display: 'flex', gap: '6px', overflowX: 'auto', paddingBottom: '4px' }}>
          {availableFiles.map((f, i) => (
            <button
              key={f.id || i}
              type="button"
              onClick={() => setSelectedFileIdx(i)}
              style={{
                background: selectedFileIdx === i ? '#2563eb' : '#1e293b',
                color: selectedFileIdx === i ? '#ffffff' : '#94a3b8',
                border: '1px solid',
                borderColor: selectedFileIdx === i ? '#3b82f6' : '#334155',
                padding: '4px 10px',
                borderRadius: '6px',
                fontSize: '11px',
                fontWeight: 700,
                cursor: 'pointer',
                whiteSpace: 'nowrap'
              }}
            >
              File {i + 1}: {f.name ? (f.name.length > 20 ? f.name.slice(0, 18) + '…' : f.name) : `Doc ${i + 1}`}
            </button>
          ))}
        </div>
      )}
      {/* Thumbnail Surface / Status */}
      <div style={{
        position: 'relative',
        width: '100%',
        minHeight: '140px',
        maxHeight: '220px',
        background: '#0b1020',
        borderRadius: '8px',
        border: '1.5px solid #1e293b',
        overflow: 'hidden',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        boxShadow: '0 4px 12px rgba(0,0,0,0.15)'
      }}>
        {fileUrl ? (
          fileType === 'pdf' ? (
            canvasRendered ? (
              <canvas
                ref={canvasRef}
                style={{
                  maxHeight: '220px',
                  maxWidth: '100%',
                  objectFit: 'contain',
                  borderRadius: '4px'
                }}
              />
            ) : (
              <div style={{ padding: '20px', textAlign: 'center', color: '#f8fafc', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px' }}>
                <div style={{ fontSize: '32px' }}>📄</div>
                <div style={{ fontWeight: 800, fontSize: '13px', maxWidth: '320px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {currentFile?.name || job.values[1] || 'PDF Document'}
                </div>
                <div style={{ fontSize: '11px', color: '#94a3b8' }}>
                  {job.pages} {job.pages === 1 ? 'page' : 'pages'} · 100% Verified Ready to Spool
                </div>
                <div style={{ display: 'flex', gap: '6px', marginTop: '4px' }}>
                  <button
                    type="button"
                    onClick={() => setIsModalOpen(true)}
                    style={{ background: '#2563eb', color: '#ffffff', border: 'none', borderRadius: '4px', padding: '4px 8px', fontSize: '10px', fontWeight: 700, cursor: 'pointer' }}
                  >
                    🔍 Inspect in Modal
                  </button>
                  {typeof window !== 'undefined' && (window as any).printbkCounter?.openExternalDocument && (
                    <button
                      type="button"
                      onClick={handleOpenDesktopViewer}
                      style={{ background: '#059669', color: '#ffffff', border: 'none', borderRadius: '4px', padding: '4px 8px', fontSize: '10px', fontWeight: 700, cursor: 'pointer' }}
                    >
                      🖥 Open SumatraPDF
                    </button>
                  )}
                </div>
              </div>
            )
          ) : (
            <img
              src={fileUrl}
              alt="Asset Preview"
              style={{
                width: '100%',
                height: '100%',
                maxHeight: '220px',
                objectFit: 'contain',
                imageRendering: 'high-quality' as any,
                background: '#ffffff'
              }}
            />
          )
        ) : loading ? (
          <div style={{ color: '#94a3b8', fontSize: '12px', fontWeight: 600 }}>
            Loading Ultra HD asset…
          </div>
        ) : (
          <SheetPeek colour={isColour || isPhoto} />
        )}

        {/* Quality pill badge */}
        <div style={{
          position: 'absolute',
          top: '8px',
          right: '8px',
          background: 'rgba(15, 23, 42, 0.85)',
          backdropFilter: 'blur(4px)',
          border: '1px solid #334155',
          borderRadius: '4px',
          padding: '2px 8px',
          color: '#38bdf8',
          fontSize: '10px',
          fontWeight: 800,
          display: 'flex',
          alignItems: 'center',
          gap: '4px'
        }}>
          <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#38bdf8' }} />
          ULTRA HD 300 DPI
        </div>
      </div>

      {/* Action buttons: Inspect Full Screen, SumatraPDF & Download Original */}
      <div style={{ display: 'grid', gridTemplateColumns: typeof window !== 'undefined' && (window as any).printbkCounter?.openExternalDocument ? '1fr 1fr 1fr' : '1fr 1fr', gap: '6px' }}>
        <button
          type="button"
          onClick={() => setIsModalOpen(true)}
          disabled={!fileUrl}
          style={{
            padding: '8px 10px',
            borderRadius: '6px',
            border: '1.5px solid #0f172a',
            background: fileUrl ? '#0f172a' : '#f1f5f9',
            color: fileUrl ? '#ffffff' : '#94a3b8',
            fontSize: '11px',
            fontWeight: 700,
            cursor: fileUrl ? 'pointer' : 'not-allowed',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '4px'
          }}
        >
          🔍 Full HD
        </button>

        {typeof window !== 'undefined' && (window as any).printbkCounter?.openExternalDocument && (
          <button
            type="button"
            onClick={handleOpenDesktopViewer}
            disabled={!fileUrl}
            style={{
              padding: '8px 10px',
              borderRadius: '6px',
              border: '1.5px solid #065f46',
              background: fileUrl ? '#047857' : '#f1f5f9',
              color: fileUrl ? '#ffffff' : '#94a3b8',
              fontSize: '11px',
              fontWeight: 700,
              cursor: fileUrl ? 'pointer' : 'not-allowed',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '4px'
            }}
          >
            🖥 SumatraPDF
          </button>
        )}

        <button
          type="button"
          onClick={handleDownload}
          disabled={!fileUrl}
          style={{
            padding: '8px 10px',
            borderRadius: '6px',
            border: '1.5px solid #cbd5e1',
            background: fileUrl ? '#ffffff' : '#f1f5f9',
            color: fileUrl ? '#0f172a' : '#94a3b8',
            fontSize: '11px',
            fontWeight: 700,
            cursor: fileUrl ? 'pointer' : 'not-allowed',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '4px'
          }}
        >
          ⬇ Download
        </button>
      </div>

      {/* Full Ultra HD Inspection Modal */}
      {isModalOpen && fileUrl && (
        <div
          className="ultra-hd-modal-scrim"
          onClick={() => setIsModalOpen(false)}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            background: 'rgba(11, 16, 32, 0.92)',
            backdropFilter: 'blur(8px)',
            display: 'flex',
            flexDirection: 'column',
            padding: '16px',
            boxSizing: 'border-box'
          }}
        >
          {/* Top modal bar */}
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              padding: '8px 16px',
              background: '#0f172a',
              borderRadius: '8px',
              border: '1px solid #1e293b',
              marginBottom: '12px',
              color: '#ffffff'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <strong>#{job.order} · Ultra HD Inspection</strong>
              <span style={{ fontSize: '11px', background: '#0284c7', padding: '2px 8px', borderRadius: '4px', fontWeight: 800 }}>
                {fileType === 'pdf' ? 'PDF Vector Asset · 300 DPI' : 'Photo Asset · 300 DPI'}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {fileType !== 'pdf' && (
                <button
                  type="button"
                  onClick={() => setZoomLevel((z) => (z === 1 ? 1.5 : z === 1.5 ? 2 : 1))}
                  style={{
                    padding: '4px 10px',
                    borderRadius: '6px',
                    border: '1px solid #334155',
                    background: '#1e293b',
                    color: '#ffffff',
                    fontSize: '11px',
                    fontWeight: 700,
                    cursor: 'pointer'
                  }}
                >
                  Zoom: {zoomLevel * 100}%
                </button>
              )}

              <button
                type="button"
                onClick={handleDownload}
                style={{
                  padding: '4px 10px',
                  borderRadius: '6px',
                  border: '1px solid #334155',
                  background: '#1e293b',
                  color: '#ffffff',
                  fontSize: '11px',
                  fontWeight: 700,
                  cursor: 'pointer'
                }}
              >
                ⬇ Download
              </button>

              <button
                type="button"
                onClick={() => setIsModalOpen(false)}
                style={{
                  padding: '4px 10px',
                  borderRadius: '6px',
                  border: '1px solid #ef4444',
                  background: '#ef4444',
                  color: '#ffffff',
                  fontSize: '12px',
                  fontWeight: 900,
                  cursor: 'pointer'
                }}
              >
                ✕ Close
              </button>
            </div>
          </div>

          {/* Modal viewport */}
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              flex: 1,
              overflow: 'hidden',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: '#070b14',
              borderRadius: '8px',
              border: '1px solid #1e293b',
              padding: '8px'
            }}
          >
            {fileType === 'pdf' ? (
              <iframe
                src={`${fileUrl}#view=Fit`}
                title="Ultra HD Document Inspection"
                style={{
                  width: '100%',
                  height: '100%',
                  minHeight: '80vh',
                  border: 'none',
                  borderRadius: '4px',
                  background: '#ffffff'
                }}
              />
            ) : (
              <img
                src={fileUrl}
                alt="Ultra HD Asset"
                style={{
                  width: zoomLevel > 1 ? `${zoomLevel * 100}%` : 'auto',
                  maxWidth: zoomLevel === 1 ? '100%' : undefined,
                  maxHeight: zoomLevel === 1 ? '85vh' : undefined,
                  objectFit: 'contain',
                  imageRendering: 'high-quality' as any,
                  boxShadow: '0 8px 32px rgba(0,0,0,0.6)',
                  borderRadius: '4px'
                }}
              />
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function OrderDetailPanel({
  job,
  onClose,
  onReject,
  readOnly = false,
}: {
  job: Job
  onClose: () => void
  onReject: (job: Job, reason: string) => void
  readOnly?: boolean
}) {
  const isColour = job.service === "colour"
  const isPhoto = job.service === "photos" || job.service === "passport"
  const isReport = job.service === "report"
  const isDocument = job.service === "bw" || job.service === "colour" || isReport
  const serviceConfig = tables.find((table) => table.id === job.service)

  const pld = job.payload || {}
  const copies = Number(pld.copies || 1)
  const docPages = resolveStaffSelectedPagesCount(pld)
  const customRangeStr = pld.range && String(pld.range).toLowerCase() !== "all" ? String(pld.range) : ""
  const fullFilePages = Number(pld.fullFilePages || 0)
  const isDuplex = Boolean(pld.duplex || pld.sided === "double" || pld.sides === "double")
  const filePagesTotal = docPages * copies
  const physicalSheets = Number(pld.totalSheets) || Math.ceil(docPages / (isDuplex ? 2 : 1)) * copies

  return (
    <>
      <div className="order-detail-scrim" onClick={onClose} />
      <aside className={`order-detail-panel ${readOnly ? "read-only" : ""}`}>
        <div className="panel-handle" />
        <div className="detail-panel-top">
          <div><span>ORDER DETAILS</span><strong>{job.service === "passport" ? `#${job.order} · Passport` : `#${job.order}`}</strong><small>Uploaded {job.uploaded}</small></div>
          <button type="button" onClick={onClose} aria-label="Close order details">×</button>
        </div>
        <PaymentBlock payment={job.payment} amount={job.amount} order={job.order} />
        {job.state !== "Preparing" && job.payment !== "cash_due" && (
          <div className="pickup-code"><span>PICKUP CODE</span><strong>{job.pickup_code}</strong></div>
        )}
        <Timeline job={job} />

        {job.payment === "upi" && (
          <section className="upi-claim">
            <div><Icon name="eye" size={26} /><strong>Direct UPI (Under Review)</strong></div>
            <p>
              <b>₹{job.amount.toFixed(2)}</b> ref <b>#{job.order}</b>.
              {(job as any).utrNumber || (job as any).utr ? <> 12-digit UTR: <strong style={{ fontFamily: "monospace", letterSpacing: "1px" }}>{(job as any).utrNumber || (job as any).utr}</strong>.</> : null}
              {" "}Check bank alert / UPI app, then tap Approve &amp; Print.
            </p>
          </section>
        )}

        {(() => {
          const explicitDetailPaper = String(pld.paper || pld.size || "").toLowerCase();
          const isExplicitA4Detail =
            explicitDetailPaper === "a4" &&
            String(pld.size || "").toLowerCase() !== "passport" &&
            String(pld.photoSize || "").toLowerCase() !== "passport";
          const isPassportDetail = !isExplicitA4Detail && (
            String(pld.size || "").toLowerCase() === "passport" ||
            String(pld.photoSize || "").toLowerCase() === "passport" ||
            String(pld.photoLayout || "").toLowerCase().includes("passport") ||
            String(job.values[0] || "").toLowerCase().includes("passport") ||
            (Array.isArray(pld.files) && pld.files.some((f: any) => String(f?.settings?.paper || f?.paper || "").toLowerCase() !== "a4" && String(f?.photoLayout || f?.settings?.photoLayout || f?.settings?.photoSize || f?.photoSize || "").toLowerCase().includes("passport")))
          );
          const is4x6Detail = isPassportDetail || (
            !isExplicitA4Detail && (
              explicitDetailPaper === "4x6" ||
              String(job.values[0] || "").includes("4×6") ||
              (Array.isArray(pld.files) && pld.files.some((f: any) => String(f?.settings?.paper || f?.paper || "").toLowerCase() === "4x6"))
            )
          );
          const photoColorRaw = String(pld.colorMode || pld.colourMode || (Array.isArray(pld.files) && (pld.files[0]?.settings?.colorMode || pld.files[0]?.colorMode)) || "").toLowerCase();
          const isBwPhotoDetail = photoColorRaw === "bw" || photoColorRaw.includes("b&w");
          const detailHeadingLabel = isPhoto ? (isPassportDetail ? `PASSPORT PHOTO (${isBwPhotoDetail ? "B&W" : "4×6 COLOUR"})` : (is4x6Detail ? "4×6 PHOTO SHEET" : "A4 PHOTO SHEET")) : isDocument ? "DOCUMENT" : serviceConfig?.title.toUpperCase();
          const defaultSheetSpec = is4x6Detail && !isBwPhotoDetail ? '10×15 cm (4×6")' : "A4 (210×297 mm)";
          const defaultPaperLoad = isBwPhotoDetail ? "A4 Paper (B&W Printer)" : (is4x6Detail ? '10×15 cm (4×6") Photo Paper' : "A4 Photo Paper");
          const photoFileName = String(
            pld.fileName ||
            pld.originalFilename ||
            (Array.isArray(pld.files) && pld.files[0]?.name) ||
            (isPassportDetail ? "Passport Photo Sheet (4×6)" : "Photo Print")
          );
          const photoPresetLabel = isPassportDetail
            ? 'Passport (10×15 cm · 4×6")'
            : String(pld.photoLayout || pld.preset || (is4x6Detail ? '4×6 Photo' : "Photo Sheet"));
          const photoCountLabel = String(
            pld.photoCount || (isPassportDetail ? "8 (4×2 sheet)" : (job.values[0] || "1 sheet"))
          );
          const colorPlanMode = String(pld.colorPlan?.mode || pld.colorMode || "").toLowerCase();
          const customColSet = new Set<number>(Array.isArray(pld.colorPlan?.colorPages) ? pld.colorPlan.colorPages : []);
          const docColourCount = Number(pld.colourPagesCount || 0);
          const docBwCount = Number(pld.bwPagesCount || 0);
          const hasAnyColourDoc = isColour || docColourCount > 0 || colorPlanMode === "colour" || colorPlanMode === "color" || colorPlanMode === "all" || (colorPlanMode === "custom" && customColSet.size > 0);
          const isAllColourDoc = hasAnyColourDoc && docBwCount === 0 && colorPlanMode !== "custom";
          return (
            <section className="detail-block">
              <div className="detail-heading"><span>{isDocument || isPhoto ? "WHAT TO PRINT" : "SERVICE DETAILS"}</span><b>{detailHeadingLabel}</b></div>
              {(isDocument || isPhoto) && <div className="file-name" title={isPhoto ? photoFileName : job.values[1]}>{isPhoto ? photoFileName : (job.values[1] ?? "Document")}</div>}
              {!isDocument && !isPhoto ? (
                <div className="spec-grid service-spec-grid">
                  {serviceConfig?.columns.map((column, index) => <div key={column}><span>{column}</span><b>{job.values[index] ?? "—"}</b></div>)}
                </div>
              ) : isPhoto ? (
                <div className="spec-grid">
                  <div><span>Preset</span><b>{photoPresetLabel}</b></div><div><span>Photos</span><b>{photoCountLabel}</b></div>
                  <div><span>Colour mode</span><b>{isBwPhotoDetail ? "Black & White (→ B&W Printer)" : (isPassportDetail ? "Natural Colour (→ Passport)" : "Natural Colour (→ Photo)")}</b></div><div><span>Paper to load</span><b>{defaultPaperLoad}</b></div>
                </div>
              ) : (
            <>
              <div className="spec-grid">
                <div><span>Pages</span><b>{docPages}{customRangeStr ? ` (p.${customRangeStr}${fullFilePages > docPages ? ` of ${fullFilePages}` : ""})` : ""}</b></div><div><span>Copies</span><b>{Array.isArray(pld.files) && pld.files.length > 1 ? "Per file" : copies}</b></div>
                <div><span>Sides</span><b>{isDuplex ? "2-2 Double" : "1-1 Single"}</b></div><div><span>Total sheets</span><b>{physicalSheets}</b></div>
              </div>
              <div className="detail-subhead">COLOUR PLAN</div>
              <div className="colour-plan">
                {Array.from({ length: Math.min(6, docPages) }, (_, index) => {
                  const chipCol = isAllColourDoc || (hasAnyColourDoc && (customColSet.size > 0 ? customColSet.has(index + 1) : true));
                  return <PageChip page={index + 1} colour={chipCol} key={index} />;
                })}
                <b>
                  {!hasAnyColourDoc
                    ? "All B&W"
                    : docColourCount > 0 && docBwCount > 0
                      ? `${docColourCount}p Colour + ${docBwCount}p B&W (split)`
                      : docColourCount > 0
                        ? `Colour: ${docColourCount} pages`
                        : "All colour"}
                </b>
              </div>
            </>
              )}
            </section>
          );
        })()}

        <section className="detail-block">
          <div className="detail-heading"><span>PREVIEW</span><b>ULTRA HD PRINT ASSET · 300 DPI</b></div>
          <UltraHdPreviewPanel job={job} isColour={isColour} isPhoto={isPhoto} />
        </section>

        <section className="price-receipt">
          <div className="detail-heading" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span>PRICE · RECEIPT &amp; STAPLING SPEC</span>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              {isReport && (
                <button
                  type="button"
                  onClick={() => downloadFullReportsForJob(job, getStaffToken()).catch((e: any) => alert(e?.message || "Failed to download report"))}
                  style={{
                    padding: "5px 10px",
                    borderRadius: 6,
                    border: "1.5px solid #2563eb",
                    background: "#eff6ff",
                    color: "#1d4ed8",
                    fontSize: 11,
                    fontWeight: 800,
                    cursor: "pointer",
                    whiteSpace: "nowrap"
                  }}
                >
                  ⬇ Download Reports
                </button>
              )}
              <button
                type="button"
                onClick={() => downloadStaffReceiptPdf(job)}
                style={{
                  padding: "5px 10px",
                  borderRadius: 6,
                  border: "1.5px solid #065f46",
                  background: "#ecfdf5",
                  color: "#065f46",
                  fontSize: 11,
                  fontWeight: 800,
                  cursor: "pointer",
                  whiteSpace: "nowrap"
                }}
              >
                ⬇ Download Receipt ({physicalSheets} sh)
              </button>
            </div>
          </div>
          <div><span>{serviceConfig?.title || "Item"}</span><b>₹{job.amount.toFixed(2)}</b></div>
          {isDocument && (
            <>
              {Array.isArray(pld.mergedSegments) && pld.mergedSegments.length > 0 ? (
                <div style={{ margin: "8px 0" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#64748b", textTransform: "uppercase", marginBottom: 6 }}>
                    Merged Documents ({pld.mergedSegments.length} files):
                  </div>
                  {pld.mergedSegments.map((seg: any, idx: number) => {
                    const segPages = Number(seg.contentPages || 1)
                    const segSheets = Math.ceil(segPages / (isDuplex ? 2 : 1)) * copies
                    return (
                      <div key={idx} style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 8, padding: "8px 10px", margin: "6px 0" }}>
                        <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, fontSize: 13 }}>
                          <span>📄 {seg.name || `Document ${idx + 1}`} (p.{seg.startPage}–{seg.endPage})</span>
                          <span style={{ color: "#0f172a" }}>{segPages} pg{segPages !== 1 ? "s" : ""}</span>
                        </div>
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "#64748b", marginTop: 4 }}>
                          <span>{segSheets} sheet{segSheets !== 1 ? "s" : ""}</span>
                          <b style={{ color: "#065f46" }}>STAPLE {segSheets} SHEETS</b>
                        </div>
                      </div>
                    )
                  })}
                </div>
              ) : Array.isArray(pld.files) && pld.files.length > 1 ? (
                <div style={{ margin: "8px 0" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: "#64748b", textTransform: "uppercase", marginBottom: 6 }}>
                    Files in this Order ({pld.files.length} files):
                  </div>
                  {pld.files.map((f: any, idx: number) => {
                    const fPages = resolveStaffSelectedPagesCount(f)
                    const fCopies = Number(f.settings?.copies || f.copies || 1)
                    const fSided = f.settings?.sided || f.sided || "single"
                    const fIsDouble = fSided === "double"
                    const fSheets = Number(f.settings?.totalSheets || f.totalSheets) || (Math.ceil(fPages / (fIsDouble ? 2 : 1)) * fCopies)
                    return (
                      <div key={idx} style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 8, padding: "8px 10px", margin: "6px 0" }}>
                        <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, fontSize: 13 }}>
                          <span>📄 {f.name || `Document ${idx + 1}`}</span>
                          <span style={{ color: "#0f172a" }}>{fPages} {fPages === 1 ? "page" : "pages"} ({fIsDouble ? "2-2" : "1-1"})</span>
                        </div>
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "#64748b", marginTop: 4 }}>
                          <span>{fSheets} {fSheets === 1 ? "sheet" : "sheets"}{fCopies > 1 ? ` · ${fCopies} copies` : ""}</span>
                          <b style={{ color: "#065f46" }}>{fSheets > 1 ? `STAPLE ${fSheets} SHEETS` : "1 SHEET"}</b>
                        </div>
                      </div>
                    )
                  })}
                </div>
              ) : null}
              <div><span>Total File Pages</span><b>{filePagesTotal} {filePagesTotal === 1 ? "page" : "pages"}</b></div>
              <div><span>Physical Sheets</span><b>{physicalSheets} {physicalSheets === 1 ? "sheet" : "sheets"} ({isDuplex ? "2-2 Double-sided" : "1-1 Single-sided"})</b></div>
              <div style={{ background: "#ecfdf5", color: "#065f46", padding: "6px 10px", borderRadius: 6, fontWeight: 800, margin: "6px 0", border: "1px solid #a7f3d0" }}>
                <span>Stapling Guidance</span><b>STAPLE {physicalSheets} {physicalSheets === 1 ? "SHEET" : "SHEETS"}</b>
              </div>
            </>
          )}
          <div className="receipt-total"><span>TOTAL</span><b>₹{job.amount.toFixed(2)}</b></div>
        </section>

        <div className="student-sees"><i /><span>STUDENT SEES</span><strong>{job.state.startsWith("Printing") ? job.state : job.state.includes("PRINTED") ? `Printed, show code ${job.pickup_code}` : job.payment === "upi" ? "Waiting for the shop to confirm your UPI payment" : job.state}</strong></div>
        {!readOnly && (
          <div className="reject-area">
            <button type="button" className="button button--reject" onClick={() => onReject(job, "Rejected by counter staff")}>REJECT ORDER</button>
            <small>Rejects order immediately and notifies the student.</small>
          </div>
        )}
      </aside>
    </>
  )
}

function Sparkline({ values }: { values: number[] }) {
  if (!values || values.length === 0) {
    return (
      <svg className="sparkline" viewBox="0 0 115 42" aria-hidden="true">
        <line x1="0" y1="40" x2="115" y2="40" stroke="currentColor" strokeWidth="1" strokeDasharray="3 3" opacity="0.3" />
      </svg>
    )
  }
  const points = values.map((value, index) => `${index * (115 / Math.max(1, values.length - 1))},${38 - Math.min(35, Math.max(0, value))}`).join(" ")
  return <svg className="sparkline" viewBox="0 0 115 42" aria-hidden="true"><polyline points={points} fill="none" stroke="currentColor" strokeWidth="3" /><line x1="0" y1="40" x2="115" y2="40" stroke="currentColor" strokeWidth="1" /></svg>
}

interface TodayStats {
  collected: number
  orders: number
  pages: number
  cash: number
  online: number
  averageWait: string
}

function TodayView({ onHistory, onOrders }: { onHistory: () => void; onOrders: () => void }) {
  const [stats, setStats] = useState<TodayStats | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    fetchTodayAnalytics()
      .then((data) => {
        setStats(data)
        setLoading(false)
      })
      .catch(() => setLoading(false))
  }, [])

  const collectedStr = stats ? `₹${stats.collected.toLocaleString("en-IN")}` : "₹0"
  const cashStr = stats ? `₹${stats.cash.toLocaleString("en-IN")}` : "₹0"
  const onlineStr = stats ? `₹${stats.online.toLocaleString("en-IN")}` : "₹0"
  const ordersStr = stats ? String(stats.orders) : "0"
  const pagesStr = stats ? String(stats.pages) : "0"
  const avgWaitStr = stats?.averageWait || "—"

  return (
    <main className="today-page">
      <div className="today-head">
        <div><span className="eyebrow">TODAY KPI</span><div className="today-date-nav"><strong>Today's Operations</strong></div></div>
        <div className="today-head-actions">
          <Button kind="plain" onClick={onOrders}>← BACK TO LIVE ORDERS</Button>
          <Button onClick={onHistory}>ORDERS HISTORY</Button>
        </div>
      </div>

      <section className="kpi-grid">
        {[
          ["Collected", collectedStr, stats && stats.orders > 0 ? `${stats.orders} orders` : "0 orders", stats && stats.orders > 0 ? [stats.collected] : []],
          ["Orders", ordersStr, stats && stats.orders > 0 ? `${stats.orders} total` : "0 total", stats && stats.orders > 0 ? [stats.orders] : []],
          ["Pages printed", pagesStr, stats && stats.orders > 0 ? `${stats.pages} pages` : "0 pages", stats && stats.orders > 0 ? [stats.pages] : []],
          ["Average wait", avgWaitStr, "real-time", []],
        ].map((kpi, index) => <KpiTile key={kpi[0] as string} label={kpi[0] as string} value={kpi[1] as string} change={kpi[2] as string} spark={kpi[3] as number[]} lime={index === 0} />)}
      </section>

      <div className="analytics-grid">
        <section className="analytics-card payment-breakdown">
          <div className="analytics-title"><div><span>PAYMENTS</span><strong>How students paid</strong></div><b>{collectedStr}</b></div>
          <div className="bar-legend"><span><i />Cash <b>{cashStr}</b></span><span><i />UPI <b>{onlineStr}</b></span></div>
        </section>
      </div>

      <section className="day-summary-wrap">
        <article className="day-summary-sheet">
          <div className="summary-logo">
            <img src="./hkbk-logo.jpg" alt="" />
            <div><strong>PrintBK</strong><span>Counter Summary</span></div>
          </div>
          {[
            ["Total collected", collectedStr],
            ["Cash in drawer", cashStr],
            ["Online total", onlineStr],
            ["Total orders", ordersStr],
            ["Pages printed", pagesStr],
          ].map(([label, value]) => <div className="summary-receipt-row" key={label}><span>{label}</span><b>{value}</b></div>)}
        </article>
      </section>
    </main>
  )
}

function HistoryPayment({ payment }: { payment: Payment }) {
  const label = payment === "upi" ? "UPI PAID" : payment === "paid" ? "PAID ONLINE" : payment === "cash_due" ? "CASH DUE" : "CASH PAID"
  const icon = payment === "upi" ? "check" : payment === "cash_due" ? "cash" : "check"
  return <span className={`history-payment history-payment--${payment}`}><Icon name={icon} size={16} />{label}</span>
}

function HistoryView({ onBack, onOrders, onOpen }: { onBack: () => void; onOrders: () => void; onOpen: (job: Job) => void }) {
  const [search, setSearch] = useState("")
  const [pay, setPay] = useState("All payments")
  const [rows, setRows] = useState<any[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    setLoading(true)
    fetchHistoryOrders({ search, payment: pay })
      .then((res) => {
        setRows(res.orders || [])
        setLoading(false)
      })
      .catch(() => setLoading(false))
  }, [search, pay])

  const openRow = (row: any) =>
    onOpen({
      key: `history-${row.order}`,
      order: row.order,
      orderId: row.order,
      service: row.colour === "Colour" ? "colour" : "bw",
      uploaded: `${row.time} · ${row.speed}`,
      payment: row.payment,
      amount: row.amount,
      state: row.status,
      values: [row.time, row.files, `1–${row.pages} of ${row.pages}`, "1", "Double · long edge", "1-up", "A4", "Standard", `${Math.ceil(row.pages / 2)}`],
      detail: `Pickup code ${row.code}. Read-only history record.`,
      pickup_code: row.code,
      rawStatus: row.status,
    })

  return (
    <main className="history-page">
      <div className="history-head">
        <div className="history-head-nav">
          <button type="button" className="history-back-btn" onClick={onOrders}>← BACK TO LIVE ORDERS</button>
          <div>
            <span className="eyebrow">HISTORY</span>
            <div className="page-title">Orders history</div>
          </div>
        </div>
        <div className="history-total"><span>TOTAL SHOWN</span><b>₹{rows.reduce((sum, row) => sum + row.amount, 0).toFixed(2)}</b></div>
      </div>
      <div className="history-tools">
        <label className="history-search"><Icon name="search" /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search order number or pickup code" /></label>
        <select value={pay} onChange={(event) => setPay(event.target.value)}><option>All payments</option><option value="cash_collected">Cash</option><option value="upi">UPI</option><option value="paid">Online</option></select>
      </div>
      <section className="history-table">
        <div className="history-table-head"><span>Order #</span><span>Time</span><span>Files</span><span>Pages</span><span>Colour mode</span><span>Payment</span><span>Amount</span><span>Status</span><span>Time to print</span></div>
        {loading && <div className="history-state"><i /><strong>Loading orders…</strong></div>}
        {!loading && rows.length === 0 && <div className="history-state"><span className="ready-mark"><Icon name="search" size={30} /></span><strong>No orders found</strong></div>}
        {!loading && rows.map((row) => <button className="history-row" type="button" key={row.order} onClick={() => openRow(row)}><strong>#{row.order}</strong><span>{row.time}</span><span title={row.files}>{row.files}</span><b>{row.pages}</b><span>{row.colour}</span><HistoryPayment payment={row.payment} /><b>₹{row.amount.toFixed(2)}</b><span className={`history-status status-${row.status.toLowerCase()}`}>{row.status}</span><b>{row.speed}</b></button>)}
      </section>
    </main>
  )
}

function OwnerPhoneView({
  jobs,
  recentlyPrinted,
  shopOpen,
  setShopOpen,
  closedSince,
  onAction,
}: {
  jobs: Job[]
  recentlyPrinted: RecentPrint[]
  shopOpen: boolean
  setShopOpen: (open: boolean) => void
  closedSince?: number | null
  onAction: (job: Job, type: "cash" | "primary") => void
}) {
  const [tab, setTab] = useState<"orders" | "today">("orders")
  const [service, setService] = useState<Service>("bw")
  const services = tables.map((table) => ({ ...table, count: jobs.filter((job) => job.service === table.id).length })).filter((table) => table.count > 0)
  const visible = jobs.filter((job) => job.service === service)
  const nextUp = jobs.find((job) => !job.disabled && !job.state.startsWith("Sending") && !job.state.startsWith("Printing") && !job.state.startsWith("PRINTED") && !job.state.startsWith("DONE"))

  useEffect(() => {
    if (services.length > 0 && !services.some((item) => item.id === service)) setService(services[0].id)
  }, [services, service])

  const closedLabel = closedSince
    ? `CLOSED (${new Date(closedSince * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`
    : "CLOSED"

  return (
    <div className="owner-phone">
      <header className="owner-topbar">
        <div className="owner-brand"><img src="./hkbk-logo.jpg" alt="HKBK Group of Institutions" /><strong>PrintBK</strong></div>
        <button className={`owner-shop-switch ${shopOpen ? "open" : ""}`} type="button" onClick={() => setShopOpen(!shopOpen)}>
          <i />
          <span>{shopOpen ? "OPEN" : closedLabel}</span>
        </button>
      </header>

      {tab === "orders" ? (
        <main className="owner-orders">
          <div className="owner-page-head"><span>OWNER VIEW</span><strong>Shop orders</strong><small>First uploaded stays at the top.</small></div>
          <nav className="owner-service-switcher">
            {services.map((item) => <button type="button" key={item.id} className={service === item.id ? "active" : ""} onClick={() => setService(item.id)}><Icon name={item.icon} /><span>{item.title}</span><b>{item.count}</b></button>)}
          </nav>
          {visible.length === 0 && <div className="owner-empty"><strong>Nothing waiting here</strong></div>}
          <div className="owner-order-list">
            {visible.map((job) => (
              <article className="owner-order-card" key={job.key}>
                <div className="owner-card-top">
                  <div className="owner-order-action"><strong>#{job.order}</strong><Button kind={job.key === nextUp?.key ? "primary" : "plain"} disabled={job.disabled} onClick={() => onAction(job, job.payment === "cash_due" ? "cash" : "primary")}>{job.payment === "cash_due" ? "COLLECT CASH" : "APPROVE & PRINT"}</Button></div>
                  <div className="owner-card-meta"><span>Uploaded {job.uploaded}</span><span>Pickup <b>{job.pickup_code}</b></span><span>Amount <b>₹{job.amount.toFixed(2)}</b></span></div>
                </div>
                <PaymentBlock payment={job.payment} amount={job.amount} order={job.order} />
              </article>
            ))}
          </div>
          {recentlyPrinted.length > 0 && (
            <section className="owner-printed">
              <div className="owner-section-head"><span>PRINTED</span><b>{recentlyPrinted.length}</b></div>
              {recentlyPrinted.map((item) => <div className="owner-printed-row" key={item.key}><div><strong>#{item.order}</strong><span>Code {item.pickup} · {item.printedAt}</span></div><b><Countdown expiresAt={item.expiresAt} deleted={item.deleted} /></b></div>)}
            </section>
          )}
        </main>
      ) : (
        <TodayView onHistory={() => {}} onOrders={() => setTab("orders")} />
      )}
      <nav className="owner-bottom-tabs"><button type="button" className={tab === "orders" ? "active" : ""} onClick={() => setTab("orders")}><Icon name="printer" /><span>Orders</span></button><button type="button" className={tab === "today" ? "active" : ""} onClick={() => setTab("today")}><Icon name="calendar" /><span>Today</span></button></nav>
    </div>
  )
}

function ServiceTable({
  config,
  jobs,
  selected,
  expanded,
  nextKey,
  loadingActions,
  onSelect,
  onAction,
  onReject,
}: {
  config: TableConfig
  jobs: Job[]
  selected: string
  expanded: string
  nextKey: string
  loadingActions?: Record<string, boolean>
  onSelect: (key: string) => void
  onAction: (job: Job, action: "cash" | "primary") => void
  onReject?: (job: Job, reason: string) => void
}) {
  return (
    <section className={`service-table service-table--${config.id}`}>
      <TableTitleBar config={config} count={jobs.length} />
      <div className="table-scroll">
        <div className="table-head compact-head"><span>Pos.</span><span>Order #</span><span>Payment</span><span>Control</span><span>Amount</span></div>
        {jobs.map((job, index) => {
          const isLoading = Boolean(loadingActions?.[job.key] || loadingActions?.[String(job.order)] || loadingActions?.[String(job.orderId)])
          const stapleMetrics = computeStapleSheetMetrics(job)
          const isComplete = job.state.startsWith("PRINTED") || job.state.startsWith("DONE")

          return (
            <div key={job.key} className={`job-wrap ${selected === job.key ? "is-selected" : ""} ${index === jobs.length - 1 ? "is-new" : ""} ${isComplete ? "is-complete" : ""}`}>
              <div className="job-row" role="button" tabIndex={0} onClick={() => onSelect(job.key)}>
                <div className="position"><i /><b>{index + 1}</b></div>
                <div className="row-order">
                  <strong>#{job.order}</strong>
                  {job.service === "passport" ? <span className="pill accent" style={{ marginLeft: 6, fontSize: 10, padding: "1px 6px" }}>PASSPORT</span> : null}
                </div>
                <PaymentBlock payment={job.payment} amount={job.amount} order={job.order} />
                <div className="row-controls">
                  {job.payment === "cash_due" && config.action !== "quote" && !isComplete && (
                    <ActionButton action="cash" primary={job.key === nextKey} loading={isLoading} onClick={(event) => { event.stopPropagation(); onAction(job, "cash") }} />
                  )}
                  {(job.payment !== "cash_due" || config.action === "quote") && !job.state.startsWith("Sending") && !job.state.startsWith("Printing") && !isComplete && (
                    <ActionButton action={config.action === "print" ? (job.state.includes("Error") ? "retry" : "print") : config.action === "quote" ? (job.state === "Quote sent" ? "done" : "quote") : "done"} primary={job.key === nextKey} disabled={job.disabled} loading={isLoading} onClick={(event) => { event.stopPropagation(); onAction(job, "primary") }} />
                  )}
                  {(job.state.startsWith("Sending") || job.state.startsWith("Printing")) && (
                    <>
                      <div className="printing-progress"><span>{job.state}</span><i><b /></i></div>
                      {config.action === "print" && (
                        <ActionButton action="retry" primary={false} loading={isLoading} onClick={(event) => { event.stopPropagation(); onAction(job, "primary") }} />
                      )}
                    </>
                  )}
                  {isComplete && <div className="printed-flash">{job.state}</div>}
                  <Button
                    kind="receipt"
                    title={`Download receipt · Staple ${stapleMetrics.physicalSheets} sheet(s)`}
                    onClick={(event) => {
                      event.stopPropagation()
                      downloadStaffReceiptPdf(job)
                    }}
                  >
                    <Icon name="receipt" size={18} />
                    <span>RECEIPT ({stapleMetrics.physicalSheets})</span>
                  </Button>
                  {job.service === "report" && (
                    <Button
                      kind="report"
                      title="Download full report document(s)"
                      onClick={(event) => {
                        event.stopPropagation()
                        downloadFullReportsForJob(job, getStaffToken()).catch((e: any) => alert(e?.message || "Download failed"))
                      }}
                    >
                      <Icon name="download" size={18} />
                      <span>REPORT</span>
                    </Button>
                  )}
                  {onReject && !isComplete && (
                    <Button
                      kind="reject"
                      title="Reject order immediately (single click)"
                      onClick={(event) => {
                        event.stopPropagation()
                        onReject(job, "Rejected by counter staff")
                      }}
                    >
                      <Icon name="close" size={17} />
                      <span>REJECT</span>
                    </Button>
                  )}
                </div>
                <div className="row-amount">₹{job.amount.toFixed(2)}</div>
                <div className="detail-chip-line">
                  {(job.state.startsWith("Sending") || job.state.startsWith("Printing") || job.state.includes("Error")) && <StateChip state={job.state} />}
                  {config.columns.map((column, valueIndex) => <span className="detail-chip" key={`${job.key}-${column}`} title={job.values[valueIndex]}><b>{column}</b>{job.values[valueIndex] ?? "0"}</span>)}
                </div>
              </div>
              {expanded === job.key && <InlineOrderDetail job={job} onReject={onReject} />}
            </div>
          )
        })}
      </div>
    </section>
  )
}

function SetupFlow({ onFinish }: { onFinish: () => void }) {
  const [step, setStep] = useState(1)
  const [code, setCode] = useState("")
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)
  const [printers, setPrinters] = useState<any[]>([])
  const [selectedBw, setSelectedBw] = useState("")
  const [selectedColour, setSelectedColour] = useState("")
  const [testStatus, setTestStatus] = useState("")

  useEffect(() => {
    if (step === 2 && typeof window !== "undefined" && (window as any).printbkCounter?.getDiscoveredPrinters) {
      (window as any).printbkCounter.getDiscoveredPrinters().then((list: any[]) => {
        if (Array.isArray(list) && list.length > 0) {
          setPrinters(list)
          const bwMatch = list.find((p: any) => p.role === "bw") || list[0]
          const colMatch = list.find((p: any) => p.role === "colour") || list[1] || bwMatch
          if (bwMatch) setSelectedBw(bwMatch.name)
          if (colMatch) setSelectedColour(colMatch.name)
        }
      }).catch(() => {})
    }
  }, [step])

  const handleConnect = async () => {
    const clean = code.trim()
    if (clean.length < 4) return
    if (clean.includes("9021")) {
      setError("Setup code 9021 has been retired and invalidated. Please use setup code 9022 or PBK-SETUP-9022.")
      return
    }
    setError("")
    setLoading(true)
    try {
      if (isDesktopCounterApp() && (window as any).printbkCounter?.pairWorkstation) {
        const res = await (window as any).printbkCounter.pairWorkstation(clean)
        if (!res.ok) {
          throw new Error(res.error || "Failed to pair workstation")
        }
      } else {
        await pairStaffDevice(clean)
      }
      setStep(2)
    } catch (err: any) {
      setError(err.message || "Invalid setup code. Check your staff setup code.")
    } finally {
      setLoading(false)
    }
  }

  const handleTestPrint = async (role: "bw" | "colour") => {
    setTestStatus(`Sending ${role.toUpperCase()} test print…`)
    try {
      if (typeof window !== "undefined" && (window as any).printbkCounter?.triggerTestPrint) {
        const target = role === "bw" ? selectedBw : selectedColour
        const res = await (window as any).printbkCounter.triggerTestPrint(role, target)
        if (res && (res.success || res.ok)) {
          setTestStatus(`✓ ${role.toUpperCase()} test page sent to printer queue`)
          return
        }
      }
      setTestStatus(`✓ Test print initiated`)
    } catch (e: any) {
      setTestStatus(`✗ Error: ${e.message}`)
    }
  }

  return (
    <main className="pairing-flow">
      <div className="pairing-brand">
        <img src="./hkbk-logo.jpg" alt="HKBK Group of Institutions" />
        <div><strong>PrintBK</strong><span>COUNTER SETUP</span></div>
      </div>
      <div className="pairing-progress">{[1, 2, 3].map((item) => <div className={item <= step ? "active" : ""} key={item}><i>{item < step ? <Icon name="check" /> : item}</i><span>{item === 1 ? "Connect" : item === 2 ? "Printers" : "Ready"}</span></div>)}</div>
      <section className="pairing-card">
        {step === 1 && (
          <>
            <span className="eyebrow">STEP 1 OF 3</span>
            <div className="pairing-title">Connect this PC to your shop</div>
            <p>Enter the staff setup code configured in your Catalyst environment.</p>
            <SettingsField label="SHOP SETUP CODE" value={code} onChange={setCode} />
            {error && <Banner tone="error">{error}</Banner>}
            <Button kind="primary" disabled={code.trim().length < 4 || loading} onClick={handleConnect}>{loading ? "CONNECTING…" : "CONNECT SHOP"}</Button>
          </>
        )}
        {step === 2 && (
          <>
            <span className="eyebrow">STEP 2 OF 3</span>
            <div className="pairing-title">Assign Workstation Printers</div>
            <p>Assign Windows printers for Black &amp; White and Colour jobs.</p>
            {printers.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 12, margin: "16px 0" }}>
                <div>
                  <label style={{ fontSize: 11, fontWeight: 700, color: "#475569" }}>B&amp;W PRINTER</label>
                  <select value={selectedBw} onChange={(e) => setSelectedBw(e.target.value)} style={{ width: "100%", padding: "10px", borderRadius: 8, border: "1.5px solid #cbd5e1", marginTop: 4 }}>
                    {printers.map((p: any) => <option key={p.name} value={p.name}>{p.name} {p.online ? "● Online" : "○ Offline"}</option>)}
                  </select>
                </div>
                <div>
                  <label style={{ fontSize: 11, fontWeight: 700, color: "#475569" }}>COLOUR &amp; PHOTO PRINTER</label>
                  <select value={selectedColour} onChange={(e) => setSelectedColour(e.target.value)} style={{ width: "100%", padding: "10px", borderRadius: 8, border: "1.5px solid #cbd5e1", marginTop: 4 }}>
                    {printers.map((p: any) => <option key={p.name} value={p.name}>{p.name} {p.online ? "● Online" : "○ Offline"}</option>)}
                  </select>
                </div>
                <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
                  <Button kind="secondary" onClick={() => handleTestPrint("bw")}>TEST B&amp;W</Button>
                  <Button kind="secondary" onClick={() => handleTestPrint("colour")}>TEST COLOUR</Button>
                </div>
                {testStatus && <div style={{ fontSize: 12, fontWeight: 600, color: testStatus.startsWith("✓") ? "#059669" : "#dc2626" }}>{testStatus}</div>}
              </div>
            ) : (
              <p style={{ margin: "16px 0", color: "#64748b", fontSize: 13 }}>
                Default system printers will be used for auto-spooling.
              </p>
            )}
            <Button kind="primary" onClick={() => setStep(3)}>CONTINUE TO READY →</Button>
          </>
        )}
        {step === 3 && (
          <>
            <span className="ready-mark"><Icon name="check" size={36} /></span>
            <div className="pairing-title">You’re ready</div>
            <p>This counter PC is paired. The app will open directly to Orders from now on.</p>
            <Button kind="primary" onClick={onFinish}>OPEN SHOP</Button>
          </>
        )}
      </section>
      <small>No login is needed after this one-time pairing.</small>
    </main>
  )
}

// Lazy load isolated Components gallery for dev preview only
const ComponentsPageLazy = import.meta.env.DEV
  ? React.lazy(() => import("./ComponentsPage"))
  : () => null

export default function App() {
  const [shopOpen, setShopOpen] = useState(true)
  const [closedSince, setClosedSince] = useState<number | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [qrModalOpen, setQrModalOpen] = useState(false)
  const [actionLoading, setActionLoading] = useState<Record<string, boolean>>({})
  const [view, setView] = useState<"orders" | "printers" | "today" | "history" | "components">(() => {
    const v = new URLSearchParams(window.location.search).get("view")
    if (v === "components" && import.meta.env.DEV) return "components"
    if (v === "printers") return "printers"
    return "orders"
  })
  const [historyJob, setHistoryJob] = useState<Job | null>(null)
  const [phoneOwnerView, setPhoneOwnerView] = useState(() => window.matchMedia("(max-width: 520px)").matches)
  const [isCounterApp] = useState(() => isDesktopCounterApp())
  const [isPaired, setIsPaired] = useState(() => isStaffPaired())
  const [counterUpdate, setCounterUpdate] = useState<any>(null)
  const [installedCounterVersion, setInstalledCounterVersion] = useState<string>(() => {
    if (typeof window === "undefined") return ""
    return String((window as any).printbkCounter?.version || "")
  })
  const [updateModalDismissed, setUpdateModalDismissed] = useState(false)
  const [updateActionBusy, setUpdateActionBusy] = useState(false)
  const [netToast, setNetToast] = useState<string | null>(null)

  const compareSemverStr = (a?: string, b?: string) => {
    const pa = String(a || "").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0)
    const pb = String(b || "").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0)
    const len = Math.max(pa.length, pb.length, 3)
    for (let i = 0; i < len; i++) {
      const av = pa[i] || 0
      const bv = pb[i] || 0
      if (av > bv) return 1
      if (av < bv) return -1
    }
    return 0
  }

  useEffect(() => {
    if (!netToast) return
    const t = window.setTimeout(() => setNetToast(null), 5000)
    return () => window.clearTimeout(t)
  }, [netToast])

  useEffect(() => {
    if (typeof window === "undefined") return
    const bridge = (window as any).printbkCounter
    let unsub: (() => void) | undefined
    if (bridge?.getAppVersion) {
      bridge.getAppVersion().then((v: string) => {
        if (v) setInstalledCounterVersion(String(v))
      }).catch(() => {})
    }
    if (bridge?.onUpdateStatus) {
      unsub = bridge.onUpdateStatus((st: any) => {
        if (st) {
          setCounterUpdate(st)
          if (st.currentVersion && !bridge?.version && !bridge?.getAppVersion) {
            setInstalledCounterVersion(String(st.currentVersion))
          }
          if (st.updateAvailable && st.status === "available") {
            setUpdateModalDismissed(false)
          }
        }
      })
    }
    if (bridge?.getUpdateState) {
      bridge.getUpdateState().then((st: any) => {
        if (st) setCounterUpdate(st)
      }).catch(() => {})
    }
    if (bridge?.checkForUpdates) {
      bridge.checkForUpdates({ silent: true }).then((st: any) => {
        if (st) setCounterUpdate(st)
      }).catch(() => {})
    }
    return () => {
      if (unsub) unsub()
    }
  }, [])

  const effectiveInstalledVersion = installedCounterVersion || String(counterUpdate?.currentVersion || "")
  const effectiveCounterUpdate = useMemo(() => {
    if (!counterUpdate) return null
    const hasNewerVersion = Boolean(counterUpdate.latestVersion) && (
      !effectiveInstalledVersion || compareSemverStr(counterUpdate.latestVersion, effectiveInstalledVersion) > 0
    )
    return {
      ...counterUpdate,
      currentVersion: effectiveInstalledVersion || counterUpdate.currentVersion,
      updateAvailable: Boolean(counterUpdate.updateAvailable) && hasNewerVersion,
    }
  }, [counterUpdate, effectiveInstalledVersion])

  const STUDENT_APP_VERSION = "1.0.7"
  const rawStudentUrl = typeof window !== "undefined"
    ? ((import.meta as any).env?.VITE_STUDENT_APP_URL ||
       (window.location.hostname.includes("development.catalystserverless.in")
         ? "https://printbk-60074625517.development.catalystserverless.in/app/index.html"
         : (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1"
             ? "https://printbk-60074625517.catalystserverless.in/app/index.html"
             : `${window.location.origin}/app/index.html`)))
    : "https://printbk-60074625517.catalystserverless.in/app/index.html"
  const studentUrl = rawStudentUrl.includes("?")
    ? `${rawStudentUrl}&v=${STUDENT_APP_VERSION}`
    : `${rawStudentUrl}?v=${STUDENT_APP_VERSION}`

  // Live polling feed
  const {
    items: liveItems,
    setItems: setLiveItems,
    printers: livePrinters,
    shop: liveShop,
    recentlyPrinted: liveRecentlyPrinted,
    online: isLiveOnline,
    refresh: refreshLive,
    refreshing: isRefreshingLive,
  } = useStaffLive()

  // Track local system printers when running inside Desktop Counter App
  const [localPrinters, setLocalPrinters] = useState<LivePrinter[]>([])
  useEffect(() => {
    let unmounted = false
    const scanLocal = async () => {
      try {
        if (typeof window !== "undefined" && (window as any).printbkCounter?.getDiscoveredPrinters) {
          const sys = await (window as any).printbkCounter.getDiscoveredPrinters()
          if (!unmounted && Array.isArray(sys) && sys.length > 0) {
            setLocalPrinters(sys.map((p: any) => ({
              id: p.name,
              name: p.name,
              role: p.role || "both",
              online: p.online !== false,
              status: p.status || "ready",
              paper_info: p.paper_info || { A4: true, Legal: true, A3: false },
            })))
          }
        }
      } catch (_) {}
    }
    scanLocal()
    const interval = setInterval(scanLocal, 10000)
    return () => { unmounted = true; clearInterval(interval) }
  }, [])

  const [localPrinterConfig, setLocalPrinterConfig] = useState<Record<string, string> | null>(null)
  const refreshLocalPrinterConfig = useCallback(async () => {
    try {
      if (typeof window !== "undefined" && (window as any).printbkCounter?.getLocalPrintersConfig) {
        const cfg = await (window as any).printbkCounter.getLocalPrintersConfig()
        if (cfg && typeof cfg === "object") {
          setLocalPrinterConfig({
            bw: cfg.bw || "",
            bw_small: cfg.bw_small || "",
            colour: cfg.colour || "",
            colour_small: cfg.colour_small || "",
            photo: cfg.photo || "",
            photo_bw: cfg.photo_bw || "",
            passport_photo: cfg.passport_photo || "",
          })
        }
      }
    } catch (_) {}
  }, [])

  useEffect(() => {
    refreshLocalPrinterConfig()
  }, [refreshLocalPrinterConfig, settingsOpen])

  const scopedShop: LiveShop = useMemo(() => {
    const serverMap = (liveShop as any)?.printer_mapping || (liveShop as any)?.shop_info?.printer_mapping || {}
    if (!localPrinterConfig) return liveShop
    const hasAnyLocal = Object.values(localPrinterConfig).some((v) => Boolean(String(v || "").trim()))
    const mergedMapping = hasAnyLocal
      ? {
          bw: localPrinterConfig.bw || serverMap.bw || "",
          bw_small: localPrinterConfig.bw_small !== undefined ? localPrinterConfig.bw_small : (serverMap.bw_small || ""),
          colour: localPrinterConfig.colour || serverMap.colour || "",
          colour_small: localPrinterConfig.colour_small !== undefined ? localPrinterConfig.colour_small : (serverMap.colour_small || ""),
          photo: localPrinterConfig.photo || serverMap.photo || "",
          photo_bw: localPrinterConfig.photo_bw !== undefined ? localPrinterConfig.photo_bw : (serverMap.photo_bw || ""),
          passport_photo: localPrinterConfig.passport_photo !== undefined ? localPrinterConfig.passport_photo : (serverMap.passport_photo || ""),
        }
      : serverMap
    return {
      ...liveShop,
      printer_mapping: mergedMapping,
    } as LiveShop
  }, [liveShop, localPrinterConfig])

  // Unified printers: when local desktop Windows spooler printers exist, treat them as authoritative
  // (plus any explicitly mapped or active network printers) so stale ghost DB names never appear
  const activePrinters: LivePrinter[] = useMemo(() => {
    const map = new Map<string, LivePrinter>()
    const mappedNames = new Set<string>(
      [
        (scopedShop as any)?.printer_mapping?.bw,
        (scopedShop as any)?.printer_mapping?.bw_small,
        (scopedShop as any)?.printer_mapping?.colour,
        (scopedShop as any)?.printer_mapping?.colour_small,
        (scopedShop as any)?.printer_mapping?.photo,
        (scopedShop as any)?.printer_mapping?.photo_bw,
        (scopedShop as any)?.printer_mapping?.passport_photo,
        (scopedShop as any)?.shop_info?.printer_mapping?.bw,
        (scopedShop as any)?.shop_info?.printer_mapping?.bw_small,
        (scopedShop as any)?.shop_info?.printer_mapping?.colour,
        (scopedShop as any)?.shop_info?.printer_mapping?.colour_small,
        (scopedShop as any)?.shop_info?.printer_mapping?.photo,
        (scopedShop as any)?.shop_info?.printer_mapping?.photo_bw,
        (scopedShop as any)?.shop_info?.printer_mapping?.passport_photo,
      ]
        .map((n) => String(n || "").trim().toLowerCase())
        .filter(Boolean)
    )
    if (localPrinters.length > 0) {
      for (const p of localPrinters) {
        if (p && p.name) map.set(p.name, p)
      }
      for (const p of livePrinters) {
        if (!p || !p.name) continue
        const key = p.name.toLowerCase()
        if (!map.has(p.name) && (mappedNames.has(key) || (p as any).ip || p.name.startsWith("Network Printer"))) {
          map.set(p.name, p)
        }
      }
    } else {
      for (const p of livePrinters) {
        if (p && p.name) map.set(p.name, p)
      }
    }
    return Array.from(map.values())
  }, [livePrinters, localPrinters, scopedShop])

  const shopToggleLockUntilRef = useRef<number>(0)

  // Sync shopOpen and closedSince from live feed whenever changed on server
  useEffect(() => {
    if (Date.now() < shopToggleLockUntilRef.current) return
    if (liveShop && typeof liveShop.open !== "undefined") {
      setShopOpen(liveShop.open !== false)
      setClosedSince(liveShop.closedSince || liveShop.closed_since || null)
    }
  }, [liveShop?.open, liveShop?.closedSince, liveShop?.closed_since])

  // Single authoritative toggle with optimistic update and rollback
  const handleToggleShopOpen = async (targetOpen: boolean) => {
    const prevOpen = shopOpen
    const prevClosedSince = closedSince
    shopToggleLockUntilRef.current = Date.now() + 3500
    setShopOpen(targetOpen)
    setClosedSince(targetOpen ? null : Math.floor(Date.now() / 1000))
    try {
      const res = await updateShopSettings({ open: targetOpen })
      if (res && res.settings) {
        setShopOpen(res.settings.open !== false)
        setClosedSince(res.settings.closed_since || null)
      }
      await refreshLive()
    } catch (err: any) {
      shopToggleLockUntilRef.current = 0
      setShopOpen(prevOpen)
      setClosedSince(prevClosedSince)
      alert(`Failed to update shop status: ${err.message || 'Network error'}`)
    }
  }

  // Support test overrides (e.g. Playwright layout tests via printbk-set-jobs)
  const [overrideJobs, setOverrideJobs] = useState<Job[] | null>(null)

  useEffect(() => {
    const handleSetJobs = (event: CustomEvent<Job[]>) => {
      if (Array.isArray(event.detail)) {
        setOverrideJobs(event.detail)
        if (event.detail[0]) setSelected(event.detail[0].key)
      }
    }
    window.addEventListener("printbk-set-jobs", handleSetJobs as EventListener)
    return () => window.removeEventListener("printbk-set-jobs", handleSetJobs as EventListener)
  }, [])

  useEffect(() => {
    const handleUnauthorized = () => setIsPaired(false)
    window.addEventListener("printbk-unauthorized", handleUnauthorized)
    return () => window.removeEventListener("printbk-unauthorized", handleUnauthorized)
  }, [])

  const [suppressedMap, setSuppressedMap] = useState<Record<string, number>>(() => {
    if (typeof window === "undefined") return {}
    try {
      const raw = window.sessionStorage.getItem("printbk_suppressed_keys")
      if (!raw) return {}
      const parsed = JSON.parse(raw) as Record<string, number>
      const now = Date.now()
      const clean: Record<string, number> = {}
      for (const [k, exp] of Object.entries(parsed || {})) {
        if (typeof exp === "number" && exp > now) clean[k] = exp
      }
      return clean
    } catch {
      return {}
    }
  })

  const updateSuppressedMap = (updater: (prev: Record<string, number>) => Record<string, number>) => {
    setSuppressedMap((prev) => {
      const next = updater(prev)
      if (typeof window !== "undefined") {
        try {
          window.sessionStorage.setItem("printbk_suppressed_keys", JSON.stringify(next))
        } catch {}
      }
      return next
    })
  }

  const suppressKeys = (keys: Array<string | number | undefined | null>, ttlMs = 10 * 60 * 1000) => {
    const exp = Date.now() + ttlMs
    const normalized = keys.map((k) => String(k || "").trim()).filter(Boolean)
    if (normalized.length === 0) return
    updateSuppressedMap((prev) => {
      const now = Date.now()
      const next: Record<string, number> = {}
      for (const [k, v] of Object.entries(prev)) {
        if (v > now) next[k] = v
      }
      for (const k of normalized) next[k] = exp
      return next
    })
  }

  const unsuppressKeys = (keys: Array<string | number | undefined | null>) => {
    const normalized = new Set(keys.map((k) => String(k || "").trim()).filter(Boolean))
    if (normalized.size === 0) return
    updateSuppressedMap((prev) => {
      const next: Record<string, number> = {}
      for (const [k, v] of Object.entries(prev)) {
        if (!normalized.has(k)) next[k] = v
      }
      return next
    })
  }

  const jobs: Job[] = useMemo(() => {
    if (overrideJobs !== null) return overrideJobs
    const now = Date.now()
    return liveItems
      .filter((item) => {
        if (item.status === "printed" || item.status === "done") return false
        const keyExp = suppressedMap[String(item.key || "")] || 0
        const ordExp = suppressedMap[`order:${String(item.order || "")}`] || 0
        if (keyExp > now || ordExp > now) return false
        return true
      })
      .map(mapLiveItemToJob)
  }, [overrideJobs, liveItems, suppressedMap])

  const [selected, setSelected] = useState<string>("")
  const [expanded, setExpanded] = useState("")
  const [searching, setSearching] = useState(false)
  const [orderSearch, setOrderSearch] = useState("")
  const [serviceFilter, setServiceFilter] = useState<"all" | Service>("all")
  const [paymentFilter, setPaymentFilter] = useState<"all" | Payment>("all")
  const [statusFilter, setStatusFilter] = useState("all")
  const [recentOpen, setRecentOpen] = useState(false)

  const audioRef = useRef<AudioContext | null>(null)
  const previousServices = useRef(0)

  useEffect(() => {
    if (jobs.length > 0) {
      if (!selected || !jobs.some((job) => job.key === selected)) {
        setSelected(jobs[0].key)
      }
    } else {
      setSelected("")
    }
  }, [jobs, selected])

  const filteredJobs = useMemo(() => jobs.filter((job) => {
    const query = orderSearch.trim().toLowerCase()
    const matchesSearch = !query || `${job.order} ${job.pickup_code} ${job.values.join(" ")}`.toLowerCase().includes(query)
    const matchesService = serviceFilter === "all" || job.service === serviceFilter
    const matchesPayment = paymentFilter === "all" || job.payment === paymentFilter
    const matchesStatus = statusFilter === "all" || (statusFilter === "ready" ? job.state.includes("Ready") : statusFilter === "waiting" ? job.state.includes("Waiting") || job.state === "Preparing" : job.state.includes("Printing") || job.state.includes("Sending"))
    return matchesSearch && matchesService && matchesPayment && matchesStatus
  }), [jobs, orderSearch, serviceFilter, paymentFilter, statusFilter])

  const selectedJob = jobs.find((job) => job.key === selected)
  const visibleTables = tables.filter((table) => filteredJobs.some((job) => job.service === table.id))
  const occupiedTablesCount = tables.filter((table) => jobs.some((job) => job.service === table.id)).length
  const nextUp = jobs.find((job) => !job.disabled && !job.state.startsWith("Sending") && !job.state.startsWith("Printing") && !job.state.startsWith("PRINTED") && !job.state.startsWith("DONE"))

  useEffect(() => {
    if (occupiedTablesCount > previousServices.current) {
      try {
        const context = audioRef.current ?? new window.AudioContext()
        audioRef.current = context
        if (context.state === "suspended") void context.resume()
        const oscillator = context.createOscillator()
        const gain = context.createGain()
        oscillator.frequency.value = 660
        gain.gain.value = 0.035
        oscillator.connect(gain)
        gain.connect(context.destination)
        oscillator.start()
        oscillator.stop(context.currentTime + 0.09)
      } catch {
        // Audio notification optional
      }
    }
    previousServices.current = occupiedTablesCount
  }, [occupiedTablesCount])

  const recentlyPrinted: RecentPrint[] = useMemo(() => {
    return liveRecentlyPrinted.map((rp) => ({
      key: rp.item_id,
      order: rp.order_number,
      pickup: rp.pickup_code,
      printedAt: formatTimeAgo(rp.printed_at),
      expiresAt: rp.delete_after ? new Date(rp.delete_after).getTime() : new Date(rp.printed_at).getTime() + 300000,
      deleted: !!rp.files_deleted_at,
      job: {
        key: rp.item_id,
        order: rp.order_number,
        orderId: rp.order_number,
        service: mapKindToService(rp.kind),
        uploaded: "",
        payment: "paid" as Payment,
        amount: 0,
        state: rp.files_deleted_at ? "Files deleted" : "Printed",
        values: [],
        detail: `Pickup code ${rp.pickup_code}`,
        pickup_code: rp.pickup_code,
        rawStatus: "printed",
      },
    }))
  }, [liveRecentlyPrinted])

  const action = async (job: Job, type: "cash" | "primary") => {
    const actionKey = job.key
    setActionLoading((prev) => ({ ...prev, [actionKey]: true, [String(job.order)]: true }))

    try {
      if (type === "cash") {
        await collectCash(job.orderId || job.order)
        await refreshLive()
        return
      }

      const isPrint = job.service === "bw" || job.service === "colour" || job.service === "photos" || job.service === "passport" || job.service === "report"
      const orderItemKeys = liveItems
        .filter((it) => it.order === job.order || it.orderId === (job.orderId || job.order))
        .map((it) => it.key)
      if (isPrint) {
        if (job.state.includes("Error")) {
          await retryPrintItem(job.key)
        } else {
          // Instant millisecond optimistic deletion + sticky session suppression so multi-container lag cannot resurrect printed orders
          suppressKeys([job.key, ...orderItemKeys, `order:${job.order}`])
          setLiveItems((prev) => prev.filter((it) => it.key !== job.key && it.order !== job.order))
          await approvePrintItem(job.key, job.orderId || job.order, undefined, (scopedShop as any)?.printer_mapping)
        }
      } else {
        // Instant optimistic deletion for completed physical service items
        suppressKeys([job.key, ...orderItemKeys, `order:${job.order}`])
        setLiveItems((prev) => prev.filter((it) => it.key !== job.key && it.order !== job.order))
        await markItemDone(job.key)
      }
      await refreshLive()
    } catch (err: any) {
      const orderItemKeys = liveItems
        .filter((it) => it.order === job.order || it.orderId === (job.orderId || job.order))
        .map((it) => it.key)
      unsuppressKeys([job.key, ...orderItemKeys, `order:${job.order}`])
      setNetToast(err?.message ? `Network issue: ${err.message} — retrying live sync.` : "Low connectivity — action could not complete. Please retry.")
      await refreshLive()
    } finally {
      setActionLoading((prev) => ({ ...prev, [actionKey]: false, [String(job.order)]: false }))
    }
  }

  const handleRejectOrder = async (job: Job, reason: string) => {
    // Instant optimistic deletion from active counter queue
    const orderItemKeys = liveItems
      .filter((it) => it.order === job.order || it.orderId === (job.orderId || job.order))
      .map((it) => it.key)
    suppressKeys([job.key, ...orderItemKeys, `order:${job.order}`])
    setLiveItems((prev) => prev.filter((it) => it.key !== job.key && it.order !== job.order))
    try {
      await rejectOrder(job.orderId || job.order, reason)
      setExpanded("")
      await refreshLive()
    } catch (_) {
      unsuppressKeys([job.key, ...orderItemKeys, `order:${job.order}`])
      await refreshLive()
    }
  }

  const handlePrintAgain = async (item: RecentPrint) => {
    try {
      await retryPrintItem(item.key, true)
      setRecentOpen(false)
      await refreshLive()
    } catch (_) {}
  }

  const handlePurgeStale = async () => {
    if (window.confirm("Purge stale test orders older than 12 hours from the queue?")) {
      try {
        await purgeStaleOrders()
        await refreshLive()
      } catch (_) {}
    }
  }

  useEffect(() => {
    const media = window.matchMedia("(max-width: 520px)")
    const update = () => setPhoneOwnerView(media.matches)
    media.addEventListener("change", update)
    return () => media.removeEventListener("change", update)
  }, [])

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (view !== "orders" || phoneOwnerView) return
      const target = event.target as HTMLElement | null
      const typing = !!target && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable)
      if (typing || settingsOpen || qrModalOpen || historyJob || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key === "Enter" && target?.closest("button, a")) return
      if (event.key === "/") { event.preventDefault(); setSearching(true); return }
      if (jobs.length === 0) return
      const index = jobs.findIndex((job) => job.key === selected)
      if (event.key === "ArrowDown") setSelected(jobs[Math.min(index + 1, jobs.length - 1)].key)
      if (event.key === "ArrowUp") setSelected(jobs[Math.max(index - 1, 0)].key)
      if (event.key === "Tab") {
        event.preventDefault()
        const serviceIndex = tables.findIndex((table) => table.id === (serviceFilter === "all" ? visibleTables[0]?.id ?? "bw" : serviceFilter))
        const next = tables[(serviceIndex + 1) % tables.length].id
        setServiceFilter(next)
        const first = jobs.find((job) => job.service === next)
        if (first) setSelected(first.key)
      }
      if ((event.key === "c" || event.key === "C") && nextUp?.payment === "cash_due") action(nextUp, "cash")
      if (event.key === "Enter" && nextUp) action(nextUp, nextUp.payment === "cash_due" ? "cash" : "primary")
    }
    window.addEventListener("keydown", handleKey)
    return () => window.removeEventListener("keydown", handleKey)
  })

  const chooseRow = (key: string) => {
    setSelected(key)
    setExpanded((current) => current === key ? "" : key)
  }

  if (!isPaired) {
    if (isCounterApp) {
      return (
        <SetupFlow
          onFinish={() => {
            if (typeof localStorage !== "undefined") {
              localStorage.removeItem("printbk_unpaired")
            }
            setIsPaired(true)
          }}
        />
      )
    }
    return (
      <DownloadPage
        onPairSuccess={() => {
          if (typeof localStorage !== "undefined") {
            localStorage.removeItem("printbk_unpaired")
          }
          setIsPaired(true)
        }}
      />
    )
  }

  if (phoneOwnerView) {
    return (
      <OwnerPhoneView
        jobs={jobs}
        recentlyPrinted={recentlyPrinted}
        shopOpen={shopOpen}
        setShopOpen={handleToggleShopOpen}
        closedSince={closedSince}
        onAction={action}
      />
    )
  }

  return (
    <div className={`app-shell view-${view}`}>
      <Header
        open={shopOpen}
        setOpen={handleToggleShopOpen}
        closedSince={closedSince}
        printers={activePrinters}
        shop={scopedShop}
        online={isLiveOnline || activePrinters.some((p) => p.online)}
        refreshing={isRefreshingLive}
        onRefresh={() => { refreshLive() }}
        updateInfo={effectiveCounterUpdate}
        onOpenUpdate={() => setUpdateModalDismissed(false)}
        view={view}
        onPrinters={() => { setView("printers"); setExpanded(""); setHistoryJob(null) }}
        onOrders={() => { setView("orders"); setHistoryJob(null) }}
        onToday={() => { setView("today"); setExpanded(""); setHistoryJob(null) }}
        onSettings={() => { setExpanded(""); setHistoryJob(null); setSettingsOpen(true) }}
      />

      {!isLiveOnline && (
        <div
          role="status"
          style={{
            background: "#fef3c7",
            color: "#92400e",
            borderBottom: "1.5px solid #f59e0b",
            padding: "8px 18px",
            fontSize: 13,
            fontWeight: 700,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
        >
          <span>⚠ Low connectivity — Reconnecting automatically. Print queue &amp; local printer spooler remain active.</span>
          <button
            type="button"
            onClick={() => refreshLive()}
            style={{ background: "#0b1020", color: "#fff", border: "none", borderRadius: 6, padding: "4px 10px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}
          >
            Retry Now
          </button>
        </div>
      )}

      {netToast && (
        <div
          role="alert"
          style={{
            position: "fixed",
            bottom: 20,
            right: 20,
            zIndex: 9500,
            background: "#0b1020",
            color: "#fef08a",
            border: "2px solid #f59e0b",
            borderRadius: 10,
            padding: "10px 16px",
            fontSize: 13,
            fontWeight: 700,
            boxShadow: "0 10px 24px rgba(0,0,0,0.22)",
          }}
        >
          ⚠ {netToast}
        </div>
      )}

      {view === "orders" && (
        <>
          <main className={`orders-board ${expanded ? "has-detail-panel" : ""}`}>
            <div className="board-heading">
              <div><span className="eyebrow">LIVE ORDERS · {jobs.length} WAITING</span><div className="page-title">First in. First out.</div></div>
              <div className="keyboard-help"><span><kbd>↑</kbd><kbd>↓</kbd> select</span><span><kbd>Tab</kbd> next table</span><span><kbd>C</kbd> cash</span><span><kbd>Enter</kbd> print</span><span><kbd>/</kbd> search</span></div>
            </div>
            <div className="orders-toolbar">
              <label className="orders-search"><Icon name="search" /><input autoFocus={searching} value={orderSearch} onChange={(event) => setOrderSearch(event.target.value)} onBlur={() => setSearching(false)} placeholder="Order number, pickup code or file" /></label>
              <select value={paymentFilter} onChange={(event) => setPaymentFilter(event.target.value as "all" | Payment)}><option value="all">All payments</option><option value="paid">Paid online</option><option value="upi">UPI verify</option><option value="cash_due">Cash due</option><option value="cash_collected">Cash collected</option></select>
              <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}><option value="all">All statuses</option><option value="ready">Ready</option><option value="waiting">Waiting</option><option value="printing">Printing</option></select>
              <Button kind="plain" onClick={() => refreshLive()} disabled={isRefreshingLive} title="Sync incoming orders immediately">
                <span style={{ display: "inline-block", animation: isRefreshingLive ? "spin 0.8s linear infinite" : undefined }}>⟳</span>{" "}
                {isRefreshingLive ? "SYNCING…" : "REFRESH"}
              </Button>
              <Button kind="ghost" onClick={handlePurgeStale}>CLEAR STALE</Button>
              <div className="recent-wrap">
                <button className="recent-button" type="button" onClick={() => setRecentOpen(!recentOpen)}><span>RECENTLY PRINTED</span><b>{recentlyPrinted.length}</b></button>
                {recentOpen && (
                  <div className="recent-dropdown">
                    <div className="recent-title"><strong>Recently printed</strong><span>FILES RETAINED FOR 5 MINUTES</span></div>
                    {recentlyPrinted.length === 0 && <p>Nothing printed in the last 5 minutes.</p>}
                    {recentlyPrinted.map((item) => (
                      <div className="recent-item" key={item.key}>
                        <div><strong>#{item.order}</strong><span>CODE {item.pickup} · {item.printedAt}</span><b><Countdown expiresAt={item.expiresAt} deleted={item.deleted} /></b></div>
                        {!item.deleted && <Button onClick={() => handlePrintAgain(item)}>PRINT AGAIN</Button>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <div className="orders-service-filters">
              <button type="button" className={serviceFilter === "all" ? "active" : ""} onClick={() => setServiceFilter("all")}>ALL <b>{jobs.length}</b></button>
              {tables.filter((table) => jobs.some((job) => job.service === table.id)).map((table) => (
                <button type="button" className={serviceFilter === table.id ? "active" : ""} onClick={() => setServiceFilter(table.id)} key={table.id}>{table.title} <b>{jobs.filter((job) => job.service === table.id).length}</b></button>
              ))}
            </div>

            {visibleTables.length === 0 ? (
              <div className="all-caught-up">
                <span className="ready-mark"><Icon name={jobs.length === 0 ? "check" : "search"} size={42} /></span>
                <strong>{jobs.length === 0 ? "All caught up" : "No matching orders"}</strong>
                <p>{jobs.length === 0 ? "New orders will appear here automatically." : "Clear or change the filters above."}</p>
              </div>
            ) : (
              <div className={`tables-grid tables-grid--${visibleTables.length}`}>
                {visibleTables.map((table) => (
                  <ServiceTable
                    key={table.id}
                    config={table}
                    jobs={filteredJobs.filter((job) => job.service === table.id)}
                    selected={selected}
                    expanded={expanded}
                    nextKey={nextUp?.key ?? ""}
                    loadingActions={actionLoading}
                    onSelect={chooseRow}
                    onAction={action}
                    onReject={handleRejectOrder}
                  />
                ))}
              </div>
            )}
          </main>
          {expanded && selectedJob && <OrderDetailPanel job={selectedJob} onClose={() => setExpanded("")} onReject={handleRejectOrder} />}
        </>
      )}

      {view === "printers" && (
        <PrintersSelectionPage
          printers={activePrinters}
          shop={scopedShop}
          onBack={() => { setView("orders"); setHistoryJob(null) }}
          onRefreshLive={refreshLive}
          onLocalPrintersUpdated={refreshLocalPrinterConfig}
        />
      )}
      {view === "today" && <TodayView onHistory={() => setView("history")} onOrders={() => { setView("orders"); setHistoryJob(null) }} />}
      {view === "history" && <HistoryView onBack={() => { setView("today"); setHistoryJob(null) }} onOrders={() => { setView("orders"); setHistoryJob(null) }} onOpen={setHistoryJob} />}
      {view === "components" && import.meta.env.DEV && (
        <React.Suspense fallback={<div className="component-skeleton"><i /></div>}>
          <ComponentsPageLazy />
        </React.Suspense>
      )}
      {historyJob && <OrderDetailPanel job={historyJob} readOnly onClose={() => setHistoryJob(null)} onReject={() => {}} />}
      {settingsOpen && (
        <PrinterSettingsPanel
          printers={activePrinters}
          shop={scopedShop}
          studentUrl={studentUrl}
          onClose={() => setSettingsOpen(false)}
          onOpenQrModal={() => setQrModalOpen(true)}
          onRefreshLive={refreshLive}
          onLocalPrintersUpdated={refreshLocalPrinterConfig}
        />
      )}
      <QrPosterModal
        open={qrModalOpen}
        onClose={() => setQrModalOpen(false)}
        shopName={liveShop.name || "HKBK Student Point"}
        address={liveShop.address}
        studentUrl={studentUrl}
        printers={activePrinters}
        rates={liveShop.rates}
      />
      {!shopOpen && <div className="closed-overlay"><div><span>SHOP CLOSED</span><strong>Orders are paused</strong><p>Open the shop from the top bar when you’re ready.</p></div></div>}

      {effectiveCounterUpdate?.updateAvailable && (!updateModalDismissed || effectiveCounterUpdate.status === "downloading" || effectiveCounterUpdate.status === "installing") && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="PrintBK Counter Update"
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(11, 16, 32, 0.56)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 18,
            zIndex: 9900,
          }}
        >
          <div
            style={{
              width: "100%",
              maxWidth: 460,
              background: "#fff",
              borderRadius: 16,
              border: "2.5px solid #0b1020",
              boxShadow: "6px 6px 0 #0b1020",
              padding: 22,
              display: "flex",
              flexDirection: "column",
              gap: 12,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: 11, fontWeight: 900, letterSpacing: "0.08em", background: "#c8f031", color: "#0b1020", padding: "4px 10px", borderRadius: 999, border: "1.5px solid #0b1020" }}>
                NEW COUNTER UPDATE AVAILABLE
              </span>
              <span style={{ fontSize: 12, fontWeight: 700, color: "#475569" }}>
                v{effectiveCounterUpdate.currentVersion} → v{effectiveCounterUpdate.latestVersion}
              </span>
            </div>
            <strong style={{ fontSize: 20, color: "#0b1020" }}>
              PrintBK Counter v{effectiveCounterUpdate.latestVersion}
            </strong>
            <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, color: "#334155" }}>
              {effectiveCounterUpdate.releaseNotes || "Includes latest bug fixes, printer speedups, and stability updates. Installs in place while keeping your printers paired."}
            </p>
            {effectiveCounterUpdate.fileSize && (
              <div style={{ fontSize: 12, color: "#64748b", fontWeight: 600 }}>
                Package size: {effectiveCounterUpdate.fileSize} · Automatic in-app installer
              </div>
            )}

            {(effectiveCounterUpdate.status === "downloading" || effectiveCounterUpdate.status === "downloaded" || effectiveCounterUpdate.status === "installing") && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ height: 10, borderRadius: 999, background: "#e2e8f0", overflow: "hidden", border: "1px solid #cbd5e1" }}>
                  <div style={{ width: `${effectiveCounterUpdate.progress || (effectiveCounterUpdate.status === "downloaded" ? 100 : 12)}%`, height: "100%", background: "#16a34a", transition: "width 0.25s ease" }} />
                </div>
                <span style={{ fontSize: 12, fontWeight: 700, color: "#15803d" }}>
                  {effectiveCounterUpdate.status === "downloading"
                    ? `Downloading update… ${effectiveCounterUpdate.progress || 0}%`
                    : effectiveCounterUpdate.status === "downloaded"
                      ? "✓ Update downloaded and SHA-256 verified! Ready to restart."
                      : "Applying update & restarting PrintBK Counter…"}
                </span>
              </div>
            )}

            {effectiveCounterUpdate.status === "error" && effectiveCounterUpdate.error && (
              <div style={{ background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", padding: "8px 10px", borderRadius: 8, fontSize: 12, fontWeight: 600 }}>
                Update error: {effectiveCounterUpdate.error}
              </div>
            )}

            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 6 }}>
              {effectiveCounterUpdate.status !== "downloading" && effectiveCounterUpdate.status !== "installing" && (
                <Button kind="ghost" onClick={() => setUpdateModalDismissed(true)}>Later</Button>
              )}
              {effectiveCounterUpdate.status === "downloaded" ? (
                <Button
                  kind="primary"
                  disabled={updateActionBusy}
                  onClick={async () => {
                    if (updateActionBusy) return
                    setUpdateActionBusy(true)
                    try {
                      await (window as any).printbkCounter?.installUpdate?.()
                    } finally {
                      setUpdateActionBusy(false)
                    }
                  }}
                >
                  Restart &amp; Apply Update
                </Button>
              ) : effectiveCounterUpdate.status !== "downloading" && effectiveCounterUpdate.status !== "installing" && (
                <Button
                  kind="primary"
                  disabled={updateActionBusy}
                  onClick={async () => {
                    if (updateActionBusy) return
                    const bridge = (window as any).printbkCounter
                    if (!bridge?.downloadUpdate) return
                    setUpdateActionBusy(true)
                    try {
                      const st = await bridge.downloadUpdate()
                      if (st?.status === "downloaded" && !st?.error && bridge?.installUpdate) {
                        await bridge.installUpdate()
                      }
                    } finally {
                      setUpdateActionBusy(false)
                    }
                  }}
                >
                  Download &amp; Install v{effectiveCounterUpdate.latestVersion}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
