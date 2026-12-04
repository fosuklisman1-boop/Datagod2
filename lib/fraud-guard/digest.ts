import type { SupabaseLike } from "@/lib/api-v2/store"

/**
 * Fraud Guard R1 summary + daily digest. Watch mode only: nothing here blocks or changes anything.
 * No PII: the latest-flags list carries rule, subject_table, subject_id, reason and last_seen_at only
 * (never user_id, names, phones, emails or the detail jsonb).
 */

export interface FraudGuardLatest {
  rule: string
  subject_table: string
  subject_id: string
  reason: string
  last_seen_at: string
}

export interface FraudGuardRuleCounts {
  fails: number
  exempt: number
  /** No durable trace, so we cannot tell. Not a fail; opens no case. */
  unknown: number
}

export interface FraudGuardSummary {
  evaluated: number
  byRule: Record<string, FraudGuardRuleCounts>
  latest: FraudGuardLatest[]
}

const LATEST_LIMIT = 50
const PAGE = 1000
const MAX_PAGES = 50

async function readAll(db: SupabaseLike, table: string, columns: string, tsColumn: string, sinceIso: string) {
  const rows: Record<string, unknown>[] = []
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error } = await db
      .from(table)
      .select(columns)
      .gte(tsColumn, sinceIso)
      .order(tsColumn, { ascending: true })
      .order("id", { ascending: true }) // unique tie-breaker: one sweep writes many rows with the same now()
      .range(page * PAGE, page * PAGE + PAGE - 1)
    if (error) throw new Error(`fraud guard summary: ${table} read failed`)
    const batch = (data ?? []) as Record<string, unknown>[]
    rows.push(...batch)
    if (batch.length < PAGE) return rows
  }
  // Cap hit with a full last page: counts would be silently low. Throw so the digest sends nothing and the route 500s.
  throw new Error(`fraud guard summary: ${table} has more than ${MAX_PAGES * PAGE} rows in the window`)
}

/** Throws when a read fails, so callers never present a false all-clear. */
export async function buildFraudGuardSummary(db: SupabaseLike, sinceIso: string): Promise<FraudGuardSummary> {
  const runs = await readAll(db, "fraud_guard_runs", "evaluated", "started_at", sinceIso)
  const events = await readAll(db, "fraud_guard_events", "rule,verdict", "last_seen_at", sinceIso)

  const evaluated = runs.reduce((n, r) => n + (typeof r.evaluated === "number" ? r.evaluated : 0), 0)

  const byRule: Record<string, FraudGuardRuleCounts> = {}
  for (const e of events) {
    const rule = String(e.rule)
    const c = (byRule[rule] ??= { fails: 0, exempt: 0, unknown: 0 })
    if (e.verdict === "fail") c.fails++
    else if (e.verdict === "exempt") c.exempt++
    else if (e.verdict === "unknown") c.unknown++
  }

  const { data, error } = await db
    .from("fraud_guard_events")
    .select("rule,subject_table,subject_id,reason,last_seen_at")
    .eq("verdict", "fail")
    .gte("last_seen_at", sinceIso)
    .order("last_seen_at", { ascending: false })
    .limit(LATEST_LIMIT)
  if (error) throw new Error("fraud guard summary: latest read failed")
  const latest: FraudGuardLatest[] = ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    rule: String(r.rule),
    subject_table: String(r.subject_table),
    subject_id: String(r.subject_id),
    reason: String(r.reason),
    last_seen_at: String(r.last_seen_at),
  }))

  return { evaluated, byRule, latest }
}

export function digestSms(s: FraudGuardSummary, day: string): string {
  const failing = Object.entries(s.byRule).filter(([, c]) => c.fails > 0)
  const totalFails = failing.reduce((n, [, c]) => n + c.fails, 0)
  const list = totalFails > 0 ? ` (${failing.map(([rule, c]) => `${rule} ${c.fails}`).join(", ")})` : ""
  return `Fraud Guard (watch mode) ${day}: ${s.evaluated} row checks, ${totalFails} would have been held${list}. Nothing was blocked. Details: /admin/security`
}

export type DigestNotify = (message: string, type: string, reference?: string, skipEmailFallback?: boolean) => Promise<void>

/** Sends nothing unless digest_enabled is exactly true (a missing or unreadable settings row means no SMS). */
export async function runFraudGuardDigest(db: SupabaseLike, notify: DigestNotify, now: () => number): Promise<boolean> {
  let enabled = false
  let scanOn = false
  try {
    const { data, error } = await db.from("fraud_guard_settings").select("digest_enabled,scan_enabled").eq("id", true).maybeSingle()
    enabled = !error && data?.digest_enabled === true
    scanOn = !error && data?.scan_enabled === true
  } catch {
    enabled = false
  }
  if (!enabled) return false

  const t = now()
  if (!scanOn) {
    // No checks ran, so never say "nothing was blocked" as if they had.
    await notify(`Fraud Guard (watch mode) ${new Date(t).toISOString().slice(0, 10)}: Fraud Guard scan is off, so no checks ran.`, "fraud_guard_digest", undefined, false)
    return true
  }
  const summary = await buildFraudGuardSummary(db, new Date(t - 24 * 60 * 60 * 1000).toISOString())
  await notify(digestSms(summary, new Date(t).toISOString().slice(0, 10)), "fraud_guard_digest", undefined, false)
  return true
}
