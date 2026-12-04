// Fraud Guard R1 watch sweep: hourly (cron-job.org). Does nothing while scan_enabled is off (the sweep returns []).
// Report only: it never pauses, blocks or revokes anything.
import { backgroundCron } from "@/lib/cron-background"
import { getAdminClient } from "@/lib/api-v2/store"
import { runFraudGuardSweep, type FraudGuardClient } from "@/lib/fraud-guard/scan"

export const dynamic = "force-dynamic"
export const maxDuration = 60

export const GET = backgroundCron("fraud-guard-scan", async () => {
  await runFraudGuardSweep(getAdminClient() as unknown as FraudGuardClient, () => Date.now())
})
