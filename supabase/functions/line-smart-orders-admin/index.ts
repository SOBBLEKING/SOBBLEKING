import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const cors = { "Access-Control-Allow-Origin": "https://sobbleking-admin.vercel.app", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ success: false, error: "method_not_allowed" }, 405);
  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
  const bearer = req.headers.get("Authorization") || "";
  const jwt = bearer.replace(/^Bearer\s+/i, "");
  if (!url || !serviceKey || !anonKey || !jwt || jwt === bearer) return reply({ success: false, error: "unauthorized" }, 401);
  const authClient = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: auth, error: authError } = await authClient.auth.getUser(jwt);
  if (authError || !auth.user?.email) return reply({ success: false, error: "unauthorized" }, 401);
  const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: allowed, error: allowError } = await db.from("sk_admin_emails").select("email").eq("email", auth.user.email.toLowerCase()).eq("is_active", true).maybeSingle();
  if (allowError || !allowed) return reply({ success: false, error: "admin_not_allowed" }, 403);
  const body = await req.json().catch(() => ({}));
  const action = String(body.action || "");
  if (action === "list_drafts") {
    const { data, error } = await db.from("sk_line_smart_order_drafts").select("*").order("created_at", { ascending: false }).limit(100);
    if (error) return reply({ success: false, error: error.message }, 500);
    return reply({ success: true, data: data || [] });
  }
  if (action === "update_draft") {
    const id = String(body.id || "");
    const allowedStatus = ["pending_customer_confirmation", "pending_admin_confirmation", "ignored", "cancelled"];
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (body.status && allowedStatus.includes(String(body.status))) patch.status = body.status;
    if (Array.isArray(body.items)) patch.items = body.items;
    if (Number.isInteger(body.total_amount) && body.total_amount >= 0) patch.total_amount = body.total_amount;
    const { data, error } = await db.from("sk_line_smart_order_drafts").update(patch).eq("id", id).select("*").single();
    if (error) return reply({ success: false, error: error.message }, 500);
    return reply({ success: true, data });
  }
  if (action === "confirm_customer") {
    const id = String(body.id || "");
    const { data, error } = await db.from("sk_line_smart_order_drafts").update({ status: "pending_admin_confirmation", customer_confirmed_at: new Date().toISOString(), customer_reply: String(body.customer_reply || "確認") , updated_at: new Date().toISOString() }).eq("id", id).eq("status", "pending_customer_confirmation").select("*").single();
    if (error) return reply({ success: false, error: error.message }, 500);
    return reply({ success: true, data });
  }
  return reply({ success: false, error: "unknown_action" }, 400);
});
