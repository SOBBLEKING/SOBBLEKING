import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

function formatCustomerNotification(message: string, preserveFormatting = false) {
  if (preserveFormatting) return String(message || "").trim();
  let text = String(message || "").replace(/\\n/g, "\n");
  text = text.replace(
    /若您於非營業時間收到此通知[\s\S]*?感謝您的體諒與理解💦?/g,
    "若您在非營業時間收到通知\n可以先留下訊息給我們📩\n\n我們會在營業時間依序處理\n謝謝您的支持與耐心等候💦",
  );
  text = text.replace(/SOBBLEKING｜淚眼蜥王國/g, "SOBBLEKING 淚眼蜥王國");
  text = text.replace(/^SOBBLEKING｜/gm, "✨SOBBLEKING💦｜");
  text = text.replace(
    /您的訂單已確認，目前正在安排商品交付。/g,
    "您的訂單已經確認完成囉\n目前正在為您安排商品交付\n再請您稍等一下下\n我們會盡快為您處理 ✨",
  );
  text = text.replace(
    /完成交付後將另行通知您，感謝您的耐心等候。/g,
    "商品交付完成後\n我們會再傳送通知給您 請不用擔心💦",
  );
  text = text.replace(/[，。！？、；：,.!?;:]/g, " ");
  text = text
    .split("\n")
    .map((line) => line.trim().replace(/[ \t]{2,}/g, " "))
    .join("\n");
  text = text.replace(
    /\n[ \t]*\n(?=(?:訂單編號|訂購商品|訂單狀態|付款狀態|申請編號|會員編號|申請金額|本次入帳|目前餘額|儲值狀態|退款金額|處理原因|拒絕原因|付款方式|存款銀行|申請狀態)｜)/g,
    "\n",
  );
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

function getFrontendMemberCode(member: any): string {
  const rawMemberNo = member?.member_code || member?.customer_code || member?.member_no || "";
  return String(rawMemberNo).replace(/^SB(?=[0-9-])/, "SK");
}

async function attachMemberCodes(db: any, rows: any[]) {
  const ids = [...new Set((rows || []).map((row: any) => String(row.customer_id ?? row.id ?? "")).filter(Boolean))];
  if (!ids.length) return (rows || []).map((row: any) => ({ ...row, member_code: null, member_name: null }));
  const { data, error } = await db.from("customers").select("*").in("id", ids);
  if (error) throw error;
  const members = new Map((data || []).map((row: any) => [String(row.id), row]));
  return (rows || []).map((row: any) => {
    const member: any = members.get(String(row.customer_id ?? row.id ?? "")) || {};
    return {
      ...row,
      member_code: getFrontendMemberCode(member) || null,
      member_name: member.name ?? member.display_name ?? member.line_display_name ?? member.customer_name ?? null,
      line_user_id: member.line_user_id ?? null,
    };
  });
}

async function attachOrderCostStatus(db: any, rows: any[]) {
  const orders = rows || [];
  if (!orders.length) return orders;
  const ids = orders.map((row: any) => String(row.id)).filter(Boolean);
  const { data: items, error } = await db.from("sk_order_items")
    .select("order_id,unit_cost,quantity").in("order_id", ids);
  if (error) throw error;
  const byOrder = new Map<string, any[]>();
  (items || []).forEach((item: any) => {
    const key = String(item.order_id);
    if (!byOrder.has(key)) byOrder.set(key, []);
    byOrder.get(key)!.push(item);
  });
  return orders.map((order: any) => {
    const orderItems = byOrder.get(String(order.id)) || [];
    const missingCount = orderItems.filter((item: any) => item.unit_cost == null).length;
    const costTotal = orderItems.reduce((sum: number, item: any) =>
      sum + (item.unit_cost == null ? 0 : Number(item.unit_cost) * Number(item.quantity || 0)), 0);
    return {
      ...order,
      cost_item_count: orderItems.length,
      cost_missing_count: missingCount,
      cost_complete: orderItems.length > 0 && missingCount === 0,
      product_cost_total: costTotal,
    };
  });
}

async function attachOrderCancellationStats(db: any, rows: any[]) {
  const customerIds = [...new Set((rows || []).map((row: any) => String(row.customer_id || "")).filter(Boolean))];
  if (!customerIds.length) return (rows || []).map((row: any) => ({ ...row, cancellation_count: 0, cancellation_blocked: false, cancellation_exempt: false }));

  // Source of truth: actual cancelled orders, not the auxiliary event table.
  // Include archived orders, exclude test orders, and deduplicate by order id.
  const cancelledOrderIds = new Map<string, Set<string>>();
  const chunkSize = 100;
  for (let i = 0; i < customerIds.length; i += chunkSize) {
    const chunk = customerIds.slice(i, i + chunkSize);
    for (let from = 0; ; from += 500) {
      const { data, error } = await db.from("sk_orders")
        .select("id,customer_id,order_status,customer_status,is_test_order")
        .in("customer_id", chunk)
        .or("order_status.eq.cancelled,customer_status.eq.cancelled")
        .or("is_test_order.is.null,is_test_order.eq.false")
        .range(from, from + 499);
      if (error) throw error;
      const batch = data || [];
      for (const order of batch) {
        const customerId = String(order.customer_id || "");
        const orderId = String(order.id || "");
        if (!customerId || !orderId) continue;
        if (String(order.order_status || "").toLowerCase() !== "cancelled" &&
            String(order.customer_status || "").toLowerCase() !== "cancelled") continue;
        if (!cancelledOrderIds.has(customerId)) cancelledOrderIds.set(customerId, new Set());
        cancelledOrderIds.get(customerId)!.add(orderId);
      }
      if (batch.length < 500) break;
    }
  }

  const { data: accessRows, error: accessError } = await db.from("sk_customer_order_access")
    .select("customer_id,exempt_until_cancel_count").in("customer_id", customerIds);
  if (accessError) throw accessError;
  const restored = new Map<string, number>((accessRows || []).map((item: any) =>
    [String(item.customer_id), Number(item.exempt_until_cancel_count || 0)]));

  return (rows || []).map((row: any) => {
    const id = String(row.customer_id || "");
    const count = cancelledOrderIds.get(id)?.size || 0;
    const exempt = row.member_code === "SKM74846389";
    return {
      ...row,
      cancellation_count: count,
      cancellation_exempt: exempt,
      cancellation_blocked: !exempt && count >= 3 && count > (restored.get(id) || 0),
    };
  });
}

async function fetchAllCustomers(db: any, showArchived: boolean) {
  const all: Record<string, unknown>[] = [];
  const pageSize = 500;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await db.from("customers").select("*")
      .eq("is_archived", showArchived)
      .order("created_at", { ascending: false })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    const batch = (data || []) as Record<string, unknown>[];
    all.push(...batch);
    if (batch.length < pageSize) break;
  }
  return all;
}

async function fetchWalletBalances(db: any, customerIds: string[]) {
  const balances = new Map<string, number>();
  const chunkSize = 100;
  for (let i = 0; i < customerIds.length; i += chunkSize) {
    const chunk = customerIds.slice(i, i + chunkSize);
    const { data, error } = await db.from("sk_wallet_accounts")
      .select("customer_id,balance").in("customer_id", chunk);
    if (error) throw error;
    (data || []).forEach((row: any) => balances.set(String(row.customer_id), Number(row.balance || 0)));
  }
  return balances;
}

async function findMatchingCustomerIds(db: any, query: string): Promise<string[]> {
  const needle = String(query || "").trim().toLowerCase();
  if (!needle) return [];
  const { data, error } = await db.from("customers").select("*")
    .order("created_at", { ascending: false }).limit(2000);
  if (error) throw error;
  return (data || []).filter((member: any) => [
    getFrontendMemberCode(member), member.member_code, member.customer_code, member.member_no, member.name, member.display_name, member.line_display_name,
    member.customer_name, member.line_user_id, member.id,
  ].some(value => String(value ?? "").toLowerCase().includes(needle)))
    .map((member: any) => String(member.id)).filter(Boolean).slice(0, 200);
}

function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(hex.match(/.{2}/g)!.map((part) => parseInt(part, 16)));
}
function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

function formatTopupRequestCode(value: unknown) {
  const raw = String(value || "").trim().toUpperCase();
  const match = raw.match(/^SKT-?([0-9A-F]{8})$/);
  if (match) return "SKT-" + match[1];
  const compact = raw.replace(/-/g, "");
  return "SKT-" + (compact.length >= 8 ? compact.slice(0, 8) : compact);
}

async function sendCustomerLinePush(_lineUserId: string | null | undefined, _message: string, _preserveFormatting = false) {
  // Customer order/top-up status changes are website-notification only.
  // LINE delivery is available only through an explicit admin action.
  return { sent: false, manual_required: true, reason: "automatic_customer_line_notifications_disabled" };
}

async function sendTopupLineNotification(_db: any, _queueId: string) {
  // Legacy queue retained for audit compatibility; never auto-send customer LINE messages.
  return { sent: false, manual_required: true, reason: "automatic_customer_line_notifications_disabled" };
}

async function decryptOrderCredentials(encryptedPayload: string, ivBase64: string, keyHex: string) {
  const key = await crypto.subtle.importKey("raw", hexToBytes(keyHex), { name: "AES-GCM" }, false, ["decrypt"]);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(ivBase64) },
    key,
    fromBase64(encryptedPayload),
  );
  return JSON.parse(new TextDecoder().decode(plaintext));
}

const DEFAULT_ORDER_NOTIFICATION_TEMPLATES = {
  payment_confirmed: {
    title: "付款確認成功",
    auto_enabled: true,
    body: `✨SOBBLEKING💦｜付款確認成功

我們已確認收到您的款項

【訂單資訊】
訂單編號｜{訂單編號}
訂購商品｜{商品明細}
訂單狀態｜已確認付款

開始代儲作業後
我們會再傳送通知給您💦

若您在非營業時間收到通知
可以先留下訊息給我們📩
我們會在營業時間依序處理
謝謝您的支持與耐心等候💦

SOBBLEKING 淚眼蜥王國`
  },
  topup_started: {
    title: "訂單處理通知",
    auto_enabled: true,
    body: `💦 SOBBLEKING｜訂單處理通知

您的訂單目前正在處理中囉！
請暫時關閉寶可夢遊戲🎮

【訂單資訊】
訂單編號｜{訂單編號}
訂購商品｜{商品明細}
訂單狀態｜處理中

我們正在為您安排商品交付
完成後會再通知您！

感謝您的耐心等候與支持🩵

SOBBLEKING｜淚眼蜥王國`
  },
  completed: {
    title: "訂單完成通知",
    auto_enabled: true,
    body: `🎉 SOBBLEKING💦｜訂單完成通知

您的商品已經交付完成囉！
感謝您選擇淚眼蜥王國🩵

【訂單資訊】
訂單編號｜{訂單編號}
訂購商品｜{商品明細}
訂單狀態｜已完成

請確認商品是否已正常收到
若有任何問題
歡迎留下問題描述

💬 喜歡這次的服務嗎？
歡迎到我們的 Threads 貼文底下留言分享您的消費體驗，讓更多人認識淚眼蜥王國！

Threads 評價貼文｜https://www.threads.com/share/GbR05JDdH

期待下次再為您服務💦

SOBBLEKING｜淚眼蜥王國`
  }
};

async function getOrderNotificationTemplates(db: any) {
  const { data, error } = await db.from("sk_admin_settings")
    .select("setting_value").eq("setting_key", "order_notification_templates").maybeSingle();
  if (error) throw error;
  const saved = data?.setting_value && typeof data.setting_value === "object" ? data.setting_value : {};
  const merged: Record<string, any> = {};
  for (const key of ["payment_confirmed", "topup_started", "completed"]) {
    const value = saved[key] && typeof saved[key] === "object" ? saved[key] : {};
    merged[key] = {
      title: typeof value.title === "string" && value.title.trim() ? value.title.trim().slice(0, 100) : DEFAULT_ORDER_NOTIFICATION_TEMPLATES[key as keyof typeof DEFAULT_ORDER_NOTIFICATION_TEMPLATES].title,
      body: typeof value.body === "string" && value.body.trim() ? value.body.trim().slice(0, 2000) : DEFAULT_ORDER_NOTIFICATION_TEMPLATES[key as keyof typeof DEFAULT_ORDER_NOTIFICATION_TEMPLATES].body,
      auto_enabled: typeof value.auto_enabled === "boolean" ? value.auto_enabled : true,
    };
  }
  return merged;
}

