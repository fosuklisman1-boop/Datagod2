import { describe, it, expect, vi } from "vitest"
import { jobsToReEnable, runCronWatchdog, vercelHostedPaths, parseSkipList, MAX_REENABLES_PER_RUN } from "./watchdog"
import type { ExistingJob } from "./plan"
import vercelConfig from "../../vercel.json"

const job = (over: Partial<ExistingJob>): ExistingJob => ({
  jobId: 1, title: "dg:/api/cron/sms-send-drain", url: "https://www.datagod.store/api/cron/sms-send-drain",
  enabled: false, lastStatus: 9, ...over,
})
const VERCEL = new Set(["/api/cron/verify-pending-payments", "/api/cron/sync-mtn-status"])

describe("jobsToReEnable", () => {
  it("re-enables a dg: job that cron-job.org switched off after failures", () => {
    expect(jobsToReEnable([job({})], VERCEL).map(j => j.jobId)).toEqual([1])
  })

  it("re-enables after any failure status 2-9 (DNS, connect, HTTP error, timeout, ...)", () => {
    const jobs = [2, 3, 4, 5, 6, 7, 8, 9].map((s, i) => job({ jobId: i + 1, lastStatus: s }))
    expect(jobsToReEnable(jobs, VERCEL)).toHaveLength(8)
  })

  it("leaves a job someone switched off while it was healthy (last status OK)", () => {
    expect(jobsToReEnable([job({ lastStatus: 1 })], VERCEL)).toEqual([])
  })

  it("leaves a job that never ran (status 0 or missing)", () => {
    expect(jobsToReEnable([job({ lastStatus: 0 })], VERCEL)).toEqual([])
    expect(jobsToReEnable([job({ lastStatus: undefined })], VERCEL)).toEqual([])
  })

  it("never enables a path Vercel already runs (would run money jobs twice)", () => {
    const j = job({ title: "dg:/api/cron/verify-pending-payments", lastStatus: 4 })
    expect(jobsToReEnable([j], VERCEL)).toEqual([])
  })

  it("matches Vercel paths exactly, not by prefix", () => {
    const sub = job({ title: "dg:/api/cron/sync-mtn-status/kuntanii" })
    expect(jobsToReEnable([sub], VERCEL)).toHaveLength(1)
  })

  it("ignores enabled jobs and jobs that are not ours (no dg: prefix)", () => {
    expect(jobsToReEnable([job({ enabled: true }), job({ title: "someone else's job" })], VERCEL)).toEqual([])
  })

  it("also skips a Vercel-hosted job whose title was edited but whose URL still points at the Vercel path", () => {
    const j = job({ title: "dg:/api/cron/verify-pending-payments ", url: "https://www.datagod.store/api/cron/verify-pending-payments", lastStatus: 4 })
    expect(jobsToReEnable([j], VERCEL)).toEqual([])
  })

  it("never touches a path listed in the skip list (deliberately switched off)", () => {
    expect(jobsToReEnable([job({})], VERCEL, new Set(["/api/cron/sms-send-drain"]))).toEqual([])
  })

  it("puts order-fulfilment jobs first so a capped run restores them before the rest", () => {
    const jobs = [
      job({ jobId: 1, title: "dg:/api/cron/sms-send-drain" }),
      job({ jobId: 2, title: "dg:/api/cron/sync-mtn-status/kuntanii" }),
      job({ jobId: 3, title: "dg:/api/cron/drain-fulfillment-queue" }),
    ]
    expect(jobsToReEnable(jobs, VERCEL).map(j => j.jobId)).toEqual([2, 3, 1])
  })
})

describe("parseSkipList", () => {
  it("reads comma-separated paths, trimming blanks", () => {
    expect([...parseSkipList(" /api/cron/a, ,/api/cron/b ")]).toEqual(["/api/cron/a", "/api/cron/b"])
    expect(parseSkipList(undefined).size).toBe(0)
  })
})

describe("vercelHostedPaths", () => {
  it("reads the cron paths out of a vercel.json object", () => {
    const cfg = { crons: [{ path: "/api/cron/a", schedule: "* * * * *" }] }
    const paths = vercelHostedPaths(cfg)
    expect([...paths]).toEqual(["/api/cron/a"])
  })

  it("the real vercel.json runs the watchdog itself on Vercel (it must not depend on cron-job.org)", () => {
    expect(vercelHostedPaths(vercelConfig).has("/api/cron/cron-watchdog")).toBe(true)
  })
})

