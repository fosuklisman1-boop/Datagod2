"use client"

import { useCallback, useEffect, useState } from "react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { supabase } from "@/lib/supabase"
import { Button } from "@/components/ui/button"
import { Loader2, ShieldCheck } from "lucide-react"
import type { FraudGuardSummary } from "@/lib/fraud-guard/digest"

/** Read-only. Watch mode: nothing here blocks or changes anything. */
export function FraudGuardPanel() {
  const [summary, setSummary] = useState<FraudGuardSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setFailed(false)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch("/api/admin/fraud-guard/summary?days=1", {
        headers: { Authorization: `Bearer ${session?.access_token || ""}` },
      })
      if (!res.ok) throw new Error("load failed")
      setSummary(await res.json())
    } catch {
      setSummary(null)
      setFailed(true)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const rules = summary ? Object.entries(summary.byRule).sort(([a], [b]) => a.localeCompare(b)) : []

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-primary" /> Fraud Guard: watch mode
        </CardTitle>
        <p className="text-xs text-muted-foreground">Last 24 hours. Nothing is blocked; flags are for review only.</p>
      </CardHeader>
      <CardContent className="pt-0">
        {loading ? (
          <div className="flex justify-center p-6"><Loader2 className="w-5 h-5 animate-spin" /></div>
        ) : failed || !summary ? (
          <div className="flex flex-col items-center gap-3 p-6 text-center">
            <p className="text-sm text-muted-foreground">Could not load Fraud Guard</p>
            <Button variant="outline" size="sm" onClick={load}>Retry</Button>
          </div>
        ) : (
          <div className="grid gap-6 lg:grid-cols-2">
            <div>
              <div className="rounded-md border p-3 mb-3">
                <div className="text-xl font-semibold text-primary">{summary.evaluated}</div>
                <div className="text-xs text-muted-foreground">Row checks</div>
              </div>
              {rules.length === 0 ? (
                <p className="text-sm text-muted-foreground">No flags in this period.</p>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  {rules.map(([rule, c]) => (
                    <div key={rule} className="rounded-md border p-3">
                      <div className="text-sm font-medium">{rule}</div>
                      <div className="text-xl font-semibold text-primary">{c.fails}</div>
                      <div className="text-xs text-muted-foreground">
                        flagged, {c.exempt} exempt, {c.unknown} unclear
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="min-w-0">
              <p className="text-xs text-muted-foreground mb-2">Latest flags</p>
              {summary.latest.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nothing flagged.</p>
              ) : (
                <div className="overflow-x-auto max-h-80 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-left text-muted-foreground border-b">
                        <th className="py-1 pr-3 font-medium">Rule</th>
                        <th className="py-1 pr-3 font-medium">Product</th>
                        <th className="py-1 pr-3 font-medium">ID</th>
                        <th className="py-1 pr-3 font-medium">Reason</th>
                        <th className="py-1 font-medium">Time</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.latest.map((f) => (
                        <tr key={`${f.rule}:${f.subject_table}:${f.subject_id}`} className="border-b last:border-0 align-top">
                          <td className="py-1 pr-3 font-medium">{f.rule}</td>
                          <td className="py-1 pr-3 whitespace-nowrap">{f.subject_table}</td>
                          <td className="py-1 pr-3 font-mono break-all">{f.subject_id}</td>
                          <td className="py-1 pr-3">{f.reason}</td>
                          <td className="py-1 whitespace-nowrap">{new Date(f.last_seen_at).toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
