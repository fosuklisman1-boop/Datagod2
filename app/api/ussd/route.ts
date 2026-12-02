import { NextRequest, NextResponse } from "next/server"
import { UzoRequest } from "@/lib/ussd/types"
import { router } from "@/lib/ussd/router"
import { secretsMatch } from "@/lib/ussd-hubtel/protocol"

// Uzo USSD gateway endpoint
// Configure this URL in your Uzo dashboard as the application callback URL.

/** Payment starts run in after() (3 s delay + up to 15 s on the Hubtel relay + a Paystack fallback). */
export const maxDuration = 60

export async function POST(request: NextRequest) {
  try {
    // Uzo shared secret — REQUIRED. Fails closed when USSD_SECRET is unset: this route
    // resolves the caller from the msisdn in the body and can spend that number's wallet,
    // so an unauthenticated request must never reach the router (security audit 2026-12-02).
    const providedSecret = request.headers.get("x-ussd-secret") ?? request.nextUrl.searchParams.get("secret")
    if (!secretsMatch(providedSecret, process.env.USSD_SECRET)) {
      console.warn(`[USSD] Rejected request (secret ${process.env.USSD_SECRET ? "mismatch" : "NOT CONFIGURED"})`)
      return NextResponse.json({ message: "Unauthorized", ussdServiceOp: 17 }, { status: 401 })
    }

    const body: UzoRequest = await request.json()

    if (!body.sessionID || !body.msisdn || !body.ussdServiceOp) {
      return NextResponse.json(
        { message: "Invalid request", ussdServiceOp: 17 },
        { status: 400 }
      )
    }

    console.log("[USSD] Incoming:", {
      sessionID: body.sessionID,
      msisdn: body.msisdn,
      op: body.ussdServiceOp,
      input: body.ussdString,
      network: body.network,
    })

    const response = await router(body)

    console.log("[USSD] Response:", { op: response.ussdServiceOp, message: response.message.slice(0, 60) })

    return NextResponse.json(response)
  } catch (error) {
    console.error("[USSD] Error:", error)
    return NextResponse.json(
      { message: "Service unavailable. Please try again.", ussdServiceOp: 17 },
      { status: 500 }
    )
  }
}
