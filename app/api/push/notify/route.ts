import { NextRequest, NextResponse } from 'next/server'
import { sendPushToUser, broadcastPush, type PushPayload } from '@/lib/push-service'
import { verifyAdminAccess } from '@/lib/admin-auth'

export const runtime = 'nodejs'

// Admin-only. Was unauthenticated, which let anyone broadcast a push with any
// title, body and click URL to every subscriber (security audit 2026-12-02).
export async function POST(request: NextRequest) {
  const { isAdmin, errorResponse } = await verifyAdminAccess(request)
  if (!isAdmin) return errorResponse ?? NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  try {
    const { title, body, icon, data, userId } = await request.json()

    if (!title || !body) {
      return NextResponse.json({ error: 'title and body are required' }, { status: 400 })
    }

    const payload: PushPayload = {
      title,
      body,
      icon: icon || '/icons/icon-192x192.png',
      data: data || {},
    }

    const result = userId
      ? await sendPushToUser(userId, payload)
      : await broadcastPush(payload)

    return NextResponse.json({ success: true, ...result })
  } catch (error) {
    console.error('[Push] Notify error:', error)
    return NextResponse.json({ error: 'Failed to send notification' }, { status: 500 })
  }
}
