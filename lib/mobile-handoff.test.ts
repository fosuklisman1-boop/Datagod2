import { describe, expect, it } from "vitest"
import { parseHandoff, isAppWebView, handoffAction } from "./mobile-handoff"

// Security audit 2026-12-02 (HIGH): /auth/mobile-handoff signed any browser into whatever account's tokens were in
// the link (login CSRF: a victim could be quietly put in the attacker's account and top it up), and its own `next`
// check let `/\evil.com` through. Now: only the app WebView takes tokens, and never over a different signed-in user.

describe("parseHandoff", () => {
  it("reads tokens and a safe next from the fragment", () => {
    expect(parseHandoff("#access_token=a1&refresh_token=r1&next=%2Fdashboard%2Fwallet"))
      .toEqual({ accessToken: "a1", refreshToken: "r1", next: "/dashboard/wallet" })
  })

  it("backslash, protocol-relative and absolute next fall back to /dashboard", () => {
    for (const bad of ["/\\evil.com", "//evil.com", "https://evil.com"]) {
      expect(parseHandoff(`#access_token=a&refresh_token=b&next=${encodeURIComponent(bad)}`).next).toBe("/dashboard")
    }
  })

  it("missing tokens give nulls", () => {
    expect(parseHandoff("")).toEqual({ accessToken: null, refreshToken: null, next: "/dashboard" })
  })
})

describe("isAppWebView", () => {
  it("true only when the React Native WebView bridge is present", () => {
    expect(isAppWebView({ ReactNativeWebView: { postMessage: () => {} } })).toBe(true)
    expect(isAppWebView({})).toBe(false)
    expect(isAppWebView(undefined)).toBe(false)
  })
})

describe("handoffAction (before setSession)", () => {
  const h = { accessToken: "a", refreshToken: "r", next: "/dashboard" }

  it("an ordinary browser never takes tokens from a link: go to login", () => {
    expect(handoffAction({ handoff: h, inApp: false })).toBe("login")
  })

  it("no tokens: go to login", () => {
    expect(handoffAction({ handoff: { ...h, accessToken: null }, inApp: true })).toBe("login")
  })

  it("app WebView with tokens: sign in", () => {
    expect(handoffAction({ handoff: h, inApp: true })).toBe("sign_in")
  })
})

describe("tokenSubject (pre-check only, unverified)", async () => {
  const { tokenSubject, handoffPrecheck: keepHandoffSessionPre } = await import("./mobile-handoff")
  const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url")
  it("reads sub from a JWT-shaped token, else null", () => {
    expect(tokenSubject(`${b64url({ alg: "HS256" })}.${b64url({ sub: "u9" })}.sig`)).toBe("u9")
    expect(tokenSubject("garbage")).toBeNull()
    expect(tokenSubject(null)).toBeNull()
  })
  it("a prior user and a different token subject are refused before setSession", () => {
    expect(keepHandoffSessionPre("victim", "attacker")).toBe(false)
    expect(keepHandoffSessionPre("victim", null)).toBe(false)
    expect(keepHandoffSessionPre("u1", "u1")).toBe(true)
    expect(keepHandoffSessionPre(null, null)).toBe(true) // nobody signed in: setSession + the verified check decide
  })
})

describe("keepHandoffSession (after setSession)", async () => {
  const { keepHandoffSession } = await import("./mobile-handoff")
  it("keeps it when nobody was signed in, or the same user was", () => {
    expect(keepHandoffSession(null, "u1")).toBe(true)
    expect(keepHandoffSession("u1", "u1")).toBe(true)
  })
  it("refuses a switch away from a different signed-in user (a handoff link clicked inside the app)", () => {
    expect(keepHandoffSession("victim", "attacker")).toBe(false)
  })
  it("refuses when the new session has no user", () => {
    expect(keepHandoffSession(null, null)).toBe(false)
  })
})
