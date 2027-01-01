
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  try {
    const { access_token } = await req.json();

    if (!access_token || typeof access_token !== "string") {
      return jsonResponse({ error: "Missing LINE access token" }, 400);
    }

    // 1. 驗證 LINE Access Token
    const lineResponse = await fetch("https://api.line.me/v2/profile", {
      headers: {
        Authorization: `Bearer ${access_token}`,
      },
    });

    if (!lineResponse.ok) {
      return jsonResponse({ error: "LINE authentication failed" }, 401);
    }

    const lineProfile = await lineResponse.json();

    if (!lineProfile.userId) {
      throw new Error("LINE userId is missing");
    }

    // 2. 建立 Supabase 管理端連線
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!supabaseUrl || !serviceRoleKey) {
      throw new Error("Supabase environment variables are missing");
    }

    const supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    // 3. 尋找 SOBBSTARS 會員
    const { data: existingMember, error: searchError } = await supabase
      .from("sobbstars_members")
      .select("id, member_no, line_user_id, line_display_name, status, created_at")
      .eq("line_user_id", lineProfile.userId)
      .maybeSingle();

    if (searchError) throw searchError;

    let member = existingMember;

    // 4. 第一次登入才建立會員
    if (!member) {
      const { data: newMember, error: insertError } = await supabase
        .from("sobbstars_members")
        .insert({
          line_user_id: lineProfile.userId,
          line_display_name: lineProfile.displayName,
        })
        .select("id, member_no, line_user_id, line_display_name, status, created_at")
        .single();

      if (insertError) {
        if (insertError.code === "23505") {
          const { data: retryMember, error: retryError } = await supabase
            .from("sobbstars_members")
            .select("id, member_no, line_user_id, line_display_name, status, created_at")
            .eq("line_user_id", lineProfile.userId)
            .single();

          if (retryError) throw retryError;
          member = retryMember;
        } else {
          throw insertError;
        }
      } else {
        member = newMember;
      }
    }

    if (!member || member.status !== "active") {
      return jsonResponse({ error: "會員帳號目前停用" }, 403);
    }

    // 5. 更新 LINE 顯示名稱
    const { error: updateError } = await supabase
      .from("sobbstars_members")
      .update({
        line_display_name: lineProfile.displayName,
      })
      .eq("line_user_id", lineProfile.userId);

    if (updateError) throw updateError;

    // 6. 確保客戶及錢包存在
    const { data: customerId, error: walletError } = await supabase.rpc(
      "ensure_customer_wallet",
      {
        p_line_user_id: lineProfile.userId,
        p_display_name: lineProfile.displayName,
      }
    );

    if (walletError) throw walletError;

    if (!customerId) {
      throw new Error("Unable to obtain customer ID");
    }

    // Idempotently issue the first-order coupon after LINE identity is mapped to a customer.
    // The database function excludes every customer with any historical order row.
    const { error: firstOrderCouponError } = await supabase.rpc("sk_issue_first_order_coupon", {
      p_customer_id: customerId,
    });
    if (firstOrderCouponError) throw firstOrderCouponError;

    // Referral code is separate from the legacy SKM member number.
    const { data: customerReferral, error: referralCodeError } = await supabase
      .from("customers")
      .select("referral_code")
      .eq("id", customerId)
      .single();
    if (referralCodeError) throw referralCodeError;
    if (!customerReferral?.referral_code) throw new Error("Customer referral code is missing");

    // Apply any expired 90-day lucky-draw wallet rewards before displaying the member balance.
    const { error: rewardExpiryError } = await supabase.rpc("sk_expire_lucky_draw_rewards_for_customer", {
      p_customer_id: customerId,
    });
    if (rewardExpiryError) throw rewardExpiryError;

    // Sync previously observed Official Account friendship status after LINE login.
    const { data: lineContact, error: lineContactError } = await supabase
      .from("sk_line_contacts")
      .select("friend_status, followed_at, unfollowed_at, last_event_at")
      .eq("line_user_id", lineProfile.userId)
      .maybeSingle();
    if (lineContactError) throw lineContactError;

    if (lineContact) {
      const friendStatus = ["following", "blocked"].includes(lineContact.friend_status)
        ? lineContact.friend_status
        : "unknown";
      const friendUpdate = {
        line_friend_status: friendStatus,
        line_friend_updated_at: lineContact.last_event_at || new Date().toISOString(),
        ...(lineContact.followed_at ? { line_followed_at: lineContact.followed_at } : {}),
        ...(lineContact.unfollowed_at ? { line_unfollowed_at: lineContact.unfollowed_at } : {}),
      };
      const [{ error: customerFriendError }, { error: memberFriendError }] = await Promise.all([
        supabase.from("customers").update(friendUpdate).eq("id", customerId),
        supabase.from("sobbstars_members").update(friendUpdate).eq("line_user_id", lineProfile.userId),
      ]);
      if (customerFriendError) throw customerFriendError;
      if (memberFriendError) throw memberFriendError;
    }

    // 7. 讀取該客戶真正的錢包餘額
    let { data: wallet, error: balanceError } = await supabase
      .from("sk_wallet_accounts")
      .select("customer_id, balance")
      .eq("customer_id", customerId)
      .maybeSingle();

    if (balanceError) throw balanceError;

    // 新會員建立時，舊版 RPC 只會建立 wallet_accounts。
    // 若新版 sk_wallet_accounts 尚無資料，沿用舊錢包餘額建立。
    if (!wallet) {
      const { data: legacyWallet, error: legacyWalletError } = await supabase
        .from("wallet_accounts")
        .select("balance")
        .eq("customer_id", customerId)
        .maybeSingle();

      if (legacyWalletError) throw legacyWalletError;

      const { error: createWalletError } = await supabase
        .from("sk_wallet_accounts")
        .upsert(
          {
            customer_id: customerId,
            balance: Number(legacyWallet?.balance ?? 0),
          },
          { onConflict: "customer_id", ignoreDuplicates: true }
        );

      if (createWalletError) throw createWalletError;

      const refreshedWallet = await supabase
        .from("sk_wallet_accounts")
        .select("customer_id, balance")
        .eq("customer_id", customerId)
        .maybeSingle();

      wallet = refreshedWallet.data;
      balanceError = refreshedWallet.error;
      if (balanceError) throw balanceError;
    }

    if (!wallet) {
      throw new Error("Wallet account not found for customer");
    }

    // 8. 查詢會員最近 20 筆儲值紀錄
    const { data: topupHistory, error: topupError } = await supabase
      .from("sk_wallet_topup_requests")
      .select(
        "id, amount, payment_method, status, created_at, confirmed_at"
      )
      .eq("customer_id", customerId)
      .order("created_at", { ascending: false })
      .limit(20);

    if (topupError) throw topupError;

    // 9. 查詢會員最近 20 筆交易明細
    const { data: transactionHistory, error: transactionError } =
      await supabase
        .from("sk_wallet_transactions")
        .select(
          "id, transaction_type, amount, balance_before, balance_after, description, created_at"
        )
        .eq("customer_id", customerId)
        .order("created_at", { ascending: false })
        .limit(20);

    if (transactionError) throw transactionError;

    // 10. 回傳會員資料、錢包餘額及歷史紀錄
    return jsonResponse({
      success: true,

      member: {
        id: member.id,
        member_no: member.member_no,
        referral_code: customerReferral.referral_code,
        line_display_name: lineProfile.displayName,
        status: member.status,
        line_friend_status: lineContact?.friend_status ?? "unknown",
        created_at: member.created_at,
      },

      wallet: {
        customer_id: wallet.customer_id,
        balance: Number(wallet.balance ?? 0),
      },

      topup_history: topupHistory ?? [],

      transaction_history: transactionHistory ?? [],
    });

  } catch (error) {
    console.error("line-member-login error:", error);

    return jsonResponse({
      success: false,
      error: "會員登入處理失敗",
    }, 500);
  }
});
