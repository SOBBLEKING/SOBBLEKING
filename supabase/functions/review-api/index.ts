import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });

function maskMemberCode(value: unknown) {
  const code = String(value || "");
  if (code.length < 6) return "SKM****";
  return code.slice(0, 3) + "****" + code.slice(-2);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "GET" && req.method !== "POST") return reply({ success: false, error: "method_not_allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!url || !serviceKey) return reply({ success: false, error: "service_unavailable" }, 503);
  const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  try {
    const requestBody = req.method === "POST" ? await req.json().catch(() => ({})) : null;
    const input = req.method === "GET"
      ? new URL(req.url).searchParams.get("token") || ""
      : String(requestBody?.token || "");
    const token = input.trim();
    if (!/^[a-f0-9]{64}$/i.test(token)) return reply({ success: false, error: "invalid_review_link" }, 400);

    const { data: invitation, error: invitationError } = await db
      .from("sk_review_invitation_queue")
      .select("id,order_id,customer_id,order_number,status,review_token")
      .eq("review_token", token)
      .maybeSingle();
    if (invitationError) throw invitationError;
    if (!invitation) return reply({ success: false, error: "invalid_or_expired_review_link" }, 404);

    const [{ data: order, error: orderError }, { data: customer, error: customerError }, { data: existing, error: reviewError }] = await Promise.all([
      db.from("sk_orders").select("id,order_status,is_archived,customer_id").eq("id", invitation.order_id).maybeSingle(),
      db.from("customers").select("id,member_code,is_archived").eq("id", invitation.customer_id).maybeSingle(),
      db.from("sk_customer_reviews").select("id,status").eq("order_id", invitation.order_id).maybeSingle(),
    ]);
    if (orderError) throw orderError;
    if (customerError) throw customerError;
    if (reviewError) throw reviewError;
    if (!order || order.order_status !== "completed" || order.is_archived ||
        !customer || customer.is_archived || order.customer_id !== invitation.customer_id) {
      return reply({ success: false, error: "order_not_eligible" }, 403);
    }

    if (req.method === "GET") {
      return reply({
        success: true,
        data: {
          eligible: true,
          already_submitted: Boolean(existing),
          member_code: maskMemberCode(customer.member_code),
        },
      });
    }

    if (existing) return reply({ success: false, error: "review_already_submitted" }, 409);
    const rating = Number(requestBody?.rating);
    const reviewText = typeof requestBody?.review_text === "string" ? requestBody.review_text.trim() : "";
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return reply({ success: false, error: "rating_required" }, 400);
    }
    if (reviewText.length > 500) return reply({ success: false, error: "review_too_long" }, 400);

    const { error: insertError } = await db.from("sk_customer_reviews").insert({
      order_id: invitation.order_id,
      customer_id: invitation.customer_id,
      rating,
      review_text: reviewText,
      public_member_code: maskMemberCode(customer.member_code),
      status: "pending",
    });
    if (insertError?.code === "23505") return reply({ success: false, error: "review_already_submitted" }, 409);
    if (insertError) throw insertError;

    return reply({ success: true, data: { submitted: true, status: "pending" } }, 201);
  } catch (error) {
    console.error("Review API error:", error instanceof Error ? error.message : error);
    return reply({ success: false, error: "review_service_error" }, 500);
  }
});
