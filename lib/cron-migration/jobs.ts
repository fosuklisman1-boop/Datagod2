import { cronToSchedule, type JobSchedule } from "./schedule"

export type Batch = "A" | "B" | "C"

export type JobSpec = {
  path: string
  cron: string
  title: string
  url: string
  schedule: JobSchedule
  batch: Batch
  /** Money / order-fulfillment / provider-status jobs: moved last, one at a time, failure-alerted. */
  fulfillment: boolean
}

/** Prefix that marks a cron-job.org job as owned by this migration script. */
export const TITLE_PREFIX = "dg:"

const P = "/api/cron/"

// Batch A: daily / hourly / every-5-minutes-or-slower, non-fulfillment.
const BATCH_A = new Set(
  [
    "check-subscription-expiry",
    "check-subscriptions",
    "mtn-whitelist-retry",
    "mtn-blocked-recheck", // daily; re-running is harmless (selects only due rows, guarded status updates)
    "sms-kyc-purge",
    "release-held-mtn-orders",
    "sms-senderid-poll",
    "check-mtn-balance",
    "sms-contact-verify",
    "sms-delivery-sync",
    "expire-stale-airtime",
    "leaderboard-refresh",
    "sub-agent-price-reminders", // overlap-safe: each reminder stage is claimed atomically before sending
    "delete-old-complaints", // daily 90-day retention sweep; re-running is harmless (selects only expired rows)
    "ai-conversations-retention", // daily 30-day transcript sweep; re-running is harmless (selects only expired rows)
    "phone-login-retention", // daily; deletes rows past their cutoff; re-running is harmless
    "fraud-guard-scan", // hourly; report-only (writes fraud events + run rows); overlap-safe: events are UNIQUE per rule/subject; no-op while scan_enabled is off
    "fraud-guard-digest", // daily 06:00; report-only (one admin SMS); a duplicate run only repeats the SMS; no-op while digest_enabled is off
    "api-v2-risk", // every 5 min; report-only (alerts admins); overlap-safe: UNIQUE alert buckets, notify only inserted rows; no-op while alerts are off
    "api-v2-balance-alerts", // every 15 min; developer low-balance notices; overlap-safe: the scan disarms rows under ordered row locks (once per crossing)
    "api-v2-log-retention", // daily; deletes api_v2_logs rows older than 25 months (max 5000 per call); re-running is harmless
  ].map((n) => P + n),
)

// Batch B: every 1-2 minutes, non-fulfillment.
const BATCH_B = new Set(
  [
    "run-ai-tasks",
    "drain-broadcasts",
    "wa-delivery-notify",
    "sms-pending-credits",
    "sms-send-drain",
    "sms-scheduled",
    "sms-hubtel-dlr",
    "security-alerts",
    "phone-verify",
    "api-v2-stuck", // report-only: alerts admins, never changes rows
    "text-to-buy-notify", // overlap-safe: every notice is recorded with a guarded update before it is sent
    "api-v2-webhooks", // every minute; overlap-safe: scan under an advisory lock, claims leased with SKIP LOCKED; no-op while the switch is off
  ].map((n) => P + n),
)

// Batch C (fulfillment): provider status syncs + money jobs.
const C_PREFIXES = [
  P + "sync-mtn-status",
  P + "sync-afa-status",
  P + "sync-codecraft-status",
  P + "sync-digiwapy",
]
const C_EXACT = new Set(
  [
    "hubtel-callbacks",
    "hubtel-status-check",
    "hubtel-cs-status-check",
    "verify-pending-payments",
    "withdrawals-status-check",
    "drain-fulfillment-queue",
    "auto-fulfil-pending", // only inserts queue rows; overlapping runs cannot both queue one order (0191 unique index)
    "reconcile-paystack-refunds",
    "expire-stale-bot-orders",
    "hubtel-payments-sweep", // confirms + fulfils Hubtel collections; overlap-safe via the atomic claim (0152)
    "mtn-strict-recheck", // releases/expires strict MTN holds; overlap-safe: only the guarded held_registration claim winner dispatches
  ].map((n) => P + n),
)

function classify(path: string): { batch: Batch; fulfillment: boolean } {
  if (C_EXACT.has(path) || C_PREFIXES.some((p) => path === p || path.startsWith(p + "/"))) {
    return { batch: "C", fulfillment: true }
  }
  if (BATCH_A.has(path)) return { batch: "A", fulfillment: false }
  if (BATCH_B.has(path)) return { batch: "B", fulfillment: false }
  throw new Error(`unclassified cron path: ${path} (add it to a batch in lib/cron-migration/jobs.ts)`)
}

export function buildJobSpecs(
  vercelCrons: { path: string; schedule: string }[],
  host: string,
): JobSpec[] {
  return vercelCrons.map((c) => ({
    path: c.path,
    cron: c.schedule,
    title: TITLE_PREFIX + c.path,
    url: host.replace(/\/+$/, "") + c.path,
    schedule: cronToSchedule(c.schedule),
    ...classify(c.path),
  }))
}

/** Body for PUT /jobs (create) and, minus nothing, PATCH /jobs/{id} (update). Jobs are created DISABLED. */
export function toCreatePayload(spec: JobSpec, cronSecret: string): object {
  const job: Record<string, unknown> = {
    url: spec.url,
    title: spec.title,
    enabled: false,
    saveResponses: false,
    requestMethod: 0, // GET
    schedule: { ...spec.schedule, expiresAt: 0 },
    extendedData: { headers: { Authorization: `Bearer ${cronSecret}` } },
  }
  if (spec.fulfillment) {
    job.notification = { onFailure: true, onFailureCount: 3 }
  }
  return { job }
}

export function redactSecret(text: string, secret: string): string {
  if (!secret) return text
  return text.split(secret).join("[REDACTED]")
}
