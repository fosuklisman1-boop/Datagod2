"use client"

// Session handoff for the mobile app's in-app WebView. The app opens
//   /auth/mobile-handoff#access_token=…&refresh_token=…&next=/dashboard/…
// Tokens travel in the URL FRAGMENT (never sent to the server or logged);
// this page sets the Supabase session client-side and forwards to `next`.
//
// Security audit 2026-12-02 (login CSRF): a link carrying someone's tokens could quietly sign a visitor into that
// account. Now an ordinary browser never takes tokens from the link (it goes to the normal login page), and inside
// the app WebView the handoff is refused when a different user was already signed in there.
import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { supabase } from "@/lib/supabase"
import { parseHandoff, isAppWebView, handoffAction, keepHandoffSession, tokenSubject, handoffPrecheck } from "@/lib/mobile-handoff"

export default function MobileHandoffPage() {
  const router = useRouter()
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const run = async () => {
      const h = parseHandoff(window.location.hash)
      // Clear the fragment immediately so tokens never linger in history.
      window.history.replaceState(null, "", window.location.pathname)
      const toLogin = () => router.replace(`/auth/login?redirect=${encodeURIComponent(h.next)}`)

      if (handoffAction({ handoff: h, inApp: isAppWebView(window) }) === "login") {
        toLogin()
        return
      }

      const prior = await supabase.auth.getSession()
      const priorUserId = prior.data.session?.user?.id ?? null
      // Refuse before setSession, so a link for another account never overwrites the signed-in user's session.
      if (!handoffPrecheck(priorUserId, tokenSubject(h.accessToken))) {
        // Never show the previous account (e.g. the app switched users and the WebView kept the old session), and
        // never switch to the link's account either: sign this WebView out and use the normal login.
        await supabase.auth.signOut({ scope: "local" })
        setError("account mismatch")
        toLogin()
        return
      }

      // setSession validates the tokens with Supabase (getUser / refresh), so this user id is server-verified.
      const { data, error: err } = await supabase.auth.setSession({ access_token: h.accessToken!, refresh_token: h.refreshToken! })
      if (err) {
        setError(err.message)
        toLogin()
        return
      }
      const newUserId = data.session?.user?.id ?? data.user?.id ?? null
      if (!keepHandoffSession(priorUserId, newUserId)) {
        await supabase.auth.signOut({ scope: "local" })
        setError("account mismatch")
        toLogin()
        return
      }
      router.replace(h.next)
    }
    run()
  }, [router])

  return (
    <div className="flex min-h-screen items-center justify-center bg-background">
      <p className="text-sm text-muted-foreground">
        {error ? "Sign-in failed — redirecting…" : "Signing you in…"}
      </p>
    </div>
  )
}
