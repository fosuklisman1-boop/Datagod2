// Pure logic for the storefront buyer "report a missing order" button. The page only wires this up.
// Copy never names the supplier.

export const REPORT_COPY = {
  button: "Didn't receive it? Report",
  busy: "Sending...",
  reported: "Reported – the shop will check",
  genericError: "Something went wrong, please try again",
} as const

export type BuyerReportLocalState = "idle" | "busy" | "reported" | undefined
export type BuyerReportState = "hidden" | "ready" | "busy" | "reported"

export function buyerReportState(
  order: { can_report?: boolean },
  localState: BuyerReportLocalState,
): BuyerReportState {
  if (order.can_report !== true) return "hidden"
  if (localState === "busy") return "busy"
  if (localState === "reported") return "reported"
  return "ready"
}

export type ReportOutcome = { kind: "reported" } | { kind: "error"; message: string }

// 200 = requested now; 409 = already requested earlier. Both show the reported state.
export function outcomeFromResponse(status: number, body: unknown): ReportOutcome {
  if (status === 200 || status === 409) return { kind: "reported" }
  const err = (body as { error?: unknown } | null)?.error
  const message = typeof err === "string" && err.trim() ? err : REPORT_COPY.genericError
  return { kind: "error", message }
}
