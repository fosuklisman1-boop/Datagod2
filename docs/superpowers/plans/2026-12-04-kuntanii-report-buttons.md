# Kuntanii "Report not received" Buttons Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let admins (work queue) and shop owners file Kuntanii "not received" reports on completed Kuntanii orders, and let storefront buyers request one for the owner/admin to confirm.

**Architecture:** One `lib/kuntanii-report/` module decides eligibility (pure judge + batched DB loader), files through the existing `fileNotReceived()`, and manages buyer requests in a new `kuntanii_report_requests` table. Thin routes per surface (admin actions on `/api/admin/kuntanii`, owner routes under `/api/shop/...`, buyer route + `can_report` flag on the public search). UI buttons on three existing pages.

**Tech Stack:** Next.js 15 App Router, TypeScript, Supabase (service-role server client), Vitest with fake-db clients, PGlite for migration selftests.

**Spec:** `docs/superpowers/specs/2026-12-04-kuntanii-report-buttons-design.md`

## Global Constraints

- Eligible = order's own status `completed` AND newest non-abandoned `mtn_fulfillment_tracking` row has `provider='kuntanii'`, `status='completed'`, and `updated_at` ≥ 15 minutes ago.
- Owner/buyer: blocked if ANY `kuntanii_not_received_reports` row exists for the tracking id. Admin: blocked only by an `open` or `escalated` report.
- Reason codes (≤ 50 chars): `ADMIN_ORDER_PAGE`, `SHOP_OWNER`, `BUYER_REQUEST`. Fixed description for all: `Customer reports the data bundle was not received.` No free text from owners or buyers reaches Kuntanii.
- Buyer: one request per shop order, ever (unique on `shop_order_id`). Buyer responses never include tracking ids, Kuntanii ids, or the word "Kuntanii".
- Admin bulk cap: 50 orders per call, filed sequentially.
- Owner = user whose `user_shops.user_id` owns `shop_orders.shop_id`. Parent shops do not act on sub-agent orders.
- Order status columns: `orders.status` (bulk), `shop_orders.order_status` (shop), `ussd_orders.order_status`, `ussd_shop_orders.order_status`, `api_orders.status` (api; tracking `api_order_id ?? order_id`).
- Tracking `order_type` values are exactly `bulk | shop | api | ussd | ussd_shop` (same as `OrderType` in `lib/order-queue/types.ts`). Shop rows carry `shop_order_id`.
- Chunk any `.in()` list to ≤ 200 ids (bulk-ops chunking lesson).
- Code edits with Edit/Write only, never sed. TDD; logic in `lib/`.
- New desktop UI widens with `lg:`; brand accent is navy (`--primary`).

## Review Focus

1. An order reversed or re-sent after the button rendered → the server re-checks and refuses (`not_completed`), no report sent. Test in Task 3.
2. Double-click / two admins pressing at once → second gets 409 "already open", no second Kuntanii call. Test in Task 3 (assert the 409 is surfaced, not retried).
3. Buyer with the right phone but an order from another shop slug → 404, no request row. Test in Task 4.
4. Buyer phone formatted `+233…`, `233…` or `0…` → treated as the same number (last 9 digits). Test in Task 4.
5. Owner confirming a request after an admin already filed it → request marked `filed` with the existing report id, no new Kuntanii call. Test in Task 4.

---

### Task 1: Migration 0207 — `kuntanii_report_requests`

**Files:**
- Create: `migrations/0207_kuntanii_report_requests.sql`
- Create: `migrations/0207_kuntanii_report_requests.selftest.sql`

**Interfaces:**
- Produces: table `kuntanii_report_requests(id uuid pk default gen_random_uuid(), shop_order_id uuid not null references shop_orders(id) on delete cascade, tracking_id uuid not null, phone_last4 text not null, status text not null default 'pending' check (status in ('pending','filed','dismissed')), dismiss_reason text, report_id uuid, decided_by uuid, decided_at timestamptz, created_at timestamptz not null default now())`; `unique (shop_order_id)`; index on `(status, created_at)`; RLS enabled; `revoke all ... from anon, authenticated`.

- [ ] **Step 1:** Write the selftest (style of `migrations/0204_ai_voice_queue.selftest.sql`): two rows for one `shop_order_id` raise a unique violation; status `'other'` raises a check violation; `has_table_privilege('anon','kuntanii_report_requests','select')` is false.
- [ ] **Step 2:** Run it under PGlite (pattern used by earlier selftests). Expected: FAIL (table missing).
- [ ] **Step 3:** Write the migration (idempotent: `create table if not exists`, `create index if not exists`).
- [ ] **Step 4:** Rerun the selftest. Expected: PASS.
- [ ] **Step 5:** Commit `feat(db): kuntanii_report_requests table (0207)`. Do NOT apply to prod here (Task 10).

