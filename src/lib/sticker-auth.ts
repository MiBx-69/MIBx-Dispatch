import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { verifyShopifySessionToken } from "@/lib/shopify-session-token";

/** Allows a valid Shopify session token or a logged-in dashboard user. */
export async function isStickerRequestAllowed(req: NextRequest, bodyToken?: string): Promise<boolean> {
  const header = req.headers.get("authorization");
  const query = new URL(req.url).searchParams;
  const token =
    bodyToken || (header?.startsWith("Bearer ") ? header.slice(7) : "") || query.get("token") || query.get("id_token");
  if (token && (await verifyShopifySessionToken(token))) return true;
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    return Boolean(user);
  } catch {
    return false;
  }
}
