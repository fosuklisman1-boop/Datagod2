// Pure helpers for /auth/mobile-handoff (the Expo app's WebView sign-in bridge).
// Security audit 2026-12-02: outside the app WebView the page must not sign a browser in silently (login CSRF), and
// `next` must pass the shared open-redirect check.
import { safeRedirectPath } from "@/lib/post-auth-redirect"

export type Handoff = {
  accessToken: string | null
  refreshToken: string | null
  next: string
  /** The email claim of the access token, shown before a browser sign-in. Not verified here; display only. */
  email: string | null
}

function emailFromJwt(token: string | null): string | null {
  if (!token) return null
  const part = token.split(".")[1]
  if (!part) return null
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=")
    const json = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("utf8")
    const email = JSON.parse(json)?.email
    return typeof email === "string" && email ? email : null
  } catch {
    return null
  }
}

export function parseHandoff(hash: string): Handoff {
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash)
  const accessToken = params.get("access_token")
  return {
    accessToken,
    refreshToken: params.get("refresh_token"),
    next: safeRedirectPath(params.get("next"), "/dashboard"),
    email: emailFromJwt(accessToken),
  }
}

/** react-native-webview injects window.ReactNativeWebView; an ordinary browser (or a phished link) never has it. */
export function isAppWebView(win: unknown): boolean {
  const bridge = (win as { ReactNativeWebView?: unknown } | null | undefined)?.ReactNativeWebView
  return !!bridge && typeof bridge === "object"
}
