import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function reply(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply({ success: false, error: "method_not_allowed" }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL");
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) return reply({ success: false, error: "server_not_configured" }, 500);
    const body = await req.json().catch(() => ({}));
    const token = typeof body.access_token === "string" ? body.access_token : "";
    if (!token) return reply({ success: false, error: "missing_access_token" }, 400);

    const lineResponse = await fetch("https://api.line.me/v2/profile", { headers: { Authorization: `Bearer ${token}` } });
    if (!lineResponse.ok) return reply({ success: false, error: "line_authentication_failed" }, 401);
    const profile = await lineResponse.json();
    if (typeof profile.userId !== "string" || !profile.userId) return reply({ success: false, error: "line_user_not_found" }, 401);

    const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: customer, error: customerError } = await db.from("customers").select("id,birthday_month,birthday_day").eq("line_user_id", profile.userId).maybeSingle();
    if (customerError) throw customerError;
    if (!customer?.id) return reply({ success: false, error: "member_record_not_found" }, 404);

    // Birthday is collected as month/day only. A member can set it once;
    // corrections are handled by an administrator to prevent annual reward abuse.
    if (body.action === "save_birthday") {
      const month = Number(body.birthday_month);
      const day = Number(body.birthday_day);
      const validDays = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      if (!Number.isInteger(month) || month < 1 || month > 12 ||
          !Number.isInteger(day) || day < 1 || day > validDays[month - 1]) {
        return reply({ success: false, error: "invalid_birthday" }, 400);
      }
      const { data: existing, error: birthdayReadError } = await db.from("customers")
        .select("birthday_month,birthday_day").eq("id", customer.id).maybeSingle();
      if (birthdayReadError) throw birthdayReadError;
      if (existing?.birthday_month && existing?.birthday_day) {
        if (Number(existing.birthday_month) === month && Number(existing.birthday_day) === day) {
          return reply({ success: true, birthday: { month, day }, already_set: true });
        }
        return reply({ success: false, error: "birthday_already_set_contact_support" }, 409);
      }
      const { data: saved, error: birthdaySaveError } = await db.from("customers")
        .update({ birthday_month: month, birthday_day: day, birthday_set_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", customer.id).is("birthday_month", null)
        .select("birthday_month,birthday_day").maybeSingle();
      if (birthdaySaveError) throw birthdaySaveError;
      if (!saved) return reply({ success: false, error: "birthday_already_set_contact_support" }, 409);
      return reply({ success: true, birthday: { month: Number(saved.birthday_month), day: Number(saved.birthday_day) } });
    }

    const { data: configRow, error: configError } = await db.from("sk_admin_settings").select("setting_value").eq("setting_key", "sobbstars_membership").maybeSingle();
    if (configError) throw configError;
    const config = configRow?.setting_value || {};
    // Fail closed：沒有明確設定並啟用時，會員等級、徽章與卡面功能一律保持隱藏。
    if (!configRow || config.enabled !== true) return reply({ success: true, enabled: false, membership: null });
    const tiers = Array.isArray(config.tiers) ? config.tiers : [
      { level: 1, code: "Aqua", name: "水漾", threshold: 0, benefit: "" },
      { level: 2, code: "Bubble", name: "泡沫", threshold: 6000, benefit: "升級禮 NT$20 優惠券", upgrade_reward: 20, birthday_wallet_credit: 15 },
      { level: 3, code: "Crystal", name: "冰晶", threshold: 12000, benefit: "升級禮 NT$50 優惠券", upgrade_reward: 50, birthday_wallet_credit: 25 },
      { level: 4, code: "Starlight", name: "星耀", threshold: 36000, benefit: "升級禮 NT$100 優惠券", upgrade_reward: 100, birthday_wallet_credit: 50 },
    ];
    const badges = Array.isArray(config.badges) ? config.badges : [];
    if (config.enabled === false) return reply({ success: true, enabled: false, membership: null });

    const { data: orders, error: ordersError } = await db.from("sk_orders")
      .select("id,total_amount,payment_status,order_status,created_at,paid_at")
      .eq("customer_id", customer.id).eq("payment_status", "paid")
      .order("created_at", { ascending: true }).limit(5000);
    if (ordersError) throw ordersError;
    const deductRefunds = config.rules?.deduct_refunds !== false;
    const validOrders = (orders || []).filter((o: any) => {
      const status = String(o.order_status || "").toLowerCase();
      const paymentStatus = String(o.payment_status || "").toLowerCase();
      const isRefund = ["refunded", "refund", "partially_refunded", "partial_refund"].includes(paymentStatus) ||
        ["refunded", "refund", "partially_refunded"].includes(status);
      if (status === "cancelled") return false;
      if (isRefund && deductRefunds) return false;
      if (!isRefund && (paymentStatus !== "paid" || status !== "completed")) return false;
      if (isRefund && !["completed", "refunded"].includes(status)) return false;
      return true;
    });
    const now = new Date();
    const cutoff = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
    const rollingOrders = validOrders
      .filter((o: any) => new Date(o.paid_at || o.created_at).getTime() >= cutoff.getTime())
      .sort((a: any, b: any) => new Date(a.paid_at || a.created_at).getTime() - new Date(b.paid_at || b.created_at).getTime());
    const lifetimeSpend = validOrders.reduce((sum: number, o: any) => sum + Number(o.total_amount || 0), 0);
    const rollingSpend = rollingOrders.reduce((sum: number, o: any) => sum + Number(o.total_amount || 0), 0);
    const completedCount = validOrders.filter((o: any) => String(o.order_status || "").toLowerCase() === "completed").length;
    const rollingLatest = rollingOrders.length ? (rollingOrders[rollingOrders.length - 1].paid_at || rollingOrders[rollingOrders.length - 1].created_at) : null;

    let qualifiedTier = tiers[0] || { level: 1, code: "Aqua", name: "水漾", threshold: 0, benefit: "" };
    for (const tier of tiers) if (Number(tier.threshold || 0) <= rollingSpend && Number(tier.level) >= Number(qualifiedTier.level)) qualifiedTier = tier;

    const { data: previous, error: previousError } = await db.from("sobbstars_member_progress")
      .select("unlocked_badges,current_level,highest_level,level_expires_at,last_qualified_at").eq("customer_id", customer.id).maybeSingle();
    if (previousError) throw previousError;
    const previouslyUnlocked = Array.isArray(previous?.unlocked_badges) ? previous.unlocked_badges : [];
    const priorLevel = Number(previous?.current_level || 1);
    const priorExpiry = previous?.level_expires_at ? new Date(previous.level_expires_at) : null;
    const priorLastQualified = previous?.last_qualified_at ? new Date(previous.last_qualified_at).getTime() : 0;
    const latestQualifiedMs = rollingLatest ? new Date(rollingLatest).getTime() : 0;
    const hasNewQualifyingOrder = latestQualifiedMs > priorLastQualified;
    let currentTier = tiers.find((tier: any) => Number(tier.level) === priorLevel) || tiers[0] || qualifiedTier;
    let expiry: string | null = priorExpiry && priorExpiry.getTime() > now.getTime() ? priorExpiry.toISOString() : null;
    let lastQualifiedAt = previous?.last_qualified_at || null;

    if (!previous || !expiry) {
      currentTier = qualifiedTier;
      expiry = Number(currentTier.level) > 1 && rollingLatest
        ? new Date(latestQualifiedMs + 365 * 24 * 60 * 60 * 1000).toISOString()
        : null;
      lastQualifiedAt = Number(currentTier.level) > 1 ? rollingLatest : null;
    } else if (Number(qualifiedTier.level) > priorLevel ||
      (hasNewQualifyingOrder && Number(qualifiedTier.level) >= priorLevel && priorLevel > 1)) {
      currentTier = qualifiedTier;
      expiry = new Date(latestQualifiedMs + 365 * 24 * 60 * 60 * 1000).toISOString();
      lastQualifiedAt = rollingLatest;
    }

    const unlocked = new Set(previouslyUnlocked);
    for (const badge of badges) {
      const metric = badge.metric === "orders" ? completedCount : lifetimeSpend;
      if (Number.isFinite(Number(badge.threshold)) && metric >= Number(badge.threshold)) unlocked.add(String(badge.id));
    }
    const unlockedBadges = [...unlocked];
    const progress = {
      customer_id: customer.id,
      current_level: Number(currentTier.level || 1),
      highest_level: Math.max(Number(previous?.highest_level || 1), Number(currentTier.level || 1)),
      level_expires_at: expiry,
      last_qualified_at: lastQualifiedAt,
      unlocked_badges: unlockedBadges,
      total_spend: Number(lifetimeSpend.toFixed(2)),
      completed_orders: completedCount,
      updated_at: now.toISOString(),
    };
    const { error: saveError } = await db.from("sobbstars_member_progress").upsert(progress, { onConflict: "customer_id" });
    if (saveError) throw saveError;

    return reply({
      success: true,
      enabled: true,
      membership: {
        level: progress.current_level,
        code: currentTier.code || "",
        name: currentTier.name || "",
        benefit: currentTier.benefit || "",
        level_expires_at: expiry,
        retention_days: 365,
        total_spend: progress.total_spend,
        rolling_year_spend: Number(rollingSpend.toFixed(2)),
        completed_orders: completedCount,
        unlocked_badges: unlockedBadges,
        tiers,
        badges,
      },
      birthday: customer.birthday_month && customer.birthday_day
        ? { month: Number(customer.birthday_month), day: Number(customer.birthday_day), is_set: true }
        : { month: null, day: null, is_set: false },
    });
  } catch (error) {
    console.error("customer-membership error:", error);
    return reply({ success: false, error: "internal_server_error" }, 500);
  }
});