function renderOrderNotificationTemplate(template: string, orderNumber: string, items: any[], status: string) {
  const products = (items || []).map((item: any) =>
    String(item.product_name || "商品") + " × " + Number(item.quantity || 1)
  ).join("、") || "—";
  return String(template || "")
    .replace(/\{訂單編號\}/g, String(orderNumber || "—"))
    .replace(/\{商品明細\}/g, products)
    .replace(/\{訂單狀態\}/g, status);
}
async function recordOrderNotificationLog(db: any, entry: {
  record_id: string; record_type?: string; event_type: string; channel: string; recipient: string;
  subject: string; body: string; is_automatic: boolean; sent_by?: string | null;
}) {
  const { error } = await db.from("sk_customer_notification_logs").insert({
    record_type: entry.record_type || "order", record_id: entry.record_id, event_type: entry.event_type,
    channel: entry.channel, recipient: entry.recipient, subject: entry.subject,
    body: entry.body, delivery_status: "sent", is_automatic: entry.is_automatic,
    sent_by: entry.sent_by || null,
  });
  if (error) console.error("Order notification delivery log failed:", error.message);
}


Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ success: false, error: "method_not_allowed" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (!url || !serviceKey || !token || token === authHeader) {
      return reply({ success: false, error: "unauthorized" }, 401);
    }

    const userClient = createClient(url, Deno.env.get("SUPABASE_ANON_KEY") || "", {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: authData, error: authError } = await userClient.auth.getUser(token);
    const user = authData?.user;
    if (authError || !user?.email) return reply({ success: false, error: "unauthorized" }, 401);

    const db = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const email = user.email.toLowerCase();
    const { data: allowed, error: allowError } = await db
      .from("sk_admin_emails").select("email")
      .eq("email", email).eq("is_active", true).maybeSingle();
    if (allowError || !allowed) return reply({ success: false, error: "admin_not_allowed" }, 403);

    const body = await req.json().catch(() => ({}));
    const action = typeof body.action === "string" ? body.action : "";
    const limit = Math.min(100, Math.max(1, Number.isInteger(body.limit) ? body.limit : 50));


    if (action === "notify_admin_new_order") {
      const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
      if (!orderId) return reply({ success: false, error: "order_id_required" }, 400);
      const { data: prior, error: priorError } = await db.from("sk_admin_audit_logs")
        .select("id").eq("action", "notify_admin_new_order").eq("target_id", orderId).limit(1).maybeSingle();
      if (priorError) throw priorError;
      if (prior) return reply({ success: true, data: { already_notified: true } });
      const { data: order, error: orderError } = await db.from("sk_orders")
        .select("id,order_number,total_amount,payment_status,order_status,created_at,customer_id")
        .eq("id", orderId).maybeSingle();
      if (orderError) throw orderError;
      if (!order) return reply({ success: false, error: "order_not_found" }, 404);
      const [{ data: items, error: itemsError }, { data: member, error: memberError }] = await Promise.all([
        db.from("sk_order_items").select("product_name,quantity").eq("order_id", orderId),
        order.customer_id ? db.from("customers").select("display_name,member_code").eq("id", order.customer_id).maybeSingle() : Promise.resolve({data:null,error:null}),
      ]);
      if (itemsError) throw itemsError;
      if (memberError) throw memberError;
      const itemText = (items || []).map((x: any) => String(x.product_name || "商品") + " × " + Number(x.quantity || 1)).join("、") || "未提供商品明細";
      const alertText = ["SOBBLEKING｜收到新訂單", "", "訂單編號｜" + String(order.order_number || order.id), "會員｜" + String(member?.display_name || "未命名會員") + (member?.member_code ? "（" + member.member_code + "）" : ""), "商品｜" + itemText, "訂單金額｜NT$ " + Number(order.total_amount || 0).toLocaleString("zh-TW"), "付款狀態｜" + String(order.payment_status || ""), "訂單狀態｜" + String(order.order_status || ""), "建立時間｜" + new Date(order.created_at).toLocaleString("zh-TW")].join("\n");
      const results: Record<string, unknown> = {};
      const lineToken = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN") || "";
      const adminLineUserId = Deno.env.get("ADMIN_LINE_USER_ID") || "";
      if (lineToken && adminLineUserId) {
        const lineResponse = await fetch("https://api.line.me/v2/bot/message/push", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + lineToken },
          body: JSON.stringify({ to: adminLineUserId, messages: [{ type: "text", text: alertText }] }),
        });
        results.line = { sent: lineResponse.ok, ...(lineResponse.ok ? {} : { error: "LINE HTTP " + lineResponse.status }) };
      } else results.line = { sent: false, error: "LINE admin notification secrets missing" };
      const resendKey = Deno.env.get("RESEND_API_KEY") || "";
      const adminEmail = Deno.env.get("ADMIN_NOTIFICATION_EMAIL") || "";
      const fromEmail = Deno.env.get("RESEND_FROM_EMAIL") || "";
      if (resendKey && adminEmail && fromEmail) {
        const emailResponse = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + resendKey },
          body: JSON.stringify({ from: fromEmail, to: [adminEmail], subject: "SOBBLEKING 新訂單｜" + String(order.order_number || order.id), text: alertText }),
        });
        results.email = { sent: emailResponse.ok, ...(emailResponse.ok ? {} : { error: "Email HTTP " + emailResponse.status }) };
      } else results.email = { sent: false, error: "Email secrets missing (RESEND_API_KEY / ADMIN_NOTIFICATION_EMAIL / RESEND_FROM_EMAIL)" };
      const sent = Boolean((results.line as any)?.sent || (results.email as any)?.sent);
      if (sent) {
        const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
          admin_email: email, action: "notify_admin_new_order", target_type: "order", target_id: orderId,
          details: { order_number: order.order_number, channels: results },
        });
        if (auditError) throw auditError;
      }
      return reply({ success: true, data: { channels: results } });
    }

    if (action === "test_line") {
      const lineToken = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN");
      const adminLineUserId = Deno.env.get("ADMIN_LINE_USER_ID");
      if (!lineToken || !adminLineUserId) {
        return reply({ success: false, error: "line_secrets_missing" }, 400);
      }
      const lineResponse = await fetch("https://api.line.me/v2/bot/message/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + lineToken },
        body: JSON.stringify({
          to: adminLineUserId,
          messages: [{ type: "text", text: " SOBBLEKING LINE 通知測試成功！新訂單成立時，系統會自動通知你。" }]
        })
      });
      if (!lineResponse.ok) {
        const raw = await lineResponse.text();
        let detail = "LINE API rejected the push request";
        try {
          const parsed = JSON.parse(raw);
          if (typeof parsed.message === "string") detail = parsed.message;
          if (Array.isArray(parsed.details) && parsed.details.length) {
            detail += ": " + parsed.details.map((item: any) => [item.property, item.message].filter(Boolean).join(" ")).join("; ");
          }
        } catch { /* Keep generic message for non-JSON responses. */ }
        console.error("Admin LINE test push failed:", lineResponse.status, raw.slice(0, 500));
        return reply({ success: false, error: "line_push_failed: HTTP " + lineResponse.status + " - " + detail, status: lineResponse.status }, 502);
      }
      return reply({ success: true, data: { sent: true } });
    }


    if (action === "delete_order") {
      const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      if (!orderId || !reason) return reply({ success: false, error: "order_id_and_reason_required" }, 400);
      const { data: order, error: readError } = await db.from("sk_orders")
        .select("id,order_number,total_amount,payment_status,order_status,wallet_amount_used,is_archived,created_at")
        .eq("id", orderId).maybeSingle();
      if (readError) throw readError;
      if (!order) return reply({ success: false, error: "order_not_found" }, 404);
      const [
        { count: walletCount, error: walletError },
        { count: couponCount, error: couponError },
      ] = await Promise.all([
        db.from("sk_wallet_transactions").select("id", { count: "exact", head: true }).eq("reference_id", orderId),
        db.from("sk_coupon_redemptions").select("id", { count: "exact", head: true }).eq("order_id", orderId),
      ]);
      if (walletError) throw walletError;
      if (couponError) throw couponError;
      if (order.payment_status !== "unpaid" || Number(order.wallet_amount_used || 0) > 0 ||
          (walletCount || 0) > 0 || (couponCount || 0) > 0) {
        return reply({ success: false, error: "order_has_financial_or_related_records_cannot_delete_archive_instead" }, 409);
      }
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "delete_order", target_type: "order", target_id: orderId,
        details: { order_number: order.order_number, total_amount: order.total_amount,
          payment_status: order.payment_status, order_status: order.order_status,
          was_archived: order.is_archived, created_at: order.created_at, reason },
      });
      if (auditError) return reply({ success: false, error: "order_delete_audit_failed" }, 500);
      const { error: deleteError } = await db.from("sk_orders").delete().eq("id", orderId);
      if (deleteError) {
        console.error("Order permanent delete failed:", deleteError.message);
        return reply({ success: false, error: deleteError.code === "23503"
          ? "order_has_financial_or_related_records_cannot_delete_archive_instead"
          : "order_permanent_delete_failed" }, 409);
      }
      return reply({ success: true, data: { id: orderId, deleted: true } });
    }

    if (action === "archive_order" || action === "restore_order") {
      const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      if (!orderId || !reason) return reply({ success: false, error: "order_id_and_reason_required" }, 400);
      const restoring = action === "restore_order";
      const { data: order, error: readError } = await db.from("sk_orders")
        .select("id,order_number,payment_status,order_status,is_archived,archived_at,archived_by,archive_reason,created_at")
        .eq("id", orderId).maybeSingle();
      if (readError) throw readError;
      if (!order) return reply({ success: false, error: "order_not_found" }, 404);
      if (restoring && !order.is_archived) return reply({ success: false, error: "order_not_archived" }, 409);
      if (!restoring && order.is_archived) return reply({ success: false, error: "order_already_archived" }, 409);
      if (restoring) {
        const { data: latestOrders, error: latestError } = await db.from("sk_orders")
          .select("id").order("created_at", { ascending: false }).order("id", { ascending: false }).limit(100);
        if (latestError) throw latestError;
        if (!(latestOrders || []).some((row: any) => String(row.id) === orderId)) {
          return reply({ success: false, error: "order_outside_latest_100_auto_archived" }, 409);
        }
      }
      const now = new Date().toISOString();
      const patch = restoring
        ? { is_archived: false, archived_at: null, archived_by: null, archive_reason: null, updated_at: now }
        : { is_archived: true, archived_at: now, archived_by: email, archive_reason: reason, updated_at: now };
      const { data: updated, error: updateError } = await db.from("sk_orders").update(patch)
        .eq("id", orderId).eq("is_archived", restoring)
        .select("id,order_number,is_archived,archived_at,archived_by,archive_reason").maybeSingle();
      if (updateError) throw updateError;
      if (!updated) return reply({ success: false, error: "order_archive_state_changed_retry" }, 409);
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email,
        action: restoring ? "restore_order" : "archive_order",
        target_type: "order",
        target_id: orderId,
        details: {
          order_number: order.order_number,
          reason,
          payment_status: order.payment_status,
          order_status: order.order_status,
          previous_archive_reason: order.archive_reason,
          archived_at: restoring ? order.archived_at : now,
        },
      });
      if (auditError) {
        const rollback = restoring
          ? { is_archived: true, archived_at: order.archived_at, archived_by: order.archived_by, archive_reason: order.archive_reason }
          : { is_archived: false, archived_at: null, archived_by: null, archive_reason: null };
        const { error: rollbackError } = await db.from("sk_orders").update(rollback).eq("id", orderId);
        if (rollbackError) console.error("Order archive rollback failed:", rollbackError.message);
        return reply({ success: false, error: "order_archive_audit_failed" }, 500);
      }
      return reply({ success: true, data: updated });
    }

    if (action === "update_google_verification_status") {
      const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
      const status = typeof body.status === "string" ? body.status : "";
      const allowedStatuses = ["awaiting_customer", "available", "unavailable", "completed", "not_asked"];
      if (!orderId || !allowedStatuses.includes(status)) {
        return reply({ success: false, error: "order_id_and_valid_status_required" }, 400);
      }
      const { data: order, error: orderError } = await db.from("sk_orders")
        .select("id,login_method,is_archived").eq("id", orderId).maybeSingle();
      if (orderError) throw orderError;
      if (!order) return reply({ success: false, error: "order_not_found" }, 404);
      if (order.is_archived) return reply({ success: false, error: "archived_order_read_only" }, 409);
      const loginMethod = String(order.login_method || "").trim().toLowerCase();
      if (loginMethod !== "google" && loginMethod !== "ptc google") {
        return reply({ success: false, error: "google_verification_not_required" }, 409);
      }
      const { data: prior, error: priorError } = await db.from("sk_order_google_verification")
        .select("ask_count,asked_at,response_at,completed_at").eq("order_id", orderId).maybeSingle();
      if (priorError) throw priorError;
      const now = new Date().toISOString();
      const update: Record<string, unknown> = {
        order_id: orderId, status, updated_by: email, updated_at: now,
        ask_count: Number(prior?.ask_count || 0) + (body.increment_ask === true ? 1 : 0),
        asked_at: body.increment_ask === true ? now : (prior?.asked_at ?? null),
        response_at: status === "available" || status === "unavailable" ? now : (prior?.response_at ?? null),
        completed_at: status === "completed" ? now : (prior?.completed_at ?? null),
      };
      if (status === "not_asked") {
        update.asked_at = null; update.response_at = null; update.completed_at = null; update.ask_count = 0;
      }
      const { data: updated, error: updateError } = await db.from("sk_order_google_verification")
        .upsert(update, { onConflict: "order_id" }).select("*").single();
      if (updateError) throw updateError;
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "google_verification_status_updated",
        target_type: "order", target_id: orderId,
        details: { status, increment_ask: body.increment_ask === true },
      });
      if (auditError) console.error("Google verification audit log failed:", auditError.message);
      return reply({ success: true, data: updated });
    }

    if (action === "save_order_item_costs") {
      const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
      const entries = Array.isArray(body.items) ? body.items : [];
      if (!orderId || !entries.length) return reply({ success: false, error: "order_id_and_items_required" }, 400);
      if (entries.length > 100) return reply({ success: false, error: "too_many_order_items" }, 400);
      const { data: order, error: orderError } = await db.from("sk_orders")
        .select("id,order_number,payment_status").eq("id", orderId).maybeSingle();
      if (orderError) throw orderError;
      if (!order) return reply({ success: false, error: "order_not_found" }, 404);
      const { data: orderItems, error: itemsError } = await db.from("sk_order_items")
        .select("id,product_name,quantity,unit_cost,cost_type,cost_note").eq("order_id", orderId);
      if (itemsError) throw itemsError;
      const allowed = new Set((orderItems || []).map((item: any) => String(item.id)));
      const normalized = entries.map((entry: any) => {
        const itemId = typeof entry.item_id === "string" ? entry.item_id : "";
        const cost = entry.unit_cost === "" || entry.unit_cost === null || entry.unit_cost === undefined ? null : Number(entry.unit_cost);
        const type = entry.cost_type === "first_topup" || entry.cost_type === "regular" || entry.cost_type === "other" ? entry.cost_type : null;
        const note = typeof entry.cost_note === "string" ? entry.cost_note.trim().slice(0, 500) : "";
        if (!itemId || !allowed.has(itemId) || (cost !== null && (!Number.isFinite(cost) || cost < 0 || Math.round(cost * 100) !== cost * 100)) || (cost !== null && !type)) {
          throw new Error("invalid_order_item_cost_input");
        }
        return { item_id: itemId, unit_cost: cost, cost_type: cost === null ? null : type, cost_note: cost === null ? null : (note || null) };
      });
      for (const entry of normalized) {
        const { error } = await db.from("sk_order_items").update({
          unit_cost: entry.unit_cost, cost_type: entry.cost_type, cost_note: entry.cost_note,
        }).eq("id", entry.item_id).eq("order_id", orderId);
        if (error) throw error;
      }
      const { data: savedItems, error: savedError } = await db.from("sk_order_items")
        .select("id,product_name,quantity,unit_price,subtotal,unit_cost,cost_type,cost_note").eq("order_id", orderId);
      if (savedError) throw savedError;
      const missingCount = (savedItems || []).filter((item: any) => item.unit_cost === null).length;
      const costTotal = (savedItems || []).reduce((sum: number, item: any) => sum + (item.unit_cost === null ? 0 : Number(item.unit_cost) * Number(item.quantity || 0)), 0);
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "save_order_item_costs", target_type: "order", target_id: orderId,
        details: { order_number: order.order_number, item_count: normalized.length, missing_cost_count: missingCount, cost_total: costTotal },
      });
      if (auditError) console.error("Order item cost audit log failed:", auditError.message);
      return reply({ success: true, data: { items: savedItems || [], missing_cost_count: missingCount, product_cost_total: costTotal } });
    }

    if (action === "order_credentials") {
      const orderId = typeof body.order_id === "string" ? body.order_id : "";
      if (!orderId) return reply({ success: false, error: "order_id_required" }, 400);
      const encryptionKeyHex = Deno.env.get("ORDER_CREDENTIALS_ENCRYPTION_KEY") || "";
      const { data: order, error: orderError } = await db.from("sk_orders")
        .select("id,order_number,customer_id,total_amount,wallet_amount_used,external_due,payment_method,payment_status,order_status,customer_status,note,created_at,paid_at,received_amount,excess_amount,excess_wallet_credited,login_method,login_surcharge_amount,is_archived,archived_at,archived_by,archive_reason")
        .eq("id", orderId).maybeSingle();
      if (orderError) throw orderError;
      if (!order) return reply({ success: false, error: "order_not_found" }, 404);
      const [{ data: credential, error: credentialError }, { data: items, error: itemsError }, { data: walletUse, error: walletUseError }, { data: walletAccount, error: walletAccountError }] = await Promise.all([
        db.from("sk_order_credentials").select("encrypted_payload,iv,submitted_at,updated_at").eq("order_id", orderId).maybeSingle(),
        db.from("sk_order_items").select("id,product_name,unit_price,quantity,subtotal,unit_cost,cost_type,cost_note").eq("order_id", orderId),
        db.from("sk_wallet_transactions").select("balance_before,balance_after,amount").eq("reference_id", orderId).eq("transaction_type", "purchase").maybeSingle(),
        db.from("sk_wallet_accounts").select("balance").eq("customer_id", order.customer_id).maybeSingle(),
      ]);
      if (credentialError) throw credentialError;
      if (itemsError) throw itemsError;
      if (walletUseError) throw walletUseError;
      if (walletAccountError) throw walletAccountError;
      const { data: googleVerification, error: googleVerificationError } = await db.from("sk_order_google_verification")
        .select("status,asked_at,response_at,completed_at,ask_count,updated_at").eq("order_id", orderId).maybeSingle();
      if (googleVerificationError) throw googleVerificationError;
      let credentials = null;
      let credentialsError: string | null = null;
      if (credential) {
        if (!/^[0-9a-fA-F]{64}$/.test(encryptionKeyHex)) {
          credentialsError = "credentials_encryption_key_missing";
        } else {
          try {
            credentials = await decryptOrderCredentials(
              credential.encrypted_payload,
              credential.iv,
              encryptionKeyHex,
            );
            credentials.submitted_at = credential.submitted_at;
            credentials.updated_at = credential.updated_at;
            const { error: logError } = await db.from("sk_order_credential_access_logs").insert({
              order_id: orderId,
              admin_email: email,
            });
            if (logError) console.error("Credential access audit log failed:", logError.message);
          } catch (decryptError) {
            console.error("Order credential decryption failed:", decryptError);
            credentialsError = "credentials_decryption_failed";
          }
        }
      }
      const [orderWithMemberCode] = await attachMemberCodes(db, [order]);
      orderWithMemberCode.customer_code = orderWithMemberCode.member_code;
      const { data: orderCustomer, error: orderCustomerError } = await db.from("customers")
        .select("line_user_id").eq("id", order.customer_id).maybeSingle();
      if (orderCustomerError) throw orderCustomerError;
      orderWithMemberCode.line_user_id = orderCustomer?.line_user_id ?? null;
      return reply({ success: true, data: { order: orderWithMemberCode, items: items || [], credentials, credentials_error: credentialsError, google_verification: googleVerification || { status: "not_asked", ask_count: 0, asked_at: null, response_at: null, completed_at: null }, wallet_payment: {
        balance_before: walletUse?.balance_before ?? null,
        balance_after: walletUse?.balance_after ?? null,
        current_balance: walletAccount?.balance ?? null,
      } } });
    }

    if (action === "cancel_order") {
      const orderId = typeof body.order_id === "string" ? body.order_id : "";
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      if (!orderId || !reason) return reply({ success: false, error: "order_id_and_reason_required" }, 400);
      const { data: order, error: orderError } = await db.from("sk_orders")
        .select("id,order_number,payment_status,order_status")
        .eq("id", orderId).maybeSingle();
      if (orderError) throw orderError;
      if (!order) return reply({ success: false, error: "order_not_found" }, 404);
      if (order.order_status === "cancelled") return reply({ success: true, data: { already_cancelled: true, order_id: orderId } });
      const now = new Date().toISOString();
      // Cancellation is an order-state action only. Never alter payment, wallet, or refund ledgers here.
      const { data: updated, error: updateError } = await db.from("sk_orders").update({
        order_status: "cancelled", customer_status: "cancelled", updated_at: now,
      }).eq("id", orderId).neq("order_status", "cancelled")
        .select("id,order_number,payment_status,order_status,customer_status,updated_at").maybeSingle();
      if (updateError) throw updateError;
      if (!updated) return reply({ success: false, error: "order_status_changed_retry" }, 409);
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "cancel_order", target_type: "order", target_id: orderId,
        details: { order_number: order.order_number, reason, previous_status: order.order_status, previous_payment_status: order.payment_status, order_status: "cancelled" },
      });
      if (auditError) console.error("Order cancellation audit log failed:", auditError.message);

      // Notify only after the order has been successfully marked cancelled.
      let customerNotification: Record<string, unknown> | null = null;
      try {
        const [{ data: fullOrder, error: fullOrderError }, { data: items, error: itemsError }] = await Promise.all([
          db.from("sk_orders").select("id,order_number,customer_id").eq("id", orderId).maybeSingle(),
          db.from("sk_order_items").select("product_name,quantity").eq("order_id", orderId),
        ]);
        if (fullOrderError) throw fullOrderError;
        if (itemsError) throw itemsError;
        const { data: customer, error: customerError } = fullOrder?.customer_id
          ? await db.from("customers").select("line_user_id").eq("id", fullOrder.customer_id).maybeSingle()
          : { data: null, error: null };
        if (customerError) throw customerError;
        const itemLines = ["訂購商品｜" + (items || []).map((item: any) => String(item.product_name || "商品") + " × " + Number(item.quantity || 1)).join("、")];
        const paidNote = order.payment_status === "paid"
          ? "此訂單已有付款紀錄；本次取消不代表退款完成，退款將另行處理。"
          : order.payment_status === "refunded"
            ? "此訂單的退款紀錄已完成。"
            : "本次訂單尚未完成付款。";
        const message = [
          "SOBBLEKING｜訂單取消通知", "",
          "您好，您的訂單已由客服協助取消。", "",
          "【訂單資訊】",
          "訂單編號｜" + String(fullOrder?.order_number || order.order_number),
          ...itemLines,
          "訂單狀態｜已取消",
          "付款狀態｜" + String(order.payment_status || "未知"),
          paidNote,
          "取消原因｜" + reason,
          "",
          "若有疑問，歡迎聯繫 SOBBLEKING 官方客服。",
          "",
          "SOBBLEKING｜淚眼蜥王國 💦",
        ].join("\n");
        customerNotification = await sendCustomerLinePush(customer?.line_user_id, message);
      } catch (notifyError) {
        console.error("Customer cancelled-order LINE notification error:", notifyError);
        customerNotification = { sent: false, error: "notification_failed" };
      }
      return reply({ success: true, data: updated, customer_notification: customerNotification });
    }

    if (action === "start_order_topup") {
      const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
        return reply({ success: false, error: "invalid_order_id" }, 400);
      }
      const { data: order, error: orderError } = await db.from("sk_orders")
        .select("id,order_number,customer_id,payment_status,order_status,customer_status,is_archived")
        .eq("id", orderId).maybeSingle();
      if (orderError) throw orderError;
      if (!order || order.is_archived) return reply({ success: false, error: "order_not_found_or_archived" }, 404);
      if (order.order_status === "cancelled" || order.customer_status === "cancelled" || order.payment_status === "refunded") return reply({ success: false, error: "cancelled_or_refunded_order_cannot_start_topup" }, 409);
      if (order.payment_status !== "paid") return reply({ success: false, error: "payment_must_be_confirmed_first" }, 409);
      if (order.customer_status === "completed") {
        return reply({ success: true, data: { already_completed: true, order } });
      }
      let updated: any = order;
      if (order.customer_status !== "processing") {
        const now = new Date().toISOString();
        let updateQuery = db.from("sk_orders").update({
          order_status: "processing", customer_status: "processing", updated_at: now,
        }).eq("id", orderId);
        updateQuery = order.customer_status == null
          ? updateQuery.is("customer_status", null)
          : updateQuery.eq("customer_status", order.customer_status);
        const { data, error: updateError } = await updateQuery
          .select("id,order_number,customer_id,order_status,customer_status,updated_at").maybeSingle();
        if (updateError) throw updateError;
        if (!data) return reply({ success: false, error: "order_status_changed_retry" }, 409);
        updated = data;
      }
      const [{ data: items, error: itemsError }, { data: customer, error: customerError }] = await Promise.all([
        db.from("sk_order_items").select("product_name,quantity").eq("order_id", orderId),
        db.from("customers").select("line_user_id").eq("id", order.customer_id).maybeSingle(),
      ]);
      if (itemsError) throw itemsError;
      if (customerError) throw customerError;
      let customerNotification: Record<string, unknown> | null = null;
      try {
        const templates = await getOrderNotificationTemplates(db);
        if (templates.topup_started.auto_enabled) {
          const { data: existingNotice, error: existingError } = await db.from("sk_customer_notifications")
            .select("id").eq("record_type", "order").eq("record_id", orderId)
            .eq("event_type", "order_topup_started").limit(1).maybeSingle();
          if (existingError) throw existingError;
          if (!existingNotice) {
            const message = renderOrderNotificationTemplate(templates.topup_started.body, String(order.order_number || "—"), items || [], "處理中");
            const { data: notification, error: notificationError } = await db.from("sk_customer_notifications").insert({
              customer_id: order.customer_id, record_type: "order", record_id: orderId,
              record_number: order.order_number, event_type: "order_topup_started",
              title: templates.topup_started.title, body: message,
            }).select("id,title,body,created_at").single();
            if (notificationError) throw notificationError;
            customerNotification = { sent: true, channel: "member_center", notification };
            await recordOrderNotificationLog(db, {
              record_id: orderId, event_type: "order_topup_started", channel: "member_center",
              recipient: order.customer_id, subject: templates.topup_started.title,
              body: message, is_automatic: true, sent_by: "system",
            });
          } else {
            customerNotification = { sent: true, duplicate: true, channel: "member_center", notification_id: existingNotice.id };
          }
        } else {
          customerNotification = { sent: false, skipped: true, reason: "auto_notification_disabled" };
        }
      } catch (notifyError) {
        console.error("Customer top-up-start notification error:", notifyError);
        customerNotification = { sent: false, error: "notification_failed" };
      }
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "start_order_topup", target_type: "order", target_id: orderId,
        details: { order_number: order.order_number, previous_customer_status: order.customer_status, customer_status: "processing", customer_notification: customerNotification },
      });
      if (auditError) console.error("Start top-up audit log failed:", auditError.message);
      return reply({ success: true, data: updated, customer_notification: customerNotification });
    }

    if (action === "update_order_field") {
      const orderId = typeof body.order_id === "string" ? body.order_id : "";
      const field = ["payment_status","order_status","customer_status"].includes(String(body.field)) ? String(body.field) : "";
      const value = typeof body.value === "string" ? body.value : "";
      if (!orderId || !field) return reply({ success: false, error: "invalid_order_update_input" }, 400);
      const { data: order, error: orderError } = await db.from("sk_orders").select("id,order_number,payment_status,order_status,customer_status").eq("id", orderId).maybeSingle();
      if (orderError) throw orderError;
      if (!order) return reply({ success: false, error: "order_not_found" }, 404);
      const allowed = field === "payment_status" ? ["unpaid", "paid", "refunded"] : field === "order_status" ? ["pending", "processing", "completed", "cancelled"] : ["created","waiting_payment","paid_confirmed","processing","completed","cancelled","refunded"];
      if (!allowed.includes(value)) return reply({ success: false, error: "unsupported_order_status" }, 400);
      if (field === "payment_status") {
        if (value === "paid") return reply({ success: false, error: "use_payment_confirmation_with_received_amount" }, 409);
        if (value === "paid" && order.payment_status !== "unpaid") return reply({ success: false, error: "only_unpaid_orders_can_be_marked_paid" }, 409);
        if (value === "unpaid" && order.payment_status !== "unpaid") return reply({ success: false, error: "paid_or_refunded_orders_cannot_be_reverted_to_unpaid" }, 409);
        if (value === "refunded" && order.payment_status !== "paid") return reply({ success: false, error: "only_paid_orders_can_be_marked_refunded" }, 409);
      }
      if (field === "order_status" && value === "cancelled" && order.payment_status !== "unpaid") return reply({ success: false, error: "paid_orders_cannot_be_cancelled_without_refund" }, 409);
      const cancellationReason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      if (field === "order_status" && value === "cancelled" && !cancellationReason) return reply({ success: false, error: "order_cancellation_reason_required" }, 400);
      const now = new Date().toISOString();
      const update: Record<string, unknown> = { [field]: value, updated_at: now };
      // Keep the internal order status and the customer-facing status in sync.
      if (field === "order_status") {
        if (value === "pending") update.customer_status = "waiting_payment";
        else if (value === "processing") update.customer_status = "processing";
        else if (value === "completed") update.customer_status = "completed";
        else if (value === "cancelled") update.customer_status = "cancelled";
      }
      if (field === "customer_status") {
        if (value === "created" || value === "waiting_payment") update.order_status = "pending";
        else if (value === "paid_confirmed" || value === "processing") update.order_status = "processing";
        else if (value === "completed") update.order_status = "completed";
        else if (value === "cancelled") update.order_status = "cancelled";
      }
      if (field === "payment_status" && value === "unpaid" && !["cancelled","refunded"].includes(String(order.customer_status || ""))) {
        update.customer_status = "waiting_payment";
      }
      if (field === "payment_status" && value === "paid") {
        update.paid_at = now;
        update.order_status = "processing";
        update.customer_status = "paid_confirmed";
      }
      if (field === "payment_status" && value === "refunded") {
        update.customer_status = "refunded";
      }
      const { data: updated, error: updateError } = await db.from("sk_orders").update(update).eq("id", orderId).eq(field, order[field]).select("id,order_number,payment_status,order_status,customer_status,paid_at,updated_at").maybeSingle();
      if (updateError) throw updateError;
      if (!updated) return reply({ success: false, error: "order_status_changed_retry" }, 409);
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({ admin_email: email, action: "update_order_field", target_type: "order", target_id: orderId, details: { order_number: order.order_number, field, previous_value: order[field], new_value: value, ...(field === "order_status" && value === "cancelled" ? { reason: cancellationReason } : {}) } });
      if (auditError) console.error("Order status audit log failed:", auditError.message);

      // Notify the customer whenever an order status changes, not only when it is completed.
      let customerNotification: Record<string, unknown> | null = null;
      const effectiveCustomerStatus = String(updated.customer_status || order.customer_status || "");
      const orderStatusChanged = (field === "order_status" && order.order_status !== value) ||
        (field === "customer_status" && order.customer_status !== value);
      const refundStatusChanged = field === "payment_status" && order.payment_status !== value && value === "refunded";
      if ((orderStatusChanged && effectiveCustomerStatus === "completed") || refundStatusChanged) {
        try {
          const [{ data: fullOrder, error: fullOrderError }, { data: items, error: itemsError }] = await Promise.all([
            db.from("sk_orders").select("id,order_number,customer_id").eq("id", orderId).maybeSingle(),
            db.from("sk_order_items").select("product_name,quantity").eq("order_id", orderId),
          ]);
          if (fullOrderError) throw fullOrderError;
          if (itemsError) throw itemsError;
          const { data: customer, error: customerError } = fullOrder?.customer_id
            ? await db.from("customers").select("line_user_id").eq("id", fullOrder.customer_id).maybeSingle()
            : { data: null, error: null };
          if (customerError) throw customerError;
          const itemLines = ["訂購商品｜" + (items || []).map((item: any) => String(item.product_name || "商品") + " × " + Number(item.quantity || 1)).join("、")];
          const orderNumber = String(fullOrder?.order_number || order.order_number);
          const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
          let message: string;
          if (refundStatusChanged) {
            message = [
              "SOBBLEKING｜訂單退款完成", "",
              "您的訂單已完成退款處理。", "",
              "【訂單資訊】", "訂單編號｜" + orderNumber, ...itemLines,
              "付款狀態｜已退款", "", "如有疑問，歡迎聯繫官方客服。", "",
              "若您於非營業時間收到此通知\n或有其他需求，請耐心等候\n我們將於營業時間依序處理及回覆。\n感謝您的體諒與理解💦", "",
            "SOBBLEKING｜淚眼蜥王國",
            ].join("\n");
          } else if (effectiveCustomerStatus === "waiting_payment") {
            message = [
              "SOBBLEKING｜訂單等待確認", "",
              "我們已收到您的訂單，目前正在安排處理。", "",
              "【訂單資訊】", "訂單編號｜" + orderNumber, ...itemLines,
              "訂單狀態｜待確認", "",
              "請稍候，完成確認後將另行通知您。", "感謝您耐心等候，如有疑問請留言", "",
              "若您於非營業時間收到此通知\n或有其他需求，請耐心等候\n我們將於營業時間依序處理及回覆。\n感謝您的體諒與理解💦", "",
            "SOBBLEKING｜淚眼蜥王國",
            ].join("\n");
          } else if (effectiveCustomerStatus === "processing") {
            message = [
              "SOBBLEKING｜訂單處理中", "",
              "您的訂單已確認，目前正在安排商品交付。", "",
              "【訂單資訊】", "訂單編號｜" + orderNumber, ...itemLines,
              "訂單狀態｜處理中", "", "完成交付後將另行通知您，感謝您的耐心等候。", "",
              "若您於非營業時間收到此通知\n或有其他需求，請耐心等候\n我們將於營業時間依序處理及回覆。\n感謝您的體諒與理解💦", "",
            "SOBBLEKING｜淚眼蜥王國",
            ].join("\n");
          } else if (value === "completed") {
            const templates = await getOrderNotificationTemplates(db);
            if (templates.completed.auto_enabled) {
              message = renderOrderNotificationTemplate(templates.completed.body, orderNumber, items || [], "已完成");
            } else {
              message = "";
            }
          } else {
            message = [
              "SOBBLEKING｜訂單處理異常", "",
              "很抱歉，您的訂單目前無法完成。", "",
              "【訂單資訊】", "訂單編號｜" + orderNumber, ...itemLines,
              "訂單狀態｜處理失敗", "處理原因｜" + (reason || "本次訂單未能完成，請聯繫官方客服。"),
              "", "若有疑問，歡迎聯繫 SOBBLEKING 官方客服。", "",
              "若您於非營業時間收到此通知\n或有其他需求，請耐心等候\n我們將於營業時間依序處理及回覆。\n感謝您的體諒與理解💦", "",
            "SOBBLEKING｜淚眼蜥王國",
            ].join("\n");
          }
          if (orderStatusChanged && value === "completed") {
            const templates = await getOrderNotificationTemplates(db);
            if (templates.completed.auto_enabled) {
              const { data: existingNotice, error: existingError } = await db.from("sk_customer_notifications")
                .select("id").eq("record_type", "order").eq("record_id", orderId)
                .eq("event_type", "order_completed").limit(1).maybeSingle();
              if (existingError) throw existingError;
              if (!existingNotice) {
                const completedMessage = renderOrderNotificationTemplate(templates.completed.body, orderNumber, items || [], "已完成");
                const { data: notification, error: notificationError } = await db.from("sk_customer_notifications").insert({
                  customer_id: fullOrder.customer_id, record_type: "order", record_id: orderId,
                  record_number: orderNumber, event_type: "order_completed",
                  title: templates.completed.title, body: completedMessage,
                }).select("id,title,body,created_at").single();
                if (notificationError) throw notificationError;
                customerNotification = { sent: true, channel: "member_center", notification };
                await recordOrderNotificationLog(db, {
                  record_id: orderId, event_type: "order_completed", channel: "member_center",
                  recipient: fullOrder.customer_id, subject: templates.completed.title,
                  body: completedMessage, is_automatic: true, sent_by: "system",
                });
              } else {
                customerNotification = { sent: true, duplicate: true, channel: "member_center", notification_id: existingNotice.id };
              }
            } else {
              customerNotification = { sent: false, skipped: true, reason: "auto_notification_disabled" };
            }
          } else {
            // Order status automation is member-center only. LINE messages are sent
            // exclusively after an explicit administrator action from the order detail UI.
            customerNotification = { sent: false, skipped: true, reason: "line_requires_manual_admin_action" };
          }
        } catch (notifyError) {
          console.error("Customer order status member-center notification error:", notifyError);
          customerNotification = { sent: false, error: "notification_failed" };
        }
      }
      return reply({ success: true, data: updated, customer_notification: customerNotification });
    }

    if (action === "confirm_order_payment") {
      const orderId = typeof body.order_id === "string" ? body.order_id : "";
      const receivedAmount = Number(body.received_amount);
      if (!orderId || !Number.isSafeInteger(receivedAmount) || receivedAmount < 0) return reply({ success: false, error: "invalid_payment_confirmation_input" }, 400);
      const { data, error } = await db.rpc("sk_confirm_order_payment", {
        p_order_id: orderId, p_received_amount: receivedAmount, p_admin_email: email,
      });
      if (error) return reply({ success: false, error: error.message || "order_payment_confirmation_failed" }, 409);
      // The payment RPC updates the internal payment fields; also advance the customer-facing state.
      const { error: customerStatusUpdateError } = await db.from("sk_orders")
        .update({ customer_status: "paid_confirmed", updated_at: new Date().toISOString() })
        .eq("id", orderId).eq("payment_status", "paid");
      if (customerStatusUpdateError) throw customerStatusUpdateError;
      let customerNotification: Record<string, unknown> | null = null;
      try {
        const { data: confirmedOrder, error: confirmedOrderError } = await db.from("sk_orders")
          .select("id,order_number,customer_id,order_status,customer_status").eq("id", orderId).maybeSingle();
        if (confirmedOrderError) throw confirmedOrderError;
        if (!confirmedOrder) throw new Error("confirmed_order_not_found");
        const [{ data: items, error: itemsError }, { data: customer, error: customerError }] = await Promise.all([
          db.from("sk_order_items").select("product_name,quantity").eq("order_id", orderId),
          db.from("customers").select("line_user_id").eq("id", confirmedOrder.customer_id).maybeSingle(),
        ]);
        if (itemsError) throw itemsError;
        if (customerError) throw customerError;
        const itemLines = ["訂購商品｜" + (items || []).map((item: any) => String(item.product_name || "商品") + " × " + Number(item.quantity || 1)).join("、")];
        const templates = await getOrderNotificationTemplates(db);
        const message = templates.payment_confirmed.auto_enabled
          ? renderOrderNotificationTemplate(templates.payment_confirmed.body, String(confirmedOrder.order_number || "—"), items || [], "處理中")
          : "";
        if (templates.payment_confirmed.auto_enabled) {
          const { data: existingSiteNotice, error: existingNoticeError } = await db.from("sk_customer_notifications")
            .select("id").eq("record_type", "order").eq("record_id", orderId)
            .eq("event_type", "order_payment_confirmed").limit(1).maybeSingle();
          if (existingNoticeError) throw existingNoticeError;
          if (!existingSiteNotice) {
            const { data: siteNotice, error: siteNoticeError } = await db.from("sk_customer_notifications").insert({
              customer_id: confirmedOrder.customer_id, record_type: "order", record_id: orderId,
              record_number: confirmedOrder.order_number, event_type: "order_payment_confirmed",
              title: templates.payment_confirmed.title, body: message,
            }).select("id,title,body,created_at").single();
            if (siteNoticeError) throw siteNoticeError;
            customerNotification = { sent: true, channel: "member_center", notification: siteNotice };
            await recordOrderNotificationLog(db, {
              record_id: orderId, event_type: "order_payment_confirmed", channel: "member_center",
              recipient: confirmedOrder.customer_id, subject: templates.payment_confirmed.title,
              body: message, is_automatic: true, sent_by: "system",
            });
          } else {
            customerNotification = { sent: true, duplicate: true, channel: "member_center", notification_id: existingSiteNotice.id };
          }
        } else {
          customerNotification = { sent: false, skipped: true, reason: "auto_notification_disabled" };
        }
      } catch (notifyError) {
        console.error("Customer payment-confirmed LINE notification error:", notifyError);
        customerNotification = { sent: false, error: "notification_failed" };
      }
      return reply({ success: true, data, customer_notification: customerNotification });
    }

    if (action === "revenue_history") {
      const { data: orders, error } = await db.from("sk_orders")
        .select("id,order_number,customer_id,total_amount,received_amount,wallet_amount_used,external_due,excess_amount,payment_method,payment_bank,payment_status,order_status,login_method,login_surcharge_amount,paid_at,created_at,updated_at,note")
        .in("payment_status", ["paid", "refunded"])
        .eq("is_test_order", false)
        .eq("is_archived", false)
        .order("paid_at", { ascending: false, nullsFirst: false })
        .order("created_at", { ascending: false })
        .limit(5000);
      if (error) throw error;
      const rows = orders || [];
      const orderIds = rows.map((r: any) => r.id).filter(Boolean);
      const customerIds = [...new Set(rows.map((r: any) => r.customer_id).filter(Boolean))];
      const [{ data: items, error: itemsError }, { data: customers, error: customersError }] = await Promise.all([
        orderIds.length ? db.from("sk_order_items").select("order_id,product_name,unit_price,unit_cost,quantity,subtotal").in("order_id", orderIds) : Promise.resolve({ data: [], error: null }),
        customerIds.length ? db.from("customers").select("id,display_name,member_code").in("id", customerIds) : Promise.resolve({ data: [], error: null }),
      ]);
      if (itemsError) throw itemsError;
      if (customersError) throw customersError;
      const itemsByOrder = new Map<string, any[]>();
      (items || []).forEach((item: any) => {
        const key = String(item.order_id);
        if (!itemsByOrder.has(key)) itemsByOrder.set(key, []);
        itemsByOrder.get(key)!.push(item);
      });
      const customerById = new Map((customers || []).map((c: any) => [String(c.id), c]));
      const enriched = rows.map((order: any) => {
        const member = customerById.get(String(order.customer_id));
        return {
          ...order,
          member_name: member?.name || member?.display_name || member?.line_display_name || member?.customer_name || "未命名會員",
          member_code: getFrontendMemberCode(member),
          items: itemsByOrder.get(String(order.id)) || [],
          product_cost_total: (itemsByOrder.get(String(order.id)) || []).reduce((sum: number, item: any) => sum + (item.unit_cost == null ? 0 : Number(item.unit_cost) * Number(item.quantity || 0)), 0),
          cost_complete: (itemsByOrder.get(String(order.id)) || []).length > 0 && (itemsByOrder.get(String(order.id)) || []).every((item: any) => item.unit_cost != null),
        };
      });
      return reply({ success: true, data: enriched });
    }

    if (action === "get_login_surcharge_settings") {
      const { data, error } = await db.from("sk_site_settings").select("login_surcharge_enabled,login_surcharge_amount,login_surcharge_notice").eq("id", true).maybeSingle();
      if (error) throw error;
      return reply({ success:true, data:{ enabled:data?.login_surcharge_enabled===true, amount:Number(data?.login_surcharge_amount??50), notice:data?.login_surcharge_notice??"" } });
    }
    if (action === "update_login_surcharge_settings") {
      if(typeof body.enabled!=="boolean")return reply({success:false,error:"invalid_surcharge_enabled"},400);
      const amount=Number(body.amount),notice=typeof body.notice==="string"?body.notice.trim().slice(0,500):"";
      if(!Number.isSafeInteger(amount)||amount<0||(body.enabled&&!notice))return reply({success:false,error:"invalid_surcharge_settings"},400);
      const {data,error}=await db.from("sk_site_settings").upsert({id:true,login_surcharge_enabled:body.enabled,login_surcharge_amount:amount,login_surcharge_notice:notice,updated_at:new Date().toISOString(),updated_by:email},{onConflict:"id"}).select("login_surcharge_enabled,login_surcharge_amount,login_surcharge_notice").single();
      if(error)throw error;
      const {error:auditError}=await db.from("sk_admin_audit_logs").insert({admin_email:email,action:"update_login_surcharge_settings",target_type:"site_settings",target_id:"login_surcharge",details:{enabled:body.enabled,amount,notice}});
      if(auditError)console.error("Login surcharge audit log failed:",auditError.message);
      return reply({success:true,data:{enabled:data.login_surcharge_enabled,amount:Number(data.login_surcharge_amount),notice:data.login_surcharge_notice}});
    }


    if (action === "get_member_system_settings") {
      const { data, error } = await db.from("sk_admin_settings")
        .select("setting_value").eq("setting_key", "sobbstars_membership").maybeSingle();
      if (error) throw error;
      return reply({ success: true, data: data?.setting_value || {
        enabled: true,
        rules: { deduct_refunds: true, exclude_wallet_topups: true, lifetime_level: false },
        tiers: [
          { level: 1, code: "Aqua", name: "水漾", threshold: 0, benefit: "" },
          { level: 2, code: "Bubble", name: "泡沫", threshold: null, benefit: "" },
          { level: 3, code: "Crystal", name: "冰晶", threshold: null, benefit: "" },
          { level: 4, code: "Starlight", name: "星耀", threshold: null, benefit: "" },
        ],
        badges: [
          { id: "first_order", title: "初遇星光", english: "FIRST SPARK", metric: "orders", threshold: 1 },
          { id: "little_treasure", title: "閃耀珍藏", english: "LITTLE TREASURE", metric: "spend", threshold: 1000 },
          { id: "crystal_keeper", title: "水晶收藏", english: "CRYSTAL KEEPER", metric: "spend", threshold: 3000 },
          { id: "star_guardian", title: "星辰守護者", english: "STAR GUARDIAN", metric: "spend", threshold: 5000 },
          { id: "sweet_memory", title: "美好紀念", english: "SWEET MEMORY", metric: "orders", threshold: 5 },
          { id: "shining_bond", title: "閃耀羈絆", english: "SHINING BOND", metric: "orders", threshold: 10 },
          { id: "legend_collector", title: "傳說收藏家", english: "LEGEND COLLECTOR", metric: "orders", threshold: 20 },
        ],
      } });
    }

    if (action === "save_member_system_settings") {
      const settings = body.settings;
      if (!settings || typeof settings !== "object" || typeof settings.enabled !== "boolean" ||
          !settings.rules || typeof settings.rules.deduct_refunds !== "boolean" ||
          typeof settings.rules.exclude_wallet_topups !== "boolean" ||
          typeof settings.rules.lifetime_level !== "boolean" ||
          !Array.isArray(settings.tiers) || settings.tiers.length !== 4 ||
          !Array.isArray(settings.badges) || settings.badges.length !== 7) {
        return reply({ success: false, error: "invalid_member_system_settings" }, 400);
      }
      const tiers = settings.tiers.map((tier: Record<string, unknown>, index: number) => ({
        level: index + 1,
        code: typeof tier.code === "string" ? tier.code.trim().slice(0, 30) : "",
        name: typeof tier.name === "string" ? tier.name.trim().slice(0, 30) : "",
        threshold: index === 0 ? 0 : Number(tier.threshold),
        benefit: typeof tier.benefit === "string" ? tier.benefit.trim().slice(0, 180) : "",
      }));
      if (tiers.some((tier: Record<string, unknown>, index: number) =>
        !tier.code || !tier.name || (index > 0 && (!Number.isSafeInteger(tier.threshold) || Number(tier.threshold) < 1))) ||
        !(Number(tiers[1].threshold) < Number(tiers[2].threshold) && Number(tiers[2].threshold) < Number(tiers[3].threshold))) {
        return reply({ success: false, error: "invalid_member_tier_thresholds" }, 400);
      }
      const allowedBadgeIds = ["first_order", "little_treasure", "crystal_keeper", "star_guardian", "sweet_memory", "shining_bond", "legend_collector"];
      const badges = settings.badges.map((badge: Record<string, unknown>, index: number) => ({
        id: allowedBadgeIds[index],
        title: typeof badge.title === "string" ? badge.title.trim().slice(0, 40) : "",
        english: typeof badge.english === "string" ? badge.english.trim().slice(0, 50) : "",
        metric: badge.metric === "spend" ? "spend" : badge.metric === "orders" ? "orders" : "",
        threshold: Number(badge.threshold),
      }));
      if (badges.some((badge: Record<string, unknown>) => !badge.title || !badge.english ||
          !badge.metric || !Number.isSafeInteger(badge.threshold) || Number(badge.threshold) < 1)) {
        return reply({ success: false, error: "invalid_member_badge_settings" }, 400);
      }
      const config = { enabled: settings.enabled, rules: { ...settings.rules, lifetime_level: false }, tiers, badges };
      const { data, error } = await db.from("sk_admin_settings").upsert({
        setting_key: "sobbstars_membership", setting_value: config,
        updated_by: email, updated_at: new Date().toISOString(),
      }, { onConflict: "setting_key" }).select("setting_value").single();
      if (error) throw error;
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "save_member_system_settings",
        target_type: "member_settings", target_id: "sobbstars_membership",
        details: { enabled: config.enabled, tier_count: tiers.length, badge_count: badges.length },
      });
      if (auditError) console.error("Member system audit log failed:", auditError.message);
      return reply({ success: true, data: data.setting_value });
    }

    if (action === "get_site_settings") {
      const { data, error } = await db.from("sk_site_settings")
        .select("accepting_orders,pause_notice,processing_mode,processing_delay_minutes,processing_time_tiers,updated_at")
        .eq("id", true).maybeSingle();
      if (error) throw error;
      return reply({ success: true, data: data || {
        accepting_orders: true, pause_notice: "", processing_mode: "normal",
        processing_delay_minutes: 0,
        processing_time_tiers: [
          { max_orders: 5, min_minutes: 0, max_minutes: 10 },
          { max_orders: 10, min_minutes: 10, max_minutes: 15 },
          { max_orders: 20, min_minutes: 15, max_minutes: 30 },
          { max_orders: 30, min_minutes: 30, max_minutes: 60 },
          { max_orders: 999999, min_minutes: 60, max_minutes: 240 },
        ],
      } });
    }

    if (action === "update_processing_time_settings") {
      const mode = body.processing_mode === "busy" ? "busy" : body.processing_mode === "normal" ? "normal" : null;
      const delay = Number(body.processing_delay_minutes);
      const tiers = body.processing_time_tiers;
      if (!mode || !Number.isInteger(delay) || delay < 0 || delay > 1440 ||
          !Array.isArray(tiers) || tiers.length !== 5) {
        return reply({ success: false, error: "invalid_processing_time_settings" }, 400);
      }
      let previousMax = 0;
      for (let i = 0; i < tiers.length; i++) {
        const tier = tiers[i] || {};
        const max = Number(tier.max_orders), min = Number(tier.min_minutes), upper = Number(tier.max_minutes);
        if (!Number.isInteger(max) || !Number.isInteger(min) || !Number.isInteger(upper) ||
            max <= previousMax || min < 0 || upper < min || upper > 10080 ||
            (i === 4 && max !== 999999)) {
          return reply({ success: false, error: "invalid_processing_time_tier_" + i }, 400);
        }
        previousMax = max;
      }
      const normalizedTiers = tiers.map((tier: any) => ({
        max_orders: Number(tier.max_orders),
        min_minutes: Number(tier.min_minutes),
        max_minutes: Number(tier.max_minutes),
      }));
      const { data, error } = await db.from("sk_site_settings").upsert({
        id: true,
        processing_mode: mode,
        processing_delay_minutes: delay,
        processing_time_tiers: normalizedTiers,
        updated_at: new Date().toISOString(),
        updated_by: email,
      }, { onConflict: "id" }).select("processing_mode,processing_delay_minutes,processing_time_tiers,updated_at").single();
      if (error) throw error;
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email,
        action: "update_processing_time_settings",
        target_type: "site_settings",
        target_id: "processing_time",
        details: { processing_mode: mode, processing_delay_minutes: delay, processing_time_tiers: normalizedTiers },
      });
      if (auditError) console.error("Processing time settings audit log failed:", auditError.message);
      return reply({ success: true, data });
    }

    if (action === "update_site_settings") {
      if (typeof body.accepting_orders !== "boolean") {
        return reply({ success: false, error: "invalid_accepting_orders_value" }, 400);
      }
      const pauseNotice = typeof body.pause_notice === "string" ? body.pause_notice.trim().slice(0, 300) : "";
      const { data, error } = await db.from("sk_site_settings").upsert({
        id: true, accepting_orders: body.accepting_orders, pause_notice: pauseNotice,
        updated_at: new Date().toISOString(), updated_by: email,
      }, { onConflict: "id" }).select("accepting_orders,pause_notice,updated_at").single();
      if (error) throw error;
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email,
        action: body.accepting_orders ? "resume_site_orders" : "pause_site_orders",
        target_type: "site_settings",
        target_id: "order_acceptance",
        details: { accepting_orders: body.accepting_orders, pause_notice: pauseNotice },
      });
      if (auditError) console.error("Site order settings audit log failed:", auditError.message);
      return reply({ success: true, data });
    }

    if (action === "get_login_surcharge_settings") {
      const { data, error } = await db.from("sk_site_settings")
        .select("login_surcharge_enabled,login_surcharge_amount,login_surcharge_notice")
        .eq("id", true).maybeSingle();
      if (error) throw error;
      return reply({ success: true, data: {
        enabled: data?.login_surcharge_enabled === true,
        amount: Number(data?.login_surcharge_amount ?? 50),
        notice: data?.login_surcharge_notice ?? "",
      } });
    }

    if (action === "update_login_surcharge_settings") {
      const enabled = body.enabled === true;
      const amount = Number(body.amount);
      const notice = typeof body.notice === "string" ? body.notice.trim().slice(0, 500) : "";
      if (!Number.isSafeInteger(amount) || amount < 0 || (enabled && !notice)) {
        return reply({ success: false, error: "invalid_login_surcharge_settings" }, 400);
      }
      const { data, error } = await db.from("sk_site_settings").upsert({
        id: true,
        login_surcharge_enabled: enabled,
        login_surcharge_amount: amount,
        login_surcharge_notice: notice,
        updated_at: new Date().toISOString(),
        updated_by: email,
      }, { onConflict: "id" }).select("login_surcharge_enabled,login_surcharge_amount,login_surcharge_notice").single();
      if (error) throw error;
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "update_login_surcharge_settings",
        target_type: "site_settings", target_id: "login_surcharge",
        details: { enabled, amount, notice },
      });
      if (auditError) console.error("Login surcharge audit log failed:", auditError.message);
      return reply({ success: true, data: {
        enabled: data.login_surcharge_enabled,
        amount: Number(data.login_surcharge_amount),
        notice: data.login_surcharge_notice,
      } });
    }

    if (action === "send_member_line_message") {
      const memberId = typeof body.member_id === "string" ? body.member_id : "";
      const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
      const category = typeof body.notification_category === "string" ? body.notification_category : "manual_line";
      const message = typeof body.message === "string" ? body.message.trim().slice(0, 5000) : "";
      if (!memberId || !message) return reply({ success: false, error: "member_id_and_message_required" }, 400);
      if (orderId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
        return reply({ success: false, error: "invalid_order_id" }, 400);
      }
      const { data: member, error: memberError } = await db.from("customers")
        .select("id,display_name,line_user_id,member_code")
        .eq("id", memberId).maybeSingle();
      if (memberError) throw memberError;
      if (!member) return reply({ success: false, error: "member_not_found" }, 404);
      if (!member.line_user_id) return reply({ success: false, error: "member_line_user_id_missing" }, 409);
      let orderNumber: string | null = null;
      if (orderId) {
        const { data: order, error: orderError } = await db.from("sk_orders")
          .select("id,order_number,customer_id").eq("id", orderId).maybeSingle();
        if (orderError) throw orderError;
        if (!order || String(order.customer_id) !== memberId) return reply({ success: false, error: "order_customer_mismatch" }, 409);
        orderNumber = String(order.order_number || "");
      }
      const lineToken = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN") || "";
      if (!lineToken) return reply({ success: false, error: "LINE_CHANNEL_ACCESS_TOKEN_missing" }, 503);
      const lineResponse = await fetch("https://api.line.me/v2/bot/message/push", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + lineToken },
        body: JSON.stringify({ to: member.line_user_id, messages: [{ type: "text", text: formatCustomerNotification(message) }] }),
      });
      if (!lineResponse.ok) {
        const raw = (await lineResponse.text()).slice(0, 800);
        console.error("Member LINE message failed:", lineResponse.status, raw);
        return reply({ success: false, error: "line_push_failed_http_" + lineResponse.status }, 502);
      }
      await recordOrderNotificationLog(db, {
        record_id: orderId || memberId, record_type: orderId ? "order" : "member",
        event_type: orderId ? category : "manual_line_message",
        channel: "line", recipient: member.line_user_id,
        subject: orderId ? ("訂單通知｜" + (orderNumber || "")) : "會員 LINE 訊息",
        body: message, is_automatic: false, sent_by: email,
      });
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "send_member_line_message",
        target_type: orderId ? "order" : "member", target_id: orderId || memberId,
        details: { member_name: member.name ?? member.display_name ?? member.line_display_name ?? member.customer_name ?? null, order_number: orderNumber, notification_category: category, message_length: message.length },
      });
      if (auditError) console.error("Member LINE message audit log failed:", auditError.message);
      return reply({ success: true, data: { sent: true } });
    }

    if (action === "overview") {
      const taipeiNow = new Date(Date.now() + 8 * 60 * 60 * 1000);
      const todayTaipei = taipeiNow.toISOString().slice(0, 10);
      const monthTaipei = todayTaipei.slice(0, 7) + "-01";
      const todayStart = new Date(Date.parse(todayTaipei + "T00:00:00+08:00")).toISOString();
      const tomorrowStart = new Date(Date.parse(todayTaipei + "T00:00:00+08:00") + 86400000).toISOString();
      const monthStart = new Date(Date.parse(monthTaipei + "T00:00:00+08:00")).toISOString();
      const [todayOrders, monthOrders, monthCancelledOrders, monthArchivedOrders, monthCompletedOrders, todayCompletedOrders, todayPaid, monthPaid, newMembers, pendingOrders, pendingRefunds, todayManual, monthManual, members, topups, wallet] = await Promise.all([
        db.from("sk_orders").select("id", { count: "exact", head: true }).gte("created_at", todayStart).lt("created_at", tomorrowStart).eq("is_test_order", false).eq("is_archived", false),
        db.from("sk_orders").select("id", { count: "exact", head: true }).gte("created_at", monthStart).lt("created_at", tomorrowStart).eq("is_test_order", false),
        db.from("sk_orders").select("id", { count: "exact", head: true }).gte("created_at", monthStart).lt("created_at", tomorrowStart).eq("is_test_order", false).eq("order_status", "cancelled"),
        db.from("sk_orders").select("id", { count: "exact", head: true }).gte("created_at", monthStart).lt("created_at", tomorrowStart).eq("is_test_order", false).eq("is_archived", true),
        db.from("sk_orders").select("id", { count: "exact", head: true }).gte("created_at", monthStart).lt("created_at", tomorrowStart).eq("is_test_order", false).eq("order_status", "completed"),
        db.from("sk_orders").select("id", { count: "exact", head: true }).eq("order_status", "completed").eq("is_archived", false).eq("is_test_order", false).gte("updated_at", todayStart).lt("updated_at", tomorrowStart),
        db.from("sk_orders").select("total_amount,payment_status").in("payment_status", ["paid", "refunded"]).gte("paid_at", todayStart).lt("paid_at", tomorrowStart).eq("is_test_order", false),
        db.from("sk_orders").select("total_amount,payment_status").in("payment_status", ["paid", "refunded"]).gte("paid_at", monthStart).lt("paid_at", tomorrowStart).eq("is_test_order", false),
        db.from("customers").select("id", { count: "exact", head: true }).gte("created_at", todayStart).lt("created_at", tomorrowStart).eq("is_archived", false),
        db.from("sk_orders").select("id", { count: "exact", head: true }).not("order_status", "in", "(completed,cancelled)").eq("is_archived", false).eq("is_test_order", false),
        db.from("sk_orders").select("id").or("payment_status.in.(refund_pending,refund_requested,refunding,pending_refund),order_status.in.(refund_pending,refund_requested,refunding,pending_refund)").eq("is_archived", false).eq("is_test_order", false),
        db.from("sk_manual_line_revenue").select("amount").eq("revenue_date", todayTaipei),
        db.from("sk_manual_line_revenue").select("amount").gte("revenue_date", monthTaipei).lte("revenue_date", todayTaipei),
        db.from("customers").select("id", { count: "exact", head: true }).eq("is_archived", false),
        db.from("sk_wallet_topup_requests").select("id", { count: "exact", head: true }).eq("status", "pending"),
        db.from("sk_wallet_accounts").select("balance"),
      ]);
      for (const x of [todayOrders, monthOrders, monthCancelledOrders, monthArchivedOrders, monthCompletedOrders, todayCompletedOrders, todayPaid, monthPaid, newMembers, pendingOrders, pendingRefunds, todayManual, monthManual, members, topups, wallet]) if (x.error) throw x.error;
      const netPaid = (rows: any[]) => (rows || []).reduce((sum: number, row: any) => sum + (row.payment_status === "paid" ? 1 : -1) * Number(row.total_amount || 0), 0);
      const todayRevenue = netPaid(todayPaid.data || []) + (todayManual.data || []).reduce((sum: number, row: any) => sum + Number(row.amount || 0), 0);
      const monthRevenue = netPaid(monthPaid.data || []) + (monthManual.data || []).reduce((sum: number, row: any) => sum + Number(row.amount || 0), 0);
      const walletTotal = (wallet.data || []).reduce((sum: number, row: any) => sum + Number(row.balance || 0), 0);
      return reply({ success: true, data: {
        today_order_count: todayOrders.count || 0,
        month_order_count: monthOrders.count || 0,
        month_cancelled_order_count: monthCancelledOrders.count || 0,
        month_archived_order_count: monthArchivedOrders.count || 0,
        month_completed_order_count: monthCompletedOrders.count || 0,
        today_completed_order_count: todayCompletedOrders.count || 0,
        today_revenue: todayRevenue,
        month_revenue: monthRevenue,
        new_member_count: newMembers.count || 0,
        pending_order_count: pendingOrders.count || 0,
        pending_refund_count: new Set((pendingRefunds.data || []).map((row: any) => row.id)).size,
        // Legacy fields retained for existing admin widgets.
        order_count: todayOrders.count || 0, paid_revenue: todayRevenue, website_paid_revenue: todayRevenue,
        member_count: members.count || 0, pending_topups: topups.count || 0, wallet_total: walletTotal,
      }});
    }

    if (action === "orders_by_date_range") {
      const dateFrom = typeof body.date_from === "string" ? body.date_from : "";
      const dateTo = typeof body.date_to === "string" ? body.date_to : "";
      const validDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + "T00:00:00Z"));
      if ((!dateFrom && !dateTo) || (dateFrom && !validDate(dateFrom)) || (dateTo && !validDate(dateTo)) || (dateFrom && dateTo && dateFrom > dateTo)) return reply({ success: false, error: "invalid_date_range" }, 400);
      const from = dateFrom || dateTo;
      const to = dateTo || dateFrom;
      const startIso = new Date(Date.parse(from + "T00:00:00+08:00")).toISOString();
      const endIso = new Date(Date.parse(to + "T00:00:00+08:00") + 86400000).toISOString();
      const { data, error } = await db.from("sk_orders").select("id,order_number,customer_id,total_amount,wallet_amount_used,external_due,payment_status,order_status,customer_status,payment_method,payment_bank,login_method,note,created_at,updated_at,paid_at,is_archived,archived_at,archived_by,archive_reason").eq("is_archived", false).gte("created_at", startIso).lt("created_at", endIso).order("created_at", { ascending: false }).order("id", { ascending: false }).limit(1000);
      if (error) throw error;
      return reply({ success: true, data: await attachMemberCodes(db, data || []) });
    }

    if (action === "search_orders") {
      const query = typeof body.query === "string" ? body.query.trim().slice(0, 100) : "";
      if (!query) return reply({ success: false, error: "query_required" }, 400);
      const showArchived = body.show_archived === true;
      const customerIds = await findMatchingCustomerIds(db, query);
      const [numberResult, memberResult] = await Promise.all([
        db.from("sk_orders")
          .select("id,order_number,customer_id,total_amount,wallet_amount_used,external_due,payment_status,order_status,customer_status,payment_method,payment_bank,note,created_at,updated_at,paid_at,is_archived,archived_at,archived_by,archive_reason")
          .eq("is_archived", showArchived).ilike("order_number", `%${query}%`)
          .order("created_at", { ascending: false }).limit(100),
        customerIds.length
          ? db.from("sk_orders")
              .select("id,order_number,customer_id,total_amount,wallet_amount_used,external_due,payment_status,order_status,customer_status,payment_method,payment_bank,login_method,note,created_at,updated_at,paid_at,is_archived,archived_at,archived_by,archive_reason")
              .eq("is_archived", showArchived).in("customer_id", customerIds)
              .order("created_at", { ascending: false }).limit(100)
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (numberResult.error) throw numberResult.error;
      if (memberResult.error) throw memberResult.error;
      const unique = new Map<string, any>();
      [...(numberResult.data || []), ...(memberResult.data || [])].forEach((row: any) => unique.set(String(row.id), row));
      const rows = [...unique.values()].sort((a: any, b: any) => Date.parse(b.created_at || "") - Date.parse(a.created_at || "")).slice(0, 100);
      const withMembers = await attachMemberCodes(db, rows);
      const enriched = await attachOrderCostStatus(db, withMembers);
      return reply({ success: true, data: await attachOrderCancellationStats(db, enriched) });
    }

    if (action === "search_members") {
      const query = typeof body.query === "string" ? body.query.trim().slice(0, 100).toLowerCase() : "";
      if (!query) return reply({ success: false, error: "query_required" }, 400);
      const data = await fetchAllCustomers(db, body.show_archived === true);
      const matchesRaw = data.map((row: Record<string, unknown>) => ({
        id: row.id ?? null,
        is_archived: row.is_archived === true,
        member_code: getFrontendMemberCode(row) || null,
        line_user_id: row.line_user_id ?? null,
        name: row.name ?? row.display_name ?? row.line_display_name ?? row.customer_name ?? "未命名會員",
        created_at: row.created_at ?? null,
      })).filter((row: Record<string, unknown>) =>
        [row.id, row.member_code, row.customer_code, row.member_no, getFrontendMemberCode(row), row.line_user_id, row.name].some(value => String(value ?? "").toLowerCase().includes(query))
      );
      const ids = matchesRaw.map((row: Record<string, unknown>) => String(row.id || "")).filter(Boolean);
      const balances = await fetchWalletBalances(db, ids);
      const matches = matchesRaw.map((row: Record<string, unknown>) => ({
        ...row, wallet_balance: balances.get(String(row.id)) ?? 0,
      }));
      return reply({ success: true, data: matches });
    }

    if (action === "get_order_notification_templates") {
      return reply({ success: true, data: await getOrderNotificationTemplates(db) });
    }

    if (action === "save_order_notification_templates") {
      const incoming = body.templates;
      if (!incoming || typeof incoming !== "object") return reply({ success: false, error: "invalid_notification_templates" }, 400);
      const saved: Record<string, any> = {};
      for (const key of ["payment_confirmed", "topup_started", "completed"]) {
        const item = incoming[key];
        if (!item || typeof item !== "object" || typeof item.body !== "string" ||
            item.body.trim().length < 1 || item.body.trim().length > 2000 ||
            typeof item.title !== "string" || item.title.trim().length < 1 || item.title.trim().length > 100 ||
            typeof item.auto_enabled !== "boolean") {
          return reply({ success: false, error: "invalid_notification_template_" + key }, 400);
        }
        saved[key] = { title: item.title.trim(), body: item.body.trim(), auto_enabled: item.auto_enabled };
      }
      const { error } = await db.from("sk_admin_settings").upsert({
        setting_key: "order_notification_templates",
        setting_value: saved,
        updated_by: email,
        updated_at: new Date().toISOString(),
      }, { onConflict: "setting_key" });
      if (error) throw error;
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "save_order_notification_templates", target_type: "site_settings",
        target_id: "order_notification_templates", details: { categories: Object.keys(saved) },
      });
      if (auditError) console.error("Order notification template audit log failed:", auditError.message);
      return reply({ success: true, data: saved });
    }

    if (action === "member_detail") {
      const customerId = typeof body.customer_id === "string" ? body.customer_id.trim() : "";
      if (!customerId) return reply({ success: false, error: "customer_id_required" }, 400);
      const [{ data: customer, error: customerError }, { data: wallet, error: walletError }, { data: orders, error: ordersError }, { data: transactions, error: transactionsError }] = await Promise.all([
        db.from("customers").select("*").eq("id", customerId).maybeSingle(),
        db.from("sk_wallet_accounts").select("balance").eq("customer_id", customerId).maybeSingle(),
        db.from("sk_orders").select("id,order_number,total_amount,wallet_amount_used,external_due,payment_status,order_status,payment_method,created_at,paid_at")
          .eq("customer_id", customerId).order("created_at", { ascending: false }).limit(20),
        db.from("sk_wallet_transactions").select("id,transaction_type,amount,balance_before,balance_after,description,created_at")
          .eq("customer_id", customerId).order("created_at", { ascending: false }).limit(20),
      ]);
      if (customerError) throw customerError;
      if (walletError) throw walletError;
      if (ordersError) throw ordersError;
      if (transactionsError) throw transactionsError;
      if (!customer) return reply({ success: false, error: "member_not_found" }, 404);
      const member = {
        id: customer.id,
        member_code: getFrontendMemberCode(customer) || null,
        name: customer.name ?? customer.display_name ?? customer.line_display_name ?? customer.customer_name ?? "未命名會員",
        line_display_name: customer.line_display_name ?? null,
        line_user_id: customer.line_user_id ?? null,
        created_at: customer.created_at ?? null,
        is_archived: customer.is_archived === true,
        wallet_balance: Number(wallet?.balance || 0),
      };
      return reply({ success: true, data: { member, orders: orders || [], transactions: transactions || [] } });
    }

    if (action === "list_order_notification_logs") {
      const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
        return reply({ success: false, error: "invalid_order_id" }, 400);
      }
      const { data, error } = await db.from("sk_customer_notification_logs")
        .select("id,event_type,channel,recipient,subject,body,delivery_status,is_automatic,sent_by,created_at")
        .eq("record_type", "order").eq("record_id", orderId)
        .order("created_at", { ascending: false }).limit(50);
      if (error) throw error;
      return reply({ success: true, data: data || [] });
    }

    if (action === "list_order_notifications") {
      const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
        return reply({ success: false, error: "invalid_order_id" }, 400);
      }
      const { data: order, error: orderError } = await db.from("sk_orders")
        .select("id,customer_id").eq("id", orderId).maybeSingle();
      if (orderError) throw orderError;
      if (!order) return reply({ success: false, error: "order_not_found" }, 404);
      const { data: notifications, error } = await db.from("sk_customer_notifications")
        .select("id,title,body,event_type,is_read,created_at,read_at")
        .eq("customer_id", order.customer_id).eq("record_type", "order").eq("record_id", orderId)
        .order("created_at", { ascending: false }).limit(20);
      if (error) throw error;
      return reply({ success: true, data: notifications || [] });
    }

    if (action === "send_member_notification") {
      const customerId = typeof body.customer_id === "string" ? body.customer_id.trim() : "";
      const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const content = typeof body.body === "string" ? body.body.trim() : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(customerId)) {
        return reply({ success: false, error: "invalid_customer_id" }, 400);
      }
      if (orderId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
        return reply({ success: false, error: "invalid_order_id" }, 400);
      }
      if (!title || title.length > 100 || !content || content.length > 2000) {
        return reply({ success: false, error: "通知標題需 1–100 字，內容需 1–2000 字。" }, 400);
      }
      const { data: customer, error: customerError } = await db.from("customers")
        .select("id,member_code,name,display_name,is_archived").eq("id", customerId).maybeSingle();
      if (customerError) throw customerError;
      if (!customer) return reply({ success: false, error: "member_not_found" }, 404);
      if (customer.is_archived === true) return reply({ success: false, error: "member_archived" }, 409);
      let order: any = null;
      if (orderId) {
        const { data, error } = await db.from("sk_orders")
          .select("id,customer_id,order_number,is_archived").eq("id", orderId).maybeSingle();
        if (error) throw error;
        if (!data || String(data.customer_id) !== customerId) {
          return reply({ success: false, error: "order_customer_mismatch" }, 409);
        }
        if (data.is_archived === true) return reply({ success: false, error: "order_archived" }, 409);
        order = data;
      }
      const { data: notification, error: notificationError } = await db.from("sk_customer_notifications")
        .insert({
          customer_id: customerId,
          record_type: order ? "order" : "system",
          record_id: order?.id || null,
          record_number: order?.order_number || null,
          event_type: "manual_message",
          title,
          body: content,
        })
        .select("id,title,body,created_at,is_read,record_type,record_id,record_number")
        .single();
      if (notificationError) throw notificationError;
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email,
        action: "send_member_notification",
        target_type: order ? "order" : "customer",
        target_id: order?.id || customerId,
        details: { member_code: customer.member_code || null, title, notification_id: notification.id, order_number: order?.order_number || null },
      });
      if (auditError) console.error("Member notification audit log failed:", auditError.message);
      return reply({ success: true, data: { notification, member_code: customer.member_code || null } });
    }

    if (action === "send_order_status_notification") {
      const orderId = typeof body.order_id === "string" ? body.order_id.trim() : "";
      const status = typeof body.customer_status === "string" ? body.customer_status : "";
      const title = typeof body.title === "string" ? body.title.trim().slice(0, 100) : "";
      const content = typeof body.body === "string" ? body.body.trim().slice(0, 2000) : "";
      const presets: Record<string, string> = {
        created: "已建立訂單",
        waiting_payment: "等待付款",
        paid_confirmed: "已確認付款",
        processing: "處理中",
        completed: "已完成",
      };
      if (!orderId || !presets[status] || !title || !content) return reply({ success: false, error: "invalid_order_status_notification" }, 400);
      const { data: order, error: orderError } = await db.from("sk_orders")
        .select("id,order_number,customer_id,is_archived,payment_status,customer_status")
        .eq("id", orderId).maybeSingle();
      if (orderError) throw orderError;
      if (!order || order.is_archived) return reply({ success: false, error: "order_not_found_or_archived" }, 404);
      if (["paid_confirmed","processing","completed"].includes(status) && order.payment_status !== "paid") return reply({ success: false, error: "payment_must_be_confirmed_first" }, 409);
      if (status === "waiting_payment" && order.payment_status !== "unpaid") return reply({ success: false, error: "order_is_not_waiting_for_payment" }, 409);
      const { data: duplicateNotice, error: duplicateNoticeError } = await db.from("sk_customer_notifications")
        .select("id,title,body,created_at,is_read,record_type,record_id,record_number")
        .eq("record_type", "order").eq("record_id", orderId).eq("event_type", "order_status_update")
        .eq("title", title).eq("body", content).limit(1).maybeSingle();
      if (duplicateNoticeError) throw duplicateNoticeError;
      if (duplicateNotice) return reply({ success: true, data: { duplicate: true, notification: duplicateNotice } });
      const update: Record<string, unknown> = { customer_status: status, updated_at: new Date().toISOString() };
      if (status === "processing") update.order_status = "processing";
      if (status === "completed") update.order_status = "completed";
      const { data: updated, error: updateError } = await db.from("sk_orders").update(update)
        .eq("id", orderId).eq("customer_status", order.customer_status)
        .select("id,order_number,customer_id,customer_status,order_status,updated_at").maybeSingle();
      if (updateError) throw updateError;
      if (!updated) return reply({ success: false, error: "order_status_changed_retry" }, 409);
      const { data: notification, error: notificationError } = await db.from("sk_customer_notifications")
        .insert({
          customer_id: order.customer_id,
          record_type: "order",
          record_id: order.id,
          record_number: order.order_number,
          event_type: "order_status_update",
          title,
          body: content,
        })
        .select("id,title,body,created_at,is_read,record_type,record_id,record_number")
        .single();
      if (notificationError) throw notificationError;
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email,
        action: "send_order_status_notification",
        target_type: "order",
        target_id: orderId,
        details: { order_number: order.order_number, previous_status: order.customer_status, customer_status: status, notification_id: notification.id, title },
      });
      if (auditError) console.error("Order status notification audit log failed:", auditError.message);
      return reply({ success: true, data: { order: updated, notification } });
    }

    if (action === "announcements") {
      const { data, error } = await db.from("sk_site_announcements")
        .select("id,title,content,category,is_published,is_pinned,publish_at,unpublish_at,created_at,updated_at")
        .order("is_pinned", { ascending: false })
        .order("created_at", { ascending: false }).limit(100);
      if (error) throw error;
      return reply({ success: true, data: data || [] });
    }

    if (action === "save_announcement") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const content = typeof body.content === "string" ? body.content.trim() : "";
      const category = ["一般公告", "活動公告", "重要公告"].includes(body.category) ? body.category : "一般公告";
      if (!title || title.length > 100 || !content || content.length > 5000) {
        return reply({ success: false, error: "公告標題需 1–100 字，內容需 1–5000 字。" }, 400);
      }
      const publishAt = body.publish_at ? new Date(body.publish_at) : null;
      const unpublishAt = body.unpublish_at ? new Date(body.unpublish_at) : null;
      if ((publishAt && Number.isNaN(publishAt.getTime())) || (unpublishAt && Number.isNaN(unpublishAt.getTime())) ||
          (publishAt && unpublishAt && unpublishAt <= publishAt)) {
        return reply({ success: false, error: "公告發布與下架時間設定不正確。" }, 400);
      }
      const values = {
        title, content, category,
        is_published: body.is_published === true,
        is_pinned: body.is_pinned === true,
        publish_at: publishAt ? publishAt.toISOString() : null,
        unpublish_at: unpublishAt ? unpublishAt.toISOString() : null,
        updated_at: new Date().toISOString(),
      };
      const result = id
        ? await db.from("sk_site_announcements").update(values).eq("id", id).select("*").maybeSingle()
        : await db.from("sk_site_announcements").insert(values).select("*").single();
      if (result.error) throw result.error;
      if (!result.data) return reply({ success: false, error: "announcement_not_found" }, 404);
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: id ? "update_site_announcement" : "create_site_announcement",
        target_type: "site_announcement", target_id: result.data.id,
        details: { title, category, is_published: values.is_published, is_pinned: values.is_pinned },
      });
      if (auditError) console.error("Announcement audit log failed:", auditError.message);
      return reply({ success: true, data: result.data });
    }

    if (action === "delete_announcement") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) return reply({ success: false, error: "announcement_id_required" }, 400);
      const { data: prior, error: readError } = await db.from("sk_site_announcements")
        .select("id,title,category").eq("id", id).maybeSingle();
      if (readError) throw readError;
      if (!prior) return reply({ success: false, error: "announcement_not_found" }, 404);
      const { error } = await db.from("sk_site_announcements").delete().eq("id", id);
      if (error) throw error;
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "delete_site_announcement", target_type: "site_announcement",
        target_id: id, details: { title: prior.title, category: prior.category },
      });
      if (auditError) console.error("Announcement delete audit log failed:", auditError.message);
      return reply({ success: true, data: { id, deleted: true } });
    }

    if (action === "completed_orders_by_date") {
      const dateFrom = typeof body.date_from === "string" ? body.date_from : "";
      const dateTo = typeof body.date_to === "string" ? body.date_to : "";
      const validDate = (value: string) => !value || /^\\d{4}-\\d{2}-\\d{2}$/.test(value);
      if (!validDate(dateFrom) || !validDate(dateTo) || (dateFrom && dateTo && dateFrom > dateTo)) {
        return reply({ success: false, error: "invalid_date_range" }, 400);
      }
      let request = db.from("sk_orders")
        .select("id,order_number,customer_id,total_amount,wallet_amount_used,external_due,payment_status,order_status,customer_status,payment_method,login_method,note,created_at,updated_at,paid_at,is_archived,archived_at,archived_by,archive_reason")
        .eq("is_archived", false).eq("order_status", "completed");
      if (dateFrom) request = request.gte("updated_at", new Date(Date.parse(dateFrom + "T00:00:00+08:00")).toISOString());
      if (dateTo) request = request.lt("updated_at", new Date(Date.parse(dateTo + "T00:00:00+08:00") + 86400000).toISOString());
      const { data, error } = await request
        .order("updated_at", { ascending: false }).order("id", { ascending: false }).limit(1000);
      if (error) throw error;
      return reply({ success: true, data: await attachMemberCodes(db, data || []) });
    }

    if (action === "today_completed_orders") {
      // Completion is recorded by updated_at when an order's status changes to completed.
      const taipeiNow = new Date(Date.now() + 8 * 60 * 60 * 1000);
      const todayTaipei = taipeiNow.toISOString().slice(0, 10);
      const startIso = new Date(Date.parse(todayTaipei + "T00:00:00+08:00")).toISOString();
      const endIso = new Date(Date.parse(todayTaipei + "T00:00:00+08:00") + 86400000).toISOString();
      const { data, error } = await db.from("sk_orders")
        .select("id,order_number,customer_id,total_amount,wallet_amount_used,external_due,payment_status,order_status,customer_status,payment_method,login_method,note,created_at,updated_at,paid_at,is_archived,archived_at,archived_by,archive_reason")
        .eq("is_archived", false).eq("order_status", "completed")
        .gte("updated_at", startIso).lt("updated_at", endIso)
        .order("updated_at", { ascending: false }).order("id", { ascending: false }).limit(1000);
      if (error) throw error;
      return reply({ success: true, data: await attachMemberCodes(db, data || []) });
    }

    if (action === "orders") {
      const showArchived = body.show_archived === true;
      const { data, error } = await db.from("sk_orders").select("id,order_number,customer_id,total_amount,wallet_amount_used,external_due,payment_status,order_status,customer_status,payment_method,login_method,note,created_at,updated_at,paid_at,is_archived,archived_at,archived_by,archive_reason")
        .eq("is_archived", showArchived).order("created_at", { ascending: false }).order("id", { ascending: false }).limit(100);
      if (error) throw error;
      const withMembers = await attachMemberCodes(db, data || []);
      const enriched = await attachOrderCostStatus(db, withMembers);
      return reply({ success: true, data: await attachOrderCancellationStats(db, enriched) });
    }

    if (action === "manual_wallet_adjustment") {
      const customerId = typeof body.customer_id === "string" ? body.customer_id.trim() : "";
      const direction = body.direction === "credit" || body.direction === "debit" ? body.direction : "";
      const amount = Number(body.amount);
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      if (!customerId || !direction || !Number.isSafeInteger(amount) || amount <= 0 || !reason) {
        return reply({ success: false, error: "invalid_wallet_adjustment_input" }, 400);
      }
      const { data, error } = await db.rpc("sk_manual_wallet_adjustment", {
        p_customer_id: customerId,
        p_direction: direction,
        p_amount: amount,
        p_reason: reason,
        p_admin_email: email,
      });
      if (error) return reply({ success: false, error: error.message || "manual_wallet_adjustment_failed" }, 409);
      return reply({ success: true, data });
    }

    if (action === "archive_customer" || action === "restore_customer") {
      const customerId = typeof body.customer_id === "string" ? body.customer_id.trim() : "";
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      if (!customerId || !reason) return reply({ success: false, error: "customer_id_and_reason_required" }, 400);
      const { data: customer, error: lookupError } = await db.from("customers")
        .select("id,member_code,display_name,line_user_id,is_archived").eq("id", customerId).maybeSingle();
      if (lookupError) throw lookupError;
      if (!customer) return reply({ success: false, error: "customer_not_found" }, 404);
      const restoring = action === "restore_customer";
      if (Boolean(customer.is_archived) === !restoring) {
        return reply({ success: false, error: restoring ? "customer_not_archived" : "customer_already_archived" }, 409);
      }
      const now = new Date().toISOString();
      const { data: updated, error: updateError } = await db.from("customers").update({
        is_archived: !restoring,
        archived_at: restoring ? null : now,
        archived_by: restoring ? null : email,
        archive_reason: restoring ? null : reason,
        updated_at: now,
      }).eq("id", customerId).select("id,is_archived").maybeSingle();
      if (updateError) throw updateError;
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: restoring ? "restore_customer" : "archive_customer",
        target_type: "customer", target_id: customerId,
        details: { member_code: customer.member_code, name: customer.name ?? customer.display_name ?? null, reason },
      });
      if (auditError) return reply({ success: false, error: "customer_archive_audit_failed" }, 500);
      return reply({ success: true, data: updated });
    }

    if (action === "delete_customer") {
      const customerId = typeof body.customer_id === "string" ? body.customer_id.trim() : "";
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      if (!customerId || !reason) return reply({ success: false, error: "customer_id_and_reason_required" }, 400);
      const { data: customer, error: lookupError } = await db.from("customers")
        .select("id,member_code,display_name,line_user_id,is_archived,created_at").eq("id", customerId).maybeSingle();
      if (lookupError) throw lookupError;
      if (!customer) return reply({ success: false, error: "customer_not_found" }, 404);

      const dependencies = [
        ["orders", "customer_id"], ["coupon_redemptions", "customer_id"],
        ["sk_coupon_redemptions", "customer_id"], ["sk_orders", "customer_id"],
        ["sk_wallet_accounts", "customer_id"], ["sk_wallet_topup_requests", "customer_id"],
        ["sk_wallet_transactions", "customer_id"], ["wallet_accounts", "customer_id"],
      ] as const;
      const linked: Record<string, number> = {};
      for (const [table, column] of dependencies) {
        const { count, error } = await db.from(table).select("id", { count: "exact", head: true }).eq(column, customerId);
        if (error) throw error;
        if ((count || 0) > 0) linked[table] = count || 0;
      }
      if (Object.keys(linked).length) {
        return reply({ success: false, error: "customer_has_related_records_archive_instead", related_records: linked }, 409);
      }
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "delete_customer", target_type: "customer", target_id: customerId,
        details: { member_code: customer.member_code, name: customer.name ?? customer.display_name ?? null, line_user_id: customer.line_user_id, created_at: customer.created_at, was_archived: customer.is_archived, reason },
      });
      if (auditError) return reply({ success: false, error: "customer_delete_audit_failed" }, 500);
      const { error: deleteError } = await db.from("customers").delete().eq("id", customerId);
      if (deleteError) {
        console.error("Customer permanent delete failed:", deleteError.message);
        return reply({ success: false, error: deleteError.code === "23503" ? "customer_has_related_records_archive_instead" : "customer_permanent_delete_failed" }, 409);
      }
      return reply({ success: true, data: { id: customerId, deleted: true } });
    }

    if (action === "members") {
      const showArchived = body.show_archived === true;
      // Fetch every matching customer in ordered pages; never cap member lists at 100.
      const data = await fetchAllCustomers(db, showArchived);
      const ids = data.map((row: Record<string, unknown>) => String(row.id || "")).filter(Boolean);
      const balances = await fetchWalletBalances(db, ids);
      const cancellationStats = await attachOrderCancellationStats(db, data.map((row: any) => ({ customer_id: row.id, member_code: getFrontendMemberCode(row) })));
      const safe = data.map((row: Record<string, unknown>) => ({
        id: row.id ?? null,
        is_archived: row.is_archived === true,
        member_code: getFrontendMemberCode(row) || null,
        line_user_id: row.line_user_id ?? null,
        name: row.name ?? row.display_name ?? row.line_display_name ?? row.customer_name ?? "未命名會員",
        wallet_balance: balances.get(String(row.id)) ?? 0,
        created_at: row.created_at ?? null,
        cancellation_count: cancellationStats[data.indexOf(row)]?.cancellation_count ?? 0,
        cancellation_blocked: cancellationStats[data.indexOf(row)]?.cancellation_blocked ?? false,
        cancellation_exempt: cancellationStats[data.indexOf(row)]?.cancellation_exempt ?? false,
      }));
      return reply({ success: true, data: safe });
    }

    if (action === "topup_campaigns") {
      const { data, error } = await db.from("sk_topup_campaigns")
        .select("id,name,min_amount,bonus_amount,starts_at,ends_at,is_active,created_at,updated_at")
        .order("created_at", { ascending: false }).limit(limit);
      if (error) throw error;
      return reply({ success: true, data: data || [] });
    }

    if (action === "save_topup_campaign") {
      const campaignId = typeof body.campaign_id === "string" ? body.campaign_id : "";
      const minAmount = Number(body.min_amount);
      const bonusAmount = Number(body.bonus_amount);
      const requestedName = typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
      const name = requestedName || (Number.isSafeInteger(minAmount) && Number.isSafeInteger(bonusAmount)
        ? `儲值滿${minAmount}贈${bonusAmount}`
        : "");
      const startsAt = typeof body.starts_at === "string" && body.starts_at ? body.starts_at : null;
      const endsAt = typeof body.ends_at === "string" && body.ends_at ? body.ends_at : null;
      const isActive = body.is_active === true;
      if (!name || !Number.isSafeInteger(minAmount) || minAmount < 500 || minAmount % 500 !== 0 ||
          !Number.isSafeInteger(bonusAmount) || bonusAmount < 0 || (startsAt && endsAt && new Date(endsAt) <= new Date(startsAt))) {
        return reply({ success: false, error: "invalid_campaign_fields" }, 400);
      }
      const values = { name, min_amount: minAmount, bonus_amount: bonusAmount, starts_at: startsAt, ends_at: endsAt, is_active: isActive, updated_at: new Date().toISOString() };
      const result = campaignId
        ? await db.from("sk_topup_campaigns").update(values).eq("id", campaignId).select("id,name,min_amount,bonus_amount,starts_at,ends_at,is_active").single()
        : await db.from("sk_topup_campaigns").insert(values).select("id,name,min_amount,bonus_amount,starts_at,ends_at,is_active").single();
      if (result.error) throw result.error;
      await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: campaignId ? "update_topup_campaign" : "create_topup_campaign",
        target_type: "topup_campaign", target_id: result.data.id,
        details: { name, min_amount: minAmount, bonus_amount: bonusAmount, is_active: isActive },
      });
      return reply({ success: true, data: result.data });
    }

    if (action === "toggle_topup_campaign") {
      const campaignId = typeof body.campaign_id === "string" ? body.campaign_id : "";
      if (!campaignId || typeof body.is_active !== "boolean") return reply({ success: false, error: "invalid_campaign_toggle" }, 400);
      const { data, error } = await db.from("sk_topup_campaigns")
        .update({ is_active: body.is_active, updated_at: new Date().toISOString() })
        .eq("id", campaignId).select("id,name,is_active").single();
      if (error) throw error;
      await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: body.is_active ? "enable_topup_campaign" : "disable_topup_campaign",
        target_type: "topup_campaign", target_id: campaignId, details: { is_active: body.is_active },
      });
      return reply({ success: true, data });
    }

    if (action === "archive_topup_request" || action === "restore_topup_request") {
      const requestId = typeof body.request_id === "string" ? body.request_id.trim() : "";
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      if (!requestId || !reason) return reply({ success: false, error: "request_id_and_reason_required" }, 400);
      const restoring = action === "restore_topup_request";
      const { data: request, error: readError } = await db.from("sk_wallet_topup_requests")
        .select("id,customer_id,amount,status,is_archived,archived_at,archived_by,archive_reason")
        .eq("id", requestId).maybeSingle();
      if (readError) throw readError;
      if (!request) return reply({ success: false, error: "topup_request_not_found" }, 404);
      if (restoring && !request.is_archived) return reply({ success: false, error: "topup_not_archived" }, 409);
      if (!restoring && request.is_archived) return reply({ success: false, error: "topup_already_archived" }, 409);
      const now = new Date().toISOString();
      const patch = restoring
        ? { is_archived: false, archived_at: null, archived_by: null, archive_reason: null, updated_at: now }
        : { is_archived: true, archived_at: now, archived_by: email, archive_reason: reason, updated_at: now };
      const { data: updated, error: updateError } = await db.from("sk_wallet_topup_requests").update(patch)
        .eq("id", requestId).eq("is_archived", restoring)
        .select("id,is_archived,archived_at,archived_by,archive_reason").maybeSingle();
      if (updateError) throw updateError;
      if (!updated) return reply({ success: false, error: "topup_archive_state_changed_retry" }, 409);
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: restoring ? "restore_topup_request" : "archive_topup_request",
        target_type: "topup_request", target_id: requestId,
        details: { request_code: formatTopupRequestCode(requestId), amount: request.amount, status: request.status, reason, previous_archive_reason: request.archive_reason, archived_at: restoring ? request.archived_at : now },
      });
      if (auditError) {
        const rollback = restoring
          ? { is_archived: true, archived_at: request.archived_at, archived_by: request.archived_by, archive_reason: request.archive_reason }
          : { is_archived: false, archived_at: null, archived_by: null, archive_reason: null };
        const { error: rollbackError } = await db.from("sk_wallet_topup_requests").update(rollback).eq("id", requestId);
        if (rollbackError) console.error("Top-up archive rollback failed:", rollbackError.message);
        return reply({ success: false, error: "topup_archive_audit_failed" }, 500);
      }
      return reply({ success: true, data: updated });
    }

    if (action === "delete_topup_request") {
      const requestId = typeof body.request_id === "string" ? body.request_id.trim() : "";
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      if (!requestId || !reason) return reply({ success: false, error: "request_id_and_reason_required" }, 400);
      const { data: request, error: readError } = await db.from("sk_wallet_topup_requests")
        .select("id,customer_id,amount,status,is_archived,created_at")
        .eq("id", requestId).maybeSingle();
      if (readError) throw readError;
      if (!request) return reply({ success: false, error: "topup_request_not_found" }, 404);
      const { count: transactionCount, error: transactionError } = await db.from("sk_wallet_transactions")
        .select("id", { count: "exact", head: true }).eq("reference_id", requestId);
      if (transactionError) throw transactionError;
      if (request.status === "confirmed" || (transactionCount || 0) > 0) {
        return reply({ success: false, error: "topup_has_wallet_transaction_cannot_delete_archive_instead" }, 409);
      }
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "delete_topup_request", target_type: "topup_request", target_id: requestId,
        details: { request_code: formatTopupRequestCode(requestId), amount: request.amount, status: request.status, was_archived: request.is_archived, created_at: request.created_at, reason },
      });
      if (auditError) return reply({ success: false, error: "topup_delete_audit_failed" }, 500);
      const { error: deleteError } = await db.from("sk_wallet_topup_requests").delete().eq("id", requestId);
      if (deleteError) {
        console.error("Top-up permanent delete failed:", deleteError.message);
        return reply({ success: false, error: deleteError.code === "23503" ? "topup_has_related_records_cannot_delete_archive_instead" : "topup_permanent_delete_failed" }, 409);
      }
      return reply({ success: true, data: { id: requestId, deleted: true } });
    }

    if (action === "topup_detail") {
      const requestId = typeof body.request_id === "string" ? body.request_id : "";
      if (!requestId) return reply({ success: false, error: "request_id_required" }, 400);
      const { data, error } = await db.from("sk_wallet_topup_requests")
        .select("id,customer_id,amount,payment_method,payment_bank,status,created_at,updated_at,confirmed_at,received_amount,excess_amount,admin_note,reviewed_at,reviewed_by,is_archived,archived_at,archived_by,archive_reason")
        .eq("id", requestId).maybeSingle();
      if (error) throw error;
      if (!data) return reply({ success: false, error: "topup_request_not_found" }, 404);
      const [walletResult, memberRows, bonusResult, creditResult] = await Promise.all([
        db.from("sk_wallet_accounts").select("balance").eq("customer_id", data.customer_id).maybeSingle(),
        attachMemberCodes(db, [data]),
        db.from("sk_wallet_transactions").select("amount").eq("reference_id", requestId).eq("transaction_type", "topup_bonus"),
        db.from("sk_wallet_transactions").select("amount").eq("reference_id", requestId).eq("transaction_type", "topup"),
      ]);
      if (walletResult.error) throw walletResult.error;
      if (bonusResult.error) throw bonusResult.error;
      if (creditResult.error) throw creditResult.error;
      const bonusAmount = (bonusResult.data || []).reduce((sum: number, row: any) => sum + Number(row.amount || 0), 0);
      const actualCreditAmount = (creditResult.data || []).reduce((sum: number, row: any) => sum + Number(row.amount || 0), 0);
      const [topupWithMember] = memberRows;
      const displayRequestId = formatTopupRequestCode(data.id);
      return reply({ success: true, data: {
        topup: { ...topupWithMember, bonus_amount: bonusAmount, actual_credit_amount: actualCreditAmount || Math.max(0, Number(data.received_amount ?? data.amount ?? 0) - Number(data.excess_amount || 0)), display_request_id: displayRequestId },
        wallet_balance: walletResult.data?.balance ?? 0
      } });
    }

    if (action === "confirm_wallet_topup") {
      const requestId = typeof body.request_id === "string" ? body.request_id : "";
      const receivedAmount = Number(body.received_amount);
      if (!requestId || !Number.isSafeInteger(receivedAmount) || receivedAmount < 0) {
        return reply({ success: false, error: "invalid_confirmation_input" }, 400);
      }
      const { data, error } = await db.rpc("sk_confirm_wallet_topup", {
        p_request_id: requestId, p_received_amount: receivedAmount, p_admin_email: email,
      });
      if (error) {
        const known = error.message || "topup_confirmation_failed";
        return reply({ success: false, error: known }, 409);
      }
      const notification = {
        sent: false,
        manual_required: true,
        reason: "automatic_customer_line_notifications_disabled",
      };
      return reply({ success: true, data, notification });
    }

    if (action === "retry_line_notifications") {
      const { data: due, error: dueError } = await db.from("sk_line_notification_queue")
        .select("id").eq("status", "failed").not("next_retry_at", "is", null)
        .lte("next_retry_at", new Date().toISOString()).order("created_at", { ascending: true }).limit(20);
      if (dueError) throw dueError;
      const results = [];
      for (const item of due || []) {
        try { results.push({ id: item.id, ...(await sendTopupLineNotification(db, item.id)) }); }
        catch (retryError) { results.push({ id: item.id, sent: false, error: String(retryError) }); }
      }
      return reply({ success: true, data: results });
    }

    if (action === "cancel_wallet_topup") {
      const requestId = typeof body.request_id === "string" ? body.request_id : "";
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      if (!requestId || !reason) return reply({ success: false, error: "cancellation_reason_required" }, 400);
      const now = new Date().toISOString();
      const { data: request, error: cancelError } = await db.from("sk_wallet_topup_requests")
        .update({ status: "cancelled", admin_note: reason, updated_at: now })
        .eq("id", requestId).eq("status", "pending")
        .select("id,customer_id,amount,status").maybeSingle();
      if (cancelError) throw cancelError;
      if (!request) return reply({ success: false, error: "topup_not_pending_or_already_processed" }, 409);
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "cancel_wallet_topup", target_type: "topup_request", target_id: requestId,
        details: { request_code: formatTopupRequestCode(requestId), amount: request.amount, previous_status: "pending", status: "cancelled", reason },
      });
      if (auditError) console.error("Top-up cancellation audit log failed:", auditError.message);
      let customerNotification: Record<string, unknown> | null = null;
      try {
        const { data: customer, error: customerError } = request.customer_id
          ? await db.from("customers").select("line_user_id").eq("id", request.customer_id).maybeSingle()
          : { data: null, error: null };
        if (customerError) throw customerError;
        const message = [
          "💦 SOBBLEKING｜儲值申請取消通知", "",
          "您好，您的會員錢包儲值申請已取消。", "",
          "【儲值申請資訊】",
          "申請編號｜" + formatTopupRequestCode(request.id),
          "申請金額｜NT$ " + Number(request.amount || 0).toLocaleString("zh-TW"),
          "申請狀態｜已取消",
          "處理原因｜" + reason, "",
          "若仍需要儲值，歡迎重新提出申請。",
          "SOBBLEKING｜淚眼蜥王國",
        ].join("\n");
        customerNotification = await sendCustomerLinePush(customer?.line_user_id, message);
      } catch (notifyError) {
        console.error("Customer top-up cancellation LINE notification error:", notifyError);
        customerNotification = { sent: false, error: "notification_failed" };
      }
      return reply({ success: true, data: request, customer_notification: customerNotification });
    }

    if (action === "reject_wallet_topup") {
      const requestId = typeof body.request_id === "string" ? body.request_id : "";
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      if (!requestId || !reason) return reply({ success: false, error: "rejection_reason_required" }, 400);
      const { data, error } = await db.rpc("sk_reject_wallet_topup", {
        p_request_id: requestId, p_admin_email: email, p_reason: reason,
      });
      if (error) return reply({ success: false, error: error.message || "topup_rejection_failed" }, 409);
      let customerNotification: Record<string, unknown> | null = null;
      try {
        const { data: request, error: requestError } = await db.from("sk_wallet_topup_requests")
          .select("id,customer_id,amount,status").eq("id", requestId).maybeSingle();
        if (requestError) throw requestError;
        const { data: customer, error: customerError } = request?.customer_id
          ? await db.from("customers").select("line_user_id").eq("id", request.customer_id).maybeSingle()
          : { data: null, error: null };
        if (customerError) throw customerError;
        const message = [
          "SOBBLEKING｜儲值申請未通過", "",
          "很抱歉，本次儲值申請未能完成。", "",
          "【儲值資訊】",
          "申請編號｜" + formatTopupRequestCode(request?.id || requestId),
          "申請金額｜NT$ " + Number(request?.amount || 0).toLocaleString("zh-TW"),
          "申請狀態｜未通過", "處理原因｜" + reason, "",
          "若您已完成付款，請聯繫官方客服協助確認款項。", "",
          "若您於非營業時間收到此通知\n或有其他需求，請耐心等候\n我們將於營業時間依序處理及回覆。\n感謝您的體諒與理解💦", "",
            "SOBBLEKING｜淚眼蜥王國",
        ].join("\n");
        customerNotification = await sendCustomerLinePush(customer?.line_user_id, message);
      } catch (notifyError) {
        console.error("Customer top-up rejection LINE notification error:", notifyError);
        customerNotification = { sent: false, error: "notification_failed" };
      }
      return reply({ success: true, data, customer_notification: customerNotification });
    }

    if (action === "search_topups") {
      const rawQuery = typeof body.query === "string" ? body.query.trim() : "";
      if (!rawQuery) return reply({ success: false, error: "query_required" }, 400);
      const query = rawQuery.toUpperCase();
      const normalizedCode = query.replace(/-/g, "");
      const isShortCode = /^SKT[0-9A-F]{8}$/.test(normalizedCode);
      const isUuid = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/.test(query);
      const showArchived = body.show_archived === true;
      const fields = "id,customer_id,amount,payment_method,payment_bank,status,created_at,updated_at,confirmed_at,received_amount,excess_amount,admin_note,reviewed_at,reviewed_by,is_archived,archived_at,archived_by,archive_reason";
      let data: any[] = [];
      if (isShortCode) {
        // UUID columns cannot be queried with ilike directly. Read a bounded set,
        // then match the SKT display prefix against the UUID text in application code.
        const result = await db.from("sk_wallet_topup_requests").select(fields)
          .eq("is_archived", showArchived).order("created_at", { ascending: false }).limit(2000);
        if (result.error) throw result.error;
        const prefix = normalizedCode.slice(3);
        data = (result.data || []).filter((row: any) =>
          String(row.id || "").replace(/-/g, "").toUpperCase().startsWith(prefix)
        ).slice(0, 2);
        if (data.length > 1) return reply({ success: false, error: "topup_request_code_ambiguous" }, 409);
      } else if (isUuid) {
        const result = await db.from("sk_wallet_topup_requests").select(fields)
          .eq("is_archived", showArchived).eq("id", query).limit(1);
        if (result.error) throw result.error;
        data = result.data || [];
      } else {
        const customerIds = await findMatchingCustomerIds(db, rawQuery);
        if (customerIds.length) {
          const result = await db.from("sk_wallet_topup_requests").select(fields)
            .eq("is_archived", showArchived).in("customer_id", customerIds).order("created_at", { ascending: false }).limit(100);
          if (result.error) throw result.error;
          data = result.data || [];
        }
      }
      const rows = await attachMemberCodes(db, data);
      return reply({ success: true, data: rows.map((row: any) => ({
        ...row, display_request_id: formatTopupRequestCode(row.id),
      })) });
    }

    if (action === "topup_detail") {
      const requestId = typeof body.request_id === "string" ? body.request_id.trim() : "";
      if (!requestId) return reply({ success: false, error: "request_id_required" }, 400);
      const { data: request, error: requestError } = await db.from("sk_wallet_topup_requests")
        .select("id,customer_id,amount,payment_method,payment_bank,status,created_at,updated_at,confirmed_at,received_amount,excess_amount,admin_note,reviewed_at,reviewed_by,is_archived,archived_at,archived_by,archive_reason")
        .eq("id", requestId).maybeSingle();
      if (requestError) throw requestError;
      if (!request) return reply({ success: false, error: "topup_request_not_found" }, 404);
      const [memberRows, auditResult, bonusResult, creditResult] = await Promise.all([
        attachMemberCodes(db, [request]),
        db.from("sk_admin_audit_logs").select("action,admin_email,details,created_at")
          .eq("target_type", "wallet_topup").eq("target_id", requestId)
          .order("created_at", { ascending: false }).limit(20),
        db.from("sk_wallet_transactions").select("amount")
          .eq("reference_id", requestId).eq("transaction_type", "topup_bonus"),
        db.from("sk_wallet_transactions").select("amount")
          .eq("reference_id", requestId).eq("transaction_type", "topup"),
      ]);
      if (auditResult.error) throw auditResult.error;
      if (bonusResult.error) throw bonusResult.error;
      if (creditResult.error) throw creditResult.error;
      const member = memberRows[0] || request;
      const loggedBonus = (auditResult.data || []).find((row: any) =>
        row.action === "confirm_wallet_topup" && Number(row.details?.bonus_amount || 0) > 0
      )?.details?.bonus_amount;
      const bonusFromTransactions = (bonusResult.data || []).reduce((sum: number, row: any) => sum + Number(row.amount || 0), 0);
      const bonusAmount = bonusFromTransactions || Number(loggedBonus || 0);
      const actualCreditAmount = (creditResult.data || []).reduce((sum: number, row: any) => sum + Number(row.amount || 0), 0);
      return reply({
        success: true,
        data: {
          request: {
            ...member,
            bonus_amount: bonusAmount,
            actual_credit_amount: actualCreditAmount || Math.max(0, Number(request.received_amount ?? request.amount ?? 0) - Number(request.excess_amount || 0)),
            display_request_id: formatTopupRequestCode(request.id),
          },
          audit_logs: auditResult.data || [],
        },
      });
    }

    if (action === "topups") {
      const showArchived = body.show_archived === true;
      const { data, error } = await db.from("sk_wallet_topup_requests")
        .select("id,customer_id,amount,payment_method,payment_bank,status,created_at,updated_at,confirmed_at,received_amount,excess_amount,admin_note,reviewed_at,reviewed_by,is_archived,archived_at,archived_by,archive_reason")
        .eq("is_archived", showArchived).order("created_at", { ascending: false }).limit(limit);
      if (error) throw error;
      const rows = await attachMemberCodes(db, data || []);
      return reply({ success: true, data: rows.map((row: any) => ({
        ...row, display_request_id: "SKT" + String(row.id || "").replace(/-/g, "").slice(0, 8).toUpperCase(),
      })) });
    }

    if (action === "wallet_transaction_detail") {
      const transactionId = typeof body.transaction_id === "string" ? body.transaction_id : "";
      if (!transactionId) return reply({ success: false, error: "transaction_id_required" }, 400);
      const { data: transaction, error: transactionError } = await db.from("sk_wallet_transactions")
        .select("id,wallet_id,customer_id,transaction_type,amount,balance_before,balance_after,reference_id,description,admin_email,created_at")
        .eq("id", transactionId).maybeSingle();
      if (transactionError) throw transactionError;
      if (!transaction) return reply({ success: false, error: "wallet_transaction_not_found" }, 404);
      const [memberRows, walletResult, bonusResult, principalResult] = await Promise.all([
        attachMemberCodes(db, [transaction]),
        db.from("sk_wallet_accounts").select("balance").eq("customer_id", transaction.customer_id).maybeSingle(),
        transaction.reference_id
          ? db.from("sk_wallet_transactions").select("amount").eq("reference_id", transaction.reference_id).eq("transaction_type", "topup_bonus")
          : Promise.resolve({ data: [], error: null } as any),
        transaction.reference_id && transaction.transaction_type === "topup"
          ? db.from("sk_wallet_transactions").select("amount").eq("reference_id", transaction.reference_id).eq("transaction_type", "topup")
          : Promise.resolve({ data: [], error: null } as any),
      ]);
      if (walletResult.error) throw walletResult.error;
      if (bonusResult.error) throw bonusResult.error;
      if (principalResult.error) throw principalResult.error;
      const bonusAmount = (bonusResult.data || []).reduce((sum: number, row: any) => sum + Number(row.amount || 0), 0);
      const principalAmount = (principalResult.data || []).reduce((sum: number, row: any) => sum + Number(row.amount || 0), 0);
      return reply({ success: true, data: {
        transaction: { ...(memberRows[0] || transaction), activity_bonus: bonusAmount, principal_amount: principalAmount },
        wallet_balance: walletResult.data?.balance ?? transaction.balance_after ?? 0,
      }});
    }

    if (action === "wallet_transactions") {
      const { data, error } = await db.from("sk_wallet_transactions")
        .select("id,wallet_id,customer_id,transaction_type,amount,balance_before,balance_after,reference_id,description,admin_email,created_at")
        .order("created_at", { ascending: false }).limit(limit);
      if (error) throw error;
      return reply({ success: true, data: await attachMemberCodes(db, data || []) });
    }

    if (action === "audit_logs") {
      const { data, error } = await db.from("sk_admin_audit_logs")
        .select("id,admin_email,action,target_type,target_id,details,created_at")
        .order("created_at", { ascending: false }).limit(limit);
      if (error) throw error;
      return reply({ success: true, data: data || [] });
    }

    if (action === "products") {
      const { data, error } = await db.from("products")
        .select("id,name,subtitle,category,price,cost,is_active,sort_order,image_url,info_content")
        .order("sort_order", { ascending: true })
        .order("name", { ascending: true });
      if (error) throw error;
      return reply({ success: true, data: data || [] });
    }

    if (action === "product_categories") {
      const { data, error } = await db.from("sk_product_categories")
        .select("id,name,sort_order")
        .order("sort_order", { ascending: true }).order("name", { ascending: true });
      if (error) throw error;
      return reply({ success: true, data: data || [] });
    }

    if (action === "save_product_category") {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name || name.length > 40) return reply({ success: false, error: "invalid_category_name" }, 400);
      const { data: existing, error: existingError } = await db.from("sk_product_categories")
        .select("id").eq("name", name).maybeSingle();
      if (existingError) throw existingError;
      if (existing) return reply({ success: false, error: "category_already_exists" }, 409);
      const { data: lastCategory, error: sortError } = await db.from("sk_product_categories")
        .select("sort_order").order("sort_order", { ascending: false }).limit(1).maybeSingle();
      if (sortError) throw sortError;
      const { data, error } = await db.from("sk_product_categories")
        .insert({ name, sort_order: Number(lastCategory?.sort_order || 0) + 1 })
        .select("id,name,sort_order").single();
      if (error) throw error;
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "create_product_category", target_type: "product_category",
        target_id: data.id, details: { name },
      });
      if (auditError) console.error("Product category audit log failed:", auditError.message);
      return reply({ success: true, data });
    }

    if (action === "delete_product_category") {
      const categoryId = typeof body.category_id === "string" ? body.category_id : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(categoryId)) {
        return reply({ success: false, error: "invalid_category_id" }, 400);
      }
      const { data: category, error: categoryError } = await db.from("sk_product_categories")
        .select("id,name").eq("id", categoryId).maybeSingle();
      if (categoryError) throw categoryError;
      if (!category) return reply({ success: false, error: "product_category_not_found" }, 404);
      const { data: linkedProducts, error: productsError } = await db.from("products")
        .select("id").eq("category", category.name).limit(1);
      if (productsError) throw productsError;
      if (linkedProducts?.length) {
        return reply({ success: false, error: "category_in_use_by_products" }, 409);
      }
      const { error: deleteError } = await db.from("sk_product_categories").delete().eq("id", categoryId);
      if (deleteError) throw deleteError;
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "delete_product_category", target_type: "product_category",
        target_id: categoryId, details: { name: category.name },
      });
      if (auditError) console.error("Product category delete audit log failed:", auditError.message);
      return reply({ success: true, data: { id: categoryId, name: category.name } });
    }

    if (action === "reorder_product_categories") {
      const categoryIds = Array.isArray(body.category_ids) ? body.category_ids : [];
      if (!categoryIds.length || categoryIds.length > 100 ||
          categoryIds.some((id: unknown) => typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) ||
          new Set(categoryIds).size !== categoryIds.length) return reply({ success: false, error: "invalid_category_order" }, 400);
      const { data: current, error: listError } = await db.from("sk_product_categories").select("id");
      if (listError) throw listError;
      const currentIds = (current || []).map((row: {id:string}) => row.id).sort();
      const requestedIds = [...categoryIds].sort();
      if (currentIds.length !== requestedIds.length || currentIds.some((id:string,index:number)=>id!==requestedIds[index])) {
        return reply({ success: false, error: "category_list_changed_refresh_and_retry" }, 409);
      }
      for (let index=0; index<categoryIds.length; index++) {
        const { error } = await db.from("sk_product_categories")
          .update({ sort_order: index + 1, updated_at: new Date().toISOString() }).eq("id", categoryIds[index]);
        if (error) throw error;
      }
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "reorder_product_categories", target_type: "product_category",
        details: { category_ids: categoryIds },
      });
      if (auditError) console.error("Product category reorder audit log failed:", auditError.message);
      return reply({ success: true });
    }

    if (action === "save_product") {
      const productId = typeof body.product_id === "string" ? body.product_id.trim() : "";
      const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) : "";
      const price = Number(body.price);
      const cost = body.cost === null || body.cost === undefined || body.cost === "" ? null : Number(body.cost);
      const isActive = body.is_active === true;
      const subtitle = typeof body.subtitle === "string" ? body.subtitle.trim().slice(0, 80) : "";
      const category = typeof body.category === "string" ? body.category.trim().slice(0, 40) || "其他商品" : "其他商品";
      const infoContent = typeof body.info_content === "string" ? body.info_content.trim().slice(0, 5000) : "";
      const imageUrl = typeof body.image_url === "string" && body.image_url.startsWith("https://") ? body.image_url.slice(0, 2048) : null;
      if (!name || !Number.isSafeInteger(price) || price < 0 || (cost !== null && (!Number.isFinite(cost) || cost < 0 || Math.round(cost * 100) !== cost * 100)) || typeof body.is_active !== "boolean") {
        return reply({ success: false, error: "invalid_product_fields" }, 400);
      }
      let nextSortOrder = 0;
      if (!productId) {
        const { data: lastProduct, error: sortError } = await db.from("products")
          .select("sort_order").order("sort_order", { ascending: false }).limit(1).maybeSingle();
        if (sortError) throw sortError;
        nextSortOrder = Number(lastProduct?.sort_order || 0) + 1;
      }
      const values = { name, subtitle, category, info_content: infoContent || null, price, cost, is_active: isActive, image_url: imageUrl, ...(!productId ? { sort_order: nextSortOrder } : {}) };
      const result = productId
        ? await db.from("products").update(values).eq("id", productId).select("id,name,subtitle,category,price,cost,is_active,sort_order,image_url").maybeSingle()
        : await db.from("products").insert(values).select("id,name,subtitle,category,price,cost,is_active,sort_order,image_url").single();
      if (result.error) throw result.error;
      if (!result.data) return reply({ success: false, error: "product_not_found" }, 404);
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email,
        action: productId ? "update_product" : "create_product",
        target_type: "product",
        target_id: result.data.id,
        details: { name, price, is_active: isActive },
      });
      if (auditError) console.error("Product audit log failed:", auditError.message);
      return reply({ success: true, data: result.data });
    }

    if (action === "delete_product") {
      const productId = typeof body.product_id === "string" ? body.product_id.trim() : "";
      if (!productId) return reply({ success: false, error: "product_id_required" }, 400);
      const { data: product, error: lookupError } = await db.from("products").select("id,name").eq("id", productId).maybeSingle();
      if (lookupError) throw lookupError;
      if (!product) return reply({ success: false, error: "product_not_found" }, 404);
      const { error } = await db.from("products").delete().eq("id", productId);
      if (error) return reply({ success: false, error: error.message || "product_delete_failed" }, 409);
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({ admin_email: email, action: "delete_product", target_type: "product", target_id: productId, details: { name: product.name } });
      if (auditError) console.error("Product delete audit log failed:", auditError.message);
      return reply({ success: true });
    }

    if (action === "reorder_products") {
      const productIds = Array.isArray(body.product_ids) ? body.product_ids : [];
      if (!productIds.length || productIds.length > 500 ||
          productIds.some((id: unknown) => typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) ||
          new Set(productIds).size !== productIds.length) {
        return reply({ success: false, error: "invalid_product_order" }, 400);
      }
      const { data: currentProducts, error: listError } = await db.from("products").select("id");
      if (listError) throw listError;
      const currentIds = (currentProducts || []).map((row: { id: string }) => row.id).sort();
      const requestedIds = [...productIds].sort();
      if (currentIds.length !== requestedIds.length || currentIds.some((id: string, index: number) => id !== requestedIds[index])) {
        return reply({ success: false, error: "product_list_changed_refresh_and_retry" }, 409);
      }
      for (let index = 0; index < productIds.length; index++) {
        const { error } = await db.from("products").update({ sort_order: index + 1 }).eq("id", productIds[index]);
        if (error) throw error;
      }
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "reorder_products", target_type: "product",
        details: { product_ids: productIds },
      });
      if (auditError) console.error("Product reorder audit log failed:", auditError.message);
      return reply({ success: true });
    }

    if (action === "toggle_product") {
      const productId = typeof body.product_id === "string" ? body.product_id.trim() : "";
      if (!productId || typeof body.is_active !== "boolean") {
        return reply({ success: false, error: "invalid_product_toggle" }, 400);
      }
      const { data, error } = await db.from("products")
        .update({ is_active: body.is_active })
        .eq("id", productId)
        .select("id,name,is_active")
        .maybeSingle();
      if (error) throw error;
      if (!data) return reply({ success: false, error: "product_not_found" }, 404);
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email,
        action: body.is_active ? "publish_product" : "unpublish_product",
        target_type: "product",
        target_id: productId,
        details: { name: data.name, is_active: body.is_active },
      });
      if (auditError) console.error("Product status audit log failed:", auditError.message);
      return reply({ success: true, data });
    }

    // Backward compatibility for an older deployed admin page.
    // LINE revenue was removed; return an empty list so stale clients do not show a 400 error.
    if (action === "line_revenue_history") return reply({ success: true, data: [] });

    if (action === "order_cancel_stats") {
      const customerId = typeof body.customer_id === "string" ? body.customer_id.trim() : "";
      const memberCode = typeof body.member_code === "string" ? body.member_code.trim().toUpperCase() : "";
      if (!customerId && !memberCode) return reply({ success: false, error: "customer_id_or_member_code_required" }, 400);
      const customerQuery = db.from("customers").select("id,member_code,display_name").limit(1);
      const { data: customer, error: customerError } = customerId
        ? await customerQuery.eq("id", customerId).maybeSingle()
        : await customerQuery.eq("member_code", memberCode).maybeSingle();
      if (customerError) throw customerError;
      if (!customer) return reply({ success: false, error: "customer_not_found" }, 404);
      const [cancellationStats] = await attachOrderCancellationStats(db, [{
        customer_id: customer.id, member_code: customer.member_code,
      }]);
      const cancellationCount = Number(cancellationStats?.cancellation_count || 0);
      const { data: access, error: accessError } = await db.from("sk_customer_order_access")
        .select("exempt_until_cancel_count").eq("customer_id", customer.id).maybeSingle();
      if (accessError) throw accessError;
      const exemptCount = Number(access?.exempt_until_cancel_count || 0);
      const isExempt = customer.member_code === "SKM74846389";
      return reply({ success: true, data: {
        customer_id: customer.id, member_code: customer.member_code,
        member_name: customer.display_name ?? null, cancellation_count: cancellationCount,
        is_blocked: !isExempt && cancellationCount >= 3 && cancellationCount > exemptCount,
        is_exempt: isExempt,
        manually_restored: !isExempt && exemptCount >= cancellationCount && cancellationCount >= 3
      }});
    }

    if (action === "restore_order_access") {
      const customerId = typeof body.customer_id === "string" ? body.customer_id.trim() : "";
      const memberCode = typeof body.member_code === "string" ? body.member_code.trim().toUpperCase() : "";
      if (!customerId && !memberCode) return reply({ success: false, error: "customer_id_or_member_code_required" }, 400);
      const customerQuery = db.from("customers").select("id,member_code,display_name").limit(1);
      const { data: customer, error: customerError } = customerId
        ? await customerQuery.eq("id", customerId).maybeSingle()
        : await customerQuery.eq("member_code", memberCode).maybeSingle();
      if (customerError) throw customerError;
      if (!customer) return reply({ success: false, error: "customer_not_found" }, 404);
      if (customer.member_code === "SKM74846389") {
        return reply({ success: true, data: { customer_id: customer.id, member_code: customer.member_code,
          cancellation_count: 0, is_blocked: false, is_exempt: true }});
      }
      const [cancellationStats] = await attachOrderCancellationStats(db, [{
        customer_id: customer.id, member_code: customer.member_code,
      }]);
      const cancellationCount = Number(cancellationStats?.cancellation_count || 0);
      const { error: saveError } = await db.from("sk_customer_order_access").upsert({
        customer_id: customer.id, exempt_until_cancel_count: cancellationCount,
        updated_at: new Date().toISOString(), updated_by: email,
      }, { onConflict: "customer_id" });
      if (saveError) throw saveError;
      const { error: auditError } = await db.from("sk_admin_audit_logs").insert({
        admin_email: email, action: "restore_order_access", target_type: "customer", target_id: customer.id,
        details: { member_code: customer.member_code, cancellation_count: cancellationCount, history_preserved: true },
      });
      if (auditError) console.error("Restore order access audit log failed:", auditError.message);
      return reply({ success: true, data: { customer_id: customer.id, member_code: customer.member_code,
        member_name: customer.display_name ?? null, cancellation_count: cancellationCount,
        is_blocked: false, manually_restored: true }});
    }

    return reply({ success: false, error: "unknown_action" }, 400);
  } catch (error) {
    console.error("admin-api error:", error);
    return reply({ success: false, error: "internal_server_error" }, 500);
  }
});

// Deployment trigger: wallet top-up confirmation workflow.
