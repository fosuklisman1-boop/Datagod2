import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { pushRequestUser } from '@/lib/push-auth'

export const runtime = 'nodejs'

// The user comes from the caller's Supabase access token, never from the body (security audit 2026-12-02): a body
// userId let anyone bind their own browser to another user's notifications.
export async function POST(request: Request) {
  const user = await pushRequestUser(request)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  try {
    const { subscription } = await request.json()

    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return NextResponse.json({ error: 'Invalid subscription object' }, { status: 400 })
    }

    // Upsert so re-subscribing the same device doesn't create duplicates
    const { error } = await supabaseAdmin
      .from('push_subscriptions')
      .upsert(
        {
          user_id: user.id,
          endpoint: subscription.endpoint,
          p256dh: subscription.keys.p256dh,
          auth: subscription.keys.auth,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'endpoint' }
      )

    if (error) {
      console.error('[Push] Subscribe DB error:', error)
      return NextResponse.json({ error: 'Failed to save subscription' }, { status: 500 })
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('[Push] Subscribe error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
