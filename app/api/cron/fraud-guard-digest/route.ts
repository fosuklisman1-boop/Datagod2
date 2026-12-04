// Fraud Guard R1 daily digest (06:00, cron-job.org). Sends one SMS to admins; sends nothing while digest_enabled is off.
// Report only: it never pauses, blocks or revokes anything.
import { backgroundCron } from "@/lib/cron-background"
import { getAdminClient } from "@/lib/api-v2/store"
import { notifyAdmins } from "@/lib/sms-service"
import { runFraudGuardDigest } from "@/lib/fraud-guard/digest"

export const dynamic = "force-dynamic"
export const maxDuration = 60

export const GET = backgroundCron("fraud-guard-digest", async () => {
  await runFraudGuardDigest(getAdminClient(), notifyAdmins, () => Date.now())
})
