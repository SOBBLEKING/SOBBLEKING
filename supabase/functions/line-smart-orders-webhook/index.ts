import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const encoder = new TextEncoder();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function toBase64(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
async function verifySignature(body: string, signature: string, secret: string) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return toBase64(new Uint8Array(digest)) === signature;
}
const money = (n: number) => "NT$ " + n.toLocaleString("zh-TW");

async function parseOrder(message: string, products: any[]) {
  const apiKey = Deno.env.get("OPENAI_API_KEY");
  if (!apiKey) throw new Error("AI_PROVIDER_NOT_CONFIGURED");
  const compactProducts = products.map((p) => ({ id: p.id, name: p.name, price: p.price, category: p.category }));
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
    body: JSON.stringify({
      model: Deno.env.get("LINE_ORDER_AI_MODEL") || "gpt-4o-mini",
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "你是 SOBBLEKING 的訂單訊息辨識器。只根據提供的有效商品目錄辨識明確購買意圖。絕不猜測商品、價格或數量。若只是詢價、閒聊、付款回報、取消、資訊不足，is_order=false 或 needs_clarification=true。只輸出 JSON：{is_order:boolean,needs_clarification:boolean,clarification:string,items:[{product_id:string,quantity:integer}],confidence:number}。商品只能使用目錄內 product_id，數量必須是 1 到 99 的整數。不要把「想問多少錢」視為下單。" },
        { role: "user", content: JSON.stringify({ message, products: compactProducts }) }
      ]
    })
  });
  if (!response.ok) throw new Error("AI_HTTP_" + response.status);
  const payload = await response.json();
  const content = payload.choices?.[0]?.message?.content;
  if (!content) throw new Error("AI_EMPTY_RESPONSE");
  const parsed = JSON.parse(content);
  if (!parsed.is_order || !Array.isArray(parsed.items) || !parsed.items.length) return parsed;
  const byId = new Map(products.map((p) => [p.id, p]));
  const items = [];
  for (const item of parsed.items) {
    const product = byId.get(String(item.product_id || ""));
    const quantity = Number(item.quantity);
    if (!product || !product.is_active || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      return { is_order: false, needs_clarification: true, clarification: "想跟您確認商品或數量，請再提供一次喔！", items: [], confidence: 0 };
    }
    items.push({ product_id: product.id, product_name: product.name, unit_price: Number(product.price), quantity, subtotal: Number(product.price) * quantity });
  }
  return { ...parsed, items, total_amount: items.reduce((sum, item) => sum + item.subtotal, 0) };
}

Deno.serve(async (req) => {
  if (req.method === "GET") return new Response("OK");
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  const secret = Deno.env.get("LINE_CHANNEL_SECRET");
  const token = Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN");
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!secret || !token || !url || !serviceKey) return new Response("Configuration error", { status: 500 });
  const rawBody = await req.text();
  const signature = req.headers.get("x-line-signature") || "";
  if (!signature || !(await verifySignature(rawBody, signature, secret))) return new Response("Invalid signature", { status: 401 });
  const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  let payload: any;
  try { payload = JSON.parse(rawBody); } catch { return new Response("Invalid JSON", { status: 400 }); }
  for (const event of (Array.isArray(payload.events) ? payload.events : [])) {
    if (event.type !== "message" || event.message?.type !== "text" || event.source?.type !== "user" || !event.source.userId || !event.replyToken || !event.webhookEventId) continue;
    const eventId = String(event.webhookEventId);
    const lineUserId = String(event.source.userId);
    const message = String(event.message.text || "").trim().slice(0, 2000);
    if (!message) continue;
    const { error: insertError } = await db.from("sk_line_smart_order_events").insert({
      event_id: eventId, line_user_id: lineUserId, message_type: "text", message_text: message
    });
    if (insertError?.code === "23505") continue;
    if (insertError) { console.error("event_insert_failed", insertError.message); continue; }

    try {
      const { data: products, error: productError } = await db.from("products")
        .select("id,name,price,category,is_active").eq("is_active", true).order("sort_order", { ascending: true });
      if (productError) throw productError;
      const result = await parseOrder(message, products || []);
      if (result.needs_clarification) {
        const text = result.clarification || "想跟您確認一下商品與數量，方便再說明一次嗎？";
        await fetch("https://api.line.me/v2/bot/message/reply", {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          body: JSON.stringify({ replyToken: event.replyToken, messages: [{ type: "text", text }] })
        });
        await db.from("sk_line_smart_order_events").update({ processing_status: "ignored" }).eq("event_id", eventId);
        continue;
      }
      if (!result.is_order || !result.items?.length || !Number.isInteger(result.total_amount)) {
        await db.from("sk_line_smart_order_events").update({ processing_status: "ignored" }).eq("event_id", eventId);
        continue;
      }
      const { data: customer } = await db.from("customers").select("id,display_name").eq("line_user_id", lineUserId).maybeSingle();
      const { data: draft, error: draftError } = await db.from("sk_line_smart_order_drafts").insert({
        line_user_id: lineUserId, customer_id: customer?.id || null, customer_display_name: customer?.display_name || null,
        source_event_id: eventId, source_message: message, items: result.items, total_amount: result.total_amount,
        confidence: Math.max(0, Math.min(1, Number(result.confidence || 0))), status: "pending_customer_confirmation"
      }).select("id,draft_number,items,total_amount").single();
      if (draftError) throw draftError;
      const itemLines = result.items.map((item: any) => item.product_name + " × " + item.quantity + "｜" + money(item.subtotal));
      const replyText = ["💦 已為您整理訂單內容！", "", "【訂單預覽】", ...itemLines, "", "訂單總金額｜" + money(result.total_amount), "", "請確認商品及數量是否正確，回覆「確認」即可。", "此為訂單預覽，尚未正式成立，請勿先行付款。"].join("\n");
      const lineResponse = await fetch("https://api.line.me/v2/bot/message/reply", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ replyToken: event.replyToken, messages: [{ type: "text", text: replyText }] })
      });
      if (!lineResponse.ok) throw new Error("LINE_REPLY_HTTP_" + lineResponse.status);
      await db.from("sk_line_smart_order_drafts").update({ reply_sent_at: new Date().toISOString() }).eq("id", draft.id);
      await db.from("sk_line_smart_order_events").update({ processing_status: "drafted" }).eq("event_id", eventId);
    } catch (error) {
      console.error("smart_order_event_failed", eventId, error instanceof Error ? error.message : String(error));
      await db.from("sk_line_smart_order_events").update({ processing_status: "error", error_code: error instanceof Error ? error.message : "unknown" }).eq("event_id", eventId);
    }
  }
  return new Response("OK");
});
