import { NextRequest, NextResponse } from "next/server"
import { verifyAdminAccess } from "@/lib/admin-auth"
import { supabaseAdmin as supabase } from "@/lib/supabase"
import { DELIVERY_MODE_KEY, getDeliveryMode } from "@/lib/mtn-providers/kuntanii-provider"
import { createKuntaniiClient } from "@/lib/mtn-providers/kuntanii-client"
import { fileNotReceived, refreshDispute } from "@/lib/mtn-providers/kuntanii-disputes"
import { loadReportVerdicts, refKey, type ReportBlock, type ReportRef } from "@/lib/kuntanii-report/eligibility"
import { fileForOrder, fileForOrders } from "@/lib/kuntanii-report/file-for-order"
import { decideRequest, listPendingRequests } from "@/lib/kuntanii-report/requests"

export const dynamic = "force-dynamic"
// report-orders files up to 50 supplier calls one after another.
export const maxDuration = 300

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MODES = ["normal", "instant"] as const
const ORDER_TYPES = ["bulk", "shop", "api", "ussd", "ussd_shop"] as const
const MAX_ELIGIBILITY_REFS = 200
const MAX_BULK_REFS = 50

function parseRef(v: any): ReportRef | null {
  if (!v || typeof v !== "object") return null
  if (!ORDER_TYPES.includes(v.orderType)) return null
  if (typeof v.orderId !== "string" || !UUID_RE.test(v.orderId)) return null
  return { orderType: v.orderType, orderId: v.orderId }
}

// Returns null when the list is missing, empty, over the limit, or holds an invalid ref.
function parseRefs(v: any, max: number): ReportRef[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > max) return null
  const out: ReportRef[] = []
  for (const item of v) {
    const ref = parseRef(item)
    if (!ref) return null
    out.push(ref)
  }
  return out
}

// Everything except phone_number (PII) and raised_by.
const DISPUTE_COLUMNS =
  "id, tracking_id, external_order_id, order_reference, report_reference, data_gb, reason_code, description, dispute_status, created_at, updated_at, last_checked_at"

export async function GET(request: NextRequest) {
  const { isAdmin, errorResponse } = await verifyAdminAccess(request)
  if (!isAdmin) return errorResponse!

  const action = request.nextUrl.searchParams.get("action")

  try {
    if (action === "settings") {
      return NextResponse.json({ success: true, mode: await getDeliveryMode() })
    }

    if (action === "pricing") {
      const client = createKuntaniiClient()
      const fetchMode = async (mode: "normal" | "instant") => {
        try {
          const res = await client.getPricing(mode)
          return res.ok ? res.data : null
        } catch {
          return null
        }
      }
      const [normal, instant] = await Promise.all([fetchMode("normal"), fetchMode("instant")])
      return NextResponse.json({ success: true, normal, instant })
    }

    if (action === "disputes") {
      const trackingId = request.nextUrl.searchParams.get("trackingId") ?? ""
      if (!UUID_RE.test(trackingId)) {
        return NextResponse.json({ error: "Invalid trackingId" }, { status: 400 })
      }
      const { data, error } = await supabase
        .from("kuntanii_not_received_reports")
        .select(DISPUTE_COLUMNS)
        .eq("tracking_id", trackingId)
        .order("created_at", { ascending: false })
      if (error) {
        console.error("[ADMIN-KUNTANII] disputes query failed:", error.message)
        return NextResponse.json({ error: "Failed to load disputes" }, { status: 500 })
      }
      return NextResponse.json({ success: true, disputes: data ?? [] })
    }

    return NextResponse.json({ error: `Unknown action: ${action}` }, { status: 400 })
  } catch (error) {
    console.error("[ADMIN-KUNTANII] GET error:", (error as Error).message)
    return NextResponse.json({ error: "Kuntanii request failed" }, { status: 502 })
  }
}

