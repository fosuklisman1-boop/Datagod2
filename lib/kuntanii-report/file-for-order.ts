import { supabaseAdmin } from "@/lib/supabase"
import { fileNotReceived, type SupabaseLike } from "@/lib/mtn-providers/kuntanii-disputes"
import { loadReportVerdicts, refKey, type ReportActor, type ReportBlock, type ReportRef } from "./eligibility"

export const REPORT_DESCRIPTION = "Customer reports the data bundle was not received."
export const REASON = { admin: "ADMIN_ORDER_PAGE", owner: "SHOP_OWNER", buyer: "BUYER_REQUEST" } as const

export type FileOrderResult =
  | { ok: true; reportReference: string; trackingId: string; warning?: string }
  | { ok: false; status: number; reason: ReportBlock | "filing_failed"; error: string }
export type FileDeps = { db?: SupabaseLike; file?: typeof fileNotReceived; now?: Date }

const MAX_BULK = 50

const BLOCK_MESSAGE: Record<ReportBlock, string> = {
  no_attempt: "This order has no supplier attempt to report.",
  not_kuntanii: "This order was not fulfilled by Kuntanii.",
  not_completed: "The supplier attempt is not marked completed.",
  order_not_completed: "The order is not completed.",
  too_soon: "Please wait at least 15 minutes after completion before reporting.",
  already_reported: "A report has already been filed for this order.",
  report_open: "A report is already open for this order.",
}

type Input = { ref: ReportRef; actor: "admin" | "owner"; actorUserId: string; reasonActor?: ReportActor }

async function fileOne(input: Input, db: SupabaseLike, file: typeof fileNotReceived, now?: Date): Promise<FileOrderResult> {
  const verdict = (await loadReportVerdicts(db, [input.ref], input.actor, now)).get(refKey(input.ref))
  if (!verdict || !verdict.eligible) {
    const reason: ReportBlock = verdict && !verdict.eligible ? verdict.reason : "no_attempt"
    return { ok: false, status: 400, reason, error: BLOCK_MESSAGE[reason] }
  }
  const result = await file({
    trackingId: verdict.trackingId,
    reasonCode: REASON[input.reasonActor ?? input.actor],
    description: REPORT_DESCRIPTION,
    ...(input.actor === "admin" ? { adminUserId: input.actorUserId } : { raisedBy: input.actorUserId }),
  })
  if (!result.ok) return { ok: false, status: result.status, reason: "filing_failed", error: result.error }
  return {
    ok: true,
    reportReference: result.reportReference,
    trackingId: verdict.trackingId,
    ...(result.persisted === false ? { warning: "Report sent to Kuntanii but could not be saved locally." } : {}),
  }
}

export async function fileForOrder(input: Input, deps: FileDeps = {}): Promise<FileOrderResult> {
  return fileOne(input, deps.db ?? (supabaseAdmin as SupabaseLike), deps.file ?? fileNotReceived, deps.now)
}

export async function fileForOrders(
  input: { refs: ReportRef[]; actor: "admin"; actorUserId: string },
  deps: FileDeps = {},
): Promise<Array<{ key: string } & FileOrderResult>> {
  if (input.refs.length > MAX_BULK) throw new RangeError(`At most ${MAX_BULK} orders per request`)
  const db = deps.db ?? (supabaseAdmin as SupabaseLike)
  const file = deps.file ?? fileNotReceived
  const out: Array<{ key: string } & FileOrderResult> = []
  for (const ref of input.refs) {
    let res: FileOrderResult
    try {
      res = await fileOne({ ref, actor: input.actor, actorUserId: input.actorUserId }, db, file, deps.now)
    } catch (e) {
      console.error("[kuntanii-report] bulk filing threw", refKey(ref), e instanceof Error ? e.message : e)
      res = { ok: false, status: 502, reason: "filing_failed", error: e instanceof Error ? e.message : "Filing failed" }
    }
    out.push({ key: refKey(ref), ...res })
  }
  return out
}
