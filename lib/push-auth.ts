import { supabaseAdmin } from "@/lib/supabase"

/**
 * Server only. The signed-in user behind a push route request (Bearer Supabase access token), or null.
 * Security audit 2026-12-02: push routes must never trust a user id from the request body.
 */
export async function pushRequestUser(request: Request): Promise<{ id: string } | null> {
  const header = request.headers.get("authorization")
  if (!header?.startsWith("Bearer ")) return null
  const token = header.slice(7).trim()
  if (!token) return null
  try {
    const { data, error } = await supabaseAdmin.auth.getUser(token)
    if (error || !data?.user) return null
    return { id: data.user.id }
  } catch {
    return null
  }
}
