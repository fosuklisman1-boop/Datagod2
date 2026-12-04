import type { OrderType } from "@/lib/order-queue/types"
import type { SupabaseLike } from "@/lib/mtn-providers/kuntanii-disputes"

export type ReportActor = "admin" | "owner" | "buyer"
export type ReportRef = { orderType: OrderType; orderId: string } // shop: orderId = shop_orders.id
export type ReportBlock =
  | "no_attempt"
  | "not_kuntanii"
  | "not_completed"
  | "order_not_completed"
  | "too_soon"
  | "already_reported"
  | "report_open"
export type ReportVerdict =
  | { eligible: true; trackingId: string }
  | { eligible: false; reason: ReportBlock; trackingId?: string; reportId?: string }

export const REPORT_WAIT_MS = 15 * 60 * 1000

const CHUNK = 200
const OPEN = ["open", "escalated"]

export function refKey(ref: ReportRef): string {
  return `${ref.orderType}:${ref.orderId}`
}

type TrackingLite = { id: string; provider: string | null; status: string | null; updated_at: string }

export function judgeReport(input: {
  tracking: TrackingLite | null
  orderStatus: string | null
  reports: { id: string; dispute_status: string }[]
  actor: ReportActor
  now: Date
}): ReportVerdict {
  const { tracking, orderStatus, reports, actor, now } = input
  if (!tracking) return { eligible: false, reason: "no_attempt" }
  const trackingId = tracking.id
  if ((tracking.provider ?? "").toLowerCase() !== "kuntanii") return { eligible: false, reason: "not_kuntanii", trackingId }
  if (tracking.status !== "completed") return { eligible: false, reason: "not_completed", trackingId }
  if (orderStatus !== "completed") return { eligible: false, reason: "order_not_completed", trackingId }
  const updated = Date.parse(tracking.updated_at)
  if (!Number.isFinite(updated) || now.getTime() - updated < REPORT_WAIT_MS) return { eligible: false, reason: "too_soon", trackingId }
  if (actor === "admin") {
    const open = reports.find((r) => OPEN.includes(r.dispute_status))
    if (open) return { eligible: false, reason: "report_open", trackingId, reportId: open.id }
  } else if (reports.length > 0) {
    return { eligible: false, reason: "already_reported", trackingId, reportId: reports[0].id }
  }
  return { eligible: true, trackingId }
}

function chunks<T>(xs: T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < xs.length; i += CHUNK) out.push(xs.slice(i, i + CHUNK))
  return out
}

const ORDER_SOURCES: Record<OrderType, { table: string; col: string }> = {
  bulk: { table: "orders", col: "status" },
  shop: { table: "shop_orders", col: "order_status" },
  ussd: { table: "ussd_orders", col: "order_status" },
  ussd_shop: { table: "ussd_shop_orders", col: "order_status" },
  api: { table: "api_orders", col: "status" },
}

async function selectIn(db: SupabaseLike, table: string, cols: string, col: string, ids: string[], extra?: (q: any) => any): Promise<any[]> {
  const rows: any[] = []
  for (const part of chunks(ids)) {
    let q = db.from(table).select(cols).in(col, part)
    if (extra) q = extra(q)
    const { data, error } = await q
    if (error) throw new Error(`${table} lookup failed: ${error.message}`)
    rows.push(...(data ?? []))
  }
  return rows
}

function trackingKey(r: any): string | null {
  if (r.order_type === "shop") return r.shop_order_id ? `shop:${r.shop_order_id}` : null
  if (r.order_type === "api") {
    const id = r.api_order_id ?? r.order_id
    return id ? `api:${id}` : null
  }
  return r.order_id ? `${r.order_type}:${r.order_id}` : null
}

export async function loadReportVerdicts(
  db: SupabaseLike,
  refs: ReportRef[],
  actor: ReportActor,
  now: Date = new Date(),
): Promise<Map<string, ReportVerdict>> {
  const wanted = new Map<string, ReportRef>()
  for (const r of refs) wanted.set(refKey(r), r)
  const idsOf = (t: OrderType) => [...wanted.values()].filter((r) => r.orderType === t).map((r) => r.orderId)

  const TCOLS = "id, provider, status, order_type, order_id, shop_order_id, api_order_id, updated_at, created_at"
  const trackingRows: any[] = []
  const shopIds = idsOf("shop")
  if (shopIds.length) trackingRows.push(...(await selectIn(db, "mtn_fulfillment_tracking", TCOLS, "shop_order_id", shopIds)))
  const apiIds = idsOf("api")
  if (apiIds.length) {
    trackingRows.push(...(await selectIn(db, "mtn_fulfillment_tracking", TCOLS, "api_order_id", apiIds)))
    trackingRows.push(...(await selectIn(db, "mtn_fulfillment_tracking", TCOLS, "order_id", apiIds, (q) => q.eq("order_type", "api"))))
  }
  for (const t of ["bulk", "ussd", "ussd_shop"] as const) {
    const ids = idsOf(t)
    if (ids.length) trackingRows.push(...(await selectIn(db, "mtn_fulfillment_tracking", TCOLS, "order_id", ids, (q) => q.eq("order_type", t))))
  }

  // Newest non-abandoned attempt per ref.
  const newest = new Map<string, any>()
  for (const r of trackingRows) {
    if (r.status === "abandoned") continue
    const k = trackingKey(r)
    if (!k || !wanted.has(k)) continue
    const cur = newest.get(k)
    if (!cur || String(r.created_at) > String(cur.created_at)) newest.set(k, r)
  }

  const reportsByTracking = new Map<string, { id: string; dispute_status: string }[]>()
  const trackingIds = [...new Set([...newest.values()].map((r) => r.id as string))]
  if (trackingIds.length) {
    for (const r of await selectIn(db, "kuntanii_not_received_reports", "id, tracking_id, dispute_status", "tracking_id", trackingIds)) {
      const list = reportsByTracking.get(r.tracking_id) ?? []
      list.push({ id: r.id, dispute_status: r.dispute_status })
      reportsByTracking.set(r.tracking_id, list)
    }
  }

  const statusByKey = new Map<string, string | null>()
  for (const t of Object.keys(ORDER_SOURCES) as OrderType[]) {
    const ids = idsOf(t)
    if (!ids.length) continue
    const { table, col } = ORDER_SOURCES[t]
    for (const row of await selectIn(db, table, `id, ${col}`, "id", ids)) statusByKey.set(`${t}:${row.id}`, row[col] ?? null)
  }

  const out = new Map<string, ReportVerdict>()
  for (const [k] of wanted) {
    const t = newest.get(k)
    out.set(
      k,
      judgeReport({
        tracking: t ? { id: t.id, provider: t.provider, status: t.status, updated_at: t.updated_at } : null,
        orderStatus: statusByKey.get(k) ?? null,
        reports: t ? (reportsByTracking.get(t.id) ?? []) : [],
        actor,
        now,
      }),
    )
  }
  return out
}
