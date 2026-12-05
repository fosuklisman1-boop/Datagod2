"use client"

// Session handoff for the mobile app's in-app WebView. The app opens
//   /auth/mobile-handoff#access_token=…&refresh_token=…&next=/dashboard/…
// Tokens travel in the URL FRAGMENT (never sent to the server or logged);
// this page sets the Supabase session client-side and forwards to `next`.
//
// Security audit 2026-12-02: only the app WebView is signed in silently. In an ordinary browser the same link could
// be someone else's tokens (login CSRF: the visitor would land in that account and might top it up), so the page asks
// first and names the account.
import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { supabase } from "@/lib/supabase"
import { Button } from "@/components/ui/button"
import { parseHandoff, isAppWebView, type Handoff } from "@/lib/mobile-handoff"

export default function MobileHandoffPage() {
  const router = useRouter()
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<Handoff | null>(null)
  const [busy, setBusy] = useState(false)

  const signIn = async (h: Handoff) => {
    const { error: err } = await supabase.auth.setSession({ access_token: h.accessToken!, refresh_token: h.refreshToken! })
    if (err) {
      setError(err.message)
      router.replace(`/auth/login?redirect=${encodeURIComponent(h.next)}`)
      return
    }
    router.replace(h.next)
  }

  useEffect(() => {
    const h = parseHandoff(window.location.hash)
    // Clear the fragment immediately so tokens never linger in history.
    window.history.replaceState(null, "", window.location.pathname)

    if (!h.accessToken || !h.refreshToken) {
      router.replace(`/auth/login?redirect=${encodeURIComponent(h.next)}`)
      return
    }
    if (isAppWebView(window)) {
      void signIn(h)
      return
    }
    setPending(h)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router])

  if (pending && !error) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-6">
        <div className="w-full max-w-sm space-y-4 rounded-xl border bg-card p-6 text-center shadow-sm">
          <h1 className="text-lg font-semibold">Sign in to this account?</h1>
          <p className="text-sm text-muted-foreground">
            This link signs you in as{" "}
            <span className="font-medium text-foreground break-all">{pending.email ?? "an unknown account"}</span>.
            Only continue if this is your own account.
          </p>
          <div className="flex flex-col gap-2">
            <Button disabled={busy} onClick={() => { setBusy(true); void signIn(pending) }}>
              Continue
            </Button>
            <Button variant="outline" disabled={busy} onClick={() => router.replace("/auth/login")}>
              Not me, cancel
            </Button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background">
      <p className="text-sm text-muted-foreground">
        {error ? "Sign-in failed — redirecting…" : "Signing you in…"}
      </p>
    </div>
  )
}
