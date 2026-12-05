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

type Cursor = { ts: string | null; id: string | null }

/** Records one run row (used for errors that belong to no single source, such as an unreadable cursor table). Never throws. */
async function recordRunError(db: FraudGuardClient, source: string, error: string): Promise<void> {
  try {
    const ins = await db.from("fraud_guard_runs").insert({ source }).select("id").single()
    const id = ins?.data?.id
    if (id != null) await db.from("fraud_guard_runs").update({ finished_at: new Date().toISOString(), error }).eq("id", id)
  } catch {
    // best effort
  }
}

/** Saved cursors by source. A read failure fails open (everything starts from NULL) and is recorded as a run error. */
async function readCursors(db: FraudGuardClient): Promise<Map<string, Cursor>> {
  const out = new Map<string, Cursor>()
  try {
    const res = await db.from("fraud_guard_cursors").select("source,after_ts,after_id")
    if (res.error) throw new Error(`cursor read: ${res.error.message ?? "error"}`)
    for (const r of (res.data ?? []) as Array<{ source?: string; after_ts?: string | null; after_id?: string | null }>) {
      if (typeof r.source === "string") out.set(r.source, { ts: r.after_ts ?? null, id: r.after_id ?? null })
    }
  } catch (e) {
    out.clear()
    await recordRunError(db, "cursors", errText(e))
  }
  return out
}

/** Saves a source's cursor (NULL/NULL = the window starts again). Returns an error text, never throws. */
async function saveCursor(db: FraudGuardClient, source: string, c: Cursor): Promise<string | null> {
  try {
    const res = await db
      .from("fraud_guard_cursors")
      .upsert({ source, after_ts: c.ts, after_id: c.id, updated_at: new Date().toISOString() }, { onConflict: "source" })
    return res?.error ? `cursor write: ${res.error.message ?? "error"}`.slice(0, ERROR_MAX) : null
  } catch (e) {
    return `cursor write: ${errText(e)}`.slice(0, ERROR_MAX)
  }
}

/**
 * Runs one source and records its run row. Never throws. Always runs at least one page (unless the whole budget is
 * spent), then keeps paging while the source says done=false and its time slice lasts. A cursored source resumes from
 * `start` and saves its cursor after every page (NULL once done); roles has no cursor.
 */
async function runSource(
  db: FraudGuardClient,
  source: string,
  budget: { spent(): boolean },
  sliceOver: () => boolean,
  call: (cursor: Cursor) => PromiseLike<{ data: unknown; error: { message?: string } | null }>,
  cursored: boolean,
  start: Cursor
): Promise<SweepResult> {
  const total: SweepResult = { source, evaluated: 0, fails: 0, exempt: 0 }
  let runId: number | null = null
  try {
    const ins = await db.from("fraud_guard_runs").insert({ source }).select("id").single()
    runId = ins?.data?.id ?? null
  } catch {
    runId = null // a lost run row must not stop the scan
  }

  let cursor = start
  let cursorError: string | null = null
  try {
    for (let pages = 0; ; pages++) {
      if (budget.spent()) break
      if (pages > 0 && sliceOver()) break
      const res = await call(cursor)
      if (res.error) throw new Error(res.error.message ?? "rpc error")
      const p = (res.data ?? {}) as Page
      total.evaluated += num(p.evaluated)
      total.fails += num(p.fails)
      total.exempt += num(p.exempt)
      const done = p.done !== false
      cursor = done ? { ts: null, id: null } : { ts: p.next_ts ?? null, id: p.next_id ?? null }
      if (cursored) cursorError = (await saveCursor(db, source, cursor)) ?? cursorError
      if (done) break
    }
  } catch (e) {
    total.error = errText(e)
  }
  if (cursorError && !total.error) total.error = cursorError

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
 * Each source gets a fair time slice (remaining budget / sources remaining, at least one page) and resumes from its
 * saved cursor, so a slow source cannot starve the later ones and the window is covered across runs. The whole budget is
 * checked before every RPC; once spent, the remaining sources are skipped until the next hourly run (maxDuration safety).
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

  const cursors = await readCursors(db)
  const names = [...FRAUD_GUARD_SOURCES, "roles"]

  for (let i = 0; i < names.length; i++) {
    if (budget.spent()) return out
    const source = names[i]
    // Fair slice: what is left of the budget divided by the sources still to run, so a slow source cannot starve the rest.
    const sliceEnd = now() + Math.max(0, budgetMs - (now() - startedAt)) / (names.length - i)
    const sliceOver = () => now() >= sliceEnd
    if (source === "roles") {
      out.push(await runSource(db, source, budget, sliceOver, () => db.rpc("fraud_guard_eval_roles", { p_limit: PAGE_LIMIT }), false, { ts: null, id: null }))
    } else {
      out.push(
        await runSource(
          db,
          source,
          budget,
          sliceOver,
          (c) => db.rpc(`fraud_guard_eval_${source}`, { p_after_ts: c.ts, p_after_id: c.id, p_limit: PAGE_LIMIT }),
          true,
          cursors.get(source) ?? { ts: null, id: null }
        )
      )
    }
  }
  return out
}
