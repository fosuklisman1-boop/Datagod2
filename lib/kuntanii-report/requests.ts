import { supabaseAdmin } from "@/lib/supabase"
import type { SupabaseLike } from "@/lib/mtn-providers/kuntanii-disputes"
import { sanitizeShopHandle } from "@/lib/shop-handle"
import { loadReportVerdicts, refKey, type ReportBlock, type ReportRef } from "./eligibility"
import { fileForOrder, type FileDeps } from "./file-for-order"
import { OWNER_COPY, ownerCopy } from "./owner-copy"

export type RequestOutcome = { ok: true; reportReference?: string } | { ok: false; status: number; error: string }

export function last9(phone: string): string {
  return String(phone ?? "").replace(/\D/g, "").slice(-9)
}

const NOT_FOUND = "We couldn't find that order"
const NOT_YET = "This order can't be reported yet"

// Buyer-facing copy: never names the supplier or exposes internal ids.
const BUYER_BLOCK: Partial<Record<ReportBlock, string>> = {
  already_reported: "Already reported",
  report_open: "Already reported",
}

function dbOf(deps: FileDeps): SupabaseLike {
  return deps.db ?? (supabaseAdmin as SupabaseLike)
}

export async function createBuyerRequest(
  input: { shopSlug: string; phone: string; shopOrderId: string },
  deps: FileDeps = {},
): Promise<RequestOutcome> {
  const db = dbOf(deps) as any
  const { data: order, error: oErr } = await db
    .from("shop_orders")
    .select("id,shop_id,customer_phone")
    .eq("id", input.shopOrderId)
    .maybeSingle()
  if (oErr) return { ok: false, status: 502, error: "Something went wrong, please try again" }
  if (!order) return { ok: false, status: 404, error: NOT_FOUND }

  const { data: shop, error: sErr } = await db.from("user_shops").select("id,subdomain,shop_slug").eq("id", order.shop_id).maybeSingle()
  if (sErr) return { ok: false, status: 502, error: "Something went wrong, please try again" }
  const handle = sanitizeShopHandle(input.shopSlug)
  if (!shop || !handle || (sanitizeShopHandle(shop.subdomain ?? "") !== handle && sanitizeShopHandle(shop.shop_slug ?? "") !== handle)) {
    return { ok: false, status: 404, error: NOT_FOUND }
  }

  const given = last9(input.phone)
  if (given.length < 9 || given !== last9(order.customer_phone)) return { ok: false, status: 404, error: NOT_FOUND }

  const ref: ReportRef = { orderType: "shop", orderId: order.id }
  let verdict
  try {
    verdict = (await loadReportVerdicts(db, [ref], "buyer", deps.now)).get(refKey(ref))
  } catch {
    return { ok: false, status: 502, error: "Something went wrong, please try again" }
  }
  if (!verdict || !verdict.eligible) {
    const reason = verdict && !verdict.eligible ? verdict.reason : undefined
    return { ok: false, status: 400, error: (reason && BUYER_BLOCK[reason]) || NOT_YET }
  }

  const { error } = await db.from("kuntanii_report_requests").insert({
    shop_order_id: order.id,
    tracking_id: verdict.trackingId,
    phone_last4: given.slice(-4),
  })
  if (error) {
    if (error.code === "23505") return { ok: false, status: 409, error: "Already requested" }
    return { ok: false, status: 502, error: "Something went wrong, please try again" }
  }
  return { ok: true }
}

export async function listPendingRequests(input: { shopId?: string }, deps: FileDeps = {}) {
  // Fail closed: only an undefined shopId means "all shops" (admin callers).
  if (input.shopId !== undefined && !input.shopId) throw new Error("shopId required")
  const db = dbOf(deps) as any
  const { data: reqs, error } = await db
    .from("kuntanii_report_requests")
    .select("id,shop_order_id,phone_last4,created_at")
    .eq("status", "pending")
    .order("created_at", { ascending: true })
  if (error) throw new Error(`requests lookup failed: ${error.message}`)
  if (!reqs?.length) return []
  const orders: any[] = []
  const ids = reqs.map((r: any) => r.shop_order_id)
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error: e } = await db
      .from("shop_orders")
      .select("id,shop_id,reference_code,network,volume_gb")
      .in("id", ids.slice(i, i + 200))
    if (e) throw new Error(`orders lookup failed: ${e.message}`)
    orders.push(...(data ?? []))
  }
  const byId = new Map(orders.map((o) => [o.id, o]))
  const out: Array<{ id: string; shopOrderId: string; referenceCode: string; network: string; volumeGb: number; phoneLast4: string; createdAt: string }> = []
  for (const r of reqs) {
    const o = byId.get(r.shop_order_id)
    if (!o || (input.shopId && o.shop_id !== input.shopId)) continue
    out.push({
      id: r.id,
      shopOrderId: r.shop_order_id,
      referenceCode: o.reference_code,
      network: o.network,
      volumeGb: o.volume_gb,
      phoneLast4: r.phone_last4,
      createdAt: r.created_at,
    })
  }
  return out
}

