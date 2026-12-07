import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));
const money = (value: unknown) => "NT$ " + Number(value ?? 0).toLocaleString("zh-TW");

function buildNotification(recordType: string, record: any, items: any[], eventType: string, reason = "") {
  if (recordType === "order") {
    const orderNumber = String(record.order_number || record.id);
    const products = (items || []).map((item: any) =>
      String(item.product_name || "商品") + " × " + Number(item.quantity || 1)
    ).join("、") || "—";
    const heading: Record<string, string> = {
      order_created: "訂單已成立",
      payment_confirmed: "付款確認成功",
      pending: "訂單等待確認",
      processing: "訂單處理中",
      completed: "訂單已完成",
      cancelled: "訂單已取消",
      refunded: "訂單退款完成",
    };
    const status: Record<string, string> = {
      order_created: "待確認",
      payment_confirmed: "處理中",
      pending: "待確認",
      processing: "處理中",
      completed: "已完成",
      cancelled: "已取消",
      refunded: "已退款",
    };
    const intro: Record<string, string> = {
      order_created: "我們已收到您的訂單，請依照付款資訊完成付款。",
      payment_confirmed: "我們已確認收到您的款項，現在開始安排商品交付。",
      pending: "您的訂單目前等待確認，請稍候並留意後續通知。",
      processing: "您的訂單已確認，目前正在安排商品交付。",
      completed: "您好～您的商品已成功交付！可以登入遊戲確認是否正確唷～祝您遊戲愉快 💙",
      cancelled: "您的訂單已取消。",
      refunded: "您的訂單已完成退款處理。",
    };
    const lines = [
      "✨SOBBLEKING💦｜" + (heading[eventType] || "訂單進度通知"),
      "",
      "您好！" + (intro[eventType] || "您的訂單狀態已更新。"),
      "",
      "【訂單資訊】",
      "訂單編號｜" + orderNumber,
      "訂購商品｜" + products,
      "訂單金額｜" + money(record.total_amount),
      "訂單狀態｜" + (status[eventType] || record.order_status || "—"),
      ...(eventType === "refunded" ? ["付款狀態｜已退款"] : []),
      ...(reason ? ["處理說明｜" + reason] : []),
      "",
      eventType === "completed"
        ? "如果這次購買體驗還不錯，歡迎到 Threads 留下心得 💙\nhttps://www.threads.com/@sobble.king"
        : "若有任何問題，歡迎透過官方客服聯繫我們。",
      ...(eventType === "order_created" ? ["後續付款確認及訂單狀態更新將透過 SOBBLEKING 官方 LINE 通知。請先加入官方帳號，避免漏接通知：", "https://lin.ee/6OE6Tqo"] : []),
      "",
      "SOBBLEKING 淚眼蜥王國 💦",
    ];
    return { subject: "【SOBBLEKING】" + (heading[eventType] || "訂單進度通知") + "｜" + orderNumber, text: lines.join("\n") };
  }

  const code = "SKT-" + String(record.id || "").replace(/-/g, "").slice(0, 8).toUpperCase();
  const amount = money(record.amount);
  const headings: Record<string, string> = {
    topup_created: "儲值申請已收到",
    topup_confirmed: "儲值已完成入帳",
    topup_rejected: "儲值申請未通過",
    topup_cancelled: "儲值申請已取消",
  };
  const intros: Record<string, string> = {
    topup_created: "您的儲值申請已成功送出，目前等待款項確認。",
    topup_confirmed: "款項已確認，儲值金額已存入您的會員錢包。",
    topup_rejected: "很抱歉，本次儲值申請未能完成。",
    topup_cancelled: "您的儲值申請已取消。",
  };
  const lines = [
    "✨SOBBLEKING💦｜" + (headings[eventType] || "儲值申請進度通知"),
    "",
    "您好！" + (intros[eventType] || "您的儲值申請狀態已更新。"),
    "",
    "【儲值資訊】",
    "申請編號｜" + code,
    "申請金額｜" + amount,
    "申請狀態｜" + (eventType === "topup_confirmed" ? "已入帳" : eventType === "topup_rejected" ? "未通過" : eventType === "topup_cancelled" ? "已取消" : "待確認"),
    ...(record.received_amount != null ? ["實際收款｜" + money(record.received_amount)] : []),
    ...(record.excess_amount ? ["超額入帳｜" + money(record.excess_amount)] : []),
    ...(reason ? ["處理原因｜" + reason] : []),
    "",
    eventType === "topup_confirmed"
      ? "您可以登入官網會員中心查看錢包餘額。"
      : "如有任何問題，歡迎透過官方客服聯繫我們。",
    ...(eventType === "topup_created" ? ["後續儲值入帳及申請狀態將透過 SOBBLEKING 官方 LINE 通知。請先加入官方帳號，避免漏接通知：", "https://lin.ee/6OE6Tqo"] : []),
    "",
    "SOBBLEKING 淚眼蜥王國 💦",
  ];
  return { subject: "【SOBBLEKING】" + (headings[eventType] || "儲值申請進度通知") + "｜" + code, text: lines.join("\n") };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ success: false, error: "method_not_allowed" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL") || "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const auth = req.headers.get("Authorization") || "";
    if (!url || !serviceKey || auth !== "Bearer " + serviceKey) {
      return reply({ success: false, error: "unauthorized_internal_notification_call" }, 401);
    }

    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const body = await req.json().catch(() => ({}));
    const recordType = body.record_type === "order" || body.record_type === "topup" ? body.record_type : "";
    const recordId = typeof body.record_id === "string" ? body.record_id.trim() : "";
    const eventType = typeof body.event_type === "string" ? body.event_type.trim() : "";
    const isAutomatic = body.is_automatic !== false;
    const sentBy = typeof body.sent_by === "string" ? body.sent_by.slice(0, 320) : null;
    if (!recordType || !recordId || !eventType) return reply({ success: false, error: "invalid_notification_input" }, 400);

    const table = recordType === "order" ? "sk_orders" : "sk_wallet_topup_requests";
    const fields = recordType === "order"
      ? "id,order_number,customer_id,total_amount,order_status,payment_status,customer_email,notification_channel"
      : "id,customer_id,amount,status,customer_email,notification_channel,received_amount,excess_amount";
    const { data: record, error: recordError } = await db.from(table).select(fields).eq("id", recordId).maybeSingle();
    if (recordError) throw recordError;
    if (!record) return reply({ success: false, error: "notification_record_not_found" }, 404);

    const creationEmailEvent = (recordType === "order" && eventType === "order_created") ||
      (recordType === "topup" && eventType === "topup_created");
    const channel = creationEmailEvent ? "email" : "line";
    const [{ data: customer, error: customerError }, { data: items, error: itemsError }] = await Promise.all([
      record.customer_id
        ? db.from("customers").select("line_user_id").eq("id", record.customer_id).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      recordType === "order"
        ? db.from("sk_order_items").select("product_name,quantity").eq("order_id", recordId)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (customerError) throw customerError;
    if (itemsError) throw itemsError;

    const customMessage = typeof body.message === "string" ? body.message.trim().slice(0, 5000) : "";
    const generated = buildNotification(recordType, record, items || [], eventType, String(body.reason || "").slice(0, 500));
    const message = customMessage || generated.text;
    const subject = typeof body.subject === "string" && body.subject.trim()
      ? body.subject.trim().slice(0, 180)
      : generated.subject;

    if (isAutomatic) {
      const { data: previous, error: previousError } = await db.from("sk_customer_notification_logs")
        .select("id").eq("record_type", recordType).eq("record_id", recordId)
        .eq("event_type", eventType).eq("channel", channel)
        .eq("is_automatic", true).eq("delivery_status", "sent").limit(1).maybeSingle();
      if (previousError) throw previousError;
      if (previous) return reply({ success: true, data: { sent: true, already_sent: true, channel } });
    }

    let recipient = "";
    let sent = false;
    let errorMessage: string | null = null;
    let providerMessageId: string | null = null;

    if (channel === "email") {
      recipient = String(isAutomatic ? (record.customer_email || "") : (body.recipient || record.customer_email || "")).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
        errorMessage = "customer_email_missing_or_invalid";
      } else {
        const resendKey = Deno.env.get("RESEND_API_KEY") || "";
        const fromEmail = Deno.env.get("RESEND_FROM_EMAIL") || "";
        if (!resendKey) errorMessage = "RESEND_API_KEY_missing";
        else if (!fromEmail || !fromEmail.includes("@")) errorMessage = "RESEND_FROM_EMAIL_missing_or_unverified";
        else {
          const html = '<div style="max-width:640px;margin:0 auto;padding:24px;font-family:Arial,\'Noto Sans TC\',sans-serif;color:#315f85;background:#f5faff;border-radius:18px"><h2 style="color:#477fae">SOBBLEKING 💦</h2><h3>' + esc(subject) + '</h3><div style="white-space:pre-wrap;line-height:1.85;background:#fff;border:1px solid #dceaf5;border-radius:12px;padding:18px">' + esc(message) + '</div><p style="margin-top:20px;color:#7890a5;font-size:12px">此信件由 SOBBLEKING 淚眼蜥王國系統自動寄送，請勿直接回覆。</p></div>';
          const response = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Authorization": "Bearer " + resendKey, "Content-Type": "application/json" },
            body: JSON.stringify({ from: fromEmail, to: [recipient], subject, text: message, html }),
          });
          const raw = await response.text();
          let parsed: any = {};
          try { parsed = JSON.parse(raw); } catch { /* provider returned non-JSON */ }
          if (response.ok) {
            sent = true;
            providerMessageId = typeof parsed.id === "string" ? parsed.id : null;
          } else {
            errorMessage = "Resend HTTP " + response.status + ": " + String(parsed.message || raw).slice(0, 700);
          }
        }
      }
    } else {
      recipient = String(customer?.line_user_id || "");
      const lineToken = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN") || "";
      if (!recipient) errorMessage = "customer_line_user_id_missing";
      else if (!lineToken) errorMessage = "LINE_CHANNEL_ACCESS_TOKEN_missing";
      else {
        const response = await fetch("https://api.line.me/v2/bot/message/push", {
          method: "POST",
          headers: { "Authorization": "Bearer " + lineToken, "Content-Type": "application/json" },
          body: JSON.stringify({ to: recipient, messages: [{ type: "text", text: message }] }),
        });
        if (response.ok) {
          sent = true;
          providerMessageId = response.headers.get("x-line-request-id");
        } else {
          errorMessage = "LINE HTTP " + response.status + ": " + (await response.text()).slice(0, 700);
        }
      }
    }

    const { error: logError } = await db.from("sk_customer_notification_logs").insert({
      record_type: recordType,
      record_id: recordId,
      event_type: eventType,
      channel,
      recipient,
      subject: channel === "email" ? subject : null,
      body: message,
      delivery_status: sent ? "sent" : "failed",
      provider_message_id: providerMessageId,
      error_message: errorMessage,
      is_automatic: isAutomatic,
      sent_by: sentBy,
    });
    if (logError) console.error("Customer notification log insert failed:", logError.message);

    return reply({
      success: sent,
      data: {
        sent,
        channel,
        recipient,
        provider_message_id: providerMessageId,
        error: errorMessage,
        note: sent && channel === "line"
          ? "LINE API accepted the push request; actual delivery depends on LINE friend/chat eligibility."
          : undefined,
      },
    }, sent ? 200 : 502);
  } catch (error) {
    console.error("customer-notifications error:", error);
    return reply({ success: false, error: String((error as Error)?.message || "internal_server_error") }, 500);
  }
});
