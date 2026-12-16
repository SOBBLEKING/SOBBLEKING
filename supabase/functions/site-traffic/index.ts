import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...corsHeaders, "Content-Type": "application/json" },
});
const dayKey = (date: Date) => new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit",
}).format(date);
const shiftDay = (key: string, amount: number) => {
  const d = new Date(key + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + amount);
  return d.toISOString().slice(0, 10);
};
const taipeiStart = (key: string) => new Date(key + "T00:00:00+08:00").toISOString();

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ success: false, error: "method_not_allowed" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    if (!supabaseUrl || !serviceKey) throw new Error("traffic_service_not_configured");
    const db = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
    const body = await req.json().catch(() => ({}));
    
    if (body.action === "track") {
      const visitorId = String(body.visitor_id || "");
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(visitorId)) {
        return json({ success: false, error: "invalid_visitor_id" }, 400);
      }
      const rawPath = String(body.page_path || "/").split("?")[0].split("#")[0];
      const pagePath = (rawPath.startsWith("/") ? rawPath : "/" + rawPath).slice(0, 180) || "/";
      let referrerHost: string | null = null;
      try {
        if (body.referrer) referrerHost = new URL(String(body.referrer)).hostname.slice(0, 160) || null;
      } catch { referrerHost = null; }
      const deviceType = ["mobile", "tablet", "desktop"].includes(body.device_type) ? body.device_type : "unknown";
      const visitDate = dayKey(new Date());
      const [{ error: visitorError }, { error: pageviewError }] = await Promise.all([
        db.from("sk_site_traffic_visitors").upsert(
          { visit_date: visitDate, visitor_id: visitorId },
          { onConflict: "visit_date,visitor_id", ignoreDuplicates: true },
        ),
        db.from("sk_site_traffic_pageviews").insert({
          visitor_id: visitorId, page_path: pagePath, referrer_host: referrerHost, device_type: deviceType,
        }),
      ]);
      if (visitorError) throw visitorError;
      if (pageviewError) throw pageviewError;
      return json({ success: true });
    }

    if (body.action === "stats") {
      const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      if (!token) return json({ success: false, error: "unauthorized" }, 401);
      const { data: userData, error: userError } = await db.auth.getUser(token);
      if (userError || !userData.user?.email) return json({ success: false, error: "unauthorized" }, 401);
      const email = userData.user.email.toLowerCase();
      const { data: admin, error: adminError } = await db.from("sk_admin_emails")
        .select("email").eq("email", email).eq("is_active", true).maybeSingle();
      if (adminError) throw adminError;
      if (!admin) return json({ success: false, error: "forbidden" }, 403);

      const today = dayKey(new Date());
      const from = shiftDay(today, -6);
      const [{ data: visitors, error: visitorsError }, { data: pageviews, error: pageviewsError }] = await Promise.all([
        db.from("sk_site_traffic_visitors").select("visit_date,visitor_id")
          .gte("visit_date", from).lte("visit_date", today).limit(20000),
        db.from("sk_site_traffic_pageviews").select("created_at,page_path,referrer_host,device_type")
          .gte("created_at", taipeiStart(from)).lte("created_at", new Date().toISOString())
          .order("created_at", { ascending: false }).limit(20000),
      ]);
      if (visitorsError) throw visitorsError;
      if (pageviewsError) throw pageviewsError;

      const visitorRows = visitors || [];
      const viewRows = pageviews || [];
      const uniqueWeekVisitors = new Set(visitorRows.map((row: any) => row.visitor_id)).size;
      const daily = Array.from({ length: 7 }, (_, index) => {
        const date = shiftDay(from, index);
        return {
          date,
          visitors: visitorRows.filter((row: any) => row.visit_date === date).length,
          pageviews: viewRows.filter((row: any) => dayKey(new Date(row.created_at)) === date).length,
        };
      });
      const todayVisitors = visitorRows.filter((row: any) => row.visit_date === today).length;
      const todayPageviews = viewRows.filter((row: any) => dayKey(new Date(row.created_at)) === today).length;
      const countBy = (key: string) => {
        const map = new Map<string, number>();
        viewRows.forEach((row: any) => {
          const value = String(row[key] || (key === "referrer_host" ? "直接／未提供來源" : "其他頁面"));
          map.set(value, (map.get(value) || 0) + 1);
        });
        return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
          .map(([label, count]) => ({ label, count }));
      };
      return json({ success: true, data: {
        today, today_visitors: todayVisitors, today_pageviews: todayPageviews,
        week_visitors: uniqueWeekVisitors, week_pageviews: viewRows.length,
        daily, top_pages: countBy("page_path"), referrers: countBy("referrer_host"),
      }});
    }
    return json({ success: false, error: "unknown_action" }, 400);
  } catch (error) {
    console.error("site-traffic error", error);
    return json({ success: false, error: error instanceof Error ? error.message : "internal_error" }, 500);
  }
});
