"use client"

import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Loader2 } from "lucide-react"

interface Props {
  reported: boolean
  busy: boolean
  onReport: () => void
}

export function ReportNotReceivedButton({ reported, busy, onReport }: Props) {
  if (reported) {
    return <Badge className="bg-muted text-muted-foreground">Reported</Badge>
  }
  return (
    <Button type="button" variant="outline" size="sm" className="h-7 rounded-full px-3 text-xs" onClick={onReport} disabled={busy}>
      {busy && <Loader2 className="h-3 w-3 animate-spin" />}
      Report not received
    </Button>
  )
}
