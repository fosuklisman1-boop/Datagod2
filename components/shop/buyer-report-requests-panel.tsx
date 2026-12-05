"use client"

import { Button } from "@/components/ui/button"

export interface BuyerReportRequest {
  id: string
  shopOrderId: string
  referenceCode: string
  network: string
  volumeGb: number | string
  phoneLast4: string
  createdAt: string
}

interface Props {
  requests: BuyerReportRequest[]
  busyId: string | null
  onDecide: (requestId: string, decision: "confirm" | "dismiss") => void
}

export function BuyerReportRequestsPanel({ requests, busyId, onDecide }: Props) {
  if (requests.length === 0) return null
  return (
    <div className="rounded-2xl border border-white/60 dark:border-white/5 bg-card p-4 sm:p-5 clay">
      <p className="text-sm font-bold text-foreground">Buyer requests ({requests.length})</p>
      <p className="mt-1 text-xs text-muted-foreground">These buyers said they didn&apos;t receive their order.</p>
      <div className="mt-3 space-y-2">
        {requests.map((r) => (
          <div key={r.id} className="rounded-2xl border border-border bg-muted/30 p-3">
            <p className="text-sm font-semibold text-foreground">{r.network} {r.volumeGb}GB</p>
            <p className="text-xs text-muted-foreground">
              {r.referenceCode} · phone ending {r.phoneLast4} · {new Date(r.createdAt).toLocaleDateString()}
            </p>
            <div className="mt-2 flex gap-2">
              <Button type="button" size="sm" className="h-7 rounded-full px-3 text-xs" disabled={busyId === r.id} onClick={() => onDecide(r.id, "confirm")}>
                Confirm
              </Button>
              <Button type="button" size="sm" variant="outline" className="h-7 rounded-full px-3 text-xs" disabled={busyId === r.id} onClick={() => onDecide(r.id, "dismiss")}>
                Dismiss
              </Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
