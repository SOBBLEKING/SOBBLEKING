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

function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(hex.match(/.{2}/g)!.map((part) => parseInt(part, 16)));
}
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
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
    const credentialsInput = body.credentials && typeof body.credentials === "object" ? body.credentials : null;
    const encryptionKeyHex = Deno.env.get("ORDER_CREDENTIALS_ENCRYPTION_KEY") || "";
    const credentialDraft = credentialsInput ? {
      game_nickname: typeof credentialsInput.game_nickname === "string" ? credentialsInput.game_nickname.trim().slice(0, 100) : "",
      login_method: typeof credentialsInput.login_method === "string" ? credentialsInput.login_method.trim().slice(0, 60) : "",
      account: typeof credentialsInput.account === "string" ? credentialsInput.account.trim().slice(0, 200) : "",
      password: typeof credentialsInput.password === "string" ? credentialsInput.password.slice(0, 500) : "",
      note: typeof credentialsInput.note === "string" ? credentialsInput.note.trim().slice(0, 500) : "",
    } : null;
    if (credentialDraft && (!/^[0-9a-fA-F]{64}$/.test(encryptionKeyHex) ||
      !credentialDraft.game_nickname || !credentialDraft.account || !credentialDraft.password ||
      !["PTC", "PTC Google", "Google", "Facebook"].includes(credentialDraft.login_method) ||
      credentialDraft.login_method !== loginMethod)) {
      return respond({ success: false, error: "invalid_or_unavailable_game_credentials" }, 400);
    }
    const requestedWalletAmount = Number(body.wallet_amount ?? 0);
    const couponCode = typeof body.coupon_code === "string" ? body.coupon_code.trim().slice(0, 50) : "";
    const allowedMethods = ["銀行匯款", "LINE Pay", "iPASS MONEY", "街口支付"];
    // A wallet-only order sends this sentinel from the storefront. The database RPC
    // independently verifies that the requested wallet amount covers the full total.
    const walletOnlyPayment = paymentMethod === "會員卡餘額" && requestedWalletAmount > 0;
    if (!["PTC","Google","Facebook","PTC Google"].includes(loginMethod) || !Number.isSafeInteger(requestedSurcharge) || requestedSurcharge < 0) return respond({ success:false, error:"invalid_login_method_or_surcharge" },400);
    if (!Number.isSafeInteger(requestedWalletAmount) || requestedWalletAmount < 0) return respond({ success:false, error:"invalid_wallet_amount" },400);
    if (!allowedMethods.includes(paymentMethod) && !walletOnlyPayment) {
      return respond({ success: false, error: "invalid_payment_method" }, 400);
    }
    if (paymentBank !== "") return respond({ success: false, error: "unexpected_payment_bank" }, 400);
    const note = [`付款方式：${paymentMethod}`, customerNote].filter(Boolean).join("\n");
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

    // Enforce the lifetime cancellation threshold on the server, not only in the UI.
    const memberCode = String(customer.member_code || customer.customer_code || customer.member_no || "").replace(/^SB(?=[0-9-])/, "SK").toUpperCase();
    const cancellationExempt = memberCode === "SKM74846389";
    if (!cancellationExempt) {
      const [{ count: cancellationCount, error: cancellationError }, { data: accessRow, error: accessError }] = await Promise.all([
        admin.from("sk_order_cancellation_events").select("id", { count: "exact", head: true }).eq("customer_id", customer.id),
        admin.from("sk_customer_order_access").select("exempt_until_cancel_count").eq("customer_id", customer.id).maybeSingle(),
      ]);
      if (cancellationError || accessError) {
        console.error("Order cancellation restriction check failed:", cancellationError?.message || accessError?.message);
        return respond({ success: false, error: "cancellation_check_unavailable" }, 503);
      }
      const totalCancelled = Number(cancellationCount || 0);
      const restoredThrough = Number(accessRow?.exempt_until_cancel_count || 0);
      if (totalCancelled >= 3 && totalCancelled > restoredThrough) {
        return respond({
          success: false,
          error: "cancellation_limit_reached",
          cancellation_count: totalCancelled,
          threshold: 3,
        }, 403);
      }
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

    const { error: rewardExpiryError } = await admin.rpc("sk_expire_lucky_draw_rewards_for_customer", { p_customer_id: customer.id });
    if (rewardExpiryError) {
      console.error("Lucky draw reward expiry check failed:", rewardExpiryError.message);
      return respond({ success: false, error: "wallet_expiry_check_failed" }, 503);
    }

    const { data, error } = await admin.rpc("sk_create_order_v2", {
      p_customer_id: customer.id,
      p_items: normalizedItems,
      p_note: note,
      p_client_request_id: clientRequestId,
      p_payment_method: paymentMethod,
      p_payment_bank: "",
      p_use_wallet: body.use_wallet !== false,
      p_login_method: loginMethod,
      p_login_surcharge_amount: expectedSurcharge,
      p_wallet_amount: requestedWalletAmount,
      p_coupon_code: couponCode || null,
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
    const effectivePaymentBank = "";

    if (!orderId) return respond({ success: false, error: "order_id_missing" }, 500);

    // Refresh the displayed wallet balance on idempotent retries as well.
    if (order.reused === true) {
      const { data: walletAccount, error: walletBalanceError } = await admin
        .from("sk_wallet_accounts").select("balance").eq("customer_id", customer.id).maybeSingle();
      if (walletBalanceError) console.error("Idempotent order wallet balance lookup failed:", walletBalanceError.message);
      else if (walletAccount) order.wallet_balance_after = Number(walletAccount.balance);
    }

    // The new checkout sends credentials only with the final order submission.
    // The RPC is idempotent, so a retry after a transient credential-save failure
    // reuses the same order and wallet debit before safely retrying this upsert.
    if (credentialDraft) {
      const payload = JSON.stringify(credentialDraft);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const key = await crypto.subtle.importKey("raw", hexToBytes(encryptionKeyHex), { name: "AES-GCM" }, false, ["encrypt"]);
      const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(payload)));
      const now = new Date().toISOString();
      const { error: credentialSaveError } = await admin.from("sk_order_credentials").upsert({
        order_id: orderId,
        customer_id: customer.id,
        encrypted_payload: toBase64(encrypted),
        iv: toBase64(iv),
        submitted_at: now,
        updated_at: now,
      }, { onConflict: "order_id" });
      if (credentialSaveError) {
        console.error("Final order credential encryption/save failed:", credentialSaveError.message);
        return respond({ success: false, error: "credentials_save_failed", order_created: true,
          order_id: orderId, order_number: String(order.order_number || "") }, 503);
      }

      const { data: currentOrder, error: currentOrderError } = await admin.from("sk_orders")
        .select("customer_status,order_number").eq("id", orderId).eq("customer_id", customer.id).maybeSingle();
      if (currentOrderError) {
        console.error("Final order status lookup failed:", currentOrderError.message);
        return respond({ success: false, error: "credentials_saved_status_pending", order_created: true,
          order_id: orderId, order_number: String(order.order_number || "") }, 503);
      }
      if (["created", "waiting_payment"].includes(String(currentOrder?.customer_status || "created"))) {
        if (currentOrder?.customer_status === "created") {
          const { error: statusError } = await admin.from("sk_orders").update({
            customer_status: "waiting_payment", updated_at: now,
          }).eq("id", orderId).eq("customer_status", "created");
          if (statusError) console.error("Final order waiting-payment status update failed:", statusError.message);
        }
        const { data: existingCredentialNotice, error: noticeLookupError } = await admin.from("sk_customer_notifications")
          .select("id").eq("record_type", "order").eq("record_id", orderId)
          .eq("event_type", "order_waiting_confirmation").limit(1).maybeSingle();
        if (noticeLookupError) console.error("Final order notification lookup failed:", noticeLookupError.message);
        else if (!existingCredentialNotice) {
          const { error: credentialNoticeError } = await admin.from("sk_customer_notifications").insert({
            customer_id: customer.id, record_type: "order", record_id: orderId,
            record_number: String(order.order_number || ""), event_type: "order_waiting_confirmation",
            title: "等待客服確認",
            body: "已收到您提供的遊戲資料，目前正在等待客服核對付款及資料。確認完成後會更新訂單進度，請留意會員中心通知。",
          });
          if (credentialNoticeError) console.error("Final order notification insert failed:", credentialNoticeError.message);
        }
      }
    }

    // Website notification for a newly created order; LINE remains manual-only to preserve OA quota.
    if (order.reused !== true) {
      const { error: createdNoticeError } = await admin.from("sk_customer_notifications").insert({
        customer_id: customer.id,
        record_type: "order",
        record_id: orderId,
        record_number: String(order.order_number || ""),
        event_type: "order_status_update",
        title: "已建立訂單",
        body: "您的訂單已成功建立，請確認訂單資訊及付款方式。",
      });
      if (createdNoticeError) console.error("Order-created website notification failed:", createdNoticeError.message);
    }

    // Customer order-created LINE notices are manual-only to preserve the OA monthly push quota.
    // The order detail page provides an explicit, administrator-triggered send action.
    const customerNotification: Record<string, unknown> = {
      sent: false,
      skipped: true,
      reason: order.reused === true ? "idempotent_replay" : "manual_send_only",
    };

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

    return respond({ ...order, credentials_submitted: credentialDraft ? true : undefined, customer_notification: customerNotification });
  } catch (error) {
    console.error("create-order error:", error);
    return respond({ success: false, error: "internal_server_error" }, 500);
  }
});
