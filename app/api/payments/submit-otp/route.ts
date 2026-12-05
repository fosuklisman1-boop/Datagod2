import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"
import { submitOtp } from "@/lib/paystack"
import { applyRateLimit } from "@/lib/rate-limiter"
import { RATE_LIMITS } from "@/lib/rate-limit-config"
import { isStorefrontOrderType } from "@/lib/storefront-commission/payment"

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

/**
 * POST /api/payments/submit-otp
 *
 * Called by the web direct-MoMo-charge modal when the initial charge came back
 * with status "send_otp" (Telecel Cash requires an OTP; MTN/AirtelTigo use a
 * push-to-approve prompt instead and never hit this). Wraps Paystack's
 * POST /charge/submit_otp. Final success/failure still arrives via the
 * charge.success/charge.failed webhook — this only forwards the code and,
 * mirroring the WhatsApp/USSD bot's same OTP handler, marks the order failed
 * immediately on a synchronously-rejected OTP so the polling modal doesn't
 * wait indefinitely for a webhook that may not fire for a bad code.
 *
 *   body: { reference: string, otp: string, orderId?: string, orderType?: string }
 */
export async function POST(request: NextRequest) {
  const rl = await applyRateLimit(request, "momo_submit_otp", RATE_LIMITS.MOMO_SUBMIT_OTP.maxRequests, RATE_LIMITS.MOMO_SUBMIT_OTP.windowMs)
  if (!rl.allowed) {
    return NextResponse.json({ success: false, error: RATE_LIMITS.MOMO_SUBMIT_OTP.message }, { status: 429 })
  }

  const body = await request.json().catch(() => ({}))
  const reference = String(body.reference || "").trim()
  const otp = String(body.otp || "").trim()
  const orderId = body.orderId ? String(body.orderId) : null
  const orderType = body.orderType ? String(body.orderType) : "data"

  if (!reference || !otp) {
    return NextResponse.json({ success: false, error: "reference and otp are required" }, { status: 400 })
  }

  // Hubtel never asks for an OTP, so its references never come here from the page. Refuse one anyway: Paystack doesn't
  // know it, and the failure path below would fail a live Hubtel payment's order. A failed read keeps today's path.
  const { data: payment, error: paymentErr } = await supabase
    .from("wallet_payments")
    .select("payment_method, order_id, status")
    .eq("reference", reference)
    .maybeSingle()
  if (paymentErr) console.error("[SUBMIT-OTP] payment lookup failed:", paymentErr.message)
  const paymentRow = (paymentErr ? null : payment) as PaymentRow | null
  if (paymentRow?.payment_method === "hubtel") {
    return NextResponse.json({ success: false, error: "This payment does not need a code." }, { status: 400 })
  }

  try {
    const { status } = await submitOtp(reference, otp)

    if (status === "failed") {
      await markFailed(orderId, orderType, reference, paymentRow)
      return NextResponse.json({ success: false, status, error: "That code was rejected. Please try again." })
    }

    return NextResponse.json({ success: true, status })
  } catch (err) {
    console.error("[SUBMIT-OTP] Error:", err)
    await markFailed(orderId, orderType, reference, paymentRow)
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : "OTP submission failed" },
      { status: 500 }
    )
  }
}

type PaymentRow = { payment_method?: string | null; order_id?: string | null; status?: string | null }

async function markFailed(orderId: string | null, orderType: string, reference: string, payment: PaymentRow | null): Promise<void> {
  try {
    if (isStorefrontOrderType(orderType)) {
      // Storefront bill / bundle: never fail the order (it stays pending + unpaid and can be paid again); only this
      // order's payment attempt is marked failed, which the momo-status poll reports.
      let q = supabase.from("wallet_payments").update({ status: "failed" }).eq("reference", reference).eq("status", "pending")
      if (orderId) q = q.eq("order_id", orderId)
      await q
      return
    }
    if (orderId) {
      // Security audit 2026-12-02: the body's orderId is untrusted (order ids leak through the public order search).
      // Only fail the order this reference's still-pending payment was created for, and never a paid row.
      if (!payment || payment.order_id !== orderId || payment.status !== "pending") {
        console.warn("[SUBMIT-OTP] Not failing order: it is not this reference's pending payment")
        return
      }
      // Anyone can start their own payment against an order id, so a bad code must not fail an order while another
      // payment for it (say, the real buyer's) is still pending. A lookup error also leaves the order alone.
      const { data: others, error: othersErr } = await supabase
        .from("wallet_payments")
        .select("reference")
        .eq("order_id", orderId)
        .eq("status", "pending")
        .neq("reference", reference)
        .limit(1)
      if (othersErr || (others && others.length > 0)) {
        console.warn("[SUBMIT-OTP] Not failing order: another payment for it is pending or the check failed")
        return
      }
      const table = orderType === "airtime" ? "airtime_orders"
        : orderType === "results_checker" ? "results_checker_orders"
        : orderType === "results_check_service" ? "results_check_requests"
        : "shop_orders"
      const updateData: Record<string, unknown> = { payment_status: "failed", updated_at: new Date().toISOString() }
      if (orderType === "airtime" || orderType === "results_checker" || orderType === "results_check_service") {
        updateData.status = "failed"
      } else {
        updateData.order_status = "failed"
      }
      await supabase.from(table).update(updateData).eq("id", orderId)
        .or("payment_status.is.null,payment_status.not.in.(completed,paid,refunded)")
    } else {
      await supabase.from("wallet_payments").update({ status: "failed" }).eq("reference", reference).eq("status", "pending")
    }
  } catch (err) {
    console.error("[SUBMIT-OTP] Failed to mark order/payment failed:", err)
  }
}
