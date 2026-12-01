/**
 * Cron watchdog. cron-job.org switches a job off by itself after repeated failures (its FAQ: "e.g. when it
 * subsequently fails more than 25 times") and has no setting to stop that. On 2026-11-30 a ~2 h TLS-connect
 * outage between cron-job.org and Vercel switched off 34 jobs (queue drain, SMS, provider syncs...) for ~13 h.
 *
 * This runs on VERCEL cron (vercel.json), never on cron-job.org, and turns back on any dg: job that:
 *   - is disabled,
 *   - last ran with a failure status (2-9). A job switched off while healthy (1) or that never ran (0) stays off,
 *   - is not a path Vercel already runs (vercel.json; checked on both the title and the URL). Those exist on
 *     cron-job.org only as disabled copies, and running them twice is unsafe (payments, withdrawals, refunds),
 *   - is not in CRON_WATCHDOG_SKIP (comma-separated paths an admin switched off on purpose while failing).
 * cron-job.org allows ~100 API calls/day: one list per run + at most MAX_REENABLES_PER_RUN PATCHes, fulfilment
 * jobs first. Every 3 h that is at most 8 x 11 = 88 calls/day even if an outage keeps re-disabling everything.
 */
import type { ExistingJob } from "./plan"
import { TITLE_PREFIX } from "./jobs"

const FAILURE_STATUSES = new Set([2, 3, 4, 5, 6, 7, 8, 9])
export const MAX_REENABLES_PER_RUN = 10
const WATCHDOG_PATH = "/api/cron/cron-watchdog"
const FULFILMENT_PREFIXES = ["/api/cron/drain-fulfillment-queue", "/api/cron/sync-", "/api/cron/auto-fulfil"]

export function vercelHostedPaths(cfg: { crons?: { path: string }[] }): Set<string> {
  return new Set((cfg.crons ?? []).map((c) => c.path))
}

export function parseSkipList(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(",").map((s) => s.trim()).filter(Boolean))
}

function urlPath(url: string): string | null {
  try {
    return new URL(url).pathname
  } catch {
    return null
  }
}

const titlePath = (j: ExistingJob) => j.title.slice(TITLE_PREFIX.length).trim()
const isFulfilment = (j: ExistingJob) => FULFILMENT_PREFIXES.some((p) => titlePath(j).startsWith(p))

export function jobsToReEnable(jobs: ExistingJob[], vercelPaths: Set<string>, skip: Set<string> = new Set()): ExistingJob[] {
  const keepOff = (p: string | null) => p !== null && (vercelPaths.has(p) || skip.has(p))
  return jobs
    .filter(
      (j) =>
        j.title.startsWith(TITLE_PREFIX) &&
        !j.enabled &&
        j.lastStatus !== undefined &&
        FAILURE_STATUSES.has(j.lastStatus) &&
        !keepOff(titlePath(j)) &&
        !keepOff(urlPath(j.url)),
    )
    .sort((a, b) => Number(isFulfilment(b)) - Number(isFulfilment(a)))
}

type Alert = {
  severity: "critical" | "high" | "info"
  category: string
  title: string
  detail?: Record<string, any>
  source?: string
  dedupeKey?: string
  dedupeWindowMin?: number
}

export type WatchdogDeps = {
  client: {
    listJobs(): Promise<ExistingJob[]>
    updateJob(jobId: number, payload: object): Promise<void>
  }
  raiseAlert(a: Alert): Promise<boolean>
  vercelPaths: Set<string>
  skip?: Set<string>
}

export type WatchdogResult = {
  ok: boolean
  checked: number
  reEnabled: string[]
  failed: string[]
  deferred: number
  error?: string
}

async function safeAlert(deps: WatchdogDeps, a: Alert): Promise<void> {
  try {
    await deps.raiseAlert({ source: "cron-watchdog", ...a })
  } catch (e) {
    console.error("[CRON-WATCHDOG] alert failed:", e instanceof Error ? e.message : String(e))
  }
}

export async function runCronWatchdog(deps: WatchdogDeps): Promise<WatchdogResult> {
  const empty = { checked: 0, reEnabled: [], failed: [], deferred: 0 }
  // Fail closed: without the Vercel list every disabled money-job copy would qualify.
  if (deps.vercelPaths.size === 0 || !deps.vercelPaths.has(WATCHDOG_PATH)) {
    const error = "vercel.json cron list missing or incomplete; refusing to run"
    await safeAlert(deps, { severity: "high", category: "cron_watchdog", title: "Cron watchdog refused to run", detail: { error }, dedupeKey: "bad-config", dedupeWindowMin: 12 * 60 })
    return { ok: false, ...empty, error }
  }

  let jobs: ExistingJob[]
  try {
    jobs = await deps.client.listJobs()
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    await safeAlert(deps, {
      severity: "high",
      category: "cron_watchdog",
      title: "Cron watchdog could not read cron-job.org jobs",
      detail: { error },
      dedupeKey: "list-failed",
      dedupeWindowMin: 12 * 60,
    })
    return { ok: false, ...empty, error }
  }

  const candidates = jobsToReEnable(jobs, deps.vercelPaths, deps.skip)
  const batch = candidates.slice(0, MAX_REENABLES_PER_RUN)
  const deferred = candidates.length - batch.length
  const reEnabled: string[] = []
  const failed: string[] = []
  for (const j of batch) {
    try {
      await deps.client.updateJob(j.jobId, { job: { enabled: true } })
      reEnabled.push(j.title)
    } catch (e) {
      failed.push(`${j.title}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  if (batch.length) {
    const names = batch.map((j) => j.title).sort()
    await safeAlert(deps, {
      severity: "high",
      category: "cron_watchdog",
      title: `cron-job.org switched off ${candidates.length} cron job(s); watchdog re-enabled ${reEnabled.length}`,
      detail: { reEnabled, failed, deferred },
      dedupeKey: `reenabled:${names.join(",")}`,
      dedupeWindowMin: 6 * 60,
    })
  }
  return { ok: failed.length === 0, checked: jobs.length, reEnabled, failed, deferred }
}
