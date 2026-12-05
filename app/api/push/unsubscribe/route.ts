import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase'
import { pushRequestUser } from '@/lib/push-auth'

export const runtime = 'nodejs'

// Login required, and only the caller's own row for that endpoint is removed (security audit 2026-12-02).
export async function POST(request: Request) {
  const user = await pushRequestUser(request)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  try {
    const { endpoint } = await request.json()

    if (!endpoint) {
      return NextResponse.json({ error: 'endpoint is required' }, { status: 400 })
    }

    const { error } = await supabaseAdmin
      .from('push_subscriptions')
      .delete()
      .eq('endpoint', endpoint)
      .eq('user_id', user.id)

    if (error) {
      console.error('[Push] Unsubscribe DB error:', error)
      return NextResponse.json({ error: 'Failed to remove subscription' }, { status: 500 })
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('[Push] Unsubscribe error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
