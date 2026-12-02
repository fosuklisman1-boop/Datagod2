import { NextRequest, NextResponse } from "next/server"
import { UzoRequest } from "@/lib/ussd-shop/types"
import { shopRouter } from "@/lib/ussd-shop/router"
import { secretsMatch } from "@/lib/ussd-hubtel/protocol"

// Shop-code USSD endpoint — separate from the main Datagod USSD.
// Configure this URL in your Uzo dashboard as the shop storefront callback URL.

/** Payment starts run in after() (3 s delay + up to 15 s on the Hubtel relay + a Paystack fallback). */
export const maxDuration = 60

export async function POST(request: NextRequest) {
  try {
    // Uzo shared secret — REQUIRED. Fails closed when USSD_SHOP_SECRET is unset, so a forged
    // msisdn can never drive the shop menus (security audit 2026-12-02).
    const provided = request.headers.get("x-ussd-secret") ?? request.nextUrl.searchParams.get("secret")
    if (!secretsMatch(provided, process.env.USSD_SHOP_SECRET)) {
      console.warn(`[USSD-SHOP] Rejected request (secret ${process.env.USSD_SHOP_SECRET ? "mismatch" : "NOT CONFIGURED"})`)
      return NextResponse.json({ message: "Unauthorized", ussdServiceOp: 17 }, { status: 401 })
    }

    const body: UzoRequest = await request.json()

    if (!body.sessionID || !body.msisdn || !body.ussdServiceOp) {
      return NextResponse.json({ message: "Invalid request", ussdServiceOp: 17 }, { status: 400 })
    }

    console.log("[USSD-SHOP] Incoming:", {
      sessionID: body.sessionID,
      msisdn: body.msisdn,
      op: body.ussdServiceOp,
      input: body.ussdString,
    })

    const response = await shopRouter(body)

    console.log("[USSD-SHOP] Response:", { op: response.ussdServiceOp, message: response.message.slice(0, 60) })

    return NextResponse.json(response)
  } catch (error) {
    console.error("[USSD-SHOP] Error:", error)
    return NextResponse.json(
      { message: "Service unavailable. Please try again.", ussdServiceOp: 17 },
      { status: 500 }
    )
  }
}
