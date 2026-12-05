/**
 * Moved unchanged from the Paystack webhook. Shared by every gateway that has confirmed a charge.
 * Callers must verify the payment first; this code trusts `amount`.
 */
import { NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"
import { isDealerUpgradeFullyPaid } from "@/lib/dealer-upgrade-payment"
import { logSecurityEvent } from "@/lib/security-log"
import { notifyAdmins, sendSMS, SMSTemplates } from "@/lib/sms-service"
import { getJoinCommunityLink } from "@/lib/app-settings"
import { sendPushToUser } from "@/lib/push-service"
import { getInternalBaseUrl } from "@/lib/internal-url"
import { notifyAdminsNewResultsCheckRequest } from "@/lib/results-checker-service"
import { alertClosedOrderPayment, isClosedUnpaidShopOrder } from "./closed-order"
import { recordPaymentDetails } from "@/lib/fraud-guard/paystack-capture"

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY!
const supabase = createClient(supabaseUrl, serviceRoleKey)

/** Shape of Paystack's `event.data`; `amount` is pesewas. */
export interface ChargeEventData {
  reference: string
  amount: number
  status?: string
  // `any`, as it was when the route read it straight off JSON.parse: the moved code reads its fields unchecked.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  metadata?: any
  id?: string | number
  gateway_response?: string
  [key: string]: unknown
}

/**
 * Answer for a payment on an order that is no longer open. completed: already fulfilled, a normal repeat. Anything else
 * (failed, abandoned, expired): the order closed without this money, so nothing was delivered. Still 200; order_closed
 * lets lib/hubtel-pay/confirm.ts send that payment to review instead of marking it paid. Paystack ignores the body.
 */
function alreadyProcessedResponse(paymentStatus: unknown): NextResponse {
  return NextResponse.json(paymentStatus === "completed" ? { received: true } : orderClosedBody)
}

/** 200 for a payment that delivered nothing (order missing, refused, not applied). Paystack ignores the body. */
const orderClosedBody = { received: true, order_closed: true }
const orderClosedResponse = () => NextResponse.json(orderClosedBody)

/**
 * The results-checker service refused the order, so this payment delivered nothing: it failed earlier, or is gone.
 * `pending` is not this: out of stock means the payment was recorded and the order waits for manual delivery.
 */
const rcOrderRefused = (r: { success: boolean; status: string }) => !r.success && (r.status === "failed" || r.status === "not_found")

/** A storefront order status after which nothing is sent (the confirm path alerts admins to refund). */
const STOREFRONT_CLOSED_STATUSES = new Set(["failed", "expired", "cancelled"])

/**
 * Did this payment pay a storefront order that is (or will be) sent? confirmed/resumed: this payment flipped it, so
 * yes unless the order was already closed. already_processed: only when the order is paid by THIS reference (a
 * replay); a different reference is a duplicate payment, and an unreadable order counts as not applied. refused and
 * amount_mismatch: no.
 */
async function storefrontPaymentApplied(
  settled: { outcome: string; status?: string },
  orderType: string,
  orderId: string | null,
  reference: string,
): Promise<boolean> {
  if (settled.outcome === "confirmed" || settled.outcome === "resumed") return !STOREFRONT_CLOSED_STATUSES.has(settled.status ?? "")
  if (settled.outcome !== "already_processed" || !orderId) return false
  try {
    const { STOREFRONT_ORDER_TABLE } = await import("@/lib/storefront-commission/payment")
    const table = STOREFRONT_ORDER_TABLE[orderType as keyof typeof STOREFRONT_ORDER_TABLE]
    if (!table) return false
    const { data, error } = await supabase.from(table).select("payment_status, payment_reference, status").eq("id", orderId).maybeSingle()
    if (error || !data) return false
    return data.payment_status === "paid" && data.payment_reference === reference && !STOREFRONT_CLOSED_STATUSES.has(data.status)
  } catch {
    return false
  }
}

export async function handleChargeSuccess(data: ChargeEventData): Promise<NextResponse | null> {
  let { reference, amount, status, metadata } = data

  // Paystack metadata can sometimes be sent as a string
  if (typeof metadata === "string" && metadata.length > 0) {
    try {
      metadata = JSON.parse(metadata)
      console.log("[WEBHOOK] Parsed metadata string into object")
    } catch (e) {
      console.warn("[WEBHOOK] Failed to parse metadata string:", e)
    }
  }

  console.log(`Processing payment: ${reference}`, {
    amount: amount / 100,
    status,
    hasMetadata: !!metadata
  })

  // Hubtel payments arrive through lib/hubtel-pay/confirm.ts with the row's metadata ({ gateway: "hubtel", ... }).
  // Their transaction id is hex while the paystack_transaction_id / transaction_id columns hold Paystack's numeric
  // ids (types unverified in prod), so it is never written there: confirm.ts stores it on hubtel_payments.
  const viaHubtel = metadata?.gateway === "hubtel"
  const gatewayTransactionId = viaHubtel ? null : data.id
  const paystackIdColumn = viaHubtel ? {} : { paystack_transaction_id: data.id }

  // SMS answers. Gave up for good (nothing will ever be credited for this payment): 200 with order_closed, so a Hubtel
  // payment goes to review. A credit or activation that failed and may succeed on a retry: 500 on Hubtel, so confirm
  // parks it and alerts; Paystack keeps today's 200 (it ignores the body, and a retry there was never relied on).
  const smsGaveUp = (body: Record<string, unknown>) => NextResponse.json({ received: true, order_closed: true, ...body })
  const smsNotApplied = (body: Record<string, unknown>) =>
    viaHubtel ? NextResponse.json({ ...body, error: "not_applied" }, { status: 500 }) : NextResponse.json({ received: true, ...body })
  /** finalizeActivationPaystack's own refusals (fee unreadable or 0, underpaid) are final; an RPC error may not be. */
  const smsActivationFailed = (error: string | undefined) =>
    error === "Activation fee not configured" || error?.startsWith("Underpayment")
      ? smsGaveUp({ type: "sms_activation", error: "not_activated" })
      : smsNotApplied({ type: "sms_activation" })

  // SMS bundle purchase — credit prepaid units (solvency-gated), not the cash wallet.
  // Defense-in-depth (matches the underpayment guards elsewhere in this handler):
  // re-fetch the bundle and credit its authoritative unit count only if the amount
  // actually paid covers the price — this branch credits non-cash units, so don't
  // trust the unit count echoed back in metadata.
  if (metadata?.type === "sms_bundle" && metadata?.sms_account_id) {
    const { data: smsBundle } = await supabase
      .from("sms_bundles").select("units, price_ghs").eq("id", metadata.bundle_id).maybeSingle()
    if (!smsBundle) {
      console.error("[WEBHOOK] SMS bundle not found:", metadata.bundle_id)
      return smsGaveUp({ type: "sms_bundle", error: "bundle_not_found" })
    }
    const paidGhs = amount / 100
    if (paidGhs < Number(smsBundle.price_ghs) - 0.01) {
      console.error(`[WEBHOOK] SMS bundle underpayment: paid ${paidGhs} < ${smsBundle.price_ghs}`)
      return smsGaveUp({ type: "sms_bundle", error: "underpayment" })
    }
    const { creditUnitsForPaystack } = await import("@/lib/sms/bundle-service")
    const result = await creditUnitsForPaystack(metadata.sms_account_id, Number(smsBundle.units), reference, paidGhs)
    if (!result.ok) {
      console.error("[WEBHOOK] SMS bundle credit failed:", result.error)
      return smsNotApplied({ type: "sms_bundle" })
    }
    return NextResponse.json({ received: true, type: "sms_bundle" })
  }

  // Free-quantity SMS credit top-up (priced by the admin per-credit fee). Verify
  // the amount paid covers credits × CURRENT price (authoritative recompute — never
  // trust a price echoed in metadata), then credit the requested quantity.
  if (metadata?.type === "sms_units_qty" && metadata?.sms_account_id) {
    const credits = Number(metadata.units)
    if (!Number.isInteger(credits) || credits <= 0) {
      console.error("[WEBHOOK] sms_units_qty invalid credits:", metadata.units)
      return smsGaveUp({ type: "sms_units_qty", error: "invalid_credits" })
    }
    const { getPricePerCredit, creditUnitsForPaystack } = await import("@/lib/sms/bundle-service")
    const expected = Math.round(credits * (await getPricePerCredit()) * 100) / 100
    const paidGhs = amount / 100
    if (paidGhs < expected - 0.01) {
      console.error(`[WEBHOOK] sms_units_qty underpayment: paid ${paidGhs} < ${expected}`)
      return smsGaveUp({ type: "sms_units_qty", error: "underpayment" })
    }
    const result = await creditUnitsForPaystack(metadata.sms_account_id, credits, reference, paidGhs)
    if (!result.ok) {
      console.error("[WEBHOOK] sms_units_qty credit failed:", result.error)
      return smsNotApplied({ type: "sms_units_qty" })
    }
    return NextResponse.json({ received: true, type: "sms_units_qty" })
  }

  // SMS account activation payment — finalize activation on confirmed payment.
  // metadata.type === "sms_activation" is set by initActivationPaystack().
  if (metadata?.type === "sms_activation" && metadata?.sms_account_id) {
    const paidGhs = amount / 100
    const { finalizeActivationPaystack } = await import("@/lib/sms/activation-service")
    const result = await finalizeActivationPaystack(
      metadata.sms_account_id as string,
      reference,
      paidGhs
    )
    if (!result.ok && !result.alreadyDone) {
      console.error("[WEBHOOK] SMS activation finalize failed:", result.error)
      return smsActivationFailed(result.error)
    }
    console.log("[WEBHOOK] ✓ SMS account activated:", metadata.sms_account_id, result.alreadyDone ? "(already done)" : "")
    return NextResponse.json({ received: true, type: "sms_activation" })
  }

  // Metadata-LESS fallback for SMS purchases. Paystack sometimes omits metadata on a
  // mobile_money charge.success (and these SMS purchases create NO wallet_payments row),
  // so without this they'd fall through to the 404 lookup below and be PAID-BUT-NEVER-
  // CREDITED with no retry. Resolve from the structured reference (account UUID is a fixed
  // 36 chars), re-verifying the amount exactly like the metadata branches. Idempotent:
  // ref-based credit (units/bundle) / status-guarded (activation).
  if (reference.startsWith("smsbundle-")) {
    const rest = reference.slice("smsbundle-".length) // "<uuid>-<bundleId>-<ts>"
    const accountId = rest.slice(0, 36)
    const afterAccount = rest.slice(37) // "<bundleId>-<ts>"
    const lastDash = afterAccount.lastIndexOf("-")
    const bundleId = lastDash > 0 ? afterAccount.slice(0, lastDash) : ""
    if (accountId.length === 36 && bundleId) {
      const { data: smsBundle } = await supabase
        .from("sms_bundles").select("units, price_ghs").eq("id", bundleId).maybeSingle()
      if (!smsBundle) {
        console.error("[WEBHOOK] sms_bundle ref-fallback: bundle not found", bundleId)
        return smsGaveUp({ type: "sms_bundle", via: "ref_fallback" })
      }
      const paidGhs = amount / 100
      if (paidGhs >= Number(smsBundle.price_ghs) - 0.01) {
        const { creditUnitsForPaystack } = await import("@/lib/sms/bundle-service")
        const result = await creditUnitsForPaystack(accountId, Number(smsBundle.units), reference, paidGhs)
        if (!result.ok) {
          console.error("[WEBHOOK] sms_bundle (ref fallback) credit failed:", result.error)
          return smsNotApplied({ type: "sms_bundle", via: "ref_fallback" })
        }
      } else {
        console.error(`[WEBHOOK] sms_bundle ref-fallback underpayment: paid ${paidGhs} < ${smsBundle.price_ghs}`)
        return smsGaveUp({ type: "sms_bundle", via: "ref_fallback" })
      }
    } else {
      console.error("[WEBHOOK] sms_bundle ref-fallback: unparseable reference", reference)
      return smsGaveUp({ type: "sms_bundle", via: "ref_fallback" })
    }
    return NextResponse.json({ received: true, type: "sms_bundle", via: "ref_fallback" })
  }
  if (reference.startsWith("smsqty-") || reference.startsWith("smsactivate-")) {
    const paidGhs = amount / 100
    if (reference.startsWith("smsqty-")) {
      const rest = reference.slice("smsqty-".length) // "<uuid>-<credits>-<ts>"
      const accountId = rest.slice(0, 36)
      const credits = Number(rest.slice(37).split("-")[0])
      if (accountId.length === 36 && Number.isInteger(credits) && credits > 0) {
        const { getPricePerCredit, creditUnitsForPaystack } = await import("@/lib/sms/bundle-service")
        const expected = Math.round(credits * (await getPricePerCredit()) * 100) / 100
        if (paidGhs >= expected - 0.01) {
          const result = await creditUnitsForPaystack(accountId, credits, reference, paidGhs)
          if (!result.ok) {
            console.error("[WEBHOOK] sms_units_qty (ref fallback) credit failed:", result.error)
            return smsNotApplied({ type: "sms_units_qty", via: "ref_fallback" })
          }
        } else {
          console.error(`[WEBHOOK] smsqty ref-fallback underpayment: paid ${paidGhs} < ${expected}`)
          return smsGaveUp({ type: "sms_units_qty", via: "ref_fallback" })
        }
      } else {
        console.error("[WEBHOOK] smsqty ref-fallback: unparseable reference", reference)
        return smsGaveUp({ type: "sms_units_qty", via: "ref_fallback" })
      }
      return NextResponse.json({ received: true, type: "sms_units_qty", via: "ref_fallback" })
    }
    const accountId = reference.slice("smsactivate-".length, "smsactivate-".length + 36)
    if (accountId.length === 36) {
      const { finalizeActivationPaystack } = await import("@/lib/sms/activation-service")
      const result = await finalizeActivationPaystack(accountId, reference, paidGhs)
      if (!result.ok && !result.alreadyDone) {
        console.error("[WEBHOOK] sms_activation (ref fallback) failed:", result.error)
        const failed = smsActivationFailed(result.error)
        return failed.status === 500 ? failed : smsGaveUp({ type: "sms_activation", via: "ref_fallback" })
      }
    } else {
      console.error("[WEBHOOK] smsactivate ref-fallback: unparseable reference", reference)
      return smsGaveUp({ type: "sms_activation", via: "ref_fallback" })
    }
    return NextResponse.json({ received: true, type: "sms_activation", via: "ref_fallback" })
  }

  // Handle USSD shop token purchases (MoMo) — reference is USSD-SHOP-... prefixed
  const { data: shopTokenPurchase, error: stpErr } = await supabase
    .from("ussd_shop_token_purchases")
    .select("id, shop_code_id, shop_id, tokens_purchased, amount_paid, payment_status, is_activation, is_whatsapp_activation")
    .eq("paystack_reference", reference)
    .maybeSingle()

  if (stpErr) {
    console.warn("[WEBHOOK] ussd_shop_token_purchases lookup error (table may not exist):", stpErr.message)
  }

  if (shopTokenPurchase) {
    // This is a USSD shop payment — never fall through to wallet_payments
    if (shopTokenPurchase.payment_status !== 'pending') {
      console.log("[WEBHOOK] USSD shop token purchase already processed:", shopTokenPurchase.id, "status:", shopTokenPurchase.payment_status)
      return alreadyProcessedResponse(shopTokenPurchase.payment_status)
    }

    console.log("[WEBHOOK] Processing USSD shop token purchase:", shopTokenPurchase.id, "is_activation:", shopTokenPurchase.is_activation)

    // Fraud Guard: the amount paid must cover the fee stored on the purchase (the charge is exactly that fee, and
    // Hubtel passes the same pesewa figure). Without this, GH₵0.10 bought a paid activation. No stored fee = no basis.
    const expectedGhs = Number(shopTokenPurchase.amount_paid)
    if (!Number.isFinite(expectedGhs) || expectedGhs <= 0) {
      console.warn("[WEBHOOK] USSD shop token purchase has no expected amount; amount not verified:", shopTokenPurchase.id)
    } else {
      const paidGhs = amount / 100
      if (!(paidGhs + 0.01 >= expectedGhs)) {
        console.error(`[WEBHOOK] USSD shop token purchase underpayment! Paid: ${paidGhs}, Expected: ${expectedGhs}`)
        const { error: failErr } = await supabase
          .from("ussd_shop_token_purchases")
          .update({ payment_status: 'failed', updated_at: new Date().toISOString() })
          .eq("id", shopTokenPurchase.id)
          .eq("payment_status", 'pending')
        if (failErr) {
          console.error("[WEBHOOK] Failed to mark underpaid purchase failed:", failErr)
          return NextResponse.json({ error: "DB update failed" }, { status: 500 })
        }
        try {
          await notifyAdmins(
            `Shop activation payment too low: expected GH₵${expectedGhs.toFixed(2)}, received GH₵${(Number.isFinite(paidGhs) ? paidGhs : 0).toFixed(2)} (ref ${reference})`,
            "payment_mismatch",
            undefined,
            false,
          )
        } catch (notifyErr) {
          console.warn("[WEBHOOK] Admin notify failed for underpaid shop purchase:", notifyErr)
        }
        return orderClosedResponse()
      }
    }

    const { error: statusErr } = await supabase
      .from("ussd_shop_token_purchases")
      .update({ payment_status: 'completed', updated_at: new Date().toISOString() })
      .eq("id", shopTokenPurchase.id)

    if (statusErr) {
      console.error("[WEBHOOK] Failed to update purchase payment_status:", statusErr)
      return NextResponse.json({ error: "DB update failed" }, { status: 500 })
    }
    console.log("[WEBHOOK] ✓ purchase payment_status set to completed")

    if (shopTokenPurchase.is_whatsapp_activation) {
      // Unlock the WhatsApp shop bot for this code. NO tokens/sessions granted —
      // whatsapp_activated only gates access; session balance stays shared with USSD.
      const { error: waActivateErr } = await supabase
        .from("ussd_shop_codes")
        .update({ whatsapp_activated: true, whatsapp_activated_at: new Date().toISOString() })
        .eq("id", shopTokenPurchase.shop_code_id)
      if (waActivateErr) console.error("[WEBHOOK] Failed to activate WhatsApp shop:", waActivateErr)
      else console.log("[WEBHOOK] ✓ WhatsApp shop activated:", shopTokenPurchase.shop_code_id)
    } else if (shopTokenPurchase.is_activation) {
      const { error: activateErr } = await supabase
        .from("ussd_shop_codes")
        .update({
          status: 'active',
          activation_fee_paid: true,
          activation_paid_at: new Date().toISOString(),
          token_balance: shopTokenPurchase.tokens_purchased,
          updated_at: new Date().toISOString(),
        })
        .eq("id", shopTokenPurchase.shop_code_id)
      if (activateErr) console.error("[WEBHOOK] Failed to activate shop code:", activateErr)
      else console.log("[WEBHOOK] ✓ USSD shop code activated:", shopTokenPurchase.shop_code_id)
    } else {
      // Atomic increment — avoids the read-then-write race when Paystack retries
      // the webhook concurrently (see migration 0051).
      const { error: creditErr } = await supabase.rpc("increment_ussd_token_balance", {
        p_shop_code_id: shopTokenPurchase.shop_code_id,
        p_amount: shopTokenPurchase.tokens_purchased,
      })
      if (creditErr) console.error("[WEBHOOK] Failed to credit tokens:", creditErr)
      else console.log("[WEBHOOK] ✓ USSD shop tokens credited:", shopTokenPurchase.tokens_purchased, "to code:", shopTokenPurchase.shop_code_id)
    }

    // Push notification to shop owner (non-blocking)
    ;(async () => {
      try {
        const { data: shopRow } = await supabase
          .from("user_shops").select("user_id").eq("id", shopTokenPurchase.shop_id).single()
        if (!shopRow?.user_id) return
        if (shopTokenPurchase.is_whatsapp_activation) {
          await sendPushToUser(shopRow.user_id, {
            title: "WhatsApp Shop Activated",
            body: `Your shop's WhatsApp bot is now unlocked.`,
            data: { url: `/dashboard/ussd-shop` },
          })
        } else if (shopTokenPurchase.is_activation) {
          await sendPushToUser(shopRow.user_id, {
            title: "Shop Code Activated",
            body: `Your USSD shop code is now active. Customers can use it right away.`,
            data: { url: `/dashboard/ussd-shop` },
          })
        } else {
          // Legacy session purchase settling late: sessions are free since 2026-10-14.
          await sendPushToUser(shopRow.user_id, {
            title: "Payment Received",
            body: `We received your USSD session payment, but customer sessions are now free. Contact support for a refund.`,
            data: { url: `/dashboard/ussd-shop` },
          })
        }
      } catch { /* non-fatal */ }
    })()

    return NextResponse.json({ received: true })
  }

  // Handle USSD orders first — they don't create wallet_payments records.
  // Look up by reference directly: the Paystack reference IS the ussd_order UUID.
  // This avoids relying on metadata, which Paystack doesn't always return
  // in charge.success events for mobile money charges.
  const { data: ussdOrder } = await supabase
    .from("ussd_orders")
    .select("*")
    .eq("id", reference)
    .maybeSingle()

  if (ussdOrder) {
    const ussdOrderId: string = ussdOrder.id
    console.log("[WEBHOOK] Processing USSD order:", ussdOrderId)

    if (ussdOrder.payment_status !== 'pending' && ussdOrder.payment_status !== 'otp_required') {
      console.log("[WEBHOOK] USSD order already processed:", ussdOrderId)
      return alreadyProcessedResponse(ussdOrder.payment_status)
    }

    // Verify amount matches (security check)
    const paidGhs = amount / 100
    const expectedGhs = Number(ussdOrder.amount)
    if (paidGhs < expectedGhs - 0.01) {
      console.error(`[WEBHOOK] USSD underpayment! Paid: ${paidGhs}, Expected: ${expectedGhs}`)
      return NextResponse.json({ error: "Underpayment" }, { status: 400 })
    }

    // Mark payment completed — leave order_status as pending until fulfillment resolves
    await supabase
      .from("ussd_orders")
      .update({
        payment_status: 'completed',
        paystack_reference: reference,
        updated_at: new Date().toISOString(),
      })
      .eq("id", ussdOrderId)

    // Update payment_attempts record so admin pages reflect the completed status
    await supabase
      .from("payment_attempts")
      .update({ status: 'completed', completed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("reference", ussdOrderId)
      .eq("payment_type", "ussd")

    // Trigger fulfillment directly (avoids shop_order coupling of /api/fulfillment/process-order)
    let fulfillResult: { success: boolean; message: string; held?: boolean } | undefined
    try {
      const { fulfillUssdOrder } = await import("@/lib/ussd/fulfill")
      fulfillResult = await fulfillUssdOrder(
        ussdOrderId,
        ussdOrder.network,
        ussdOrder.recipient_phone,
        ussdOrder.package_size ?? ''
      )
      if (fulfillResult.success) {
        console.log("[WEBHOOK] ✓ USSD fulfillment triggered:", fulfillResult.message)
      } else {
        console.error("[WEBHOOK] USSD fulfillment failed:", fulfillResult.message)
      }
    } catch (fErr) {
      console.error("[WEBHOOK] Failed to trigger USSD fulfillment:", fErr)
      await supabase
        .from("ussd_orders")
        .update({ order_status: 'pending', updated_at: new Date().toISOString() })
        .eq("id", ussdOrderId)
    }

    // Credit parent shop profit for sub-agent orders
    if (ussdOrder.parent_shop_id && Number(ussdOrder.parent_profit_amount) > 0) {
      const { error: profitErr } = await supabase
        .from("shop_profits")
        .insert([{
          shop_id: ussdOrder.parent_shop_id,
          ussd_order_id: ussdOrderId,
          profit_amount: ussdOrder.parent_profit_amount,
          status: "credited",
          created_at: new Date().toISOString(),
        }])
      if (profitErr) {
        console.error("[WEBHOOK] Failed to insert parent profit for USSD sub-agent order:", profitErr)
      } else {
        console.log(`[WEBHOOK] ✓ Parent shop profit credited: GHS ${ussdOrder.parent_profit_amount} for shop ${ussdOrder.parent_shop_id}`)
      }
    }

    // SMS to recipient — skip if held: holdMtnOrder already sent the hold SMS
    if (!fulfillResult?.held) {
      try {
        const channelLink = await getJoinCommunityLink()
        await sendSMS({
          phone: ussdOrder.recipient_phone,
          message: SMSTemplates.ussdOrderConfirmed(ussdOrder.package_size, ussdOrder.network, channelLink),
          type: 'order_confirmation',
          reference: ussdOrderId,
        })
      } catch (smsErr) {
        console.warn("[WEBHOOK] USSD recipient SMS failed:", smsErr)
      }
    }

    // SMS to payer (dialing phone) only if it's a DIFFERENT number from the
    // recipient. Payer and recipient are often the same person stored in
    // different formats (e.g. 233534797023 vs 0534797023), so compare by the
    // last 9 digits — otherwise a self-purchase double-sends (and double-bills).
    const recipLast9 = (ussdOrder.recipient_phone || "").replace(/\D/g, "").slice(-9)
    const dialLast9 = (ussdOrder.dialing_phone || "").replace(/\D/g, "").slice(-9)
    if (ussdOrder.dialing_phone && dialLast9 && dialLast9 !== recipLast9) {
      try {
        await sendSMS({
          phone: ussdOrder.dialing_phone,
          message: SMSTemplates.ussdPaymentConfirmed(ussdOrder.package_size, ussdOrder.network, ussdOrder.recipient_phone?.slice(-4).padStart(ussdOrder.recipient_phone.length, '*') ?? ''),
          type: 'order_confirmation',
          reference: ussdOrderId,
        })
      } catch (smsErr) {
        console.warn("[WEBHOOK] USSD payer SMS failed:", smsErr)
      }
    }

    return NextResponse.json({ received: true })
  }

  // Handle USSD AFA orders (no wallet_payments record; reference IS the order UUID)
  const { data: ussdAfaOrder } = await supabase
    .from("ussd_afa_orders")
    .select("id, amount, payment_status, dialing_phone, shop_id, merchant_commission")
    .eq("id", reference)
    .maybeSingle()

  if (ussdAfaOrder) {
    console.log("[WEBHOOK] Processing USSD AFA order:", ussdAfaOrder.id)

    if (ussdAfaOrder.payment_status !== 'pending' && ussdAfaOrder.payment_status !== 'otp_required') {
      console.log("[WEBHOOK] USSD AFA order already processed:", ussdAfaOrder.id)
      return alreadyProcessedResponse(ussdAfaOrder.payment_status)
    }

    const paidGhs = amount / 100
    const expectedGhs = Number(ussdAfaOrder.amount)
    if (paidGhs < expectedGhs - 0.01) {
      console.error(`[WEBHOOK] USSD AFA underpayment! Paid: ${paidGhs}, Expected: ${expectedGhs}`)
      return NextResponse.json({ error: "Underpayment" }, { status: 400 })
    }

    await supabase
      .from("ussd_afa_orders")
      .update({ payment_status: 'completed', paystack_reference: reference, updated_at: new Date().toISOString() })
      .eq("id", ussdAfaOrder.id)

    try {
      const { fulfillUssdAfaOrder } = await import("@/lib/ussd/fulfill-afa")
      const result = await fulfillUssdAfaOrder(ussdAfaOrder.id)
      if (result.success) {
        console.log("[WEBHOOK] ✓ USSD AFA fulfilled:", ussdAfaOrder.id)
      } else {
        console.error("[WEBHOOK] USSD AFA fulfillment failed:", result.message)
      }
    } catch (fErr) {
      console.error("[WEBHOOK] Failed to trigger USSD AFA fulfillment:", fErr)
    }

    // Shop-scoped order (came from a shop's storefront, not the USSD
    // channel) — credit shop profit and track the customer. Non-blocking.
    if (ussdAfaOrder.shop_id) {
      if (Number(ussdAfaOrder.merchant_commission) > 0) {
        const { error: profitErr } = await supabase.from("shop_profits").insert([{
          shop_id: ussdAfaOrder.shop_id,
          profit_amount: ussdAfaOrder.merchant_commission,
          status: "credited",
          created_at: new Date().toISOString(),
        }])
        if (profitErr && profitErr.code !== "23505") {
          console.error("[WEBHOOK] Failed to credit shop AFA profit:", profitErr)
        }
      }
      try {
        const { customerTrackingService } = await import("@/lib/customer-tracking-service")
        await customerTrackingService.trackCustomer({
          shopId: ussdAfaOrder.shop_id,
          phoneNumber: ussdAfaOrder.dialing_phone,
          email: "",
          customerName: "Customer",
          totalPrice: Number(ussdAfaOrder.amount) || 0,
          slug: "storefront",
          orderId: ussdAfaOrder.id,
        })
      } catch (trackErr) {
        console.error("[WEBHOOK] Customer tracking failed for shop AFA order (non-fatal):", trackErr)
      }
    }

    // SMS to payer confirming registration received
    try {
      await sendSMS({
        phone: ussdAfaOrder.dialing_phone,
        message: SMSTemplates.ussdAfaPaymentReceived(),
        type: 'order_confirmation',
        reference: ussdAfaOrder.id,
      })
    } catch (smsErr) {
      console.warn("[WEBHOOK] USSD AFA SMS failed:", smsErr)
    }

    return NextResponse.json({ received: true })
  }

  // Handle USSD shop orders (reference IS the ussd_shop_order UUID)
  const { data: ussdShopOrder } = await supabase
    .from("ussd_shop_orders")
    .select("*")
    .eq("id", reference)
    .maybeSingle()

  if (ussdShopOrder) {
    console.log("[WEBHOOK] Processing USSD shop order:", ussdShopOrder.id)

    if (ussdShopOrder.payment_status !== 'pending' && ussdShopOrder.payment_status !== 'otp_required') {
      console.log("[WEBHOOK] USSD shop order already processed:", ussdShopOrder.id)
      return alreadyProcessedResponse(ussdShopOrder.payment_status)
    }

    const paidGhs = amount / 100
    const expectedGhs = Number(ussdShopOrder.amount)
    if (paidGhs < expectedGhs - 0.01) {
      console.error(`[WEBHOOK] USSD shop underpayment! Paid: ${paidGhs}, Expected: ${expectedGhs}`)
      return NextResponse.json({ error: "Underpayment" }, { status: 400 })
    }

    // Conditional claim: the UPDATE itself only matches a row still in a
    // pre-paid state (mirrors the read-side guard above). Two near-simultaneous
    // duplicate webhook deliveries for the same order can both pass the
    // line-477 READ before either commits — Postgres only lets one of two
    // concurrent UPDATEs also matching this payment_status filter through,
    // so only one delivery ever gets `claimed: true` back. This (not the
    // read above) is what actually makes deduction/profit-crediting/
    // fulfillment below fire exactly once per order. See
    // lib/shop-commerce/claim-order-paid.ts.
    const { claimUssdShopOrderPaid } = await import("@/lib/shop-commerce/claim-order-paid")
    const claimResult = await claimUssdShopOrderPaid(ussdShopOrder.id, reference, supabase)

    if (!claimResult.claimed) {
      if (claimResult.error) {
        console.error("[WEBHOOK] Failed to mark USSD shop order paid:", claimResult.error)
        return NextResponse.json({ error: "DB update failed" }, { status: 500 })
      }
      console.log("[WEBHOOK] USSD shop order payment_status already transitioned by a concurrent delivery:", ussdShopOrder.id)
      return NextResponse.json({ received: true })
    }

    // Credit sub-agent shop profit (DB trigger auto-syncs shop_available_balance)
    if (Number(ussdShopOrder.profit_amount) > 0) {
      const { error: profitErr } = await supabase.from("shop_profits").insert([{
        shop_id: ussdShopOrder.shop_id,
        ussd_shop_order_id: ussdShopOrder.id,
        profit_amount: ussdShopOrder.profit_amount,
        status: "credited",
        created_at: new Date().toISOString(),
      }])
      if (profitErr) {
        console.error("[WEBHOOK] Failed to credit USSD shop profit:", profitErr.message, profitErr.code, profitErr.details)
      } else {
        console.log(`[WEBHOOK] ✓ Shop profit credited: GHS ${ussdShopOrder.profit_amount} for shop ${ussdShopOrder.shop_id}`)
      }
    } else {
      console.log(`[WEBHOOK] USSD shop profit_amount is ${ussdShopOrder.profit_amount} — skipping profit insert for order ${ussdShopOrder.id}`)
    }

    // Credit parent shop wholesale margin (sub-agent orders only)
    if (ussdShopOrder.parent_shop_id && Number(ussdShopOrder.parent_profit_amount) > 0) {
      const { error: parentProfitErr } = await supabase.from("shop_profits").insert([{
        shop_id: ussdShopOrder.parent_shop_id,
        ussd_shop_order_id: ussdShopOrder.id,
        profit_amount: ussdShopOrder.parent_profit_amount,
        status: "credited",
        created_at: new Date().toISOString(),
      }])
      if (parentProfitErr) {
        console.error("[WEBHOOK] Failed to credit parent shop profit for USSD sub-agent order:", parentProfitErr.message, parentProfitErr.code, parentProfitErr.details)
      } else {
        console.log(`[WEBHOOK] ✓ Parent shop profit credited: GHS ${ussdShopOrder.parent_profit_amount} for shop ${ussdShopOrder.parent_shop_id}`)
      }
    }

    // Update payment_attempts
    await supabase
      .from("payment_attempts")
      .update({ status: 'completed', completed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("reference", ussdShopOrder.id)
      .eq("payment_type", "ussd_shop")

    // Customer tracking — covers BOTH the USSD-shop and WhatsApp-shop-bot
    // channels (both write into ussd_shop_orders, distinguished only by
    // `channel`); neither was ever wired into customerTrackingService
    // before, so the Customers dashboard undercounted these entirely.
    // Non-blocking: a tracking failure must never break fulfillment.
    try {
      const { customerTrackingService } = await import("@/lib/customer-tracking-service")
      await customerTrackingService.trackCustomer({
        shopId: ussdShopOrder.shop_id,
        phoneNumber: ussdShopOrder.recipient_phone,
        email: "",
        customerName: ussdShopOrder.channel === "whatsapp_shop" ? "WhatsApp Customer" : "USSD Customer",
        totalPrice: Number(ussdShopOrder.amount) || 0,
        slug: ussdShopOrder.channel || "ussd_shop",
        orderId: ussdShopOrder.id,
      })
    } catch (trackErr) {
      console.error("[WEBHOOK] Customer tracking failed for USSD/WhatsApp shop order (non-fatal):", trackErr)
    }

    // Trigger fulfillment
    let fulfillResult: { success: boolean; message: string; held?: boolean } | undefined
    try {
      const { fulfillUssdOrder } = await import("@/lib/ussd/fulfill")
      fulfillResult = await fulfillUssdOrder(
        ussdShopOrder.id,
        ussdShopOrder.network,
        ussdShopOrder.recipient_phone,
        ussdShopOrder.package_size ?? '',
        false,
        "ussd_shop_orders"
      )
      // Do NOT override order_status here. fulfillUssdOrder already set the
      // precise status: 'processing' when actually placed with a provider,
      // 'pending' when queued for manual (auto off / unknown network),
      // 'failed' on blacklist. Forcing success→'processing' previously
      // stranded auto-off orders in 'processing' (invisible to the manual
      // queue). This matches the main-USSD path, which also trusts the
      // internal status.
      if (fulfillResult.success) {
        console.log("[WEBHOOK] ✓ USSD shop fulfillment triggered:", fulfillResult.message)
      } else {
        console.error("[WEBHOOK] USSD shop fulfillment failed:", fulfillResult.message)
      }
    } catch (fErr) {
      console.error("[WEBHOOK] Failed to trigger USSD shop fulfillment:", fErr)
      await supabase
        .from("ussd_shop_orders")
        .update({ order_status: 'failed', updated_at: new Date().toISOString() })
        .eq("id", ussdShopOrder.id)
    }

    // SMS to recipient (USSD shop orders intentionally omit the channel link)
    // Skip if held: holdMtnOrder already sent the hold SMS
    // Skip for text-to-buy shop orders: the shop-paid notifier owns every reply on that channel.
    if (!fulfillResult?.held && ussdShopOrder.channel !== "sms_shop") {
      try {
        await sendSMS({
          phone: ussdShopOrder.recipient_phone,
          message: SMSTemplates.ussdOrderConfirmed(ussdShopOrder.package_size, ussdShopOrder.network),
          type: 'order_confirmation',
          reference: ussdShopOrder.id,
        })
      } catch (smsErr) {
        console.warn("[WEBHOOK] USSD shop SMS failed:", smsErr)
      }
    }

    return NextResponse.json({ received: true })
  }

  // Handle USSD airtime orders (direct charge; reference IS the airtime_orders UUID).
  // Storefront airtime is charged with a WALLET-… reference and resolved via
  // wallet_payments below, so this id-lookup only ever matches USSD orders.
  const { data: ussdAirtimeOrder } = await supabase
    .from("airtime_orders")
    .select("id, total_paid, payment_status, dialing_phone, beneficiary_phone, network, airtime_amount, reference_code, channel, shop_id")
    .eq("id", reference)
    .maybeSingle()

  if (ussdAirtimeOrder) {
    console.log("[WEBHOOK] Processing USSD airtime order:", ussdAirtimeOrder.id)

    if (ussdAirtimeOrder.payment_status === 'completed') {
      console.log("[WEBHOOK] USSD airtime order already processed:", ussdAirtimeOrder.id)
      return NextResponse.json({ received: true })
    }

    const paidGhs = amount / 100
    const expectedGhs = Number(ussdAirtimeOrder.total_paid)
    if (paidGhs < expectedGhs - 0.01) {
      console.error(`[WEBHOOK] USSD airtime underpayment! Paid: ${paidGhs}, Expected: ${expectedGhs}`)
      return NextResponse.json({ error: "Underpayment" }, { status: 400 })
    }

    const { markAirtimeOrderPaid } = await import("@/lib/airtime-service")
    const airtimeMarked = await markAirtimeOrderPaid(ussdAirtimeOrder.id, gatewayTransactionId)
    // The flip failed and the service has alerted admins. On Hubtel the row must not become paid over an unpaid order.
    if (viaHubtel && !airtimeMarked?.success) return orderClosedResponse()

    await supabase
      .from("payment_attempts")
      .update({ status: 'completed', completed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("reference", ussdAirtimeOrder.id)

    // Notify beneficiary (and payer, if different) that payment landed and
    // airtime is being processed. Airtime is fulfilled manually, so do NOT
    // claim it has already been delivered.
    const benef = ussdAirtimeOrder.beneficiary_phone as string
    const payer = ussdAirtimeOrder.dialing_phone as string | null
    const airtimeMsg = SMSTemplates.ussdAirtimePaymentReceived(
      Number(ussdAirtimeOrder.airtime_amount).toFixed(2),
      ussdAirtimeOrder.network,
      benef,
    )
    try {
      await sendSMS({ phone: benef, message: airtimeMsg, type: 'airtime_order_created', reference: ussdAirtimeOrder.id })
    } catch (smsErr) { console.warn("[WEBHOOK] USSD airtime beneficiary SMS failed:", smsErr) }
    const benefLast9 = (benef || "").replace(/\D/g, "").slice(-9)
    const payerLast9 = (payer || "").replace(/\D/g, "").slice(-9)
    if (payer && payerLast9 && payerLast9 !== benefLast9) {
      try {
        await sendSMS({ phone: payer, message: airtimeMsg, type: 'airtime_order_created', reference: ussdAirtimeOrder.id })
      } catch (smsErr) { console.warn("[WEBHOOK] USSD airtime payer SMS failed:", smsErr) }
    }

    return NextResponse.json({ received: true })
  }

  // Handle USSD results-checker orders (direct charge; reference IS the
  // results_checker_orders UUID). Storefront RC uses a WALLET-… reference.
  const { data: ussdRcOrder } = await supabase
    .from("results_checker_orders")
    .select("id, total_paid, payment_status, status, channel, shop_id")
    .eq("id", reference)
    .maybeSingle()

  if (ussdRcOrder) {
    console.log("[WEBHOOK] Processing USSD results-checker order:", ussdRcOrder.id)

    if (ussdRcOrder.status === 'completed') {
      console.log("[WEBHOOK] USSD RC order already completed:", ussdRcOrder.id)
      return NextResponse.json({ received: true })
    }

    const paidGhs = amount / 100
    const expectedGhs = Number(ussdRcOrder.total_paid)
    if (paidGhs < expectedGhs - 0.01) {
      console.error(`[WEBHOOK] USSD RC underpayment! Paid: ${paidGhs}, Expected: ${expectedGhs}`)
      return NextResponse.json({ error: "Underpayment" }, { status: 400 })
    }

    await supabase
      .from("payment_attempts")
      .update({ status: 'completed', completed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("reference", ussdRcOrder.id)

    // Assign + finalize + deliver vouchers (delivery goes to customer_phone,
    // which the USSD handler sets to the caller's number).
    const { fulfillPaidResultsCheckerOrder } = await import("@/lib/results-checker-service")
    const rcResult = await fulfillPaidResultsCheckerOrder(ussdRcOrder.id)
    if (!rcResult.success) {
      console.warn("[WEBHOOK] USSD RC fulfillment incomplete:", rcResult.status, rcResult.message)
      if (viaHubtel && rcOrderRefused(rcResult)) return orderClosedResponse()
    }

    return NextResponse.json({ received: true })
  }

  // Handle WhatsApp results-check requests (reference IS the UUID)
  const { data: checkReq } = await supabase
    .from("results_check_requests")
    .select("id, fee, payment_status, phone_number, exam_board, index_number, exam_year, payment_reference, mode, voucher_pin, shop_id, merchant_commission, channel")
    .eq("id", reference)
    .maybeSingle()

  if (checkReq) {
    console.log("[WEBHOOK] Processing results check request:", checkReq.id)

    if (checkReq.payment_status === "paid") {
      console.log("[WEBHOOK] Results check request already paid:", checkReq.id)
      return NextResponse.json({ received: true })
    }

    const paidGhs = amount / 100
    if (paidGhs < Number(checkReq.fee) - 0.01) {
      console.error(`[WEBHOOK] Check request underpayment! Paid: ${paidGhs}, Expected: ${checkReq.fee}`)
      return NextResponse.json({ error: "Underpayment" }, { status: 400 })
    }

    // For combo mode: assign 1 voucher from inventory and store PIN + serial
    let assignedVoucherPin: string | null = checkReq.voucher_pin ?? null
    let assignedVoucherSerial: string | null = null
    if (checkReq.mode === 'combo') {
      const { data: voucherRows } = await supabase
        .from("results_checker_inventory")
        .select("id, pin, serial_number")
        .eq("exam_board", checkReq.exam_board)
        .eq("status", "available")
        .limit(1)
      if (voucherRows && voucherRows.length > 0) {
        const v = voucherRows[0]
        await supabase.from("results_checker_inventory")
          .update({ status: "sold", updated_at: new Date().toISOString() })
          .eq("id", v.id)
        assignedVoucherPin = v.pin
        assignedVoucherSerial = v.serial_number ?? null
      }
    }

    const updatePayload: Record<string, unknown> = {
      payment_status: "paid",
      status: "pending",
      updated_at: new Date().toISOString(),
    }
    if (assignedVoucherPin) updatePayload.voucher_pin = assignedVoucherPin
    if (assignedVoucherSerial) updatePayload.voucher_serial = assignedVoucherSerial

    await supabase
      .from("results_check_requests")
      .update(updatePayload)
      .eq("id", checkReq.id)

    // Shop attribution (added for the shop WhatsApp bot's Check My Results
    // flow — the main bot's direct-charge callers never set shop_id, so this
    // is a no-op for them). Mirrors the identical insert shape
    // fulfillPaidResultsCheckRequest() uses (lib/results-checker-service.ts).
    if (checkReq.shop_id && Number(checkReq.merchant_commission) > 0) {
      const { error: profitError } = await supabase.from("shop_profits").insert([{
        shop_id: checkReq.shop_id,
        results_check_request_id: checkReq.id,
        profit_amount: checkReq.merchant_commission,
        status: "credited",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }])
      if (profitError && profitError.code !== "23505") {
        console.error("[WEBHOOK] Failed to credit shop profit for results check request:", profitError.message)
      } else if (!profitError) {
        console.log(`[WEBHOOK] ✓ Shop profit credited: GHS ${checkReq.merchant_commission} for results check request ${checkReq.id}`)
      }
    }

    await notifyAdminsNewResultsCheckRequest(checkReq.id).catch(e => console.warn("[WEBHOOK] Admin notify failed:", e))

    // Notify user on WhatsApp that their request is confirmed
    const localPhone = checkReq.phone_number
    const waPhone = localPhone.startsWith("0")
      ? `233${localPhone.slice(1)}`
      : localPhone.replace(/^\+/, "")
    const { sendWhatsAppText } = await import("@/lib/whatsapp-bot/send")
    const modeNote = checkReq.mode === 'combo'
      ? `\nSerial: ${assignedVoucherSerial ?? 'N/A'}\nPIN: ${assignedVoucherPin ?? 'will be assigned'}`
      : ''
    const isShopChannel = checkReq.channel === "whatsapp_shop"
    const confirmMsg = `✓ Payment confirmed! Your ${checkReq.exam_board} results check request has been submitted.\n\nIndex: ${checkReq.index_number}\nYear: ${checkReq.exam_year}\nRef: ${checkReq.payment_reference}${modeNote}\n\nWe'll send your results to this WhatsApp shortly.`
    await sendWhatsAppText(
      waPhone,
      confirmMsg,
      isShopChannel ? process.env.WHATSAPP_SHOP_PHONE_NUMBER_ID : undefined,
    ).catch(e => console.warn("[WEBHOOK] WA notify failed:", e))

    // Shop customers may be "warm" in whatsapp_conversations from messaging
    // the SHOP number (see the deliverResultsViaWhatsApp fix for the same
    // root cause) — send an SMS fallback too, matching the payment-confirmation
    // pattern every sibling shop product (ussd_shop_orders/airtime_orders,
    // above in this same file) already uses, so confirmation doesn't depend
    // solely on which WhatsApp number the send above used.
    if (isShopChannel) {
      await sendSMS({
        phone: checkReq.phone_number,
        message: confirmMsg,
        type: "results_check_payment",
        reference: checkReq.id,
      }).catch(e => console.warn("[WEBHOOK] SMS notify failed:", e))
    }

    return NextResponse.json({ received: true })
  }

  // Find and update payment record (for non-USSD payments)
  const { data: paymentData, error: fetchError } = await supabase
    .from("wallet_payments")
    .select("id, user_id, status, shop_id, order_id, order_type, fee, reference, amount")
    .eq("reference", reference)
    .single()

  if (fetchError || !paymentData) {
    console.error("Payment record not found:", fetchError)
    return NextResponse.json(
      { error: "Payment record not found" },
      { status: 404 }
    )
  }

  // Storefront Utility Bill / Standard Bundle orders (internal order types cs_bill / cs_bundle): one shared,
  // idempotent confirmation (pesewa-exact amount check, guarded paid flip, shop share, dispatch) also used by
  // /api/payments/verify. Every other order type continues below unchanged.
  const { isStorefrontOrderType } = await import("@/lib/storefront-commission/payment")
  if (isStorefrontOrderType(paymentData.order_type)) {
    const { settleStorefrontWebhook } = await import("@/lib/storefront-commission/confirm-runtime")
    const settled = await settleStorefrontWebhook(paymentData.order_type, {
      orderId: paymentData.order_id,
      walletPaymentId: paymentData.id,
      reference,
      paidAmount: Math.round(amount) / 100,
      transactionId: gatewayTransactionId != null ? String(gatewayTransactionId) : null,
      gatewayResponse: data.gateway_response || "success",
    })
    console.log(`[WEBHOOK] Storefront order ${paymentData.order_id} (${paymentData.order_type}): ${settled.outcome}`)
    if (settled.outcome === "error") {
      // Nothing changed (read/flip failed): let Paystack retry.
      return NextResponse.json({ error: "Temporary error" }, { status: 500 })
    }
    const delivered = await storefrontPaymentApplied(settled, paymentData.order_type, paymentData.order_id, reference)
    return NextResponse.json(delivered ? { received: true } : { received: true, order_closed: true })
  }

  const isDealerUpgrade = (metadata?.type === "dealer_upgrade") || (paymentData.order_type === "dealer_upgrade")
  const isAirtime = (paymentData.order_type === "airtime") || (metadata?.orderType === "airtime")
  const isResultsChecker = (paymentData.order_type === "results_checker") || (metadata?.orderType === "results_checker")
  const isResultsCheckService = (paymentData.order_type === "results_check_service") || (metadata?.orderType === "results_check_service")
  const isUssdShopActivation = paymentData.order_type === "ussd_shop_activation"
  const isUssdShopToken = paymentData.order_type === "ussd_shop_token"
  // CRITICAL SECURITY CHECK: Re-verify price
  const paidAmountPesewas = Math.round(amount)
  let expectedAmountGHS = Number(paymentData.amount)
  const feeAmount = Number(paymentData.fee || 0)

  if (paymentData.order_id) {
    let verifiedTotalPrice = 0

    if (isDealerUpgrade) {
      const { data: plan } = await supabase
        .from("subscription_plans")
        .select("price")
        .eq("id", paymentData.order_id)
        .single()

      if (plan) {
        verifiedTotalPrice = Number(plan.price)
      }
    } else if (isAirtime) {
      const { data: airtimeOrder } = await supabase
        .from("airtime_orders")
        .select("total_paid")
        .eq("id", paymentData.order_id)
        .single()

      if (airtimeOrder) {
        verifiedTotalPrice = Number(airtimeOrder.total_paid)
      }
    } else if (isResultsChecker) {
      const { data: rcOrder } = await supabase
        .from("results_checker_orders")
        .select("total_paid")
        .eq("id", paymentData.order_id)
        .single()

      if (rcOrder) {
        verifiedTotalPrice = Number(rcOrder.total_paid)
      }
    } else if (isResultsCheckService) {
      const { data: rcCheckRequest } = await supabase
        .from("results_check_requests")
        .select("fee")
        .eq("id", paymentData.order_id)
        .single()

      if (rcCheckRequest) {
        verifiedTotalPrice = Number(rcCheckRequest.fee)
      }
    } else if (isUssdShopActivation || isUssdShopToken) {
      // amount is set explicitly at charge time — no separate order record to verify against
    } else {
      const { data: shopOrder } = await supabase
        .from("shop_orders")
        .select("total_price")
        .eq("id", paymentData.order_id)
        .single()

      if (shopOrder) {
        verifiedTotalPrice = Number(shopOrder.total_price)
      }
    }

    if (verifiedTotalPrice > 0) {
      expectedAmountGHS = verifiedTotalPrice + feeAmount
    }
  }

  const expectedAmountPesewas = Math.round((expectedAmountGHS + Number.EPSILON) * 100)

  if (paidAmountPesewas < expectedAmountPesewas) {
    console.error(`[WEBHOOK] ❌ UNDERPAYMENT! Paid: ${paidAmountPesewas / 100}, Expected: ${expectedAmountPesewas / 100}`)
    return NextResponse.json({ error: "Underpayment" }, { status: 400 })
  }

  // Overpayments are accepted and flow as normal orders

  // A Hubtel payment on a shop order something else already paid (another Hubtel attempt, Paystack, the wallet): the
  // customer paid twice. This payment's wallet row stays open and it parks in review. A replay of the payment that paid
  // the order is not this: its own row is completed and no other is. A failed read throws: confirm.ts leaves the row
  // for the sweep to retry.
  if (viaHubtel && paymentData.order_id && !isDealerUpgrade && !isAirtime && !isResultsChecker && !isResultsCheckService && !isUssdShopActivation && !isUssdShopToken) {
    const { data: paidOrder, error: paidOrderError } = await supabase.from("shop_orders").select("payment_status").eq("id", paymentData.order_id).maybeSingle()
    if (paidOrderError) throw new Error(`shop order read failed: ${paidOrderError.message}`)
    if (paidOrder?.payment_status === "completed") {
      const { data: others, error: othersError } = await supabase.from("wallet_payments").select("reference")
        .eq("order_id", paymentData.order_id).eq("status", "completed").neq("reference", reference).limit(1)
      if (othersError) throw new Error(`wallet payment read failed: ${othersError.message}`)
      if (paymentData.status !== "completed" || (others?.length ?? 0) > 0) {
        console.error(`[WEBHOOK] Second payment ${reference} on shop order ${paymentData.order_id}; not applied`)
        return orderClosedResponse()
      }
    }
  }

  // Update payment status
  await supabase
    .from("wallet_payments")
    .update({
      status: "completed",
      amount_received: amount / 100,
      ...paystackIdColumn,
      updated_at: new Date().toISOString(),
    })
    .eq("id", paymentData.id)

  // Fraud Guard (watch only): keep the non-sensitive channel/card fields. Runs for every Paystack wallet_payments
  // completion that reaches this line (not only top-ups); Hubtel payloads carry none.
  // recordPaymentDetails swallows its own errors; the try/catch is a second guard so this can never reach the payment.
  if (!viaHubtel) {
    try {
      await recordPaymentDetails(supabase, reference, data)
    } catch {
      /* never affects the payment */
    }
  }

  // Update payment_attempts
  try {
    await supabase
      .from("payment_attempts")
      .update({
        status: "completed",
        ...paystackIdColumn,
        gateway_response: data.gateway_response || "success",
        completed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("reference", reference)
  } catch (err) {
    console.warn("[WEBHOOK] Failed to update payment_attempts:", err)
  }

  // Handle USSD shop activation / token purchases
  if (isUssdShopActivation || isUssdShopToken) {
    const { data: purchase } = await supabase
      .from("ussd_shop_token_purchases")
      .select("id, shop_code_id, shop_id, tokens_purchased, payment_status, is_whatsapp_activation")
      .eq("id", paymentData.order_id)
      .single()

    if (!purchase) {
      console.error("[WEBHOOK] ussd_shop_token_purchases record not found:", paymentData.order_id)
      return orderClosedResponse()
    }

    if (purchase.payment_status !== 'pending') {
      console.log("[WEBHOOK] USSD shop purchase already processed:", purchase.id)
      return alreadyProcessedResponse(purchase.payment_status)
    }

    const { error: purchaseUpdateErr } = await supabase
      .from("ussd_shop_token_purchases")
      .update({ payment_status: 'completed', updated_at: new Date().toISOString() })
      .eq("id", purchase.id)

    if (purchaseUpdateErr) {
      console.error("[WEBHOOK] Failed to update ussd_shop_token_purchases:", purchaseUpdateErr)
    } else {
      console.log("[WEBHOOK] ✓ purchase payment_status set to completed")
    }

    if (purchase.is_whatsapp_activation) {
      // Unlock the WhatsApp shop bot for this code. NO tokens/sessions granted —
      // whatsapp_activated only gates access; session balance stays shared with USSD.
      const { error: waActivateErr } = await supabase
        .from("ussd_shop_codes")
        .update({ whatsapp_activated: true, whatsapp_activated_at: new Date().toISOString() })
        .eq("id", purchase.shop_code_id)
      if (waActivateErr) console.error("[WEBHOOK] Failed to activate WhatsApp shop:", waActivateErr)
      else console.log("[WEBHOOK] ✓ WhatsApp shop activated:", purchase.shop_code_id)
    } else if (isUssdShopActivation) {
      const { error: activateErr } = await supabase
        .from("ussd_shop_codes")
        .update({
          status: 'active',
          activation_fee_paid: true,
          activation_paid_at: new Date().toISOString(),
          token_balance: purchase.tokens_purchased,
          updated_at: new Date().toISOString(),
        })
        .eq("id", purchase.shop_code_id)
      if (activateErr) console.error("[WEBHOOK] Failed to activate shop code:", activateErr)
      else console.log("[WEBHOOK] ✓ USSD shop code activated:", purchase.shop_code_id)
    } else {
      // Atomic increment — avoids the read-then-write race when Paystack retries
      // the webhook concurrently (see migration 0051).
      const { error: creditErr } = await supabase.rpc("increment_ussd_token_balance", {
        p_shop_code_id: purchase.shop_code_id,
        p_amount: purchase.tokens_purchased,
      })
      if (creditErr) console.error("[WEBHOOK] Failed to credit tokens:", creditErr)
      else console.log("[WEBHOOK] ✓ USSD shop tokens credited:", purchase.tokens_purchased)
    }

    // Push notification to shop owner (non-blocking)
    ;(async () => {
      try {
        const { data: shopRow } = await supabase
          .from("user_shops").select("user_id").eq("id", purchase.shop_id).single()
        if (!shopRow?.user_id) return
        if (purchase.is_whatsapp_activation) {
          await sendPushToUser(shopRow.user_id, {
            title: "WhatsApp Shop Activated",
            body: `Your shop's WhatsApp bot is now unlocked.`,
            data: { url: `/dashboard/ussd-shop` },
          })
        } else if (isUssdShopActivation) {
          await sendPushToUser(shopRow.user_id, {
            title: "Shop Code Activated",
            body: `Your USSD shop code is now active. Customers can use it right away.`,
            data: { url: `/dashboard/ussd-shop` },
          })
        } else {
          // Legacy session purchase settling late: sessions are free since 2026-10-14.
          await sendPushToUser(shopRow.user_id, {
            title: "Payment Received",
            body: `We received your USSD session payment, but customer sessions are now free. Contact support for a refund.`,
            data: { url: `/dashboard/ussd-shop` },
          })
        }
      } catch { /* non-fatal */ }
    })()

    return NextResponse.json({ received: true })
  }

  // 1. Handle Shop Orders and Airtime
  if (paymentData.order_id && !isDealerUpgrade) {
    if (!isAirtime && !isResultsChecker && !isResultsCheckService) {
      // Shop Order fulfillment logic
      const { data: shopOrderData } = await supabase
        .from("shop_orders")
        .select("*")
        .eq("id", paymentData.order_id)
        .single()

      if (!shopOrderData) {
        console.error("[WEBHOOK] shop order not found for payment:", paymentData.order_id)
        return orderClosedResponse()
      }
      // Closed before this money arrived: fulfilment only claims `pending`, so nothing would be sent. No flip, no profit.
      // Paystack gets its 2xx and admins are told once; Hubtel parks in review, and confirm.ts raises its own alert.
      if (isClosedUnpaidShopOrder(shopOrderData)) {
        console.error(`[WEBHOOK] Payment ${reference} landed on closed shop order ${paymentData.order_id}; not fulfilled`)
        if (!viaHubtel) await alertClosedOrderPayment(supabase, { orderId: paymentData.order_id, reference, amountGhs: amount / 100 })
        return NextResponse.json({ ...orderClosedBody, closed_reason: "late_payment" })
      }
      if (shopOrderData) {
        await supabase
          .from("shop_orders")
          .update({ payment_status: "completed", ...(viaHubtel ? {} : { transaction_id: data.id }), updated_at: new Date().toISOString() })
          .eq("id", paymentData.order_id)

        // Customer tracking — this webhook is the primary completion path
        // for web-storefront orders, but customerTrackingService was only
        // ever called from the wallet-debit and admin-retry flows, so the
        // Customers dashboard undercounted real storefront customers.
        // Non-blocking: a tracking failure must never break fulfillment.
        // Also back-links shop_orders.shop_customer_id (set NULL at order
        // creation, "will be set when payment is confirmed" per
        // app/api/shop/orders/create/route.ts:679) — this is what the
        // per-customer order-history drill-down actually queries on
        // (app/api/admin/customers/[id]/history/route.ts), same pattern
        // already used by the wallet-debit and payment-attempts flows.
        try {
          const { customerTrackingService } = await import("@/lib/customer-tracking-service")
          const trackingResult = await customerTrackingService.trackCustomer({
            shopId: shopOrderData.shop_id,
            phoneNumber: shopOrderData.customer_phone,
            email: shopOrderData.customer_email || "",
            customerName: shopOrderData.customer_name || "Customer",
            totalPrice: Number(shopOrderData.total_price) || 0,
            slug: "storefront",
            orderId: paymentData.order_id,
          })
          if (trackingResult.customerId) {
            await supabase
              .from("shop_orders")
              .update({ shop_customer_id: trackingResult.customerId })
              .eq("id", paymentData.order_id)
          }
        } catch (trackErr) {
          console.error("[WEBHOOK] Customer tracking failed (non-fatal):", trackErr)
        }

        // Push shop owner — payment confirmed
        Promise.resolve(supabase.from('user_shops').select('user_id').eq('id', paymentData.shop_id).single()).then(({ data: shop }) => {
          if (shop?.user_id) {
            sendPushToUser(shop.user_id, {
              title: '🛒 Order Paid',
              body: `${shopOrderData.network} ${shopOrderData.volume_gb}GB → ${shopOrderData.customer_phone} (GHS ${shopOrderData.total_price?.toFixed(2)})`,
              data: { url: '/dashboard/shop-dashboard' },
            }).catch(() => {})
          }
        }).catch(() => {})

        // Auto-fulfillment trigger via unified endpoint.
        // IMPORTANT: use the INTERNAL origin (Vercel) — NOT the public
        // Cloudflare-proxied domain. A server-to-server call to the public
        // domain has no browser fingerprint and gets hit by Cloudflare Bot
        // Fight Mode, which returns an HTML challenge page → JSON.parse
        // crash → fulfillment silently fails for PAID orders.
        try {
          const baseUrl = getInternalBaseUrl()
          const digits = shopOrderData.volume_gb?.toString().replace(/[^0-9]/g, "") || "0"
          const sizeGb = parseInt(digits) || 0

          console.log(`[WEBHOOK] Triggering unified fulfillment for shop order ${paymentData.order_id} via ${baseUrl}`)

          const fulfillmentResponse = await fetch(`${baseUrl}/api/fulfillment/process-order`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-internal-secret": process.env.INTERNAL_API_SECRET ?? "",
            },
            body: JSON.stringify({
              shop_order_id: paymentData.order_id,
              network: shopOrderData.network,
              phone_number: shopOrderData.customer_phone,
              volume_gb: sizeGb,
              customer_name: shopOrderData.customer_name,
            }),
          })

          // Robust parse: a non-JSON body (e.g. a Cloudflare challenge HTML
          // page) must NOT crash the handler. Leave the order pending so the
          // verify-pending-payments cron retries fulfillment.
          const ct = fulfillmentResponse.headers.get("content-type") || ""
          if (!ct.includes("application/json")) {
            const text = await fulfillmentResponse.text()
            console.error(`[WEBHOOK] ⚠️ Fulfillment returned non-JSON (status ${fulfillmentResponse.status}, content-type ${ct}). First 120 chars: ${text.slice(0, 120)}. Order ${paymentData.order_id} left pending for cron retry.`)
          } else {
            const fulfillmentResult = await fulfillmentResponse.json()
            if (!fulfillmentResponse.ok) {
              console.error("[WEBHOOK] Unified fulfillment error:", fulfillmentResult)
            } else {
              console.log("[WEBHOOK] ✓ Unified fulfillment triggered successfully")
            }
          }
        } catch (fError) {
          console.error("[WEBHOOK] Failed to trigger unified fulfillment:", fError)
        }

        // Sub-agent profit record — balance is auto-synced by DB trigger
        if (shopOrderData.profit_amount > 0) {
          const { error: profitInsertError } = await supabase.from("shop_profits").insert([{
            shop_id: paymentData.shop_id,
            shop_order_id: paymentData.order_id,
            profit_amount: shopOrderData.profit_amount,
            status: "credited",
            created_at: new Date().toISOString(),
          }])
          if (profitInsertError && profitInsertError.code !== "23505") {
            console.error("[WEBHOOK] Failed to insert shop profit record:", profitInsertError)
          } else {
            console.log(`[WEBHOOK] ✓ Sub-agent profit recorded: GHS ${shopOrderData.profit_amount}`)
          }
        }

        // Parent shop profit record (sub-agent order) — balance is auto-synced by DB trigger
        if (shopOrderData.parent_shop_id && shopOrderData.parent_profit_amount > 0) {
          const { error: parentProfitError } = await supabase.from("shop_profits").insert([{
            shop_id: shopOrderData.parent_shop_id,
            shop_order_id: paymentData.order_id,
            profit_amount: shopOrderData.parent_profit_amount,
            status: "credited",
            created_at: new Date().toISOString(),
          }])
          if (parentProfitError && parentProfitError.code !== "23505") {
            console.error("[WEBHOOK] Failed to insert parent shop profit record:", parentProfitError)
          } else {
            console.log(`[WEBHOOK] ✓ Parent shop profit recorded: GHS ${shopOrderData.parent_profit_amount} for shop ${shopOrderData.parent_shop_id}`)
          }
        }
      }
    } else if (isAirtime) {
      // Airtime: mark paid + record merchant profit (shared with USSD path).
      const { markAirtimeOrderPaid } = await import("@/lib/airtime-service")
      const marked = await markAirtimeOrderPaid(paymentData.order_id, gatewayTransactionId)
      // Not applied (order missing, or the paid flip failed: the service alerts admins). Still 200.
      if (!marked?.success) return orderClosedResponse()
    } else if (isResultsChecker) {
      // Results Checker voucher payment — assign/finalize/deliver + profit
      // (shared with the USSD path).
      const { fulfillPaidResultsCheckerOrder } = await import("@/lib/results-checker-service")
      const rcResult = await fulfillPaidResultsCheckerOrder(paymentData.order_id)
      if (viaHubtel && rcOrderRefused(rcResult)) return orderClosedResponse()
    } else if (isResultsCheckService) {
      // Results Check Service storefront request — assign combo voucher (if
      // applicable), record merchant commission, send payment confirmation.
      const { fulfillPaidResultsCheckRequest } = await import("@/lib/results-checker-service")
      await fulfillPaidResultsCheckRequest(paymentData.order_id)
    }
  }

  // 2. Handle Dealer Upgrade
  if (isDealerUpgrade) {
    console.log("[WEBHOOK] Processing DEALER UPGRADE...")
    const upgradeUserId = metadata?.userId || paymentData.user_id
    const planId = metadata?.planId || paymentData.order_id

    if (upgradeUserId && planId) {
      const { data: plan } = await supabase.from("subscription_plans").select("*").eq("id", planId).single()
      // Older rows stored the plan id in order_id; any other order_id means a real order.
      const attachedToOrder = !!paymentData.order_id && paymentData.order_id !== planId
      const refusal = !plan
        ? "plan_not_found"
        : attachedToOrder
          ? "attached_to_order"
          : !isDealerUpgradeFullyPaid({ paidPesewas: paidAmountPesewas, feeGhs: feeAmount, planPriceGhs: Number(plan.price) })
            ? "underpaid"
            : null
      if (refusal) {
        // Answer 200: Paystack re-sending this event can't change what was paid.
        const paid = paidAmountPesewas / 100
        console.error(`[WEBHOOK] ❌ Dealer upgrade NOT granted (${refusal}): reference ${reference}, paid ${paid}, plan ${planId}`)
        logSecurityEvent("dealer_upgrade_refused", {
          reason: refusal, reference, planId, userId: upgradeUserId, paid, fee: feeAmount, planPrice: plan ? Number(plan.price) : null,
        })
        await notifyAdmins(
          `Dealer upgrade NOT granted (${refusal}). Paid GHS ${paid}. Check the payment and refund or upgrade by hand. Ref: ${reference}`,
          "dealer_upgrade_refused",
          reference,
        ).catch((e: unknown) => console.warn("[WEBHOOK] Admin notify failed:", e))
        return orderClosedResponse()
      } else if (plan) {
        // Order: replay check, subscription row, then the role. A replay must not touch the role, and a
        // failed subscription insert must not leave a dealer with no record.
        // A replay may heal a half-finished earlier attempt (paid active subscription, role still 'user'):
        // role only, no SMS, no notification, no insert. Any other role is left alone.
        // Heals only a recent (60 min), unexpired, active subscription owned by this user, so an admin who
        // later set the user back to 'user' is not re-promoted. The row's updated_at is touched so the
        // fraud rule (0210) sees the promotion as backed by a fresh subscription.
        const healRoleOnReplay = async (
          sub: { id?: string; user_id?: string; status?: string; end_date?: string; created_at?: string } | null,
        ) => {
          if (!sub || sub.user_id !== upgradeUserId || sub.status !== "active") return
          const nowMs = Date.now()
          const endMs = new Date(sub.end_date ?? "").getTime()
          const createdMs = new Date(sub.created_at ?? "").getTime()
          if (!(endMs > nowMs) || !(createdMs >= nowMs - 60 * 60 * 1000)) return
          const { data: current } = await supabase.from("users").select("role").eq("id", upgradeUserId).maybeSingle()
          if (current?.role !== "user") return
          const { error: healError } = await supabase.from("users").update({ role: "dealer", updated_at: new Date().toISOString() }).eq("id", upgradeUserId).eq("role", "user")
          if (healError) {
            console.error(`[WEBHOOK] Dealer role heal failed: reference ${reference}: ${healError.message}`)
            return
          }
          if (sub.id) await supabase.from("user_subscriptions").update({ updated_at: new Date().toISOString() }).eq("id", sub.id)
        }
        const subColumns = "id, user_id, status, end_date, created_at"
        const { data: existingSub } = await supabase.from("user_subscriptions").select(subColumns).eq("payment_reference", reference).maybeSingle()
        if (existingSub) {
          await healRoleOnReplay(existingSub)
          return alreadyProcessedResponse("completed")
        }
        {
          // Lifetime plans (DIAMOND, duration_days 9999999) overshoot year 9999, which JS prints as an
          // extended-year string Postgres rejects. Clamp to the last representable instant: never expires.
          // An invalid duration (NaN) is not a lifetime plan: it counts as a failed insert below.
          const endDate = new Date()
          endDate.setDate(endDate.getDate() + plan.duration_days)
          const maxEnd = new Date("9999-12-31T23:59:59.999Z")
          const endIsValid = Number.isFinite(endDate.getTime())
          if (endIsValid && endDate.getTime() > maxEnd.getTime()) endDate.setTime(maxEnd.getTime())

          const subscriptionInsertError: { message: string; code?: string } | null = !endIsValid
            ? { message: "invalid subscription end date (plan duration)" }
            : (await supabase.from("user_subscriptions").insert([{
                user_id: upgradeUserId,
                plan_id: planId,
                start_date: new Date().toISOString(),
                end_date: endDate.toISOString(),
                status: "active",
                payment_reference: reference,
                amount_paid: amount / 100,
              }])).error
          // 23505 with this reference's row present: a concurrent delivery saved it, already processed, no alert.
          // Row not found (another constraint, or the read failed): that is a real failure, handled below.
          if (subscriptionInsertError?.code === "23505") {
            const { data: dupSub } = await supabase.from("user_subscriptions").select(subColumns).eq("payment_reference", reference).maybeSingle()
            if (dupSub) {
              await healRoleOnReplay(dupSub)
              return alreadyProcessedResponse("completed")
            }
          }
          if (subscriptionInsertError) {
            // Paid, but no subscription row: do not grant the role. 200 so the gateway stops retrying.
            console.error(`[WEBHOOK] Dealer subscription row not saved, role NOT granted: reference ${reference}: ${subscriptionInsertError.message}`)
            await notifyAdmins(
              `Dealer upgrade paid but the subscription was not saved, so the role was NOT granted. User ${upgradeUserId}. Upgrade by hand or refund. Ref: ${reference}`,
              "dealer_upgrade_subscription_failed",
              reference,
            ).catch((e: unknown) => console.warn("[WEBHOOK] Admin notify failed:", e))
            return orderClosedResponse()
          }

          // Update User Role
          const { error: roleUpdateError } = await supabase.from("users").update({ role: "dealer", updated_at: new Date().toISOString() }).eq("id", upgradeUserId)
          if (roleUpdateError) {
            console.error(`[WEBHOOK] Dealer role not saved after subscription: reference ${reference}: ${roleUpdateError.message}`)
            await notifyAdmins(
              `Dealer subscription saved but the role update failed. User ${upgradeUserId}. Set the role by hand. Ref: ${reference}`,
              "dealer_upgrade_role_failed",
              reference,
            ).catch((e: unknown) => console.warn("[WEBHOOK] Admin notify failed:", e))
          }
          await supabase.auth.admin.updateUserById(upgradeUserId, { user_metadata: { role: "dealer" } }).catch(() => {})

          // Notify User
          await supabase.from("notifications").insert([{
            user_id: upgradeUserId,
            title: "Account Upgraded!",
            message: `Congratulations! Your account has been upgraded to Dealer.`,
            type: "role_change",
          }])

          // SMS
          const { data: userData } = await supabase.from("users").select("phone_number").eq("id", upgradeUserId).single()
          if (userData?.phone_number) {
             await sendSMS({
               phone: userData.phone_number,
               message: SMSTemplates.dealerUpgraded(),
               type: 'subscription_success',
               reference: reference,
             }).catch(() => {})
          }
        }
      }
    } else {
      // Paid in full or not, nothing below will deliver this: tell someone.
      console.error(`[WEBHOOK] ❌ Dealer upgrade NOT granted (missing_plan_or_user): reference ${reference}`)
      logSecurityEvent("dealer_upgrade_refused", { reason: "missing_plan_or_user", reference, paid: paidAmountPesewas / 100 })
      await notifyAdmins(
        `Dealer upgrade NOT granted (missing_plan_or_user). Paid GHS ${paidAmountPesewas / 100}. Check the payment and refund or upgrade by hand. Ref: ${reference}`,
        "dealer_upgrade_refused",
        reference,
      ).catch((e: unknown) => console.warn("[WEBHOOK] Admin notify failed:", e))
      return orderClosedResponse()
    }
  }

  // 3. Handle Wallet Top-up (if not an order or dealer upgrade)
  if (!paymentData.order_id && !isDealerUpgrade) {
    if (!paymentData.user_id) {
      console.error(`[WEBHOOK] ❌ CRITICAL: Wallet top-up failed for reference ${reference}. User ID is NULL in the database. This usually means the payment was initialized without an Authorization header or by a guest user.`)
      return orderClosedResponse() // Still 200 to Paystack; nothing was credited
    }

    const creditAmount = (amount / 100) - (paymentData.fee || 0)
    const { data: rpcData, error: rpcError } = await supabase.rpc("credit_wallet_safely", {
      p_user_id: paymentData.user_id,
      p_amount: creditAmount,
      p_reference_id: reference,
      p_description: viaHubtel ? "Wallet top-up" : "Wallet top-up via Paystack",
      p_source: "wallet_topup"
    })

    if (rpcError) {
      // Not credited. 500 makes Paystack retry the webhook (safe: the credit is idempotent per reference) and sends a
      // Hubtel payment to review instead of marking it paid.
      console.error(`[WEBHOOK] ❌ credit_wallet_safely failed for ${reference}:`, rpcError.code ?? rpcError.message)
      return NextResponse.json({ error: "Temporary error" }, { status: 500 })
    }

    if (rpcData?.[0]) {
      const { new_balance: newBalance, already_processed: alreadyProcessed } = rpcData[0]
      if (!alreadyProcessed) {
        // Notifications and SMS handled here...
        const { data: userData } = await supabase.from("users").select("phone_number, first_name").eq("id", paymentData.user_id).single()
        if (userData?.phone_number) {
          await sendSMS({
            phone: userData.phone_number,
            message: SMSTemplates.walletToppedUp(userData.first_name || 'User', creditAmount.toFixed(2), newBalance.toFixed(2)),
            type: 'wallet_topup_success',
            reference: reference
          }).catch(() => {})
        }
        import('@/lib/push-service').then(({ notifyAdminsPush }) => {
          notifyAdminsPush({
            title: '💰 Wallet Top-up',
            body: `GHS ${creditAmount.toFixed(2)} topped up by ${userData?.first_name || 'a user'} — new balance: GHS ${newBalance.toFixed(2)}`,
            data: { url: '/admin/payment-attempts' },
          }).catch(() => {})
        }).catch(() => {})
      }
    }
  }
  return null
}

export async function handleChargeFailed(data: ChargeEventData): Promise<NextResponse | null> {
  const { reference, gateway_response } = data

  // Handle failed USSD shop token/activation charges
  try {
    const { data: failedPurchase } = await supabase
      .from("wallet_payments")
      .select("id, order_id, order_type")
      .eq("reference", reference)
      .in("order_type", ["ussd_shop_activation", "ussd_shop_token"])
      .maybeSingle()
    if (failedPurchase) {
      await supabase.from("wallet_payments").update({ status: 'failed', updated_at: new Date().toISOString() }).eq("id", failedPurchase.id)
      await supabase.from("ussd_shop_token_purchases").update({ payment_status: 'failed', updated_at: new Date().toISOString() }).eq("id", failedPurchase.order_id)
      console.log("[WEBHOOK] USSD shop purchase marked failed:", failedPurchase.order_id)
    }
  } catch (e) {
    console.warn("[WEBHOOK] Failed to mark USSD shop purchase failed:", e)
  }

  // Handle failed USSD charges — look up by id since reference IS the ussd_order UUID
  try {
    const { data: ussdOrder } = await supabase
      .from("ussd_orders")
      .select("id")
      .eq("id", reference)
      .maybeSingle()
    if (ussdOrder) {
      await supabase
        .from("ussd_orders")
        .update({ payment_status: 'failed', order_status: 'failed', updated_at: new Date().toISOString() })
        .eq("id", ussdOrder.id)
        .neq("payment_status", "completed") // a failed-charge event never fails a paid order
      await supabase
        .from("payment_attempts")
        .update({ status: 'failed', gateway_response: gateway_response || 'failed', updated_at: new Date().toISOString() })
        .eq("reference", ussdOrder.id)
        .eq("payment_type", "ussd")
      console.log("[WEBHOOK] USSD order marked failed:", ussdOrder.id)
    }
  } catch (e) {
    console.warn("[WEBHOOK] Failed to update failed USSD order:", e)
  }

  // Handle failed USSD AFA charges
  try {
    const { data: afaOrder } = await supabase
      .from("ussd_afa_orders")
      .select("id")
      .eq("id", reference)
      .maybeSingle()
    if (afaOrder) {
      await supabase
        .from("ussd_afa_orders")
        .update({ payment_status: 'failed', order_status: 'failed', updated_at: new Date().toISOString() })
        .eq("id", afaOrder.id)
        .neq("payment_status", "completed")
      console.log("[WEBHOOK] USSD AFA order marked failed:", afaOrder.id)
    }
  } catch (e) {
    console.warn("[WEBHOOK] Failed to update failed USSD AFA order:", e)
  }

  // Handle failed USSD shop charges
  try {
    const { data: shopOrder } = await supabase
      .from("ussd_shop_orders")
      .select("id")
      .eq("id", reference)
      .maybeSingle()
    if (shopOrder) {
      await supabase
        .from("ussd_shop_orders")
        .update({ payment_status: 'failed', order_status: 'failed', updated_at: new Date().toISOString() })
        .eq("id", shopOrder.id)
        .neq("payment_status", "completed")
      await supabase
        .from("payment_attempts")
        .update({ status: 'failed', gateway_response: gateway_response || 'failed', updated_at: new Date().toISOString() })
        .eq("reference", shopOrder.id)
        .eq("payment_type", "ussd_shop")
      console.log("[WEBHOOK] USSD shop order marked failed:", shopOrder.id)
    }
  } catch (e) {
    console.warn("[WEBHOOK] Failed to update failed USSD shop order:", e)
  }

  // Handle failed USSD airtime charges (reference IS the airtime_orders UUID)
  try {
    const { data: at } = await supabase
      .from("airtime_orders")
      .select("id, payment_status")
      .eq("id", reference)
      .maybeSingle()
    if (at && at.payment_status !== 'completed') {
      await supabase
        .from("airtime_orders")
        .update({ payment_status: 'failed', status: 'failed', updated_at: new Date().toISOString() })
        .eq("id", at.id)
      await supabase
        .from("payment_attempts")
        .update({ status: 'failed', gateway_response: gateway_response || 'failed', updated_at: new Date().toISOString() })
        .eq("reference", at.id)
      console.log("[WEBHOOK] USSD airtime order marked failed:", at.id)
    }
  } catch (e) {
    console.warn("[WEBHOOK] Failed to update failed USSD airtime order:", e)
  }

  // Handle failed USSD results-checker charges (reference IS the order UUID)
  try {
    const { data: rc } = await supabase
      .from("results_checker_orders")
      .select("id, status")
      .eq("id", reference)
      .maybeSingle()
    if (rc && rc.status !== 'completed') {
      await supabase
        .from("results_checker_orders")
        .update({ payment_status: 'failed', status: 'failed', updated_at: new Date().toISOString() })
        .eq("id", rc.id)
      await supabase
        .from("payment_attempts")
        .update({ status: 'failed', gateway_response: gateway_response || 'failed', updated_at: new Date().toISOString() })
        .eq("reference", rc.id)
      console.log("[WEBHOOK] USSD results-checker order marked failed:", rc.id)
    }
  } catch (e) {
    console.warn("[WEBHOOK] Failed to update failed USSD results-checker order:", e)
  }

  // Commission cashback bot orders (cs_bill / cs_bundle, channel 'bots'): fail the order now (guarded: pending +
  // unpaid + bots only; storefront orders are left as before). Never throws.
  const { failBotOrderForDeclinedCharge } = await import("@/lib/bot-commission/charge-failed")
  await failBotOrderForDeclinedCharge(supabase, reference)

  // A completed payment is never flipped back to failed. Every other status is failed as before (prod rows also
  // carry Paystack's own 'ongoing' / 'abandoned', so the guard excludes 'completed' rather than requiring 'pending').
  await supabase.from("wallet_payments").update({ status: "failed", updated_at: new Date().toISOString() }).eq("reference", reference).neq("status", "completed")
  await supabase.from("payment_attempts").update({ status: "failed", gateway_response: gateway_response || "failed" }).eq("reference", reference)
  return null
}
