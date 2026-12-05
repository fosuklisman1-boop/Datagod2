import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"

export type OwnerAuth = { userId: string; shopId: string }

/** Bearer token -> user -> their shop. Returns a ready NextResponse on failure (401, or 404 when the user has no shop). */
export async function authenticateShopOwner(request: NextRequest): Promise<OwnerAuth | NextResponse> {
  const header = request.headers.get("authorization")
  if (!header?.startsWith("Bearer ")) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const db = supabaseAdmin as any
  const { data, error } = await db.auth.getUser(header.substring(7))
  if (error || !data?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const { data: shop, error: sErr } = await db.from("user_shops").select("id").eq("user_id", data.user.id).maybeSingle()
  if (sErr) return NextResponse.json({ error: "Something went wrong, please try again" }, { status: 502 })
  if (!shop?.id) return NextResponse.json({ error: "Not found" }, { status: 404 })
  return { userId: data.user.id, shopId: shop.id }
}
