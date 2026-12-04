import { createClient } from "@supabase/supabase-js"
import { requireCapability } from "@/lib/roles/require-capability"
import { NextRequest, NextResponse } from "next/server"
import { sendSMS, notifyAdmins } from "@/lib/sms-service"
import { sendPushToUser } from "@/lib/push-service"
import { customerTrackingService } from "@/lib/customer-tracking-service"
import { checkPhoneVerified } from "@/lib/phone-verify-guard"
import { holdOutcomeUnknown, isOutcomeUnknown } from "@/lib/mtn-providers/outcome-hold"
import {
  isAutoFulfillmentEnabled as isMTNAutoFulfillmentEnabled,
  createMTNOrder,
  saveMTNTracking,
  normalizePhoneNumber
} from "@/lib/mtn-fulfillment"

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

/**
 * Check if auto-fulfillment is enabled in admin settings
 */
async function isAutoFulfillmentEnabled(): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("admin_settings")
      .select("value")
      .eq("key", "auto_fulfillment_enabled")
      .single()

    if (error || !data) {
      return true
    }

    return data.value?.enabled ?? true
  } catch (error) {
    console.warn("[WALLET-DEBIT] Error checking auto-fulfillment setting:", error)
    return true
  }
}

export async function POST(request: NextRequest) {
  try {
    // Get user from auth header
    const authHeader = request.headers.get("authorization")
    if (!authHeader?.startsWith("Bearer ")) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401 }
      )
    }

    const token = authHeader.slice(7)
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)

    if (authError || !user) {
      console.error("[WALLET-DEBIT] Auth error:", authError)
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401 }
      )
    }

    const denied = await requireCapability(supabase, user.id, "account.wallet")
    if (denied) return denied

    // Phone gate — a debit moves the user's wallet money to buy data.
    const phoneGuard = await checkPhoneVerified(supabase, user.id)
    if (!phoneGuard.allowed) {
      return NextResponse.json({ error: phoneGuard.error }, { status: 403 })
    }

    const { amount: clientAmount, orderId, description } = await request.json()

    console.log("[WALLET-DEBIT] Request received:")
    console.log("  User:", user.id)
    console.log("  Amount:", clientAmount)
    console.log("  Order ID:", orderId)
    console.log("  Description:", description)

    const clientAmountNum = typeof clientAmount === "number" || typeof clientAmount === "string" ? Number(clientAmount) : NaN
    if (!Number.isFinite(clientAmountNum) || clientAmountNum <= 0) {
      return NextResponse.json(
        { error: "Invalid amount" },
        { status: 400 }
      )
    }

    if (!orderId || typeof orderId !== "string") {
      return NextResponse.json({ error: "Order ID is required" }, { status: 400 })
    }

    // Verify the order BEFORE any money moves.
    const { data: shopOrder, error: shopOrderError } = await supabase
      .from("shop_orders")
      .select("id, shop_id, profit_amount, parent_shop_id, parent_profit_amount, network, volume_gb, customer_phone, customer_email, customer_name, total_price, queue, payment_status, order_status")
      .eq("id", orderId)
      .maybeSingle()

    if (shopOrderError) {
      console.error("[WALLET-DEBIT] Order lookup error:", shopOrderError)
      return NextResponse.json({ error: "Failed to verify order" }, { status: 500 })
    }
    if (!shopOrder) {
      console.warn(`[WALLET-DEBIT] Order not found: ${orderId}`)
      return NextResponse.json({ error: "Order not found" }, { status: 404 })
    }
    if (shopOrder.payment_status === "completed") {
      console.warn(`[WALLET-DEBIT] Order already paid: ${orderId}`)
      return NextResponse.json({ error: "Order already paid" }, { status: 409 })
    }

    const tolerance = 0.01 // Allow 1 pesewa tolerance for rounding
    if (Math.abs(clientAmountNum - Number(shopOrder.total_price)) > tolerance) {
      console.error(`[WALLET-DEBIT] AMOUNT MISMATCH! Debit: ${clientAmountNum}, Order Total: ${shopOrder.total_price}, Order ID: ${orderId}`)
      return NextResponse.json({ error: "Payment amount mismatch" }, { status: 400 })
    }
    // Debit exactly the order's own total, never the client-supplied figure.
    const amount = Number(shopOrder.total_price)
    if (!Number.isFinite(amount) || amount <= 0) {
      return NextResponse.json({ error: "Invalid amount" }, { status: 400 })
    }

    if (shopOrder.payment_status === "processing") {
      console.warn(`[WALLET-DEBIT] Order payment already in progress: ${orderId}`)
      return NextResponse.json({ error: "Payment already in progress" }, { status: 409 })
    }

    // Claim the order BEFORE debiting: a conditional compare-and-set of
    // payment_status from the value we just read to 'processing' (NOT
    // 'completed': the state-machine trigger forbids leaving 'completed', so a
    // release would be impossible). Only one of two concurrent requests can win
    // it, so the wallet is debited at most once per order. 'completed' is only
    // written after the debit and the transaction row both succeeded.
    const priorPaymentStatus: string | null = shopOrder.payment_status ?? null
    let claimQuery = supabase
      .from("shop_orders")
      .update({ payment_status: "processing", updated_at: new Date().toISOString() })
      .eq("id", orderId)
    claimQuery = priorPaymentStatus === null
      ? claimQuery.is("payment_status", null)
      : claimQuery.eq("payment_status", priorPaymentStatus)
    const { data: claimed, error: claimError } = await claimQuery.select("id")
    if (claimError) {
      console.error("[WALLET-DEBIT] Order claim error:", claimError)
      return NextResponse.json({ error: "Failed to process payment. Please try again." }, { status: 500 })
    }
    if (!claimed || claimed.length !== 1) {
      console.warn(`[WALLET-DEBIT] Order claim lost (already being paid): ${orderId}`)
      return NextResponse.json({ error: "Payment already in progress" }, { status: 409 })
    }

    const releaseClaim = async () => {
      const { error: releaseError } = await supabase
        .from("shop_orders")
        .update({ payment_status: priorPaymentStatus, updated_at: new Date().toISOString() })
        .eq("id", orderId)
        .eq("payment_status", "processing")
      if (releaseError) console.error(`[WALLET-DEBIT] Failed to release claim on order ${orderId}:`, releaseError)
    }

    // Atomic, race-safe deduction. deduct_wallet performs a single guarded
    // UPDATE (balance >= amount) and returns NO rows when the balance is
    // insufficient — so N concurrent debits can't each pass a stale-read check
    // and double-spend (the prior read-modify-write allowed exactly that).
    // Mirrors every other money path (orders/airtime/afa/ussd-shop).
    // From here on any exception must be handled explicitly: before the debit
    // the claim is released, after it admins are alerted (never refund blindly).
    let debited = false
    let newBalance = 0
    let orderPaid = false // true once payment_status is 'completed': later steps are best-effort extras
    const alertStuckPayment = async (why: string) => {
      try {
        await notifyAdmins(
          `Wallet debit ${why}. Order ${orderId}, amount GHS ${Number(amount).toFixed(2)}. Check and complete or refund manually.`,
          "wallet_debit_unmarked",
          orderId,
        )
      } catch (alertError) {
        console.error("[WALLET-DEBIT] Admin alert failed:", alertError)
      }
    }
    const postDebitFailure = () =>
      NextResponse.json({ error: "Payment received but the order update failed. Please contact support." }, { status: 500 })

    try {
    console.log("[WALLET-DEBIT] Deducting amount (atomic)...")
    const { data: deductResult, error: deductError } = await supabase.rpc("deduct_wallet", {
      p_user_id: user.id,
      p_amount: amount,
    })

    if (deductError) {
      console.error("[WALLET-DEBIT] Deduct RPC error:", deductError)
      await releaseClaim()
      return NextResponse.json({ error: "Failed to update wallet" }, { status: 400 })
    }

    const deductRow = Array.isArray(deductResult) ? deductResult[0] : deductResult
    if (!deductRow) {
      // No row = insufficient balance (atomic check failed) or no wallet.
      console.warn("[WALLET-DEBIT] Insufficient balance (atomic)")
      await releaseClaim()
      return NextResponse.json({ error: "Insufficient balance", required: amount }, { status: 400 })
    }

    debited = true
    const currentBalance = Number(deductRow.old_balance)
    newBalance = Number(deductRow.new_balance)
    console.log("[WALLET-DEBIT] Deducted (atomic)")

    // Create debit transaction
    console.log("[WALLET-DEBIT] Creating transaction...")
    const { error: txError } = await supabase
      .from("transactions")
      .insert([{
        user_id: user.id,
        type: "debit",
        amount,
        reference_id: orderId,
        description: description || "Order payment",
        source: "wallet_debit",
        status: "completed",
        balance_before: currentBalance,
        balance_after: newBalance,
        created_at: new Date().toISOString(),
      }])

    if (txError) {
      console.error("[WALLET-DEBIT] Transaction error:", txError)
      // The wallet was already debited: give the money back and release the
      // order so it can be paid again. credit_wallet_safely is idempotent per
      // (user, reference), so the reference is unique PER ATTEMPT; a repeat
      // would otherwise be swallowed as already_processed.
      const { data: refundData, error: refundError } = await supabase.rpc("credit_wallet_safely", {
        p_user_id: user.id,
        p_amount: amount,
        p_reference_id: `refund-wallet-debit-${orderId}-${crypto.randomUUID()}`,
        p_description: "Order payment failed - refund",
        p_source: "wallet_debit_refund",
      })
      const refundRow = Array.isArray(refundData) ? refundData[0] : refundData
      if (refundError || !refundRow || refundRow.already_processed) {
        // Nothing was actually credited. Do NOT release: money is stuck and
        // the order must not be payable again until an admin sorts it out.
        console.error(`[WALLET-DEBIT] REFUND NOT CREDITED after tx error for order ${orderId}:`, refundError ?? "already_processed/empty")
        await alertStuckPayment("taken but ledger write and refund both failed")
        return postDebitFailure()
      }
      await releaseClaim()
      return NextResponse.json(
        { error: "Failed to create transaction" },
        { status: 400 }
      )
    }

    // If this is a shop order payment via wallet, mark it as paid and handle profits
    if (orderId) {
      // The order was verified (exists, unpaid, amount matches) and claimed
      // before the debit above; nothing left to re-check here.
      if (shopOrder) {
        console.log(`[WALLET-DEBIT] ✓ Amount verified: ${amount} GHS matches order total: ${shopOrder.total_price} GHS`)

        console.log("[WALLET-DEBIT] Marking shop order payment as completed...")
        const { data: markedPaid, error: updateShopOrderError } = await supabase
          .from("shop_orders")
          .update({
            payment_status: "completed",
            // Keep as pending for admin to process, but never write over a terminal status:
            // enforce_order_state_machine would refuse the whole update and leave the money taken.
            ...(shopOrder.order_status === "completed" || shopOrder.order_status === "reversed" ? {} : { order_status: "pending" }),
            updated_at: new Date().toISOString(),
          })
          .eq("id", orderId)
          .eq("payment_status", "processing")
          .select("id")

        if (updateShopOrderError || !markedPaid || markedPaid.length !== 1) {
          // Money is taken but the order isn't marked paid. Do NOT refund
          // automatically (the order may still be fulfilled); alert admins.
          console.error(`[WALLET-DEBIT] CRITICAL: debited but failed to mark order ${orderId} paid:`, updateShopOrderError)
          await alertStuckPayment("taken but order not marked paid")
          return postDebitFailure()
        } else {
          orderPaid = true
          console.log("[WALLET-DEBIT] ✓ Shop order payment status updated to completed")

          // Push shop owner — wallet payment confirmed
          Promise.resolve(supabase.from('user_shops').select('user_id').eq('id', shopOrder.shop_id).single()).then(({ data: shop }) => {
            if (shop?.user_id) {
              sendPushToUser(shop.user_id, {
                title: '🛒 Order Paid',
                body: `${shopOrder.network} ${shopOrder.volume_gb}GB → ${shopOrder.customer_phone} (GHS ${shopOrder.total_price?.toFixed(2)})`,
                data: { url: '/dashboard/shop-dashboard' },
              }).catch(() => {})
            }
          }).catch(() => {})

          // Track customer NOW that payment is confirmed
          // This prevents inflated customer revenue from abandoned orders
          try {
            const trackingResult = await customerTrackingService.trackCustomer({
              shopId: shopOrder.shop_id,
              phoneNumber: shopOrder.customer_phone,
              email: shopOrder.customer_email || "",
              customerName: shopOrder.customer_name || "Customer",
              totalPrice: shopOrder.total_price || amount,
              slug: "wallet-purchase",
              orderId: orderId,
            })

            // Update shop_orders with the customer ID
            if (trackingResult?.customerId) {
              await supabase
                .from("shop_orders")
                .update({ shop_customer_id: trackingResult.customerId })
                .eq("id", orderId)

              console.log(`[WALLET-DEBIT] ✓ Customer tracked: ${trackingResult.customerId}, Repeat: ${trackingResult.isRepeatCustomer}`)
            }
          } catch (trackingError) {
            console.error("[WALLET-DEBIT] Customer tracking error (non-blocking):", trackingError)
            // Continue without tracking if it fails
          }

          // Send SMS notification about successful purchase
          if (shopOrder.customer_phone) {
            // Don't send purchase SMS if order is blacklisted
            if (shopOrder.queue === "blacklisted") {
              console.log(`[WALLET-DEBIT] ⚠️ Order ${orderId} is blacklisted - skipping purchase SMS`)
            } else {
              try {
                const smsMessage = `You have successfully placed an order of ${shopOrder.network} ${shopOrder.volume_gb}GB to ${shopOrder.customer_phone}. If delayed over 2 hours, contact support.`

                await sendSMS({
                  phone: shopOrder.customer_phone,
                  message: smsMessage,
                  type: 'data_purchase_success',
                  reference: orderId,
                }).catch(err => console.error("[WALLET-DEBIT] SMS error:", err))

                console.log("[WALLET-DEBIT] ✓ SMS notification sent")
              } catch (smsError) {
                console.warn("[WALLET-DEBIT] Failed to send purchase SMS:", smsError)
              }
            }
          }

          // Trigger auto-fulfillment for supported networks
          const fulfillableNetworks = ["AT - iShare", "AT-iShare", "AT - ishare", "at - ishare", "Telecel", "telecel", "TELECEL", "AT - BigTime", "AT-BigTime", "AT - bigtime", "at - bigtime"]
          const normalizedNetwork = shopOrder.network?.trim() || ""
          const isAutoFulfillable = fulfillableNetworks.some(n => n.toLowerCase() === normalizedNetwork.toLowerCase())

          const autoFulfillEnabled = await isAutoFulfillmentEnabled()
          const shouldFulfill = isAutoFulfillable && autoFulfillEnabled && shopOrder.customer_phone

          console.log(`[WALLET-DEBIT] Network: "${shopOrder.network}" | Auto-fulfillable: ${isAutoFulfillable} | Enabled: ${autoFulfillEnabled} | Should fulfill: ${shouldFulfill}`)

          if (shouldFulfill) {
            try {
              const sizeGb = parseInt(shopOrder.volume_gb?.toString().replace(/[^0-9]/g, "") || "0") || 0

              console.log(`[WALLET-DEBIT] Triggering fulfillment: ${normalizedNetwork}, ${sizeGb}GB to ${shopOrder.customer_phone}`)

              const { createNonMTNOrder } = await import("@/lib/non-mtn-fulfillment")
              createNonMTNOrder({
                phoneNumber: shopOrder.customer_phone,
                sizeGb,
                orderId: orderId,
                network: normalizedNetwork,
                orderType: "shop",
              }).then(result => {
                console.log(`[WALLET-DEBIT] ✓ Fulfillment response:`, result)
              }).catch(err => {
                console.error(`[WALLET-DEBIT] ❌ Fulfillment error:`, err)
              })
            } catch (fulfillmentError) {
              console.error("[WALLET-DEBIT] Error in fulfillment trigger:", fulfillmentError)
            }
          }

          // Handle MTN fulfillment directly via MTN API (not HTTP fetch)
          const isMTNNetwork = normalizedNetwork.toLowerCase() === "mtn"
          if (isMTNNetwork && shopOrder.customer_phone) {
            console.log(`[WALLET-DEBIT] MTN order detected. Processing MTN fulfillment for order ${orderId}`)
            const sizeGb = parseInt(shopOrder.volume_gb?.toString().replace(/[^0-9]/g, "") || "0") || 0
            const normalizedPhone = normalizePhoneNumber(shopOrder.customer_phone)

            // Check if MTN auto-fulfillment is enabled
            const mtnAutoEnabled = await isMTNAutoFulfillmentEnabled()
            console.log(`[WALLET-DEBIT] MTN Auto-fulfillment enabled: ${mtnAutoEnabled}`)

            if (mtnAutoEnabled) {
              // Non-blocking MTN fulfillment via direct API call
              (async () => {
                try {
                  // Check if order is in blacklist queue
                  if (shopOrder.queue === "blacklisted") {
                    console.log(`[WALLET-DEBIT] ⚠️ Order ${orderId} is in blacklist queue - skipping MTN fulfillment`)
                    return
                  }

                  // Secondary check: verify phone number against blacklist
                  try {
                    const { isPhoneBlacklisted } = await import("@/lib/blacklist")
                    const isBlacklisted = await isPhoneBlacklisted(shopOrder.customer_phone)
                    if (isBlacklisted) {
                      console.log(`[WALLET-DEBIT] ⚠️ Phone ${shopOrder.customer_phone} is blacklisted - skipping MTN fulfillment`)
                      return
                    }
                  } catch (blacklistError) {
                    console.warn("[WALLET-DEBIT] Error checking blacklist:", blacklistError)
                    // Continue if blacklist check fails
                  }

                  console.log(`[WALLET-DEBIT] Calling MTN API for order ${orderId}: ${normalizedPhone}, ${sizeGb}GB`)
                  const mtnRequest = {
                    recipient_phone: normalizedPhone,
                    network: "MTN" as const,
                    size_gb: sizeGb,
                    client_ref: orderId, // echoed back in DataKazina's webhook reference
                  }
                  const mtnResult = await createMTNOrder(mtnRequest)

                  console.log(`[WALLET-DEBIT] ✓ MTN API response for order ${orderId}:`, mtnResult)

                  if (isOutcomeUnknown(mtnResult)) {
                    // Provider may have created it: keep processing, never re-fulfillable.
                    await holdOutcomeUnknown({
                      orderId, orderType: "shop", request: mtnRequest, response: mtnResult,
                      provider: mtnResult.provider || "datakazina", productLabel: "MTN",
                      markProcessing: { table: "shop_orders", column: "order_status" },
                    })
                    return
                  }

                  if (mtnResult.held) {
                    const { holdMtnOrder } = await import("@/lib/mtn-hold")
                    await holdMtnOrder({
                      table: "shop_orders", orderId, phone: normalizedPhone,
                      errorType: mtnResult.error_type, strictReason: mtnResult.strictHoldReason,
                    })
                    return
                  }

                  // Save tracking record
                  if (mtnResult.order_id) {
                    await saveMTNTracking(
                      orderId,
                      mtnResult.order_id,
                      mtnRequest,
                      mtnResult,
                      "shop",  // Storefront order via Wallet
                      mtnResult.provider || "sykes"
                    )
                  }

                  // Update shop order status
                  if (mtnResult.success) {
                    await supabase
                      .from("shop_orders")
                      .update({
                        order_status: "processing",
                        fulfillment_method: "auto_mtn",
                        updated_at: new Date().toISOString(),
                      })
                      .eq("id", orderId)
                    console.log(`[WALLET-DEBIT] ✓ Order ${orderId} marked as processing via MTN auto-fulfillment`)
                  }
                } catch (err) {
                  console.error(`[WALLET-DEBIT] ❌ MTN fulfillment error for order ${orderId}:`, err)
                }
              })()
            } else {
              console.log(`[WALLET-DEBIT] MTN auto-fulfillment disabled. Order ${orderId} will be processed manually.`)
            }
          }
        }

        // Create shop profit record for the shop owner
        if (shopOrder.profit_amount > 0) {
          console.log(`[WALLET-DEBIT] Crediting shop owner ${shopOrder.shop_id} with GHS ${shopOrder.profit_amount}`)

          const { error: shopProfitError } = await supabase
            .from("shop_profits")
            .insert([
              {
                shop_id: shopOrder.shop_id,
                shop_order_id: orderId,
                profit_amount: shopOrder.profit_amount,
                status: "credited",
                created_at: new Date().toISOString(),
              }
            ])

          if (shopProfitError) {
            console.error("[WALLET-DEBIT] Error creating shop profit record:", shopProfitError)
          } else {
            console.log(`[WALLET-DEBIT] ✓ Shop profit record created: GHS ${shopOrder.profit_amount.toFixed(2)}`)

            // Sync shop available balance
            try {
              const { data: shopProfits, error: shopProfitFetchError } = await supabase
                .from("shop_profits")
                .select("profit_amount, status")
                .eq("shop_id", shopOrder.shop_id)

              if (!shopProfitFetchError && shopProfits) {
                const shopBreakdown = {
                  totalProfit: 0,
                  creditedProfit: 0,
                  withdrawnProfit: 0,
                }

                shopProfits.forEach((p: any) => {
                  const amt = p.profit_amount || 0
                  shopBreakdown.totalProfit += amt
                  if (p.status === "credited") {
                    shopBreakdown.creditedProfit += amt
                  } else if (p.status === "withdrawn") {
                    shopBreakdown.withdrawnProfit += amt
                  }
                })

                const { data: shopWithdrawals } = await supabase
                  .from("withdrawal_requests")
                  .select("amount")
                  .eq("shop_id", shopOrder.shop_id)
                  .eq("status", "approved")

                let totalShopWithdrawals = 0
                if (shopWithdrawals) {
                  totalShopWithdrawals = shopWithdrawals.reduce((sum: number, w: any) => sum + (w.amount || 0), 0)
                }

                const shopAvailableBalance = Math.max(0, shopBreakdown.creditedProfit - totalShopWithdrawals)

                // Delete and insert fresh balance record
                await supabase
                  .from("shop_available_balance")
                  .delete()
                  .eq("shop_id", shopOrder.shop_id)

                await supabase
                  .from("shop_available_balance")
                  .insert([
                    {
                      shop_id: shopOrder.shop_id,
                      available_balance: shopAvailableBalance,
                      total_profit: shopBreakdown.totalProfit,
                      withdrawn_amount: shopBreakdown.withdrawnProfit,
                      credited_profit: shopBreakdown.creditedProfit,
                      withdrawn_profit: shopBreakdown.withdrawnProfit,
                      created_at: new Date().toISOString(),
                      updated_at: new Date().toISOString(),
                    }
                  ])

                console.log(`[WALLET-DEBIT] ✓ Shop owner available balance synced: GHS ${shopAvailableBalance.toFixed(2)}`)
              }
            } catch (syncError) {
              console.error("[WALLET-DEBIT] Error syncing shop owner balance:", syncError)
            }
          }
        }

        // Create parent shop profit record if this is a sub-agent order
        if (shopOrder.parent_shop_id && shopOrder.parent_profit_amount > 0) {
          console.log(`[WALLET-DEBIT] Sub-agent purchase detected. Crediting parent shop ${shopOrder.parent_shop_id} with GHS ${shopOrder.parent_profit_amount}`)

          const { error: parentProfitError } = await supabase
            .from("shop_profits")
            .insert([
              {
                shop_id: shopOrder.parent_shop_id,
                shop_order_id: orderId,
                profit_amount: shopOrder.parent_profit_amount,
                status: "credited",
                created_at: new Date().toISOString(),
              }
            ])

          if (parentProfitError) {
            console.error("[WALLET-DEBIT] Error creating parent shop profit record:", parentProfitError)
          } else {
            console.log(`[WALLET-DEBIT] ✓ Parent shop profit record created: GHS ${shopOrder.parent_profit_amount.toFixed(2)}`)

            // Sync parent shop available balance
            try {
              const { data: parentProfits, error: parentProfitFetchError } = await supabase
                .from("shop_profits")
                .select("profit_amount, status")
                .eq("shop_id", shopOrder.parent_shop_id)

              if (!parentProfitFetchError && parentProfits) {
                const parentBreakdown = {
                  totalProfit: 0,
                  creditedProfit: 0,
                  withdrawnProfit: 0,
                }

                parentProfits.forEach((p: any) => {
                  const amt = p.profit_amount || 0
                  parentBreakdown.totalProfit += amt
                  if (p.status === "credited") {
                    parentBreakdown.creditedProfit += amt
                  } else if (p.status === "withdrawn") {
                    parentBreakdown.withdrawnProfit += amt
                  }
                })

                const { data: parentWithdrawals } = await supabase
                  .from("withdrawal_requests")
                  .select("amount")
                  .eq("shop_id", shopOrder.parent_shop_id)
                  .eq("status", "approved")

                let totalParentWithdrawals = 0
                if (parentWithdrawals) {
                  totalParentWithdrawals = parentWithdrawals.reduce((sum: number, w: any) => sum + (w.amount || 0), 0)
                }

                const parentAvailableBalance = Math.max(0, parentBreakdown.creditedProfit - totalParentWithdrawals)

                console.log(`[WALLET-DEBIT] Parent shop ${shopOrder.parent_shop_id} balance:`, {
                  creditedProfit: parentBreakdown.creditedProfit,
                  totalWithdrawals: totalParentWithdrawals,
                  availableBalance: parentAvailableBalance,
                })

                // Delete and insert fresh balance record
                await supabase
                  .from("shop_available_balance")
                  .delete()
                  .eq("shop_id", shopOrder.parent_shop_id)

                const { error: parentBalanceInsertError } = await supabase
                  .from("shop_available_balance")
                  .insert([
                    {
                      shop_id: shopOrder.parent_shop_id,
                      available_balance: parentAvailableBalance,
                      total_profit: parentBreakdown.totalProfit,
                      withdrawn_amount: parentBreakdown.withdrawnProfit,
                      credited_profit: parentBreakdown.creditedProfit,
                      withdrawn_profit: parentBreakdown.withdrawnProfit,
                      created_at: new Date().toISOString(),
                      updated_at: new Date().toISOString(),
                    }
                  ])

                if (parentBalanceInsertError) {
                  console.error(`[WALLET-DEBIT] Error syncing parent shop balance:`, parentBalanceInsertError)
                } else {
                  console.log(`[WALLET-DEBIT] ✓ Parent shop available balance synced: GHS ${parentAvailableBalance.toFixed(2)}`)
                }
              }
            } catch (syncError) {
              console.error("[WALLET-DEBIT] Error syncing parent shop balance:", syncError)
              // Don't fail - profit record was already created
            }
          }
        }
      }
    }

    console.log("[WALLET-DEBIT] ✓ Success")

    return NextResponse.json({
      success: true,
      newBalance,
      amount,
      reference: orderId,
    })
    } catch (innerError) {
      if (orderPaid) {
        // The order is already paid and marked completed; only a follow-up step
        // (push, tracking, fulfilment trigger, profit rows) threw. Do not tell the
        // buyer it failed and do not alarm admins into a manual refund.
        console.error(`[WALLET-DEBIT] Post-payment step threw for paid order ${orderId}:`, innerError)
        try {
          await notifyAdmins(
            `Order ${orderId}: post-payment step failed; order is paid. Check profit/fulfilment records.`,
            "wallet_debit_post_payment",
            orderId,
          )
        } catch (alertError) {
          console.error("[WALLET-DEBIT] Admin alert failed:", alertError)
        }
        return NextResponse.json({ success: true, newBalance, amount, reference: orderId })
      }
      if (debited) {
        // Money is taken and the order is left 'processing' (or already paid):
        // alert, keep the claim, never refund blindly.
        console.error(`[WALLET-DEBIT] ✗ Exception after debit for order ${orderId}:`, innerError)
        await alertStuckPayment("taken but processing threw")
        return postDebitFailure()
      }
      console.error(`[WALLET-DEBIT] ✗ Exception before debit for order ${orderId}:`, innerError)
      await releaseClaim()
      return NextResponse.json(
        { error: "Failed to process payment. Please try again." },
        { status: 500 }
      )
    }
  } catch (error) {
    console.error("[WALLET-DEBIT] ✗ Error:", error)
    return NextResponse.json(
      { error: "Failed to process payment. Please try again." },
      { status: 500 }
    )
  }
}
