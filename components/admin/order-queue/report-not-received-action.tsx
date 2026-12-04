"use client"

import { useState } from "react"
import { AlertCircle, CheckCircle, FileWarning, Loader2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"

type RowActionProps = {
  /** Shown in the confirm dialog so the admin knows which order this is. */
  orderLabel: string
  /** Files the report. Resolves when done (the page shows the toast). */
  onReport: () => Promise<void>
}

/** Row button + confirm dialog. Rendered only for rows the server judged eligible. */
export function ReportNotReceivedAction({ orderLabel, onReport }: RowActionProps) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  const confirm = async () => {
    setBusy(true)
    try {
      await onReport()
    } finally {
      setBusy(false)
      setOpen(false)
    }
  }

  return (
    <>
      <Button size="sm" variant="outline" className="text-xs h-7 gap-1" onClick={() => setOpen(true)}>
        <FileWarning className="w-3 h-3" />
        Report not received
      </Button>
      <Dialog open={open} onOpenChange={(o) => { if (!busy) setOpen(o) }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Report not received</DialogTitle>
            <DialogDescription>
              This tells Kuntanii that {orderLabel} showed completed but the data was not received. It can only be filed once.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="outline" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
            <Button onClick={confirm} disabled={busy}>
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Report not received
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

export type BulkReportSummaryData = {
  filed: number
  failed: { key: string; reason: string; error: string }[]
}

/** Result of a bulk report: how many were filed and why the rest were not. */
export function BulkReportSummary({ summary, onDismiss }: { summary: BulkReportSummaryData; onDismiss: () => void }) {
  return (
    <Card className="border-primary/30">
      <CardContent className="space-y-2 pt-4 pb-3">
        <div className="flex items-start justify-between gap-2">
          <p className="flex items-center gap-2 text-sm font-medium">
            <CheckCircle className="h-4 w-4 text-success" />
            {summary.filed} report{summary.filed === 1 ? "" : "s"} filed
            {summary.failed.length > 0 && ` · ${summary.failed.length} not filed`}
          </p>
          <Button size="sm" variant="ghost" className="h-7 px-2" onClick={onDismiss} aria-label="Dismiss summary">
            <X className="h-4 w-4" />
          </Button>
        </div>
        {summary.failed.length > 0 && (
          <ul className="space-y-1 text-xs text-muted-foreground lg:columns-2">
            {summary.failed.map((f) => (
              <li key={f.key} className="flex items-start gap-1.5 break-words">
                <AlertCircle className="mt-0.5 h-3 w-3 shrink-0 text-destructive" />
                <span>
                  <span className="font-mono">{f.key.split(":")[1]?.slice(0, 8) ?? f.key}</span> — {f.error}
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}
