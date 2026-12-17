import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-review-worker-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const inviteTemplate = (reviewUrl: string) => [
  "嗨嗨～🩵 感謝您這次選擇 SOBBLEKING 淚眼蜥王國！",
  "",
  "您的訂單已經完成囉！✨",
  "",
  "如果這次的服務讓您滿意，歡迎花一點時間留下評價，您的每一份回饋都是我們持續進步的動力！",
  "",
  "⭐ 點此前往留下評價：",
  reviewUrl,
  "",
  "感謝您的支持與信任，期待下次再為您服務！",
  "",
  "SOBBLEKING｜淚眼蜥王國 🩵",
].join("\n");

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ success: false, error: "method_not_allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!url || !serviceKey) return reply({ success: false, error: "worker_configuration_missing" }, 503);

  const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const presentedToken = req.headers.get("x-review-worker-token") || "";
  if (!presentedToken) return reply({ success: false, error: "unauthorized" }, 401);

  const [{ data: auth, error: authError }, { data: expectedSettings, error: settingsError }] = await Promise.all([
    db.from("sk_review_invitation_worker_auth").select("token_hash").eq("id", true).maybeSingle(),
    db.from("sk_review_invitation_settings").select("auto_enabled").eq("id", true).maybeSingle(),
  ]);
  if (authError || settingsError) return reply({ success: false, error: "worker_auth_lookup_failed" }, 500);
  const presentedHash = await sha256Hex(presentedToken);
  if (!auth?.token_hash || presentedHash !== auth.token_hash) return reply({ success: false, error: "unauthorized" }, 401);
  if (expectedSettings?.auto_enabled === false) return reply({ success: true, skipped: "automatic_invites_disabled", processed: 0 });

  const lineToken = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN") || "";
  const siteUrl = (Deno.env.get("PUBLIC_SITE_URL") || "https://sobbleking-m5kp.vercel.app").replace(/\/$/, "");
  try {
    const reviewPage = await fetch(siteUrl + "/review", { method: "GET" });
    if (!reviewPage.ok || !(await reviewPage.text()).includes('data-review-page="v1"')) {
      return reply({ success: true, skipped: "review_page_not_ready", processed: 0 });
    }
  } catch {
    return reply({ success: true, skipped: "review_page_not_ready", processed: 0 });
  }
  if (!lineToken) return reply({ success: true, skipped: "line_channel_token_missing", processed: 0 });

  const { data: jobs, error: claimError } = await db.rpc("claim_due_review_invitation_jobs", { p_limit: 20 });
  if (claimError) {
    console.error("Review invite claim failed:", claimError.message);
    return reply({ success: false, error: "queue_claim_failed" }, 500);
  }

  let sent = 0, failed = 0, rescheduled = 0;

  for (const job of (jobs || []) as any[]) {
    try {
      const [{ data: order, error: orderError }, { data: customer, error: customerError }] = await Promise.all([
        db.from("sk_orders").select("id,order_status,customer_id").eq("id", job.order_id).maybeSingle(),
        db.from("customers").select("id,line_user_id,line_friend_status,is_archived").eq("id", job.customer_id).maybeSingle(),
      ]);
      if (orderError) throw orderError;
      if (customerError) throw customerError;
      if (!order || order.order_status !== "completed" || !customer || customer.is_archived) {
        await db.from("sk_review_invitation_queue").update({
          status: "cancelled", scheduled_at: null, error_message: "訂單未完成或會員資料已封存。", updated_at: new Date().toISOString(),
        }).eq("id", job.id);
        continue;
      }
      if (!customer.line_user_id) throw new Error("會員沒有可用的 LINE User ID，請改用人工邀請。");
      if (!lineToken) throw new Error("LINE_CHANNEL_ACCESS_TOKEN 未設定。");

      const reviewUrl = siteUrl + "/review?token=" + encodeURIComponent(job.review_token);
      const message = inviteTemplate(reviewUrl);
      const lineResponse = await fetch("https://api.line.me/v2/bot/message/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + lineToken },
        body: JSON.stringify({ to: customer.line_user_id, messages: [{ type: "text", text: message }] }),
      });
      if (!lineResponse.ok) {
        const detail = (await lineResponse.text()).slice(0, 600);
        throw new Error("LINE API HTTP " + lineResponse.status + ": " + detail);
      }

      await db.from("sk_review_invitation_queue").update({
        status: "sent", sent_at: new Date().toISOString(), channel: "line",
        provider_message_id: lineResponse.headers.get("x-line-request-id"),
        error_message: null, scheduled_at: null, updated_at: new Date().toISOString(),
      }).eq("id", job.id).eq("status", "sending");
      await db.from("sk_customer_notification_logs").insert({
        record_type: "order", record_id: job.order_id, event_type: "review_invitation",
        channel: "line", recipient: customer.line_user_id, subject: "訂單評價邀請",
        body: message, delivery_status: "sent", provider_message_id: lineResponse.headers.get("x-line-request-id"),
        is_automatic: true, sent_by: "review-invitation-worker",
      });
      sent++;
    } catch (error) {
      const message = error instanceof Error ? error.message : "review_invitation_send_failed";
      const attempt = Number(job.attempt_count || 1);
      const canRetry = attempt < 5 && !/沒有可用的 LINE User ID|未設定|LINE API HTTP 4\\d\\d/.test(message);
      const retryAt = new Date(Date.now() + Math.min(60, 2 ** attempt) * 60_000).toISOString();
      await db.from("sk_review_invitation_queue").update({
        status: canRetry ? "scheduled" : "failed",
        scheduled_at: canRetry ? retryAt : null,
        error_message: message.slice(0, 1000),
        updated_at: new Date().toISOString(),
      }).eq("id", job.id).eq("status", "sending");
      await db.from("sk_customer_notification_logs").insert({
        record_type: "order", record_id: job.order_id, event_type: "review_invitation",
        channel: "line", subject: "訂單評價邀請", body: inviteTemplate(siteUrl + "/review?token=" + encodeURIComponent(job.review_token)),
        delivery_status: "failed", error_message: message.slice(0, 1000),
        is_automatic: true, sent_by: "review-invitation-worker",
      });
      if (canRetry) rescheduled++; else failed++;
    }
  }

  return reply({ success: true, processed: (jobs || []).length, sent, failed, rescheduled });
});
