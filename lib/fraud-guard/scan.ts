import type { SupabaseLike } from "@/lib/api-v2/store"

/**
 * Hourly watch sweep (Fraud Guard R1). Calls the SQL evaluators page by page, one run row per source. Report only:
 * the evaluators write events, nothing here pauses or blocks anything. Errors are fail-open and isolated per source.
 */

export const FRAUD_GUARD_SOURCES: readonly string[] = [
  "orders",
  "shop_orders",
  "api_orders",
  "ussd_orders",
  "ussd_shop_orders",
  "hubtel_data_orders",
  "airtime_orders",
  "hubtel_bill_orders",
  "results_checker_orders",
  "afa_orders",
  "ussd_afa_orders",
  "ussd_shop_token_purchases",
  "user_subscriptions",
  "credits",
]

export type FraudGuardClient = SupabaseLike & {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message?: string } | null }>
}

export interface SweepResult {
  source: string
  evaluated: number
  fails: number
  exempt: number
  error?: string
}

const PAGE_LIMIT = 300
const ERROR_MAX = 500

interface Page {
  evaluated?: number
  fails?: number
  exempt?: number
  next_ts?: string | null
  next_id?: string | null
  done?: boolean
}

function errText(e: unknown): string {
  const m = e instanceof Error ? e.message : typeof e === "object" && e && "message" in e ? String((e as { message?: unknown }).message) : String(e)
  return m.slice(0, ERROR_MAX)
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0)

/** Runs one source (or roles, which has no cursor) and records its run row. Never throws. */
async function runSource(
  db: FraudGuardClient,
  source: string,
  budget: { spent(): boolean },
  call: (cursor: { ts: string | null; id: string | null }) => PromiseLike<{ data: unknown; error: { message?: string } | null }>,
  paged: boolean
): Promise<SweepResult> {
  const total: SweepResult = { source, evaluated: 0, fails: 0, exempt: 0 }
  let runId: number | null = null
  try {
    const ins = await db.from("fraud_guard_runs").insert({ source }).select("id").single()
    runId = ins?.data?.id ?? null
  } catch {
    runId = null // a lost run row must not stop the scan
  }

  let cursor = { ts: null as string | null, id: null as string | null }
  try {
    for (;;) {
      if (budget.spent()) break
      const res = await call(cursor)
      if (res.error) throw new Error(res.error.message ?? "rpc error")
      const p = (res.data ?? {}) as Page
      total.evaluated += num(p.evaluated)
      total.fails += num(p.fails)
      total.exempt += num(p.exempt)
      if (!paged || p.done !== false) break
      cursor = { ts: p.next_ts ?? null, id: p.next_id ?? null }
    }
  } catch (e) {
    total.error = errText(e)
  }

  if (runId != null) {
    try {
      await db
        .from("fraud_guard_runs")
        .update({
          finished_at: new Date().toISOString(),
          evaluated: total.evaluated,
          fails: total.fails,
          exempt: total.exempt,
          error: total.error ?? null,
        })
        .eq("id", runId)
    } catch {
      // best effort
    }
  }
  return total
}

/**
 * Returns [] when scan_enabled is false (or the settings row cannot be read): no RPC calls, no run rows.
 * The budget is checked before every RPC; once spent, the current source stops with its partial totals and the
 * remaining sources (and roles) are skipped until the next hourly run, so the cron stays inside maxDuration.
 */
export async function runFraudGuardSweep(db: FraudGuardClient, now: () => number, budgetMs = 50_000): Promise<SweepResult[]> {
  let enabled = false
  try {
    const { data, error } = await db.from("fraud_guard_settings").select("scan_enabled").eq("id", true).maybeSingle()
    enabled = !error && data?.scan_enabled === true
  } catch {
    enabled = false
  }
  if (!enabled) return []

  const startedAt = now()
  const budget = { spent: () => now() - startedAt >= budgetMs }
  const out: SweepResult[] = []

  for (const source of FRAUD_GUARD_SOURCES) {
    if (budget.spent()) return out
    out.push(
      await runSource(
        db,
        source,
        budget,
        (c) => db.rpc(`fraud_guard_eval_${source}`, { p_after_ts: c.ts, p_after_id: c.id, p_limit: PAGE_LIMIT }),
        true
      )
    )
  }
  // Roles is a queue processor with no cursor; run it once, only if budget is left.
  if (!budget.spent()) {
    out.push(await runSource(db, "roles", budget, () => db.rpc("fraud_guard_eval_roles", { p_limit: PAGE_LIMIT }), false))
  }
  return out
}
