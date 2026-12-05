# "Report not received" buttons for Kuntanii orders — design

Date: 2026-12-04. Status: approved by owner 2026-12-04.

## Why

Customers complain that Kuntanii orders show **completed** but the data never arrived. Today the only way to open a
"not received" dispute with Kuntanii by hand is the button on `/admin/mtn-logs`, where finding the order is slow. The
complaint auto-filer (`lib/mtn-providers/kuntanii-complaint-dispute.ts`) should cover website complaints but has not
filed anything for linked threads since 2026-11-19 (separate bug, out of scope here).

A dry run on 2026-12-04 found **26 completed Kuntanii orders with open complaints and no report**. The owner wants to
clear these and future cases from the pages people already use: the admin order status page and the storefront.

## Goals

1. **Admin, `/admin/order-payment-status` (work queue):** a "Report not received" action on each eligible order, plus
   a bulk "Report selected" action. Shows the Kuntanii report reference or the error per order.
2. **Shop owner, `/dashboard/shop-orders`:** the same per-order button for the owner's own shop orders.
3. **Buyer, public `/shop/[slug]/order-status`:** a "Report not received" button on the buyer's eligible order. A buyer
   press does NOT contact Kuntanii. It creates a **report request** that the shop owner or an admin confirms with one
   tap (owner's pick, 2026-12-04).
4. Pending buyer requests are visible to the shop owner (their orders page) and to admins (order status page).

## Eligibility (owner rule: "only Kuntanii orders that are completed but not received")

An order is eligible when its **newest non-abandoned** `mtn_fulfillment_tracking` attempt:
- has `provider = 'kuntanii'` and `status = 'completed'`,
- has a Kuntanii order id (`mtn_order_id`) and a valid recipient phone (the checks `fileNotReceived` already makes),
- was completed at least **15 minutes** ago (same rule as support threads, `lib/support-eligibility.ts`),
- has **no** row in `kuntanii_not_received_reports` for that tracking id (shop owner and buyer: once per order, ever).
  Admins may re-file when the earlier report is `resolved` or `rejected` (what `fileNotReceived` already allows); an
  `open` report always blocks (existing unique-claim behaviour, 409).

"Not received" is the reporter's claim; we cannot verify it. The 15-minute wait and the once-per-order rule are the
guard against misuse.

## Non-goals

- Fixing the complaint auto-filer (tracked separately).
- Other suppliers (AgentPortalGH and others have no dispute API wired).
- Auto-resending or refunding anything. Filing a report changes no order status; refunds keep flowing through the
  existing Kuntanii reversal sweep → `reversed` (owner ruling 2026-11-19: never auto-resent).
- USSD-shop, USSD, API orders on the buyer page (the public page only lists `shop_orders`). Admins can still report
  those from the work queue.

## Anti-goals (would be a failure even if it "works")

- A stranger opening disputes with Kuntanii: the public lookup is **phone only** (`/api/shop/orders/search`), so a
  buyer press must never reach Kuntanii directly.
- Two reports for the same attempt, or a report on an order that is not a completed Kuntanii delivery.
- Leaking internal references (tracking ids, Kuntanii ids, supplier name) to the public page. The buyer sees
  "Report not received" and "Reported – the shop will check", nothing about the supplier.
- Shop owners reporting orders from another shop.

## Approaches considered

1. **Shared eligibility helper; admin and owner file directly; buyer creates a request the owner/admin confirms.**
   Picked by the owner. One new small table for requests.
2. Everyone files directly, buyer guarded by phone match + rate limit + once per order. Rejected: anonymous users
   could open supplier disputes.
3. Reuse support chat threads for buyer requests. Rejected: storefront buyers are not logged in; threads need a user.

## Design

### Server

- **`lib/kuntanii-report/eligibility.ts`** (pure + DB-backed): given an order reference (`{orderType, orderId}` or
  `{shopOrderId}`), load its newest non-abandoned tracking row and return `{eligible, reason, trackingId,
  reportStatus}`. Reasons: `not_kuntanii`, `not_completed`, `too_soon`, `already_reported`, `no_attempt`. Unit-tested.
- **`lib/kuntanii-report/file-for-order.ts`**: resolves eligibility, then calls the existing `fileNotReceived()` with
  `adminUserId` (admin) or `raisedBy` (owner / confirming owner) and a fixed reason code per surface:
  `ADMIN_ORDER_PAGE`, `SHOP_OWNER`, `BUYER_REQUEST` (each ≤ 50 chars) and a fixed note. No free text from owners or
  buyers goes to Kuntanii.
- **Admin:** extend the existing `report-not-received` action in `app/api/admin/kuntanii/route.ts` (or a sibling
  action) to accept an order reference as well as a tracking id, and add a bulk variant that files **sequentially**,
  capped at 50 per call, returning a per-order result. Admin auth as the route has today (`verifyAdminAccess`).
- **Shop owner:** new `POST /api/shop/orders/[orderId]/report-not-received`. Auth = signed-in user who owns the shop
  that owns `shop_orders.id`. Rate-limited per user.
- **Buyer:** new `POST /api/shop/orders/report-request` with `{shopSlug, phone, orderId}`. Checks the order belongs to
  that shop and that `customer_phone` matches, then checks eligibility, then inserts a request. Rate-limited per IP and
  per phone (reuse `applyRateLimit`). Returns only `{requested: true}` or a plain reason; never internal ids.
- **Confirming a request:** owner route and admin route each get a "confirm request" / "dismiss request" action. Confirm
  = file via `file-for-order` and mark the request `filed` (store the report id). Dismiss = mark `dismissed`.

### Data

New table `kuntanii_report_requests`:
`id uuid pk, shop_order_id uuid not null references shop_orders, tracking_id uuid not null, phone_last4 text,
status text check in ('pending','filed','dismissed') default 'pending', report_id uuid null, decided_by uuid null,
decided_at timestamptz null, created_at timestamptz default now()`.
Unique index on `(shop_order_id)` (one buyer request per order, ever — see decision 4). RLS on, no client
grants (writes server-side only, per the 0077 grant model). Store `phone_last4` only, not the full phone.

### UI

- Admin work queue: per-row action in the existing row menu, a bulk "Report not received" in the selection bar, and a
  "Buyer requests (N)" filter or badge listing pending requests with Confirm / Dismiss. Show only on eligible rows.
- Shop owner orders page: a button on eligible rows; a "Report requested by buyer" badge with Confirm / Dismiss.
  Desktop layout gets the usual `lg:` widening.
- Buyer order-status page: a button on eligible completed orders; after pressing, "Reported – the shop will check".
- Every confirm and file shows a toast with the result; errors show `fileNotReceived`'s message.

## Constraints

- Follow the prod change protocol for the migration (precheck → self-rolling-back dry run → owner OK → apply → verify).
- The Kuntanii key is in Vercel only (sensitive), so live testing happens on the deployed app.
- Money/supplier action → fresh reviewer before merge (review gates). TDD for the eligibility and route logic, with
  logic in `lib/`.
- Nothing customer-facing names the supplier.
- Admin notifications for confirmed buyer requests: builder decides whether it fits the central notifier
  (`lib/admin-actions/`) event list.

## Decisions from the builder check (my calls, owner to confirm on approval)

1. **"Completed 15 minutes ago"** = the order's own status is `completed` AND its newest non-abandoned tracking row is
   `completed` on Kuntanii; the 15 minutes run from that tracking row's `updated_at` (no `completed_at` column exists;
   a row is not touched again once completed, so this is close enough). Both must agree, so a reversed order never
   qualifies.