### Task 2: Eligibility — `lib/kuntanii-report/eligibility.ts`

**Files:**
- Create: `lib/kuntanii-report/eligibility.ts`, `lib/kuntanii-report/eligibility.test.ts`

**Interfaces:**
- Consumes: `OrderType` from `lib/order-queue/types.ts`; `SupabaseLike` from `lib/mtn-providers/kuntanii-disputes.ts`.
- Produces:
  ```ts
  export type ReportActor = "admin" | "owner" | "buyer"
  export type ReportRef = { orderType: OrderType; orderId: string } // shop: orderId = shop_orders.id
  export type ReportBlock = "no_attempt" | "not_kuntanii" | "not_completed" | "order_not_completed" | "too_soon" | "already_reported" | "report_open"
  export type ReportVerdict =
    | { eligible: true; trackingId: string }
    | { eligible: false; reason: ReportBlock; trackingId?: string; reportId?: string }
  export const REPORT_WAIT_MS = 15 * 60 * 1000
  export function refKey(ref: ReportRef): string // `${orderType}:${orderId}`
  export function judgeReport(input: {
    tracking: { id: string; provider: string | null; status: string | null; updated_at: string } | null
    orderStatus: string | null
    reports: { id: string; dispute_status: string }[]
    actor: ReportActor
    now: Date
  }): ReportVerdict
  export async function loadReportVerdicts(db: SupabaseLike, refs: ReportRef[], actor: ReportActor, now?: Date): Promise<Map<string, ReportVerdict>>
  ```

- [ ] **Step 1: Failing tests for `judgeReport`**, one per rule, checked in this order:
  - `tracking: null` → `{eligible:false, reason:"no_attempt"}`
  - provider `agentportalgh` → `not_kuntanii`
  - tracking status `failed` or `reversed` → `not_completed`
  - orderStatus `reversed` with tracking completed → `order_not_completed`
  - updated_at 14 min before now → `too_soon`; exactly 15 min → eligible
  - actor `owner` with a `resolved` report → `already_reported` with `reportId`
  - actor `admin` with a `resolved` report → eligible; with an `open` or `escalated` report → `report_open`
  - all good → `{eligible:true, trackingId}`
- [ ] **Step 2:** Run `npx vitest run lib/kuntanii-report/eligibility.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement `judgeReport` (checks in the order above) and `refKey`.
- [ ] **Step 4: Failing tests for `loadReportVerdicts`** with the fake-db helper (`lib/order-queue/fake-db.test-helper.ts`): picks the NEWEST non-abandoned tracking row per ref (an older completed Kuntanii row behind a newer failed AgentPortalGH row → `not_kuntanii`); shop refs match `shop_order_id`, others `order_type` + `order_id` (api also `api_order_id`); order status read from the per-type table/column in Global Constraints; 450 refs → at least 3 chunked `.in()` calls.
- [ ] **Step 5:** Implement; run tests. Expected: PASS.
- [ ] **Step 6:** Commit `feat(kuntanii-report): eligibility judge and loader`.

### Task 3: Filing — `lib/kuntanii-report/file-for-order.ts`

**Files:**
- Create: `lib/kuntanii-report/file-for-order.ts`, `lib/kuntanii-report/file-for-order.test.ts`

**Interfaces:**
- Consumes: `loadReportVerdicts`, `refKey` (Task 2); `fileNotReceived`, `FileResult` from `lib/mtn-providers/kuntanii-disputes.ts`.
- Produces:
  ```ts
  export const REPORT_DESCRIPTION = "Customer reports the data bundle was not received."
  export const REASON = { admin: "ADMIN_ORDER_PAGE", owner: "SHOP_OWNER", buyer: "BUYER_REQUEST" } as const
  export type FileOrderResult =
    | { ok: true; reportReference: string; trackingId: string; warning?: string }
    | { ok: false; status: number; reason: ReportBlock | "filing_failed"; error: string }
  export type FileDeps = { db?: SupabaseLike; file?: typeof fileNotReceived; now?: Date }
  export async function fileForOrder(
    input: { ref: ReportRef; actor: "admin" | "owner"; actorUserId: string; reasonActor?: ReportActor },
    deps?: FileDeps,
  ): Promise<FileOrderResult>
  export async function fileForOrders(
    input: { refs: ReportRef[]; actor: "admin"; actorUserId: string },
    deps?: FileDeps,
  ): Promise<Array<{ key: string } & FileOrderResult>> // throws RangeError when refs.length > 50
  ```
  `reasonActor` lets a confirmed buyer request use `BUYER_REQUEST` while the confirmer is an owner or admin. Eligibility uses `actor` (`owner` rules for owner confirmations). Admin passes `adminUserId`; owner passes `raisedBy`.

- [ ] **Step 1: Failing tests:** ineligible ref → `{ok:false, status:400, reason}` and `file` never called; eligible → `file` called once with `{trackingId, reasonCode:"SHOP_OWNER", description: REPORT_DESCRIPTION, raisedBy}` for owner and with `adminUserId` for admin; `file` returns 409 → `{ok:false, status:409}` passed through, not retried (Review Focus 2); a ref whose tracking turned `reversed` → `not_completed`, no `file` call (Review Focus 1); `persisted:false` → `ok:true` with `warning`; `fileForOrders` with 51 refs throws `RangeError`; with 3 refs calls `file` sequentially (assert call order) and returns 3 results keyed by `refKey`.
- [ ] **Step 2:** Run tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(kuntanii-report): file by order reference, single and bulk`.

