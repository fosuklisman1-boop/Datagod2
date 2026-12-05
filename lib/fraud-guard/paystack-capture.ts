import { raiseSecurityAlert } from "@/lib/security-alerts"

/**
 * Fraud Guard R1: non-sensitive Paystack payment-channel details and dispute notices. Watch only.
 * Everything here runs on the live payment webhook, so every function swallows its own errors (supabase-js returns
 * {error} instead of throwing, so both forms are handled). Stores ONLY the six fields below: never last4, expiry,
 * account name, customer details or authorization_code (a reusable charge token). Logs carry the reference and the
 * error message only, never the payload.
 */

const MAX_LEN = 64

export interface PaymentDetails {
  pay_channel: string | null
  card_type: string | null
  card_bin: string | null
  card_country: string | null
  card_bank: string | null
  card_signature: string | null
}

function clean(v: unknown): string | null {
  if (typeof v !== "string") return null
  const t = v.trim().slice(0, MAX_LEN)
  return t.length ? t : null
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

export function paymentDetailsFromCharge(data: unknown): PaymentDetails {
  const d = obj(data)
  const a = obj(d?.authorization)
  return {
    pay_channel: clean(d?.channel),
    card_type: clean(a?.card_type),
    card_bin: clean(a?.bin),
    card_country: clean(a?.country_code),
    card_bank: clean(a?.bank),
    card_signature: clean(a?.signature),
  }
}

function errMessage(e: unknown): string {
  return String((e as { message?: unknown } | null)?.message ?? e).slice(0, 200)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any

export async function recordPaymentDetails(db: Db, reference: string, data: unknown): Promise<void> {
  try {
    const details = paymentDetailsFromCharge(data)
    if (Object.values(details).every(v => v === null)) return
    const { error } = await db.from("wallet_payments").update(details).eq("reference", reference)
    if (error) console.warn(`[FRAUD-GUARD] payment details not saved for ${reference}: ${errMessage(error)}`)
  } catch (e) {
    console.warn(`[FRAUD-GUARD] payment details not saved for ${reference}: ${errMessage(e)}`)
  }
}

export interface DisputeInfo {
  dispute_id: string
  reference: string | null
  status: string | null
  amount: number | null
  event: string
}

export function disputeFromEvent(evt: unknown): DisputeInfo | null {
  const e = obj(evt)
  const data = obj(e?.data)
  const id = data?.id
  if (id === undefined || id === null || id === "") return null
  const tx = obj(data?.transaction)
  const ref = clean(tx?.reference) ?? clean(data?.transaction_reference)
  const rawAmount = Number(tx?.amount)
  return {
    dispute_id: String(id).slice(0, 128),
    reference: ref,
    status: clean(data?.status),
    amount: tx?.amount !== undefined && tx?.amount !== null && Number.isFinite(rawAmount) ? rawAmount / 100 : null,
    event: typeof e?.event === "string" ? e.event.slice(0, 64) : "charge.dispute",
  }
}

export async function recordDispute(db: Db, d: DisputeInfo): Promise<void> {
  const tag = `dispute ${d.dispute_id}`
  try {
    const { error } = await db.from("payment_disputes").insert({
      gateway: "paystack", dispute_id: d.dispute_id, reference: d.reference, status: d.status, amount: d.amount, event: d.event,
    })
    // A duplicate delivery hits the unique key; that is fine, anything else is just logged.
    if (error && error.code !== "23505") console.warn(`[FRAUD-GUARD] ${tag} not saved: ${errMessage(error)}`)
  } catch (e) {
    console.warn(`[FRAUD-GUARD] ${tag} not saved: ${errMessage(e)}`)
  }

  if (d.reference) {
    try {
      const { data: pay } = await db.from("wallet_payments").select("id, user_id").eq("reference", d.reference).maybeSingle()
      if (pay?.id) {
        // C1 here means "payment disputed", keyed on (wallet_payments, reference); deliberately outside the credit sweep, so it never auto-clears.
        const { error } = await db.rpc("fraud_guard_record", {
          p_rule: "C1", p_table: "wallet_payments", p_id: d.reference, p_user: pay.user_id ?? null,
          p_verdict: "fail", p_reason: "payment disputed", p_detail: { event: d.event, status: d.status },
        })
        if (error) console.warn(`[FRAUD-GUARD] ${tag} not flagged: ${errMessage(error)}`)
      }
    } catch (e) {
      console.warn(`[FRAUD-GUARD] ${tag} not flagged: ${errMessage(e)}`)
    }
  }

  if (d.event === "charge.dispute.create") {
    try {
      await raiseSecurityAlert({
        severity: "high", category: "payment_dispute", title: "Paystack dispute opened",
        detail: { dispute_id: d.dispute_id, reference: d.reference }, dedupeKey: d.dispute_id, dedupeWindowMin: 1440,
      })
    } catch (e) {
      console.warn(`[FRAUD-GUARD] ${tag} alert failed: ${errMessage(e)}`)
    }
  }
}
