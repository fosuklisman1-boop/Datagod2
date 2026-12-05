import { NextRequest, NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"
import { checkPhoneVerified } from "@/lib/phone-verify-guard"
import { customerTrackingService } from "@/lib/customer-tracking-service"
import { isPhoneBlacklisted } from "@/lib/blacklist"
import {
  isAutoFulfillmentEnabled as isMTNAutoFulfillmentEnabled,
  createMTNOrder,
  saveMTNTracking,
  normalizePhoneNumber,
} from "@/lib/mtn-fulfillment"
import { validateNetworkPrefix } from "@/lib/phone-format"
import { getPrefixValidationConfig } from "@/lib/network-prefix-config"
import { verifyRecipientsForOrder, NOT_VERIFIED_CODE } from "@/lib/mtn-providers/customer-verification"
import { getNoticeMode } from "@/lib/blocked-numbers/notice"
import { CustomPriceReadError, MSG_PRICES_UNAVAILABLE, getCustomPrices } from "@/lib/pricing/package-price"
import { roleBasePrices, priceWith } from "@/lib/roles/pricing"
import { RoleReadError } from "@/lib/roles/repo"
import { requireCapability } from "@/lib/roles/require-capability"
import { holdOutcomeUnknown, isOutcomeUnknown } from "@/lib/mtn-providers/outcome-hold"
import { supabaseAdmin } from "@/lib/supabase" // Need admin client for checking settings if not already available, but usage below checks 'supabase' which is user client?
// create-bulk uses `supabase` created with serviceRoleKey which IS admin privileges.
// But `isAutoFulfillmentEnabled` helper in purchase uses `supabaseAdmin`.
// Here `supabase` = createClient(..., serviceRoleKey) so it is admin.

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY!
const supabase = createClient(supabaseUrl, serviceRoleKey)

interface BulkOrderData {
  phone_number: string
  volume_gb: number
  network: string
  price: number
}

export async function POST(request: NextRequest) {
  try {
    const { orders, network } = await request.json()

    if (!orders || !Array.isArray(orders) || orders.length === 0) {
      return NextResponse.json(
        { error: "No valid orders provided" },
        { status: 400 }
      )
    }

    if (orders.length > 500) {
      return NextResponse.json(
        { error: "Bulk orders cannot exceed 500 items per request" },
        { status: 400 }
      )
    }

    for (let i = 0; i < orders.length; i++) {
      const o = orders[i]
      if (!o || typeof o !== "object") {
        return NextResponse.json({ error: `Order at index ${i} is invalid` }, { status: 400 })
      }
      if (typeof o.phone_number !== "string" || !/^\+?[0-9]{7,15}$/.test(o.phone_number.replace(/\s/g, ""))) {
        return NextResponse.json({ error: `Order at index ${i} has an invalid phone_number` }, { status: 400 })
      }
      if (typeof o.volume_gb !== "number" || o.volume_gb <= 0 || o.volume_gb > 1000) {
        return NextResponse.json({ error: `Order at index ${i} has an invalid volume_gb` }, { status: 400 })
      }
    }

    if (!network || typeof network !== "string" || network.length > 50) {
      return NextResponse.json(
        { error: "Network is required" },
        { status: 400 }
      )
    }

    // Order-time network↔prefix validation — reject the WHOLE batch with an
    // itemized list so the uploader can fix their file (partial acceptance
    // would complicate wallet pricing/refunds).
    const { enabled: prefixCheckEnabled, map: prefixMap } = await getPrefixValidationConfig()
    if (prefixCheckEnabled) {
      const invalidRows: Array<{ row: number; phone: string; message: string }> = []
      for (let i = 0; i < orders.length; i++) {
        const check = validateNetworkPrefix(network, orders[i].phone_number, prefixMap)
        if (!check.ok) invalidRows.push({ row: i + 1, phone: orders[i].phone_number, message: check.message })
      }
      if (invalidRows.length > 0) {
        return NextResponse.json(
          {
            error: `${invalidRows.length} number(s) don't match the ${network} network. Fix these rows and re-upload.`,
            invalidRows: invalidRows.slice(0, 50),
          },
          { status: 400 }
        )
      }
    }

    console.log(`[BULK-ORDERS] Creating ${orders.length} orders for network: ${network}`)

    // Get auth header to get user ID
    const authHeader = request.headers.get("authorization")
    if (!authHeader) {
      return NextResponse.json(
        { error: "Unauthorized - no auth token" },
        { status: 401 }
      )
    }

    const token = authHeader.replace("Bearer ", "")

    // Verify token and get user
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)

    if (authError || !user) {
      console.error("[BULK-ORDERS] Auth error:", authError)
      return NextResponse.json(
        { error: "Unauthorized - invalid token" },
        { status: 401 }
      )
    }

    const userId = user.id
    console.log(`[BULK-ORDERS] User ID: ${userId}`)

    const denied = await requireCapability(supabase, userId, "buy.data")
    if (denied) return denied

    const phoneGuard = await checkPhoneVerified(supabase, userId)
    if (!phoneGuard.allowed) {
      return NextResponse.json({ error: phoneGuard.error }, { status: 403 })
    }

    // MTN number verification hard block (admin toggle): reject the WHOLE batch,
    // nothing charged. The bulk form removes these before submitting; this is
    // the backstop for stale clients. Outages never block.
    if (network.trim().toUpperCase() === "MTN") {
      const { blocked } = await verifyRecipientsForOrder(
        orders.map((o: BulkOrderData) => o.phone_number),
        { context: { surface: "dashboard_bulk", userId, product: network } }
      )
      if (blocked.length > 0) {
        console.warn(`[BULK-ORDERS] ⛔ ${blocked.length} unverified MTN number(s) blocked`)
        const noticeMode = await getNoticeMode()
        return NextResponse.json(
          {
            error: noticeMode === "off"
              ? `${blocked.length} number(s) are not verified for MTN data. Remove them and resubmit.`
              : `${blocked.length} number(s) aren't ready for MTN data yet. We've saved them to Blocked Numbers on your dashboard and will notify you when they're ready. Remove them and resubmit.`,
            code: NOT_VERIFIED_CODE,
            blocked_numbers: blocked,
          },
          { status: 409 }
        )
      }
    }

    // Fetch user role for price calculation
    const { data: userData } = await supabase
      .from("users")
      .select("role")
      .eq("id", userId)
      .single()
    const userRole = userData?.role || "user"

    let custom: Awaited<ReturnType<typeof getCustomPrices>>
    try {
      custom = await getCustomPrices(supabase, userId)
    } catch (e) {
      if (e instanceof CustomPriceReadError) {
        console.error("[create-bulk] custom prices unavailable:", e instanceof Error ? e.name : typeof e)
        return NextResponse.json({ error: MSG_PRICES_UNAVAILABLE }, { status: 503 })
      }
      throw e
    }

    // Fetch packages for verification
    const { data: packages } = await supabase
      .from("packages")
      .select("id, network, size, price, dealer_price")
      .eq("is_available", true)
      .eq("network", network)

    // One role-price load for every package in the request (nothing debited or inserted yet).
    let roleBase: Awaited<ReturnType<typeof roleBasePrices>>
    try {
      roleBase = await roleBasePrices(supabase, userRole, packages ?? [], { admin: "as_user" })
    } catch (e) {
      if (e instanceof RoleReadError) {
        console.error("[create-bulk] role prices unavailable:", e instanceof Error ? e.name : typeof e)
        return NextResponse.json({ error: MSG_PRICES_UNAVAILABLE }, { status: 503 })
      }
      throw e
    }

    // Helper to normalize size string (e.g. "1GB" -> 1)
    const normalizeSize = (s: string) => parseFloat(s.replace(/[^\d.]/g, ''))

    // Check which orders have blacklisted phones
    const blacklistChecks = await Promise.all(
      orders.map(async (order: BulkOrderData) => ({
        phone_number: order.phone_number,
        isBlacklisted: await isPhoneBlacklisted(order.phone_number)
      }))
    )
    const blacklistedPhones = new Set(
      blacklistChecks.filter(check => check.isBlacklisted).map(check => check.phone_number)
    )
    console.log(`[BULK-ORDERS] Found ${blacklistedPhones.size} blacklisted phone(s)`)

    // One reference for the whole batch: stored on every order row, the debit transaction and the notification.
    // The random suffix keeps two batches of one user in the same millisecond from sharing a reference.
    const batchRef = `BULK-${Date.now()}-${crypto.randomUUID().replace(/-/g, "").slice(0, 6)}`

    // Build verified order records
    const ordersToInsert = orders.map((order: BulkOrderData) => {
      const pkg = packages?.find(p => normalizeSize(p.size) === order.volume_gb)

      let verifiedPrice = order.price
      if (pkg) {
        verifiedPrice = priceWith(roleBase, pkg, custom)
      } else {
        console.warn(`[BULK-ORDERS] SECURITY ALERT: Could not find package for ${network} ${order.volume_gb}GB`)
        throw new Error(`Invalid package size: ${order.volume_gb}GB for ${network}`)
      }

      return {
        user_id: userId,
        phone_number: order.phone_number,
        size: order.volume_gb.toString(),
        network: network,
        price: verifiedPrice,
        status: "pending",
        queue: blacklistedPhones.has(order.phone_number) ? "blacklisted" : "default",
        batch_reference: batchRef,
        created_at: new Date().toISOString(),
      }
    })

    // Duplicate guard — block re-orders for same (phone, size, network) within 10 minutes
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const incomingPhones = [...new Set(ordersToInsert.map((o: any) => o.phone_number))]

    const { data: recentOrders } = await supabase
      .from("orders")
      .select("phone_number, size")
      .eq("user_id", userId)
      .eq("network", network)
      .in("phone_number", incomingPhones)
      .gte("created_at", tenMinutesAgo)
      .not("status", "eq", "failed")

    if (recentOrders && recentOrders.length > 0) {
      const recentSet = new Set(recentOrders.map((r: any) => `${r.phone_number}|${r.size}`))
      const duplicates = ordersToInsert.filter((o: any) => recentSet.has(`${o.phone_number}|${o.size}`))

      if (duplicates.length > 0) {
        console.warn(`[BULK-ORDERS] Duplicate guard triggered — ${duplicates.length} duplicate(s) in batch for user ${userId}`)
        return NextResponse.json(
          {
            error: `Duplicate order detected. ${duplicates.length} phone number(s) already have the same data bundle placed in the last 10 minutes.`,
            duplicates: duplicates.map((o: any) => ({
              phone_number: o.phone_number,
              volume_gb: parseFloat(o.size),
            })),
          },
          { status: 409 }
        )
      }
    }

    // Calculate total cost from verified prices BEFORE creating orders
    const totalCost = ordersToInsert.reduce((sum: number, order: any) => sum + order.price, 0)

    // Atomic wallet deduction — prevents double-spend race condition
    const { data: deductResult, error: deductError } = await supabase
      .rpc('deduct_wallet', {
        p_user_id: userId,
        p_amount: totalCost,
      })

    if (deductError) {
      console.error("[BULK-ORDERS] Wallet deduction RPC error:", deductError)
      return NextResponse.json(
        { error: "Failed to process wallet deduction", details: deductError.message },
        { status: 500 }
      )
    }

    if (!deductResult || deductResult.length === 0) {
      return NextResponse.json(
        { error: "Insufficient balance for bulk order" },
        { status: 402 }
      )
    }

    const { new_balance: newBalance, old_balance: currentBalance } = deductResult[0]

    const { data: createdOrders, error: insertError } = await supabase
      .from("orders")
      .insert(ordersToInsert)
      .select()

    if (insertError) {
      console.error("[BULK-ORDERS] Insert error, refunding wallet:", insertError)
      // Refund: wallet was already deducted
      await supabase
        .from("wallets")
        .update({
          balance: currentBalance,
          total_spent: deductResult[0].new_total_spent - totalCost,
          updated_at: new Date().toISOString(),
        })
        .eq("user_id", userId)
      return NextResponse.json(
        { error: `Failed to create orders: ${insertError.message}` },
        { status: 500 }
      )
    }

    console.log(`[BULK-ORDERS] Successfully created ${createdOrders?.length || 0} orders`)

    // Send notification for bulk order placement
    try {
      const { error: notifError } = await supabase
        .from("notifications")
        .insert([
          {
            user_id: userId,
            title: "Bulk Orders Placed",
            message: `Your bulk order of ${orders.length} order(s) for ${network} network has been placed successfully. Total cost: ₵${totalCost.toFixed(2)}`,
            type: "order_update",
            reference_id: batchRef,
            action_url: `/dashboard/my-orders`,
            read: false,
          },
        ])
      if (notifError) {
        console.warn("[BULK-ORDERS] Failed to send notification:", notifError)
      } else {
        console.log("[BULK-ORDERS] ✓ Notification sent for bulk order placement")
      }
    } catch (notifError) {
      console.warn("[BULK-ORDERS] Error sending notification:", notifError)
    }

    console.log(`[BULK-ORDERS] Deducted ₵${totalCost} from wallet for user ${userId}`)

    // Create debit transaction record
    {
      const { error: txError } = await supabase
        .from("transactions")
        .insert([{
          user_id: userId,
          type: "debit",
          amount: totalCost,
          reference_id: batchRef,
          description: `Bulk order - ${orders.length} order(s) for ${network}`,
          source: "bulk_order",
          status: "completed",
          balance_before: currentBalance,
          balance_after: newBalance,
          created_at: new Date().toISOString(),
        }])

      if (txError) {
        console.error("[BULK-ORDERS] Transaction creation error:", txError)
      } else {
        console.log(`[BULK-ORDERS] ✓ Transaction record created for ₵${totalCost}`)
      }
    }

    // Track bulk order customers if user has a shop
    try {
      console.log("[BULK-ORDERS] Checking if user has a shop for customer tracking...")

      const { data: shop, error: shopError } = await supabase
        .from("user_shops")
        .select("id")
        .eq("user_id", userId)
        .single()

      if (shopError && shopError.code !== "PGRST116") {
        console.warn("[BULK-ORDERS] Error fetching shop:", shopError)
      } else if (shop?.id) {
        console.log(`[BULK-ORDERS] Found shop ${shop.id}, tracking bulk order customers...`)

        // Track each phone number as a customer
        for (const order of orders) {
          try {
            const result = await customerTrackingService.trackBulkOrderCustomer({
              shopId: shop.id,
              phoneNumber: order.phone_number,
              orderId: createdOrders?.find((o: any) => o.phone_number === order.phone_number)?.id || "",
              amount: order.price,
              network: network,
              volumeGb: order.volume_gb,
            })
            console.log(`[BULK-ORDERS] ✓ Customer tracked: ${order.phone_number}`, result)
          } catch (trackError) {
            console.error(
              `[BULK-ORDERS] ✗ Failed to track customer ${order.phone_number}:`,
              trackError
            )
            // Don't fail the bulk order if tracking fails
          }
        }

        console.log("[BULK-ORDERS] ✓ Bulk order customers tracked")
      } else {
        console.log("[BULK-ORDERS] User has no shop, skipping customer tracking")
      }
    } catch (trackingError) {
      console.error("[BULK-ORDERS] ✗ Error tracking bulk order customers:", trackingError)
      // Don't fail the bulk order if customer tracking fails
    }

    // Bulk orders skip per-recipient SMS — sending to 100s of numbers at once
    // is expensive and noisy. Customers are notified when data is delivered.

    // Trigger MTN Fulfillment (Automatic)
    const normalizedNetwork = network?.trim() || ""
    const isMTNNetwork = normalizedNetwork.toLowerCase() === "mtn"

    if (isMTNNetwork && createdOrders && createdOrders.length > 0) {
      console.log(`[BULK-FULFILLMENT] MTN bulk order detected. Checking MTN auto-fulfillment setting...`)

        // Use IIFE for non-blocking execution to allow response to return fast
        // Note: On some serverless platforms this might be cut off, but following existing pattern from purchase route
        ; (async () => {
          try {
            const mtnAutoEnabled = await isMTNAutoFulfillmentEnabled()
            console.log(`[BULK-FULFILLMENT] MTN Auto-fulfillment enabled: ${mtnAutoEnabled}`)

            if (!mtnAutoEnabled) {
              console.log(`[BULK-FULFILLMENT] MTN auto-fulfillment disabled. Orders will go to admin queue.`)
              return
            }

            console.log(`[BULK-FULFILLMENT] Starting async fulfillment for ${createdOrders.length} orders...`)

            // Process each order
            for (const order of createdOrders) {
              try {
                // Check if order is in blacklist queue
                if (order.queue === "blacklisted") {
                  console.log(`[BULK-FULFILLMENT] ⚠️ Order ${order.id} is in blacklist queue - skipping MTN fulfillment`)
                  continue
                }

                const sizeGb = parseFloat(order.size) || 0
                const normalizedPhone = normalizePhoneNumber(order.phone_number)
                console.log(`[BULK-FULFILLMENT] Calling MTN API for order ${order.id}: ${normalizedPhone}, ${sizeGb}GB`)

                const mtnRequest = {
                  recipient_phone: normalizedPhone,
                  network: "MTN" as const,
                  size_gb: sizeGb,
                  client_ref: order?.id ? String(order.id) : undefined, // echoed back in DataKazina's webhook reference
                }

                // Call MTN API
                const mtnResult = await createMTNOrder(mtnRequest)

                console.log(`[BULK-FULFILLMENT] ✓ MTN API response for order ${order.id}:`, mtnResult)

                if (isOutcomeUnknown(mtnResult)) {
                  // Provider may have created it: keep processing, never re-fulfillable.
                  await supabase
                    .from("orders")
                    .update({ status: "processing", updated_at: new Date().toISOString() })
                    .eq("id", order.id)
                    .in("status", ["pending", "processing"])
                  await holdOutcomeUnknown({
                    orderId: String(order.id), orderType: "bulk", request: mtnRequest, response: mtnResult,
                    provider: mtnResult.provider || "datakazina", productLabel: "MTN",
                  })
                  continue
                }

                if (mtnResult.held) {
                  const { holdMtnOrder } = await import("@/lib/mtn-hold")
                  await holdMtnOrder({
                    table: "orders", orderId: String(order.id), phone: normalizedPhone,
                    errorType: mtnResult.error_type, strictReason: mtnResult.strictHoldReason,
                  })
                  continue
                }

                // Save tracking record
                if (mtnResult.order_id) {
                  await saveMTNTracking(
                    order.id,      // order_id from orders table
                    mtnResult.order_id,
                    mtnRequest,
                    mtnResult,
                    "bulk",         // this is a bulk order
                    mtnResult.provider || "sykes"
                  )
                }

                // Update order status if successful
                if (mtnResult.success) {
                  await supabase
                    .from("orders")
                    .update({
                      status: "processing",
                      updated_at: new Date().toISOString(),
                    })
                    .eq("id", order.id)

                  console.log(`[BULK-FULFILLMENT] ✓ Order ${order.id} marked as processing via MTN auto-fulfillment`)
                } else {
                  console.log(`[BULK-FULFILLMENT] ✗ Order ${order.id} failed MTN fulfillment: ${mtnResult.message}`)
                }

                // Small delay to prevent rate limit spikes if many orders
                await new Promise(resolve => setTimeout(resolve, 200))

              } catch (orderError) {
                console.error(`[BULK-FULFILLMENT] Error processing order ${order.id}:`, orderError)
              }
            }
          } catch (err) {
            console.error(`[BULK-FULFILLMENT] Global error in bulk processing block:`, err)
          }
        })()
    }

    // Trigger Fulfillment for Other Networks (AT, Telecel)
    const fulfillableNetworks = ["AT - iShare", "AT-iShare", "AT - ishare", "at - ishare", "Telecel", "telecel", "TELECEL", "AT - BigTime", "AT-BigTime", "AT - bigtime", "at - bigtime"]
    const isAutoFulfillable = fulfillableNetworks.some(n => n.toLowerCase() === normalizedNetwork.toLowerCase())

    if (isAutoFulfillable && createdOrders && createdOrders.length > 0) {
      console.log(`[BULK-FULFILLMENT] ${network} bulk order detected. Checking auto-fulfillment settings...`)

        ; (async () => {
          try {
            // Check generic auto-fulfillment setting
            const { data: setting } = await supabase
              .from("admin_settings")
              .select("value")
              .eq("key", "auto_fulfillment_enabled")
              .single()

            const autoFulfillEnabled = setting?.value?.enabled ?? true

            if (!autoFulfillEnabled) {
              console.log(`[BULK-FULFILLMENT] Auto-fulfillment disabled for ${network}. Orders will go to admin queue.`)
              return
            }

            console.log(`[BULK-FULFILLMENT] Starting async fulfillment for ${createdOrders.length} ${network} orders...`)
            const { createNonMTNOrder } = await import("@/lib/non-mtn-fulfillment")

            for (const order of createdOrders) {
              try {
                // Check blacklist
                if (order.queue === "blacklisted") {
                  console.log(`[BULK-FULFILLMENT] ⚠️ Order ${order.id} is in blacklist queue - skipping fulfillment`)
                  continue
                }

                const sizeGb = parseFloat(order.size) || 0
                if (sizeGb === 0) continue

                console.log(`[BULK-FULFILLMENT] Triggering fulfillment for order ${order.id}: ${order.phone_number}, ${sizeGb}GB`)

                createNonMTNOrder({
                  phoneNumber: order.phone_number,
                  sizeGb,
                  orderId: order.id,
                  network: normalizedNetwork,
                  orderType: "wallet", // Bulk creates orders in 'orders' table, same as wallet purchase
                }).then(result => {
                  console.log(`[BULK-FULFILLMENT] Fulfillment result for order ${order.id}:`, result)
                }).catch(err => {
                  console.error(`[BULK-FULFILLMENT] Failed fulfillment for order ${order.id}:`, err)
                })

                // Small delay to prevent rate limits
                await new Promise(resolve => setTimeout(resolve, 300))

              } catch (err) {
                console.error(`[BULK-FULFILLMENT] Error in loop for order ${order.id}:`, err)
              }
            }
          } catch (err) {
            console.error(`[BULK-FULFILLMENT] Global error in non-MTN bulk processing:`, err)
          }
        })()
    }

    return NextResponse.json({
      success: true,
      count: createdOrders?.length || 0,
      orders: createdOrders,
      totalCost,
    })
  } catch (error) {
    console.error("[BULK-ORDERS] Error:", error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Internal server error" },
      { status: 500 }
    )
  }
}