export async function decideRequest(
  input: {
    requestId: string
    decision: "confirm" | "dismiss"
    actor: "admin" | "owner"
    actorUserId: string
    ownerShopId?: string
  },
  deps: FileDeps = {},
): Promise<RequestOutcome> {
  const db = dbOf(deps) as any
  const { data: req, error } = await db
    .from("kuntanii_report_requests")
    .select("id,shop_order_id,tracking_id,status")
    .eq("id", input.requestId)
    .maybeSingle()
  if (error) return { ok: false, status: 502, error: "Could not load the request" }
  if (!req) return { ok: false, status: 404, error: "Request not found" }

  const { data: order, error: oErr } = await db.from("shop_orders").select("id,shop_id").eq("id", req.shop_order_id).maybeSingle()
  if (oErr) return { ok: false, status: 502, error: "Could not load the request" }
  if (!order) return { ok: false, status: 404, error: "Request not found" }
  if (input.actor === "owner" && (!input.ownerShopId || input.ownerShopId !== order.shop_id)) {
    return { ok: false, status: 404, error: "Request not found" }
  }
  if (req.status !== "pending") return { ok: false, status: 409, error: "This request has already been handled" }

  // Guarded by status='pending' so two deciders cannot both win.
  const settle = async (patch: Record<string, unknown>): Promise<RequestOutcome | null> => {
    const { data, error: uErr } = await db
      .from("kuntanii_report_requests")
      .update({ ...patch, decided_by: input.actorUserId, decided_at: (deps.now ?? new Date()).toISOString() })
      .eq("id", req.id)
      .eq("status", "pending")
      .select("id")
    if (uErr) return { ok: false, status: 502, error: "Could not save the decision" }
    if (!data?.length) return { ok: false, status: 409, error: "This request has already been handled" }
    return null
  }

  if (input.decision === "dismiss") {
    return (await settle({ status: "dismissed" })) ?? { ok: true }
  }

  // Owners are customers: they get fixed copy, never supplier text. Admins keep the detail.
  const failure = (res: { status: number; reason: string; error: string }): RequestOutcome => {
    if (input.actor !== "owner") return { ok: false, status: res.status, error: res.error }
    const c = ownerCopy({ ok: false, status: res.status, reason: res.reason })
    return { ok: false, status: c.status, error: c.message }
  }

  try {
    // Ruling 2: a report from any actor for this tracking id means it is already filed.
    const { data: existing, error: eErr } = await db
      .from("kuntanii_not_received_reports")
      .select("id")
      .eq("tracking_id", req.tracking_id)
      .limit(1)
    if (eErr) return { ok: false, status: 502, error: "Could not check existing reports" }
    if (existing?.length) return (await settle({ status: "filed", report_id: existing[0].id })) ?? { ok: true }

    const res = await fileForOrder(
      { ref: { orderType: "shop", orderId: order.id }, actor: input.actor, actorUserId: input.actorUserId, reasonActor: "buyer" },
      deps,
    )
    if (!res.ok) {
      if (res.reason === "report_open" || res.reason === "already_reported") {
        // Someone (likely a concurrent confirm) already filed: never dismiss for these.
        const { data: found } = await db
          .from("kuntanii_not_received_reports")
          .select("id")
          .eq("tracking_id", req.tracking_id)
          .limit(1)
        if (found?.length) {
          const s = await settle({ status: "filed", report_id: found[0].id })
          return s && s.ok === false && s.status === 502 ? s : { ok: true }
        }
        return failure(res)
      }
      if (res.status === 400 && res.reason !== "filing_failed") {
        return (await settle({ status: "dismissed", dismiss_reason: res.reason })) ?? failure(res)
      }
      return failure(res)
    }
    const { data: filed } = await db
      .from("kuntanii_not_received_reports")
      .select("id")
      .eq("tracking_id", req.tracking_id)
      .limit(1)
    const failed = await settle({ status: "filed", report_id: filed?.[0]?.id ?? null })
    // A lost pending-guard (409) after a successful filing still means the report was filed.
    if (failed && failed.ok === false && failed.status !== 409) return failed
    return { ok: true, reportReference: res.reportReference }
  } catch (e) {
    if (input.actor === "owner") return { ok: false, status: 502, error: OWNER_COPY.retry }
    return { ok: false, status: 502, error: e instanceof Error ? e.message : "Filing failed" }
  }
}