2. **Buyer page shows the button only on eligible orders**: `/api/shop/orders/search` gains a server-computed boolean
   `can_report` per order. It names no supplier; a button that fails on most presses would be worse UX.
3. **Admin order reference mapping**: the plan maps each work-queue order type to `mtn_fulfillment_tracking.order_type`
   (`orders` → `bulk`, plus `shop`, `ussd`, `ussd_shop`, `api`) or uses a tracking id where the queue row has one. The
   plan verifies the actual strings against live data before coding.
4. **Confirm re-checks eligibility.** If the order is no longer eligible (reversed, or already reported), the request
   becomes `dismissed` with a reason, or `filed` pointing at the existing report. **Buyers get one request per order,
   ever**, dismissed ones included (unique index on `shop_order_id` for all statuses), so a buyer can't spam the owner.
5. Owner/buyer "once ever" counts any report row. A definite Kuntanii 4xx rejection leaves no row (existing
   behaviour), so a retry is allowed — intended.
6. **Owner = the user who owns the shop on `shop_orders.shop_id`.** A parent shop does not act on a sub-agent's orders.
   Route placed under `/api/shop/orders/[orderId]/report-not-received`, authenticated, separate from the public search.
7. `shop_orders.customer_phone` is the delivery number (matched the tracking recipient on 1,712/1,712 attempts in the
   last 14 days), so the buyer phone check and the Kuntanii report use the same number.

## Left to the builder

- Exact placement of the buttons inside each page's existing row and selection UI.
- Whether the admin bulk call runs in one request or batches from the client (cap 50 either way).
- Migration number and file name per repo convention.
- After shipping: file the 26 backlog orders from the work queue (list in today's dry run), which is the first live use.
