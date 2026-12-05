import { describe, expect, it } from "vitest"
import { parseHandoff, isAppWebView } from "./mobile-handoff"

// Security audit 2026-12-02 (HIGH): /auth/mobile-handoff signed any browser into whatever account's tokens were in
// the link (login CSRF: a victim could be quietly put in the attacker's account and top it up), and its own `next`
// check let `/\evil.com` through.

const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url")
const jwt = (claims: object) => `${b64url({ alg: "HS256" })}.${b64url(claims)}.sig`

describe("parseHandoff", () => {
  it("reads tokens, a safe next and the account email from the fragment", () => {
    const at = jwt({ email: "owner@example.com", sub: "u1" })
    const h = parseHandoff(`#access_token=${at}&refresh_token=r1&next=%2Fdashboard%2Fwallet`)
    expect(h).toEqual({ accessToken: at, refreshToken: "r1", next: "/dashboard/wallet", email: "owner@example.com" })
  })

  it("backslash and protocol-relative next fall back to /dashboard", () => {
    for (const bad of ["/\\evil.com", "//evil.com", "https://evil.com", "/%5Cevil.com".replace("%5C", "\\")]) {
      expect(parseHandoff(`#access_token=a&refresh_token=b&next=${encodeURIComponent(bad)}`).next).toBe("/dashboard")
    }
  })

  it("missing tokens give nulls; a garbage token gives no email", () => {
    expect(parseHandoff("")).toMatchObject({ accessToken: null, refreshToken: null, next: "/dashboard", email: null })
    expect(parseHandoff("#access_token=not-a-jwt&refresh_token=x").email).toBeNull()
  })
})

describe("isAppWebView", () => {
  it("true only when the React Native WebView bridge is present", () => {
    expect(isAppWebView({ ReactNativeWebView: { postMessage: () => {} } })).toBe(true)
    expect(isAppWebView({})).toBe(false)
    expect(isAppWebView(undefined)).toBe(false)
  })
})
