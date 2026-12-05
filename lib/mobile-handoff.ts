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
 * After setSession, from the server-verified user: keep the session only when nobody else was signed in here
 * before. A different prior user means a handoff link was opened inside the app (not by the app), so refuse it.
 */
export function keepHandoffSession(priorUserId: string | null, newUserId: string | null): boolean {
  if (!newUserId) return false
  return !priorUserId || priorUserId === newUserId
}
