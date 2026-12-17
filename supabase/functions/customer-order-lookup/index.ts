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
    const action = typeof body.action === "string" ? body.action : "lookup_order";
    const orderNumber = typeof body.order_number === "string" ? body.order_number.trim().slice(0, 60) : "";
    if (!accessToken || (action !== "list_orders" && !orderNumber)) {
      return respond({ success: false, error: "missing_access_token_or_order_number" }, 400);
    }

    // Verify the LINE access token directly with LINE. Never trust a customer ID from the browser.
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
      .select("id")
      .eq("line_user_id", profile.userId)
      .maybeSingle();
    if (customerError) throw customerError;
    if (!customer?.id) return respond({ success: false, error: "member_record_not_found" }, 404);

    if (action === "list_orders") {
      // Only return orders belonging to the LINE member verified above.
      const { data: orders, error: ordersError } = await admin
        .from("sk_orders")
        .select("id,order_number,total_amount,payment_status,order_status,customer_status,payment_method,payment_bank,note,login_method,created_at,paid_at,wallet_amount_used,external_due")
        .eq("customer_id", customer.id)
        .order("created_at", { ascending: false })
        .limit(1000);
      if (ordersError) throw ordersError;
      const orderRows = orders ?? [];
      const orderIds = orderRows.map((row: any) => row.id);
      let credentialOrderIds = new Set<string>();
      if (orderIds.length) {
        const { data: credentialRows, error: credentialError } = await admin
          .from("sk_order_credentials").select("order_id").in("order_id", orderIds);
        if (credentialError) throw credentialError;
        credentialOrderIds = new Set((credentialRows ?? []).map((row: any) => row.order_id));
      }
      let items: any[] = [];
      if (orderIds.length) {
        const { data, error: itemsError } = await admin
          .from("sk_order_items")
          .select("order_id,product_name,unit_price,quantity,subtotal")
          .in("order_id", orderIds);
        if (itemsError) throw itemsError;
        items = data ?? [];
      }
      const itemsByOrder = new Map<string, any[]>();
      for (const item of items) {
        const list = itemsByOrder.get(item.order_id) ?? [];
        list.push({
          product_name: item.product_name,
          unit_price: item.unit_price,
          quantity: item.quantity,
          subtotal: item.subtotal,
        });
        itemsByOrder.set(item.order_id, list);
      }
      const safeOrders = orderRows.map((row: any) => ({
        ...row,
        credentials_submitted: credentialOrderIds.has(row.id),
        items: itemsByOrder.get(row.id) ?? [],
      }));
      return respond({ success: true, orders: safeOrders, count: safeOrders.length });
    }

    // Match both the order number and verified LINE member. Do not disclose whether another member's order exists.
    const { data: order, error: orderError } = await admin
      .from("sk_orders")
      .select("id,order_number,total_amount,payment_status,payment_method,payment_bank,note,login_method,order_status,customer_status,created_at,paid_at,wallet_amount_used,external_due")
      .eq("order_number", orderNumber)
      .eq("customer_id", customer.id)
      .maybeSingle();
    if (orderError) throw orderError;
    if (!order) return respond({ success: false, error: "order_not_found" }, 404);

    const { data: items, error: itemsError } = await admin
      .from("sk_order_items")
      .select("product_name,unit_price,quantity,subtotal")
      .eq("order_id", order.id);
    if (itemsError) throw itemsError;

    const { data: credentialRow, error: credentialError } = await admin
      .from("sk_order_credentials").select("order_id").eq("order_id", order.id).maybeSingle();
    if (credentialError) throw credentialError;
    const { id: _internalId, ...safeOrder } = order;
    return respond({ success: true, order: { ...safeOrder, credentials_submitted: !!credentialRow }, items: items ?? [] });
  } catch (error) {
    console.error("customer-order-lookup error:", error);
    return respond({ success: false, error: "internal_server_error" }, 500);
  }
});