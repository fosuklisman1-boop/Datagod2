// Pure helpers for /auth/mobile-handoff (the Expo app's WebView sign-in bridge).
// Security audit 2026-12-02 (login CSRF): an ordinary browser never takes a session from a link (it goes to the
// normal login page), the app WebView never switches away from a different signed-in user, and `next` passes the
// shared open-redirect check. Identity is never read from the unverified token itself.
import { safeRedirectPath } from "@/lib/post-auth-redirect"

export type Handoff = { accessToken: string | null; refreshToken: string | null; next: string }

export function parseHandoff(hash: string): Handoff {
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash)
  return {
    accessToken: params.get("access_token"),
    refreshToken: params.get("refresh_token"),
    next: safeRedirectPath(params.get("next"), "/dashboard"),
  }
}

/** react-native-webview injects window.ReactNativeWebView; an ordinary browser (or a phished link) never has it. */
export function isAppWebView(win: unknown): boolean {
  const bridge = (win as { ReactNativeWebView?: unknown } | null | undefined)?.ReactNativeWebView
  return !!bridge && typeof bridge === "object"
}

/** Before touching the session: only the app WebView with both tokens may sign in from a link. */
export function handoffAction(a: { handoff: Handoff; inApp: boolean }): "sign_in" | "login" {
  if (!a.inApp || !a.handoff.accessToken || !a.handoff.refreshToken) return "login"
  return "sign_in"
}

/**
 * The `sub` claim of a JWT, NOT verified. Only used to refuse early (so a mismatching link never overwrites the
 * signed-in user's session); never used to decide that a session is acceptable.
 */
export function tokenSubject(token: string | null): string | null {
  const part = token?.split(".")[1]
  if (!part) return null
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=")
    const json = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("utf8")
    const sub = JSON.parse(json)?.sub
    return typeof sub === "string" && sub ? sub : null
  } catch {
    return null
  }
}

/** Before setSession: with someone signed in, the token must name that same user (else refuse, session untouched). */
export function handoffPrecheck(priorUserId: string | null, tokenSub: string | null): boolean {
  return priorUserId ? tokenSub === priorUserId : true
}

/**
 * After setSession, from the server-verified user: keep the session only when nobody else was signed in here
 * before. A different prior user means a handoff link was opened inside the app (not by the app), so refuse it.
 */
export function keepHandoffSession(priorUserId: string | null, newUserId: string | null): boolean {
  if (!newUserId) return false
  return !priorUserId || priorUserId === newUserId
}
