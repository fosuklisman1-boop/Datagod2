import { supabase } from "@/lib/supabase"

/**
 * Browser side: save this device's Web Push subscription for the signed-in user. The server takes the user from
 * the access token (security audit 2026-12-02), so no user id is sent. Does nothing when nobody is signed in.
 */
export async function savePushSubscription(subscription: PushSubscription | PushSubscriptionJSON): Promise<void> {
  const { data } = await supabase.auth.getSession()
  const token = data.session?.access_token
  if (!token) return
  await fetch("/api/push/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ subscription }),
  })
}
