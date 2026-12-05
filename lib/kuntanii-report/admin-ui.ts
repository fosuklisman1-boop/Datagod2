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

export type FailedReport = { key: string; reason: string; error: string; label: string }
type LabelRow = { id: string; phoneNumber: string | null; network?: string | null; volumeGb?: string | null }

/** Human label for a failed row: network, size and the phone's last 4 digits; a short ref when the row is unknown. */
function failureLabel(key: string, rows: LabelRow[]): string {
  const [type, id = key] = key.split(":")
  const row = rows.find((r) => r.id === id)
  const last4 = (row?.phoneNumber ?? "").replace(/\D/g, "").slice(-4)
  if (row && last4) {
    const size = row.volumeGb ? `${row.volumeGb}GB ` : ""
    return `${row.network ? `${row.network} ` : ""}${size}to …${last4}`
  }
  return `${type} order ${id.slice(0, 8)}`
}

export function summarizeBulk(results: BulkResult[], rows: LabelRow[] = []): { filed: number; failed: FailedReport[] } {
  let filed = 0
  const failed: FailedReport[] = []
  for (const r of results) {
    if (r.ok) filed++
    else failed.push({ key: r.key, reason: r.reason, error: r.error, label: failureLabel(r.key, rows) })
  }
  return { filed, failed }
}

/** Orders per report-orders call; keeps each call well inside the route's time limit. */
export const REPORT_BATCH_SIZE = 10

type BatchReply = { ok: boolean; results?: BulkResult[]; error?: string }

/** Sends refs in batches (in order) and merges the replies. A bad batch fails only its own refs. */
export async function reportInBatches(refs: ReportRef[], send: (batch: ReportRef[]) => Promise<BatchReply>): Promise<BulkResult[]> {
  const out: BulkResult[] = []
  for (const batch of chunk(refs, REPORT_BATCH_SIZE)) {
    const failAll = (error: string): BulkResult[] =>
      batch.map((ref) => ({ key: refKey(ref), ok: false as const, reason: "filing_failed", error }))
    try {
      const reply = await send(batch)
      if (!reply.ok || !Array.isArray(reply.results)) {
        out.push(...failAll(reply.error || "Could not file the reports"))
        continue
      }
      const byKey = new Map(reply.results.map((r) => [r.key, r]))
      for (const ref of batch) {
        out.push(byKey.get(refKey(ref)) ?? { key: refKey(ref), ok: false, reason: "filing_failed", error: "No answer for this order" })
      }
    } catch (e) {
      out.push(...failAll(e instanceof Error ? e.message : "Could not file the reports"))
    }
  }
  return out
}
