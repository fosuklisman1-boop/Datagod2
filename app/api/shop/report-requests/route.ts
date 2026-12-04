import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { loadReportVerdicts, refKey } from "@/lib/kuntanii-report/eligibility"
import { decideRequest, listPendingRequests } from "@/lib/kuntanii-report/requests"
import { authenticateShopOwner } from "@/lib/kuntanii-report/owner-auth"
import { UUID_RE } from "@/lib/kuntanii-report/uuid"

const FAIL = { error: "Something went wrong, please try again" }
const MAX_IDS = 200

export async function GET(request: NextRequest) {
  const auth = await authenticateShopOwner(request)
  if (auth instanceof NextResponse) return auth

  try {
    const raw = new URL(request.url).searchParams.get("eligibility")
    if (raw === null) {
      return NextResponse.json({ requests: await listPendingRequests({ shopId: auth.shopId }) })
    }
    const ids = [...new Set(raw.split(",").map((s) => s.trim()).filter((s) => UUID_RE.test(s)))].slice(0, MAX_IDS)
    const verdicts: Record<string, { eligible: boolean; reported: boolean }> = {}
    if (ids.length) {
      const { data, error } = await (supabaseAdmin as any).from("shop_orders").select("id").eq("shop_id", auth.shopId).in("id", ids)
      if (error) return NextResponse.json(FAIL, { status: 502 })
      const own = (data ?? []).map((o: any) => ({ orderType: "shop" as const, orderId: o.id as string }))
      const map = await loadReportVerdicts(supabaseAdmin as any, own, "owner")
      for (const ref of own) {
        const v = map.get(refKey(ref))
        // Owners are customers: no reason codes, tracking ids or report ids, only whether a report exists.
        const reported = !!v && !v.eligible && (v.reason === "already_reported" || v.reason === "report_open")
        verdicts[ref.orderId] = { eligible: !!v?.eligible, reported }
      }
    }
    return NextResponse.json({ verdicts })
  } catch (e) {
    console.error("[SHOP-REPORT] lookup failed:", e instanceof Error ? e.message : "unknown")
    return NextResponse.json(FAIL, { status: 502 })
  }
}

export async function POST(request: NextRequest) {
  const auth = await authenticateShopOwner(request)
  if (auth instanceof NextResponse) return auth

  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 })
  }
  const requestId = typeof body?.requestId === "string" ? body.requestId : ""
  const decision = body?.decision
  if (!requestId || (decision !== "confirm" && decision !== "dismiss")) {
    return NextResponse.json({ error: "requestId and a valid decision are required" }, { status: 400 })
  }

  try {
    const res = await decideRequest({ requestId, decision, actor: "owner", actorUserId: auth.userId, ownerShopId: auth.shopId })
    if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status })
    return NextResponse.json({ success: true, ...(res.reportReference ? { reportReference: res.reportReference } : {}) })
  } catch (e) {
    console.error("[SHOP-REPORT] decision failed:", e instanceof Error ? e.message : "unknown")
    return NextResponse.json(FAIL, { status: 502 })
  }
}