### Task 4: Buyer requests — `lib/kuntanii-report/requests.ts`

**Files:**
- Create: `lib/kuntanii-report/requests.ts`, `lib/kuntanii-report/requests.test.ts`

**Interfaces:**
- Consumes: Tasks 2–3.
- Produces:
  ```ts
  export type RequestOutcome = { ok: true; reportReference?: string } | { ok: false; status: number; error: string }
  export function last9(phone: string): string // digits only, last 9
  export async function createBuyerRequest(input: { shopSlug: string; phone: string; shopOrderId: string }, deps?: FileDeps): Promise<RequestOutcome>
  export async function listPendingRequests(input: { shopId?: string }, deps?: FileDeps): Promise<Array<{ id: string; shopOrderId: string; referenceCode: string; network: string; volumeGb: number; phoneLast4: string; createdAt: string }>>
  export async function decideRequest(input: { requestId: string; decision: "confirm" | "dismiss"; actor: "admin" | "owner"; actorUserId: string; ownerShopId?: string }, deps?: FileDeps): Promise<RequestOutcome>
  ```
- [ ] **Step 1: Failing tests:** `createBuyerRequest` → 404 when the order's shop slug differs (Review Focus 3); 404 when `last9(phone) !== last9(customer_phone)`, while `+233241234567`, `233241234567`, `0241234567` all match (Review Focus 4); 400 when the `buyer` verdict is ineligible; inserts `{shop_order_id, tracking_id, phone_last4}` on success; unique violation (23505) → 409 "Already requested". `decideRequest`: owner whose `ownerShopId` ≠ the order's shop → 404; non-pending request → 409; `dismiss` sets `status='dismissed'`, `decided_by`, `decided_at`; `confirm` calls `fileForOrder` with `reasonActor:"buyer"` then sets `status='filed'`, `report_id`; when a report already exists for the tracking id, marks `filed` with that report id and does NOT call `file` (Review Focus 5); otherwise-ineligible → `dismissed` with `dismiss_reason = reason`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Buyer-facing error copy is plain and never names the supplier.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(kuntanii-report): buyer report requests`.

### Task 5: Admin API actions

**Files:**
- Modify: `app/api/admin/kuntanii/route.ts` (POST action switch, next to `report-not-received`)
- Test: `app/api/admin/kuntanii/route.report-orders.test.ts`

**Interfaces:**
- Consumes: `fileForOrder`, `fileForOrders`, `loadReportVerdicts`, `listPendingRequests`, `decideRequest`.
- Produces POST actions (all behind the existing `verifyAdminAccess`; `userId` required):
  - `report-eligibility` `{refs: ReportRef[] ≤ 200}` → `{verdicts: Record<key, {eligible: boolean; reason?: ReportBlock}>}`
  - `report-order` `{ref}` → `fileForOrder` result (HTTP status = result status)
  - `report-orders` `{refs ≤ 50}` → `{results}`; 400 when > 50
  - `report-requests` → `{requests}` (all shops)
  - `decide-request` `{requestId, decision}` → outcome
- [ ] **Step 1:** Failing route tests (mock `@/lib/admin-auth` and the lib module): non-admin → 403 for each action; unknown `orderType` or non-UUID id → 400; 51 refs → 400; happy paths forward args and status codes.
- [ ] **Step 2:** Run. Expected: FAIL. **Step 3:** Implement. **Step 4:** Run. Expected: PASS.
- [ ] **Step 5:** Commit `feat(admin): kuntanii report actions by order reference`.

### Task 6: Shop owner + buyer API

**Files:**
- Create: `app/api/shop/orders/[orderId]/report-not-received/route.ts` (+ `.test.ts`)
- Create: `app/api/shop/report-requests/route.ts` (+ `.test.ts`)
- Create: `app/api/shop/orders/report-request/route.ts` (+ `.test.ts`)
- Modify: `app/api/shop/orders/search/route.ts` (+ extend its test)

**Interfaces:**
- Owner auth: Bearer token → `supabase.auth.getUser(token)` (pattern in `app/api/shop/create/route.ts`), then the `user_shops` row by `user_id`; the order's `shop_id` must equal that shop id, else 404.
- `POST /api/shop/orders/[orderId]/report-not-received` → `fileForOrder({ref:{orderType:"shop", orderId}, actor:"owner"})`; `applyRateLimit(req, "shop-report-not-received", 10, 60_000, user.id)`.
- `GET /api/shop/report-requests?eligibility=id1,id2` → `{verdicts}` for the owner's own orders only (ids outside their shop dropped); `GET /api/shop/report-requests` → owner's pending requests; `POST {requestId, decision}` → `decideRequest` with `ownerShopId`.
- `POST /api/shop/orders/report-request` `{shopSlug, phone, orderId}`, public; `applyRateLimit(req, "shop-report-request", 5, 60_000)` per IP plus a second keyed by `last9(phone)`; returns `{requested:true}` or `{error}`.
- Search route: each data order gains `can_report: boolean` = `buyer` verdict eligible AND no request row yet; airtime orders get `can_report:false`. No other new fields.
- [ ] **Step 1:** Failing tests: no token → 401; token for a user owning a different shop → 404 and no filing; buyer route forwards to `createBuyerRequest` and never returns tracking ids; search response for an eligible Kuntanii order has `can_report:true`, for an AgentPortalGH order `false`, and the JSON body contains no `kuntanii` substring.
- [ ] **Step 2:** Run. FAIL. **Step 3:** Implement. **Step 4:** Run. PASS.
- [ ] **Step 5:** Commit `feat(shop): owner report API and buyer report requests`.

### Task 7: Admin UI — Order Payment Status page

**Files:**
- Modify: `app/admin/order-payment-status/page.tsx`
- Create if the row action needs its own component: `components/admin/order-queue/report-not-received-action.tsx`

- [ ] **Step 1:** After queue rows load, call `report-eligibility` for rows with `lastProvider === "kuntanii"` (chunks of 200) and keep a `verdicts` map.
- [ ] **Step 2:** Row action "Report not received" on eligible rows only; confirm dialog, then `report-order`; toast with the reference or error; refresh that verdict.
- [ ] **Step 3:** Selection-bar action "Report not received (N)" counting eligible selected rows only, disabled above 50; calls `report-orders`; shows a summary (filed / failed with reasons).
- [ ] **Step 4:** "Buyer requests (N)" panel from `report-requests` with Confirm / Dismiss → `decide-request`.
- [ ] **Step 5:** `npx tsc --noEmit` clean; headless screenshots at 500px and 1280px. Commit `feat(admin): report not received on the order work queue`.

### Task 8: Shop owner UI — `/dashboard/shop-orders`

**Files:** Modify `app/dashboard/shop-orders/page.tsx`

- [ ] **Step 1:** Fetch verdicts for completed orders via `GET /api/shop/report-requests?eligibility=…`; "Report not received" button on eligible rows → owner POST route; toast; row shows "Reported".
- [ ] **Step 2:** "Buyer requests" section with Confirm / Dismiss.
- [ ] **Step 3:** `lg:` layout places the section beside the list; screenshots at 500px and 1280px. Commit `feat(shop): owner report button and buyer requests`.

### Task 9: Buyer UI — `/shop/[slug]/order-status`

**Files:** Modify `app/shop/[slug]/order-status/page.tsx`

- [ ] **Step 1:** On orders with `can_report`, show "Didn't receive it? Report" → POST `report-request` with the searched phone; on success show "Reported – the shop will check". Copy never names the supplier.
- [ ] **Step 2:** Screenshots at 500px and 1280px. Commit `feat(storefront): buyer report request`.

### Task 10: Verify, review, ship

- [ ] **Step 1:** `npx vitest run lib/kuntanii-report app/api/admin/kuntanii app/api/shop` → all pass; full `npx vitest run` shows only the 9 known order-health failures.
- [ ] **Step 2:** Placeholder-env `next build` passes.
- [ ] **Step 3:** Fresh reviewer (money/supplier gate) on the whole branch; fix findings with failing tests first.
- [ ] **Step 4:** Migration 0207 prod protocol: precheck (table absent) → self-rolling-back dry run via the Management API (`BEGIN; <migration>; <selftest asserts>; ROLLBACK;`) → **owner OK** → apply → verify grants and indexes.
- [ ] **Step 5:** Check origin/main for other sessions' commits, merge, push main; confirm the Vercel deploy is READY and aliased.
- [ ] **Step 6:** Live check with the owner: file ONE backlog order from the work queue and confirm a `kuntanii_not_received_reports` row with a reference; then the remaining 25 (bulk action) from `C:\Users\User2\AppData\Local\Temp\claude\s\660633474535\scratchpad\kuntanii-dryrun-2026-12-04.md`.
- [ ] **Step 7:** Update memory and draft the WhatsApp channel post (Post now / Hold).
