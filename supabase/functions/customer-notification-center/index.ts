import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ success: false, error: "method_not_allowed" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL") || "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const auth = req.headers.get("Authorization") || "";
    const accessToken = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!url || !serviceKey || !accessToken) return reply({ success: false, error: "unauthorized" }, 401);

    // Verify the LINE access token with LINE before resolving the member.
    const profileResponse = await fetch("https://api.line.me/v2/profile", {
      headers: { Authorization: "Bearer " + accessToken },
    });
    if (!profileResponse.ok) return reply({ success: false, error: "line_authentication_failed" }, 401);
    const profile = await profileResponse.json().catch(() => ({}));
    const lineUserId = typeof profile.userId === "string" ? profile.userId : "";
    if (!lineUserId) return reply({ success: false, error: "line_profile_unavailable" }, 401);

    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: customer, error: customerError } = await db
      .from("customers").select("id").eq("line_user_id", lineUserId).maybeSingle();
    if (customerError) throw customerError;
    if (!customer?.id) return reply({ success: false, error: "member_not_found" }, 404);

    const body = await req.json().catch(() => ({}));
    const action = typeof body.action === "string" ? body.action : "list";
    if (action === "mark_read") {
      const notificationId = typeof body.notification_id === "string" ? body.notification_id : "";
      if (!notificationId) return reply({ success: false, error: "notification_id_required" }, 400);
      const { data, error } = await db.from("sk_member_notifications")
        .update({ is_read: true, read_at: new Date().toISOString() })
        .eq("id", notificationId).eq("customer_id", customer.id).eq("is_read", false)
        .select("id");
      if (error) throw error;
      return reply({ success: true, updated: (data || []).length });
    }
    if (action === "mark_all_read") {
      const { data, error } = await db.from("sk_member_notifications")
        .update({ is_read: true, read_at: new Date().toISOString() })
        .eq("customer_id", customer.id).eq("is_read", false).select("id");
      if (error) throw error;
      return reply({ success: true, updated: (data || []).length });
    }
    if (action !== "list") return reply({ success: false, error: "invalid_action" }, 400);

    const [{ data: notifications, error: listError }, { count: unreadCount, error: countError }] = await Promise.all([
      db.from("sk_member_notifications")
        .select("id,record_type,record_id,event_type,record_number,title,body,is_read,created_at")
        .eq("customer_id", customer.id).order("created_at", { ascending: false }).limit(50),
      db.from("sk_member_notifications").select("id", { count: "exact", head: true })
        .eq("customer_id", customer.id).eq("is_read", false),
    ]);
    if (listError) throw listError;
    if (countError) throw countError;
    return reply({ success: true, notifications: notifications || [], unread_count: unreadCount || 0 });
  } catch (error) {
    console.error("customer-notification-center error:", error);
    return reply({ success: false, error: String((error as Error)?.message || "internal_server_error") }, 500);
  }
});
