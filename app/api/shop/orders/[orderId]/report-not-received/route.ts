import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { applyRateLimit } from "@/lib/rate-limiter"
import { fileForOrder } from "@/lib/kuntanii-report/file-for-order"
import { authenticateShopOwner } from "@/lib/kuntanii-report/owner-auth"

export async function POST(request: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const auth = await authenticateShopOwner(request)
  if (auth instanceof NextResponse) return auth

  const limit = await applyRateLimit(request, "shop-report-not-received", 10, 60_000, auth.userId)
  if (!limit.allowed) return NextResponse.json({ error: "Too many requests, please slow down" }, { status: 429 })

  const { orderId } = await params
  if (!orderId) return NextResponse.json({ error: "Order not found" }, { status: 404 })

  try {
    const { data: order, error } = await (supabaseAdmin as any)
      .from("shop_orders")
      .select("id,shop_id")
      .eq("id", orderId)
      .maybeSingle()
    if (error) return NextResponse.json({ error: "Something went wrong, please try again" }, { status: 502 })
    if (!order || order.shop_id !== auth.shopId) return NextResponse.json({ error: "Order not found" }, { status: 404 })

    const res = await fileForOrder({ ref: { orderType: "shop", orderId: order.id }, actor: "owner", actorUserId: auth.userId })
    if (!res.ok) return NextResponse.json({ error: res.error, reason: res.reason }, { status: res.status })
    return NextResponse.json({
      success: true,
      reportReference: res.reportReference,
      ...(res.warning ? { warning: res.warning } : {}),
    })
  } catch (e) {
    console.error("[SHOP-REPORT] filing failed:", e instanceof Error ? e.message : "unknown")
    return NextResponse.json({ error: "Could not file the report, please try again" }, { status: 502 })
  }
}