function deps(jobs: ExistingJob[], opts: { failPatch?: number; failList?: boolean; alertThrows?: boolean; vercelPaths?: Set<string> } = {}) {
  const updateJob = vi.fn(async (id: number, _payload: object) => {
    if (id === opts.failPatch) throw new Error("cron-job.org PATCH failed: 500")
  })
  const listJobs = vi.fn(async () => {
    if (opts.failList) throw new Error("cron-job.org GET /jobs failed: 429")
    return jobs
  })
  const raiseAlert = vi.fn(async (_a: Record<string, any>) => {
    if (opts.alertThrows) throw new Error("supabase down")
    return true
  })
  const vercelPaths = opts.vercelPaths ?? new Set([...VERCEL, "/api/cron/cron-watchdog"])
  return { client: { listJobs, updateJob }, raiseAlert, vercelPaths }
}

describe("runCronWatchdog", () => {
  it("re-enables only the failed jobs, with {job:{enabled:true}}, and raises one alert naming them", async () => {
    const d = deps([job({ jobId: 7 }), job({ jobId: 8, lastStatus: 1 })])
    const r = await runCronWatchdog(d)
    expect(d.client.updateJob).toHaveBeenCalledTimes(1)
    expect(d.client.updateJob).toHaveBeenCalledWith(7, { job: { enabled: true } })
    expect(r).toMatchObject({ ok: true, checked: 2, reEnabled: ["dg:/api/cron/sms-send-drain"], failed: [] })
    expect(d.raiseAlert).toHaveBeenCalledTimes(1)
    expect(d.raiseAlert.mock.calls[0][0]).toMatchObject({ category: "cron_watchdog", severity: "high" })
  })

  it("does nothing and raises no alert when every job is fine", async () => {
    const d = deps([job({ enabled: true, lastStatus: 1 })])
    const r = await runCronWatchdog(d)
    expect(d.client.updateJob).not.toHaveBeenCalled()
    expect(d.raiseAlert).not.toHaveBeenCalled()
    expect(r).toMatchObject({ ok: true, reEnabled: [] })
  })

  it("keeps going when one re-enable fails, and reports it", async () => {
    const d = deps([job({ jobId: 7 }), job({ jobId: 8, title: "dg:/api/cron/wa-delivery-notify" })], { failPatch: 7 })
    const r = await runCronWatchdog(d)
    expect(r.ok).toBe(false)
    expect(r.reEnabled).toEqual(["dg:/api/cron/wa-delivery-notify"])
    expect(r.failed).toEqual(["dg:/api/cron/sms-send-drain: cron-job.org PATCH failed: 500"])
    expect(d.raiseAlert).toHaveBeenCalledTimes(1)
  })

  it(`re-enables at most ${MAX_REENABLES_PER_RUN} jobs per run (cron-job.org ~100 calls/day) and reports the rest as deferred`, async () => {
    const many = Array.from({ length: MAX_REENABLES_PER_RUN + 5 }, (_, i) => job({ jobId: i + 1, title: `dg:/api/cron/job-${i}` }))
    const d = deps(many)
    const r = await runCronWatchdog(d)
    expect(d.client.updateJob).toHaveBeenCalledTimes(MAX_REENABLES_PER_RUN)
    expect(r.deferred).toBe(5)
  })

  it("de-duplicates the re-enable alert on the set of jobs, so a long outage doesn't alert every run", async () => {
    const d = deps([job({ jobId: 2, title: "dg:/api/cron/b" }), job({ jobId: 1, title: "dg:/api/cron/a" })])
    await runCronWatchdog(d)
    const a = d.raiseAlert.mock.calls[0][0]
    expect(a.dedupeKey).toBe("reenabled:dg:/api/cron/a,dg:/api/cron/b")
    expect(a.dedupeWindowMin).toBeGreaterThan(0)
  })

  it("refuses to run when the Vercel list looks wrong (empty, or missing the watchdog itself)", async () => {
    const d = deps([job({ title: "dg:/api/cron/verify-pending-payments", lastStatus: 4 })], { vercelPaths: new Set() })
    const r = await runCronWatchdog(d)
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/vercel\.json/)
    expect(d.client.listJobs).not.toHaveBeenCalled()
    expect(d.client.updateJob).not.toHaveBeenCalled()
  })

  it("still returns the result when raising the alert throws", async () => {
    const d = deps([job({ jobId: 7 })], { alertThrows: true })
    const r = await runCronWatchdog(d)
    expect(r.reEnabled).toEqual(["dg:/api/cron/sms-send-drain"])
  })

  it("reports a failed job list without throwing, with a de-duplicated alert", async () => {
    const d = deps([], { failList: true })
    const r = await runCronWatchdog(d)
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/429/)
    expect(d.raiseAlert.mock.calls[0][0]).toMatchObject({ category: "cron_watchdog", dedupeKey: "list-failed" })
    expect(d.raiseAlert.mock.calls[0][0].dedupeWindowMin).toBeGreaterThan(0)
  })
})
