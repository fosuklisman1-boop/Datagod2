"use client"

import { Loader2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

export type BuyerReportRequest = {
  id: string
  shopOrderId: string
  referenceCode: string
  network: string
  volumeGb: number
  phoneLast4: string
  createdAt: string
}

type Props = {
  requests: BuyerReportRequest[]
  /** Id of the request being decided right now, if any. */
  busyId: string | null
  onDecide: (id: string, decision: "confirm" | "dismiss") => void
}

/** Pending "my data did not arrive" requests from shop buyers. Hidden when there are none. */
export function BuyerReportRequests({ requests, busyId, onDecide }: Props) {
  if (requests.length === 0) return null
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Buyer requests ({requests.length})</CardTitle>
        <CardDescription>Buyers who say a completed order never arrived. Confirm files the report with Kuntanii.</CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="grid gap-2 lg:grid-cols-2">
          {requests.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium">
                  {r.referenceCode} <Badge variant="secondary" className="ml-1">{r.network} {r.volumeGb}GB</Badge>
                </p>
                <p className="text-xs text-muted-foreground">
                  Phone ending {r.phoneLast4} · {new Date(r.createdAt).toLocaleString()}
                </p>
              </div>
              <div className="flex gap-2">
                <Button size="sm" disabled={busyId !== null} onClick={() => onDecide(r.id, "confirm")}>
                  {busyId === r.id && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
                  Confirm
                </Button>
                <Button size="sm" variant="outline" disabled={busyId !== null} onClick={() => onDecide(r.id, "dismiss")}>
                  Dismiss
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}
