import { refKey, type ReportRef } from "./eligibility"
import { ORDER_TYPES, type OrderType } from "@/lib/order-queue/types"

/** Same limits as app/api/admin/kuntanii/route.ts. */
export const MAX_BULK_REPORTS = 50
export const ELIGIBILITY_CHUNK = 200

type RowLite = { id: string; type: string | null; lastProvider: string | null }
export type Verdict = { eligible: boolean; reason?: string }
export type BulkResult =
  | { key: string; ok: true; reportReference: string; trackingId?: string; warning?: string }
  | { key: string; ok: false; status?: number; reason: string; error: string }

/** Queue rows whose last supplier was Kuntanii, as report refs (shop rows: id = shop_orders.id). */
export function kuntaniiRefsForRows(rows: RowLite[]): ReportRef[] {
  const out: ReportRef[] = []
  for (const r of rows) {
    if ((r.lastProvider ?? "").toLowerCase() !== "kuntanii") continue
    if (!r.type || !ORDER_TYPES.includes(r.type as OrderType)) continue
    out.push({ orderType: r.type as OrderType, orderId: r.id })
  }
  return out
}

export function chunk<T>(xs: T[], n: number): T[][] {
  if (!Number.isInteger(n) || n < 1) throw new RangeError("chunk size must be a positive integer")
  const out: T[][] = []
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n))
  return out
}

/** Selected Kuntanii rows whose verdict says a report can be filed. A missing verdict means not eligible. */
export function eligibleSelected(selectedRows: RowLite[], verdicts: Record<string, Verdict>): ReportRef[] {
  return kuntaniiRefsForRows(selectedRows).filter((ref) => verdicts[refKey(ref)]?.eligible === true)
}

export function bulkDisabled(count: number): boolean {
  return count < 1 || count > MAX_BULK_REPORTS
}

export function summarizeBulk(results: BulkResult[]): { filed: number; failed: { key: string; reason: string; error: string }[] } {
  let filed = 0
  const failed: { key: string; reason: string; error: string }[] = []
  for (const r of results) {
    if (r.ok) filed++
    else failed.push({ key: r.key, reason: r.reason, error: r.error })
  }
  return { filed, failed }
}
