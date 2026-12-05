// Shop owners are customers: nothing they see may name the supplier or carry internal text.
export const OWNER_COPY = {
  blocked: "This order can't be reported.",
  already: "Already reported.",
  retry: "Could not file the report. Please try again later.",
  reported: "Reported.",
} as const

const BLOCKS = new Set(["not_kuntanii", "not_completed", "order_not_completed", "too_soon", "no_attempt"])
const ALREADY = new Set(["already_reported", "report_open"])

export type OwnerCopy = { status: number; message: string }

/** Maps any filing outcome to owner-safe text and an owner-safe status. */
export function ownerCopy(res: { ok: true } | { ok: false; status: number; reason?: string }): OwnerCopy {
  if (res.ok) return { status: 200, message: OWNER_COPY.reported }
  if (res.reason && BLOCKS.has(res.reason)) return { status: 400, message: OWNER_COPY.blocked }
  if (res.reason && ALREADY.has(res.reason)) return { status: 400, message: OWNER_COPY.already }
  return { status: 502, message: OWNER_COPY.retry }
}
