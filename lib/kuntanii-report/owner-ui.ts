import { chunk, ELIGIBILITY_CHUNK } from "./admin-ui"

export { chunk, ELIGIBILITY_CHUNK }
/** What the owner route returns per order: no reason codes, just whether a report already exists. */
export type Verdict = { eligible: boolean; reported?: boolean }

type OrderLite = { id: string; type: string; status: string }

/** Ids of completed data orders (only shop_orders can be reported), deduped. */
export function completedOrderIds(orders: OrderLite[]): string[] {
  const ids = new Set<string>()
  for (const o of orders) if (o.type === "data" && o.status === "completed") ids.add(o.id)
  return [...ids]
}

/** The owner eligibility route keys verdicts by the plain order id; a "shop:<id>" key is also accepted. */
export function verdictFor(verdicts: Record<string, Verdict>, orderId: string): Verdict | undefined {
  return verdicts[orderId] ?? verdicts[`shop:${orderId}`]
}

/** True when a report is already open or was filed for this order. */
export function isReported(v: Verdict | undefined): boolean {
  return v?.eligible === false && v.reported === true
}

export function reportFailureMessage(body: { error?: string } | null | undefined, status: number): string {
  if (body?.error) return body.error
  if (status === 429) return "Too many requests, please slow down"
  return "Something went wrong, please try again"
}
