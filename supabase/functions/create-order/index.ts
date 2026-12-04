import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function respond(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function formatCustomerNotification(message: string) {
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
  const lines = text.split("\n");
  if (!/^您好/.test(lines[2] || "")) {
    if (lines[1] === "") lines.splice(2, 0, "您好～", "");
    else lines.splice(1, 0, "", "您好～", "");
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return respond({ success: false, error: "method_not_allowed" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceRoleKey) {
      return respond({ success: false, error: "server_not_configured" }, 500);
    }

    const body = await req.json();
    const accessToken = typeof body.access_token === "string" ? body.access_token : "";
    const items = body.items;
    const customerNote = typeof body.note === "string" ? body.note.slice(0, 900) : "";
    const paymentMethod = typeof body.payment_method === "string" ? body.payment_method : "";
    const paymentBank = typeof body.payment_bank === "string" ? body.payment_bank : "";
    const loginMethod = typeof body.login_method === "string" ? body.login_method : "";
    const requestedSurcharge = Number(body.login_surcharge_amount ?? 0);
    const requestedWalletAmount = Number(body.wallet_amount ?? 0);
    const allowedMethods = ["無卡存款", "銀行匯款", "LINE Pay"];
    if (!["PTC","Google","Facebook","PTC Google"].includes(loginMethod) || !Number.isSafeInteger(requestedSurcharge) || requestedSurcharge < 0) return respond({ success:false, error:"invalid_login_method_or_surcharge" },400);
    if (!Number.isSafeInteger(requestedWalletAmount) || requestedWalletAmount < 0) return respond({ success:false, error:"invalid_wallet_amount" },400);
    if (!allowedMethods.includes(paymentMethod)) {
      return respond({ success: false, error: "invalid_payment_method" }, 400);
    }
    if (paymentMethod === "無卡存款" && !["國泰世華（013）", "台新銀行（812）", "郵局（700）", "中國信託（822）"].includes(paymentBank)) {
      return respond({ success: false, error: "invalid_payment_bank" }, 400);
    }
    const note = [`付款方式：${paymentMethod}`, paymentBank ? `無卡存款銀行：${paymentBank}` : "", customerNote].filter(Boolean).join("\n");
    const clientRequestId = typeof body.client_request_id === "string"
      ? body.client_request_id
      : "";
    if (!accessToken || !Array.isArray(items) || items.length === 0 || !clientRequestId) {
      return respond({ success: false, error: "invalid_request" }, 400);
    }

    // Verify the LINE access token with LINE itself; never trust a customer_id sent by the browser.
    const profileResponse = await fetch("https://api.line.me/v2/profile", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!profileResponse.ok) {
      return respond({ success: false, error: "line_authentication_failed" }, 401);
    }
    const profile = await profileResponse.json();
    if (typeof profile.userId !== "string" || !profile.userId) {
      return respond({ success: false, error: "line_user_not_found" }, 401);
    }

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: customer, error: customerError } = await admin
      .from("customers")
      .select("*")
      .eq("line_user_id", profile.userId)
      .maybeSingle();

    if (customerError) throw customerError;
    if (!customer?.id) {
      return respond({ success: false, error: "member_record_not_found" }, 404);
    }

    const { data: surchargeSettings, error: settingsError } = await admin.from("sk_site_settings").select("login_surcharge_enabled,login_surcharge_amount").eq("id", true).maybeSingle();
    if (settingsError) throw settingsError;
    const surchargeEnabled=surchargeSettings?.login_surcharge_enabled===true;
    const expectedSurcharge=surchargeEnabled&&loginMethod!=="PTC"?Number(surchargeSettings?.login_surcharge_amount??50):0;
    if(requestedSurcharge!==expectedSurcharge)return respond({success:false,error:"login_surcharge_changed_refresh_checkout"},409);

    const normalizedItems = items.map((item: any) => ({
      product_id: String(item?.product_id ?? ""),
      quantity: Number(item?.quantity),
    }));

    const { data, error } = await admin.rpc("sk_create_order", {
      p_customer_id: customer.id,
      p_items: normalizedItems,
      p_note: note,
      p_client_request_id: clientRequestId,
      p_payment_method: paymentMethod,
      p_payment_bank: paymentMethod === "無卡存款" ? paymentBank : "",
      p_use_wallet: body.use_wallet !== false,
      p_login_method: loginMethod,
      p_login_surcharge_amount: expectedSurcharge,
      p_wallet_amount: requestedWalletAmount,
    });

    if (error) {
      // Return a safe diagnostic code so the storefront can show the actual database failure.
      // Keep raw database details in server logs only.
      console.error("sk_create_order failed:", error.message, error.code, error.details, error.hint);
      const diagnostic = [error.message, error.code, error.details, error.hint]
        .filter(Boolean)
        .join(" | ")
        .slice(0, 1200);
      return respond({
        success: false,
        error: "order_creation_failed",
        diagnostic,
      }, 400);
    }

    const order = data as Record<string, unknown>;
    const orderId = typeof order.order_id === "string" ? order.order_id : "";
    const verificationCode = typeof order.verification_code === "string"
      ? order.verification_code
      : "";
    const effectivePaymentMethod = typeof order.payment_method === "string" ? order.payment_method : paymentMethod;
    const walletAmountUsed = Number(order.wallet_amount_used ?? 0);
    const externalDue = Number(order.external_due ?? order.total_amount ?? 0);
    const effectivePaymentBank = effectivePaymentMethod === "無卡存款" ? paymentBank : "";

    if (!orderId) return respond({ success: false, error: "order_id_missing" }, 500);

    // Send the customer a single LINE notice after a new order is committed.
    // Replayed idempotency requests must not create duplicate notifications.
    let customerNotification: Record<string, unknown> = { sent: false, skipped: true };
    if (order.reused !== true) {
      try {
        const [{ data: savedOrder }, { data: savedItems }] = await Promise.all([
          admin.from("sk_orders").select("order_number").eq("id", orderId).maybeSingle(),
          admin.from("sk_order_items").select("product_name,quantity").eq("order_id", orderId),
        ]);
        const lineToken = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN") || "";
        if (!lineToken) customerNotification = { sent: false, error: "LINE_CHANNEL_ACCESS_TOKEN_missing" };
        else if (!customer.line_user_id) customerNotification = { sent: false, error: "customer_line_user_id_missing" };
        else {
          const itemLines = ["訂購商品｜" + (savedItems || []).map((item: any) => String(item.product_name || "商品") + " × " + Number(item.quantity || 1)).join("、")];
          const message = order.payment_status === "paid"
            ? [
                "✨SOBBLEKING💦｜付款確認成功", "",
                "我們已確認收到您的款項",
                "現在開始安排商品交付", "",
                "【訂單資訊】",
                "訂單編號｜" + String(savedOrder?.order_number || orderId),
                ...itemLines, "訂單狀態｜處理中", "",
                "商品交付完成後",
                "我們會再傳送通知給您💦", "",
                "若您在非營業時間收到通知",
                "可以先留下訊息給我們📩", "",
                "我們會在營業時間依序處理",
                "謝謝您的支持與耐心等候💦", "",
                "SOBBLEKING 淚眼蜥王國",
              ].join("\n")
            : [
                "SOBBLEKING｜訂單等待確認", "",
                "我們已收到您的訂單",
                "目前正在安排處理。", "",
                "【訂單資訊】", "訂單編號｜" + String(savedOrder?.order_number || orderId),
                ...itemLines, "訂單狀態｜待確認", "",
                "請稍候，完成確認後將另行通知您。",
                "感謝您耐心等候，如有疑問請留言", "",
                "若您於非營業時間收到此通知\\n或有其他需求，請耐心等候\\n我們將於營業時間依序處理及回覆。\\n感謝您的體諒與理解💦", "",
                "SOBBLEKING｜淚眼蜥王國",
              ].join("\n");
          const lineResponse = await fetch("https://api.line.me/v2/bot/message/push", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + lineToken },
            body: JSON.stringify({ to: customer.line_user_id, messages: [{ type: "text", text: formatCustomerNotification(message) }] }),
          });
          if (lineResponse.ok) customerNotification = { sent: true };
          else {
            const detail = (await lineResponse.text()).slice(0, 500);
            console.error("Customer order pending LINE notification failed:", lineResponse.status, detail);
            customerNotification = { sent: false, error: "LINE HTTP " + lineResponse.status };
          }
        }
      } catch (notifyError) {
        console.error("Customer order pending LINE notification error:", notifyError);
        customerNotification = { sent: false, error: "notification_failed" };
      }
    }

    // Send a Resend email to the administrator only for a newly created order.
    // Email failure must never undo a successfully created order.
    const resendApiKey = Deno.env.get("RESEND_API_KEY");
    if (resendApiKey && order.reused !== true) {
      try {
        const [{ data: savedOrder }, { data: savedItems }] = await Promise.all([
          admin.from("sk_orders")
            .select("order_number,total_amount,created_at,note")
            .eq("id", orderId)
            .maybeSingle(),
          admin.from("sk_order_items")
            .select("product_name,unit_price,quantity,subtotal")
            .eq("order_id", orderId),
        ]);

        const orderData = savedOrder ?? order;
        const orderNumber = String(orderData.order_number ?? orderId);
        const customerName = String(
          customer.display_name ?? customer.line_display_name ?? customer.name ?? profile.displayName ?? "LINE 會員"
        );
        const escapeHtml = (value: unknown) => String(value ?? "")
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;")
          .replaceAll('"', "&quot;")
          .replaceAll("'", "&#39;");
        const money = (value: unknown) => `NT$ ${Number(value ?? 0).toLocaleString("zh-TW")}`;
        const itemRows = (savedItems ?? []).map((item: any) =>
          `<tr><td style="padding:8px;border-bottom:1px solid #eee;">${escapeHtml(item.product_name)}</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:center;">${escapeHtml(item.quantity)}</td><td style="padding:8px;border-bottom:1px solid #eee;text-align:right;">${money(item.subtotal)}</td></tr>`
        ).join("");
        const noteText = String(orderData.note ?? "");
        const html = `
          <div style="font-family:Arial,'Noto Sans TC',sans-serif;color:#222;max-width:640px;margin:auto;">
            <h2 style="color:#245b52;">SOBBLEKING｜收到新訂單</h2>
            <p>網站剛收到一筆新訂單，請登入管理後台確認付款與訂單資料。</p>
            <p><strong>訂單編號：</strong>${escapeHtml(orderNumber)}<br>
            <strong>會員：</strong>${escapeHtml(customerName)}<br>
            <strong>建立時間：</strong>${escapeHtml(orderData.created_at ?? new Date().toISOString())}<br>
            <strong>付款方式：</strong>${escapeHtml(effectivePaymentMethod)}<br>
            ${effectivePaymentBank ? `<strong>存款銀行：</strong>${escapeHtml(effectivePaymentBank)}<br>` : ""}
            <strong>訂單總額：</strong>${money(orderData.total_amount)}<br>
            <strong>會員錢包折抵：</strong>${money(walletAmountUsed)}<br>
            <strong>尚需付款：</strong>${money(externalDue)}</p>
            <h3>商品明細</h3>
            <table style="width:100%;border-collapse:collapse;">
              <thead><tr><th style="text-align:left;padding:8px;">商品</th><th style="padding:8px;">數量</th><th style="text-align:right;padding:8px;">小計</th></tr></thead>
              <tbody>${itemRows || '<tr><td colspan="3" style="padding:8px;">無商品明細</td></tr>'}</tbody>
            </table>
            ${noteText ? `<p><strong>訂單備註：</strong><br>${escapeHtml(noteText).replaceAll("\\n", "<br>")}</p>` : ""}
            <p style="margin-top:24px;"><a href="https://sobbleking-admin.vercel.app/" style="color:#245b52;">開啟 SOBBLEKING 管理後台</a></p>
          </div>`;

        const emailResponse = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${resendApiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from: "SOBBLEKING <onboarding@resend.dev>",
            to: ["sobblekinggg@gmail.com"],
            subject: `【SOBBLEKING】新訂單通知｜${orderNumber}`,
            html,
          }),
        });
        const emailResult = await emailResponse.text();
        if (!emailResponse.ok) {
          console.error("Resend admin order email failed:", emailResponse.status, emailResult);
        } else {
          console.log("Resend admin order email sent:", emailResult);
        }
      } catch (emailError) {
        console.error("Resend admin order email error:", emailError);
      }
    } else if (!resendApiKey) {
      console.warn("RESEND_API_KEY is not configured; admin order email was skipped.");
    }
    // Routine new-order alerts use email and the admin dashboard; preserve LINE push quota.

    return respond({ ...order, customer_notification: customerNotification });
  } catch (error) {
    console.error("create-order error:", error);
    return respond({ success: false, error: "internal_server_error" }, 500);
  }
});
