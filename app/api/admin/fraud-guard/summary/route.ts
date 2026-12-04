import { NextRequest, NextResponse } from "next/server"
import { verifyAdminAccess } from "@/lib/admin-auth"
import { getAdminClient } from "@/lib/api-v2/store"
import { buildFraudGuardSummary } from "@/lib/fraud-guard/digest"

export const dynamic = "force-dynamic"

/**
 * GET /api/admin/fraud-guard/summary?days=1..14
 *   -> Fraud Guard watch-mode counts per rule and the latest flags (admin only, read-only, no PII).
 */
export async function GET(request: NextRequest) {
  const auth = await verifyAdminAccess(request)
  if (!auth.isAdmin) return auth.errorResponse!

  const raw = new URL(request.url).searchParams.get("days")
  const days = raw === null ? 1 : /^\d+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isInteger(days) || days < 1 || days > 14) {
    return NextResponse.json({ error: "days must be a whole number from 1 to 14" }, { status: 400 })
  }

  try {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
    return NextResponse.json(await buildFraudGuardSummary(getAdminClient(), since))
  } catch {
    return NextResponse.json({ error: "Failed to load the Fraud Guard summary" }, { status: 500 })
  }
}