export async function POST(request: NextRequest) {
  const { isAdmin, userId, errorResponse } = await verifyAdminAccess(request)
  if (!isAdmin) return errorResponse!

  try {
    let body: any
    try {
      body = await request.json()
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
    }
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
    }

    if (body.action === "set-delivery-mode") {
      const mode = body.mode
      if (!MODES.includes(mode)) {
        return NextResponse.json({ error: "Invalid mode. Use: normal, instant" }, { status: 400 })
      }
      const { error } = await supabase
        .from("admin_settings")
        .upsert({ key: DELIVERY_MODE_KEY, value: { mode }, updated_at: new Date().toISOString() }, { onConflict: "key" })
      if (error) {
        console.error("[ADMIN-KUNTANII] Failed to save delivery mode:", error.message)
        return NextResponse.json({ error: "Failed to save setting" }, { status: 500 })
      }
      return NextResponse.json({ success: true, mode })
    }

    if (body.action === "report-not-received") {
      if (typeof body.trackingId !== "string" || !UUID_RE.test(body.trackingId)) {
        return NextResponse.json({ error: "Invalid trackingId" }, { status: 400 })
      }
      if (!userId) {
        return NextResponse.json({ error: "Could not identify the admin" }, { status: 400 })
      }
      const result = await fileNotReceived({
        trackingId: body.trackingId,
        adminUserId: userId,
        description: typeof body.description === "string" ? body.description : undefined,
        reasonCode: typeof body.reasonCode === "string" ? body.reasonCode : undefined,
      })
      if (!result.ok) {
        return NextResponse.json(
          { error: result.error, ...(result.code ? { code: result.code } : {}) },
          { status: result.status }
        )
      }
      if (result.persisted === false) {
        return NextResponse.json({
          success: true,
          reportReference: result.reportReference,
          warning: "Report filed with Kuntanii but not saved locally — note the reference",
        })
      }
      return NextResponse.json({ success: true, reportReference: result.reportReference })
    }

    if (body.action === "report-eligibility") {
      const refs = parseRefs(body.refs, MAX_ELIGIBILITY_REFS)
      if (!refs) {
        return NextResponse.json({ error: `refs must be 1-${MAX_ELIGIBILITY_REFS} valid order references` }, { status: 400 })
      }
      const verdicts = await loadReportVerdicts(supabase as any, refs, "admin")
      const out: Record<string, { eligible: boolean; reason?: ReportBlock }> = {}
      for (const ref of refs) {
        const key = refKey(ref)
        const v = verdicts.get(key)
        out[key] = !v ? { eligible: false, reason: "no_attempt" } : v.eligible ? { eligible: true } : { eligible: false, reason: v.reason }
      }
      return NextResponse.json({ verdicts: out })
    }

    if (body.action === "report-order") {
      const ref = parseRef(body.ref)
      if (!ref) return NextResponse.json({ error: "Invalid order reference" }, { status: 400 })
      if (!userId) return NextResponse.json({ error: "Could not identify the admin" }, { status: 400 })
      let result
      try {
        result = await fileForOrder({ ref, actor: "admin", actorUserId: userId })
      } catch (error) {
        console.error("[ADMIN-KUNTANII] report-order error:", (error as Error).message)
        return NextResponse.json({ error: "Could not file the report" }, { status: 502 })
      }
      return NextResponse.json(result, { status: result.ok ? 200 : result.status })
    }

    if (body.action === "report-orders") {
      const refs = parseRefs(body.refs, MAX_BULK_REFS)
      if (!refs) {
        return NextResponse.json({ error: `refs must be 1-${MAX_BULK_REFS} valid order references` }, { status: 400 })
      }
      if (!userId) return NextResponse.json({ error: "Could not identify the admin" }, { status: 400 })
      try {
        const results = await fileForOrders({ refs, actor: "admin", actorUserId: userId })
        return NextResponse.json({ results })
      } catch (error) {
        console.error("[ADMIN-KUNTANII] report-orders error:", (error as Error).message)
        return NextResponse.json({ error: "Could not file the reports" }, { status: 502 })
      }
    }

    if (body.action === "report-requests") {
      const requests = await listPendingRequests({})
      return NextResponse.json({ requests })
    }

    if (body.action === "decide-request") {
      if (typeof body.requestId !== "string" || !UUID_RE.test(body.requestId)) {
        return NextResponse.json({ error: "Invalid requestId" }, { status: 400 })
      }
      if (body.decision !== "confirm" && body.decision !== "dismiss") {
        return NextResponse.json({ error: "Invalid decision. Use: confirm, dismiss" }, { status: 400 })
      }
      if (!userId) return NextResponse.json({ error: "Could not identify the admin" }, { status: 400 })
      const outcome = await decideRequest({
        requestId: body.requestId,
        decision: body.decision,
        actor: "admin",
        actorUserId: userId,
      })
      if (!outcome.ok) return NextResponse.json({ error: outcome.error }, { status: outcome.status })
      return NextResponse.json({ success: true, ...(outcome.reportReference ? { reportReference: outcome.reportReference } : {}) })
    }

    if (body.action === "refresh-dispute") {
      if (typeof body.reportId !== "string" || !UUID_RE.test(body.reportId)) {
        return NextResponse.json({ error: "Invalid reportId" }, { status: 400 })
      }
      const status = await refreshDispute(body.reportId)
      if (status === null) {
        return NextResponse.json({ error: "Could not refresh the dispute" }, { status: 502 })
      }
      return NextResponse.json({ success: true, disputeStatus: status })
    }

    return NextResponse.json({ error: `Unknown action: ${body.action}` }, { status: 400 })
  } catch (error) {
    console.error("[ADMIN-KUNTANII] POST error:", (error as Error).message)
    return NextResponse.json({ error: "Kuntanii request failed" }, { status: 502 })
  }
}
