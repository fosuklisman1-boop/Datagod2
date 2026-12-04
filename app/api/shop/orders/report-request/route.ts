import { NextRequest, NextResponse } from "next/server"
import { applyRateLimit } from "@/lib/rate-limiter"
import { createBuyerRequest, last9 } from "@/lib/kuntanii-report/requests"
import { UUID_RE } from "@/lib/kuntanii-report/uuid"

// Public: a storefront buyer asks the owner to report a missing order. Responses never carry
// supplier names, tracking ids or report ids.
const TOO_MANY = { error: "Too many requests, please try again shortly" }

export async function POST(request: NextRequest) {
  const ip = await applyRateLimit(request, "shop-report-request", 5, 60_000)
  if (!ip.allowed) return NextResponse.json(TOO_MANY, { status: 429 })

  let body: any
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 })
  }
  const shopSlug = typeof body?.shopSlug === "string" ? body.shopSlug.trim() : ""
  const phone = typeof body?.phone === "string" ? body.phone.trim() : ""
  const orderId = typeof body?.orderId === "string" ? body.orderId.trim() : ""
  if (!shopSlug || !orderId || last9(phone).length < 9) {
    return NextResponse.json({ error: "Shop, phone number and order are required" }, { status: 400 })
  }

  if (!UUID_RE.test(orderId)) return NextResponse.json({ error: "Order not found" }, { status: 404 })

  const perPhone = await applyRateLimit(request, "shop-report-request-phone", 5, 60_000, last9(phone))
  if (!perPhone.allowed) return NextResponse.json(TOO_MANY, { status: 429 })

  try {
    const res = await createBuyerRequest({ shopSlug, phone, shopOrderId: orderId })
    if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status })
    return NextResponse.json({ requested: true })
  } catch {
    return NextResponse.json({ error: "Something went wrong, please try again" }, { status: 502 })
  }
}
