import { NextRequest, NextResponse } from "next/server"
import { verifyCronAuth } from "@/lib/cron-auth"
import { createClient } from "@/lib/cron-migration/cronjob-api"
import { parseSkipList, runCronWatchdog, vercelHostedPaths } from "@/lib/cron-migration/watchdog"
import { raiseSecurityAlert } from "@/lib/security-alerts"
import vercelConfig from "@/vercel.json"

// Runs on Vercel cron (vercel.json), every 3 hours. Turns back on dg: jobs that cron-job.org switched off
// after repeated failures. All logic + rules: lib/cron-migration/watchdog.ts.
export async function GET(request: NextRequest) {
  const { authorized, errorResponse } = verifyCronAuth(request)
  if (!authorized) return errorResponse!

  const apiKey = process.env.CRONJOB_API_KEY
  if (!apiKey) {
    console.error("[CRON-WATCHDOG] CRONJOB_API_KEY is not set")
    return NextResponse.json({ ok: false, error: "CRONJOB_API_KEY not set" }, { status: 500 })
  }

  const result = await runCronWatchdog({
    client: createClient(apiKey),
    raiseAlert: raiseSecurityAlert,
    vercelPaths: vercelHostedPaths(vercelConfig),
    // Paths an admin switched off on purpose while they were failing; the watchdog leaves these alone.
    skip: parseSkipList(process.env.CRON_WATCHDOG_SKIP),
  })
  console.log("[CRON-WATCHDOG] run:", JSON.stringify(result))
  return NextResponse.json(result, { status: result.ok ? 200 : 500 })
}
