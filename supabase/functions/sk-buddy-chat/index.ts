import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const ALLOWED_ORIGINS = new Set(["https://sobbleking-m5kp.vercel.app"]);
function isAllowedOrigin(origin: string) { return ALLOWED_ORIGINS.has(origin) || /^https:\/\/sobbleking-[a-z0-9-]+-sobbleking\.vercel\.app$/.test(origin); }
const DEFAULT_TEMPLATES = [
  { id:"payment", category:"付款方式說明", title:"付款方式說明", keywords:["付款方式","怎麼付款","支付","轉帳","街口","line pay","iPASS"], body:"目前官網付款方式以結帳頁實際顯示為準：\n\n・LINE Pay\n・街口支付\n・銀行轉帳\n・iPASS MONEY 轉帳\n\n完成付款後，請依付款資訊頁指示提供必要資料，並等待客服人工核對。送出付款資料不代表已確認收款，請以客服確認結果為準。", enabled:true },
  { id:"order", category:"訂單查詢", title:"訂單查詢", keywords:["查詢訂單","查訂單","訂單狀態","訂單進度"], body:"您好！請先登入 SOBBLEKING 會員中心查看本人名下的訂單。若需要專人協助，請透過官方 LINE 聯絡客服：https://lin.ee/6OE6Tqo。", enabled:true },
  { id:"product", category:"商品資訊", title:"商品資訊", keywords:["商品","價格","多少錢","售價"], body:"您好！請告訴我想了解的商品名稱，我會協助您查看商品內容與價格。實際供應及售價以官網商品頁面為準。", enabled:true },
  { id:"wallet", category:"會員與錢包", title:"會員與錢包", keywords:["會員","錢包","餘額","交易紀錄"], body:"您好！登入會員後，可以查看自己的會員資料、錢包餘額及交易紀錄。為保障帳戶安全，請勿在聊天中提供密碼。", enabled:true },
  { id:"howto", category:"下單教學", title:"下單教學", keywords:["怎麼下單","下單教學","購買流程"], body:"您好！您可以從官網選擇商品，依序完成付款設定、遊戲資料填寫及付款資訊確認，最後建立訂單。", enabled:true },
  { id:"human", category:"真人客服", title:"真人客服", keywords:["真人客服","找客服","人工客服","聯絡客服"], body:"您好！若需要專人協助，請透過 SOBBLEKING 官方 LINE 聯絡客服：https://lin.ee/6OE6Tqo\n\n客服時間：每日 10:30－23:00。", enabled:true },
];
const reply = (data: Record<string, unknown>, status=200, headers: Record<string,string>={}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type":"application/json", "Cache-Control":"no-store", ...headers } });
async function sha256(value: string) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(x=>x.toString(16).padStart(2,"0")).join("");
}
function safeText(value: unknown, max=1200) {
  return String(value ?? "").replace(/\u0000/g,"").trim().slice(0,max);
}
async function getTemplates() {
  const { data, error } = await db.from("sk_admin_settings").select("setting_value").eq("setting_key","sk_buddy_reply_templates").maybeSingle();
  if (error) throw error;
  const saved = data?.setting_value;
  if (!Array.isArray(saved)) return DEFAULT_TEMPLATES;
  return saved.filter((x:any)=>x && x.enabled!==false && typeof x.body==="string")
    .map((x:any)=>({ ...x, category:safeText(x.category,60), keywords:Array.isArray(x.keywords)?x.keywords.map((v:any)=>safeText(v,50).toLowerCase()).filter(Boolean):[] }))
    .sort((a:any,b:any)=>Math.max(0,...b.keywords.map((k:string)=>k.length))-Math.max(0,...a.keywords.map((k:string)=>k.length)));
}
Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin") || "";
  if (!isAllowedOrigin(origin)) return reply({success:false,error:"origin_not_allowed"},403);
  const cors = { "Access-Control-Allow-Origin":origin, "Access-Control-Allow-Headers":"content-type, apikey", "Access-Control-Allow-Methods":"POST, OPTIONS", "Vary":"Origin" };
  if (req.method==="OPTIONS") return new Response(null,{status:204,headers:cors});
  if (req.method!=="POST") return reply({success:false,error:"method_not_allowed"},405,cors);
  try {
    const body = await req.json().catch(()=>null);
    const visitorKey = safeText(body?.visitor_key,80);
    const message = safeText(body?.message,1200);
    if (!/^[0-9a-f-]{36}$/i.test(visitorKey) || !message) return reply({success:false,error:"invalid_request"},400,cors);
    // Do not retain likely credentials or one-time verification codes.
    if (/(密碼|password|驗證碼|verification code|otp|access token|refresh token)\s*[:：=]\s*\S+/i.test(message)) {
      return reply({success:true,data:{reply:"為了保障帳戶安全，請不要在聊天中傳送密碼、驗證碼或登入憑證。若需要帳號協助，請透過官方 LINE 聯絡客服：https://lin.ee/6OE6Tqo。",category:"安全提醒"}},200,cors);
    }
    const visitorHash = await sha256(visitorKey);
    let { data: conversation, error: findError } = await db.from("sk_buddy_conversations").select("id,status").eq("visitor_key_hash",visitorHash).maybeSingle();
    if (findError) throw findError;
    if (!conversation) {
      const created = await db.from("sk_buddy_conversations").insert({visitor_key_hash:visitorHash,source:origin.includes("preview")?"preview":"storefront"}).select("id,status").single();
      if (created.error) throw created.error;
      conversation = created.data;
    }
    if (conversation.status==="resolved") {
      const reopened = await db.from("sk_buddy_conversations").update({status:"open",updated_at:new Date().toISOString()}).eq("id",conversation.id);
      if (reopened.error) throw reopened.error;
    }
    const since = new Date(Date.now()-60*60*1000).toISOString();
    const { count, error: countError } = await db.from("sk_buddy_messages").select("id",{count:"exact",head:true}).eq("conversation_id",conversation.id).gte("created_at",since);
    if (countError) throw countError;
    if ((count||0)>=30) return reply({success:false,error:"rate_limit_exceeded"},429,cors);
    const { error: customerError } = await db.from("sk_buddy_messages").insert({conversation_id:conversation.id,sender:"customer",body:message});
    if (customerError) throw customerError;
    const templates = await getTemplates();
    const lower = message.toLowerCase();
    const matched = templates.find((item:any)=>item.keywords.some((word:string)=>word && lower.includes(word)));
    const fallback = "收到您的訊息囉！我目前無法確認這個問題的即時資料，為避免提供錯誤資訊，建議您透過 SOBBLEKING 官方 LINE 聯絡客服：https://lin.ee/6OE6Tqo。客服時間：每日 10:30－23:00。";
    const answer = safeText(matched?.body || fallback,3000);
    const category = safeText(matched?.category || "其他問題",60);
    const { error: assistantError } = await db.from("sk_buddy_messages").insert({conversation_id:conversation.id,sender:"assistant",body:answer,metadata:{category,template_id:matched?.id||null}});
    if (assistantError) throw assistantError;
    const nextStatus = matched?.id === "human" ? "waiting_admin" : "open";
    const { error: updateError } = await db.from("sk_buddy_conversations").update({category,status:nextStatus,last_message_at:new Date().toISOString(),updated_at:new Date().toISOString()}).eq("id",conversation.id);
    if (updateError) throw updateError;
    return reply({success:true,data:{conversation_id:conversation.id,reply:answer,category,status:"open"}},200,cors);
  } catch (error) {
    console.error("sk-buddy-chat error",error);
    return reply({success:false,error:"internal_server_error"},500,{ "Access-Control-Allow-Origin":origin, "Vary":"Origin" });
  }
});
