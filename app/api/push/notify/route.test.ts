import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

// Security audit 2026-12-02 (C2): /api/push/notify had no auth, so anyone could
// broadcast a push (any title, body and click URL) to every subscribed customer.

const h = vi.hoisted(() => ({ admin: false, toUser: 0, broadcast: 0 }))
vi.mock("@/lib/admin-auth", () => ({
  verifyAdminAccess: async () => h.admin
    ? { isAdmin: true, userId: "a", errorResponse: null }
    : { isAdmin: false, userId: null, errorResponse: new Response("no", { status: 403 }) },
}))
vi.mock("@/lib/push-service", () => ({
  sendPushToUser: async () => { h.toUser++; return { sent: 1 } },
  broadcastPush: async () => { h.broadcast++; return { sent: 99 } },
}))

import { POST } from "./route"

const req = (body: unknown) =>
  new NextRequest("https://www.datagod.store/api/push/notify", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })

describe("POST /api/push/notify", () => {
  beforeEach(() => { h.admin = false; h.toUser = 0; h.broadcast = 0 })

  it("refuses a caller who is not an admin and sends nothing", async () => {
    const res = await POST(req({ title: "Wallet frozen", body: "Verify now", data: { url: "https://evil.example" } }))
    expect(res.status).toBe(403)
    expect(h.broadcast).toBe(0)
    expect(h.toUser).toBe(0)
  })

  it("refuses a targeted push from a non-admin too", async () => {
    const res = await POST(req({ title: "t", body: "b", userId: "victim" }))
    expect(res.status).toBe(403)
    expect(h.toUser).toBe(0)
  })

  it("still lets an admin broadcast", async () => {
    h.admin = true
    const res = await POST(req({ title: "t", body: "b" }))
    expect(res.status).toBe(200)
    expect(h.broadcast).toBe(1)
  })
})
