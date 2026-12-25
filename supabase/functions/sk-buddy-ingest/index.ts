import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });

function cleanMessage(value: unknown, max: number) {
  let text = String(value || "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, max);
  const sensitive = /(密碼|password|passcode|驗證碼|一次性代碼|otp|登入碼)/i.test(text);
  if (sensitive) return { text: "（訊息包含疑似密碼或驗證碼，內容已自動遮蔽）", redacted: true };
  const before = text;
  text = text.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[已遮蔽電子郵件]");
  text = text.replace(/\b09\d{2}[- ]?\d{3}[- ]?\d{3}\b/g, "[已遮蔽電話]");
  text = text.replace(/\b\d{10,16}\b/g, "[已遮蔽長數字]");
  return { text, redacted: text !== before };
}
function normalizeQuestion(value: string) {
  return value.toLocaleLowerCase("zh-TW").replace(/[\s\p{P}\p{S}]+/gu, "").slice(0, 500);
}
async function resolveCustomerId(db: any, accessToken: unknown): Promise<string | null> {
  const token = typeof accessToken === "string" ? accessToken.trim() : "";
  if (!token || token.length > 4096) return null;
  try {
    const response = await fetch("https://api.line.me/v2/profile", {
      headers: { Authorization: "Bearer " + token },
    });
    if (!response.ok) return null;
    const profile = await response.json().catch(() => ({}));
    const lineUserId = typeof profile?.userId === "string" ? profile.userId : "";
    if (!lineUserId) return null;
    const { data, error } = await db.from("customers").select("id").eq("line_user_id", lineUserId).maybeSingle();
    if (error) throw error;
    return data?.id ? String(data.id) : null;
  } catch (error) {
    console.warn("SK Buddy member association skipped:", error);
    return null;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ success: false, error: "method_not_allowed" }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL") || "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!url || !serviceKey) return reply({ success: false, error: "server_configuration_error" }, 500);
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const body = await req.json().catch(() => ({}));

    if (body.action === "get_buddy_settings") {
      const { data, error } = await db.from("sk_buddy_settings").select("setting_value").eq("setting_key", "public").maybeSingle();
      if (error) throw error;
      return reply({ success: true, data: data?.setting_value || {} });
    }
    if (body.action === "get_active_templates") {
      const { data, error } = await db.from("sk_buddy_reply_templates")
        .select("slug,title,category,trigger_keywords,reply_text,escalate_to_human,priority")
        .eq("is_active", true).order("priority", { ascending: true }).limit(100);
      if (error) throw error;
      return reply({ success: true, data: data || [] });
    }
    if (body.action !== "log_exchange") return reply({ success: false, error: "invalid_action" }, 400);

    const sessionKey = typeof body.session_key === "string" ? body.session_key : "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionKey)) {
      return reply({ success: false, error: "invalid_session_key" }, 400);
    }
    const question = cleanMessage(body.question, 1200);
    const answer = cleanMessage(body.answer, 2000);
    if (!question.text || !answer.text) return reply({ success: false, error: "question_and_answer_required" }, 400);

    const { data: existing, error: existingError } = await db.from("sk_buddy_conversations")
      .select("id,status,customer_id,handoff_reason").eq("session_key", sessionKey).maybeSingle();
    if (existingError) throw existingError;
    if (existing?.id) {
      const since = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      const { count, error: rateError } = await db.from("sk_buddy_messages")
        .select("id", { count: "exact", head: true }).eq("conversation_id", existing.id).gte("created_at", since);
      if (rateError) throw rateError;
      if ((count || 0) >= 40) return reply({ success: false, error: "rate_limited" }, 429);
    }

    const now = new Date().toISOString();
    const category = typeof body.category === "string" ? body.category.trim().slice(0, 60) : "待分類";
    const fallback = body.is_fallback === true;
    const escalate = body.escalate_to_human === true || fallback;
    const verifiedCustomerId = await resolveCustomerId(db, body.access_token);
    const customerId = verifiedCustomerId || existing?.customer_id || null;
    const status = escalate || existing?.status === "escalated" ? "escalated" : "active";
    const handoffReason = escalate
      ? (fallback ? "問題超出自動回覆範圍" : "客人要求真人客服")
      : (existing?.status === "escalated" ? existing.handoff_reason : null);

    const { data: conversation, error: conversationError } = await db.from("sk_buddy_conversations").upsert({
      session_key: sessionKey, customer_id: customerId, source: "web", status, category,
      handoff_reason: handoffReason, last_message_at: now, updated_at: now,
    }, { onConflict: "session_key" }).select("id").single();
    if (conversationError) throw conversationError;

    const { error: insertError } = await db.from("sk_buddy_messages").insert([
      { conversation_id: conversation.id, sender_role: "customer", body: question.text, intent: category, is_fallback: false, sensitive_redacted: question.redacted },
      { conversation_id: conversation.id, sender_role: "assistant", body: answer.text, intent: category, is_fallback: fallback, sensitive_redacted: answer.redacted },
    ]);
    if (insertError) throw insertError;

    if (fallback && !question.redacted) {
      const normalized = normalizeQuestion(question.text);
      if (normalized.length >= 2) {
        const { data: prior, error: priorError } = await db.from("sk_buddy_unknown_questions")
          .select("id,occurrence_count").eq("normalized_question", normalized).maybeSingle();
        if (priorError) throw priorError;
        if (prior) {
          const { error } = await db.from("sk_buddy_unknown_questions").update({
            sample_question: question.text, occurrence_count: Number(prior.occurrence_count || 0) + 1,
            last_seen_at: now, last_conversation_id: conversation.id, updated_at: now,
          }).eq("id", prior.id);
          if (error) throw error;
        } else {
          const { error } = await db.from("sk_buddy_unknown_questions").insert({
            normalized_question: normalized, sample_question: question.text, category,
            occurrence_count: 1, status: "pending", first_seen_at: now, last_seen_at: now,
            last_conversation_id: conversation.id,
          });
          if (error && error.code !== "23505") throw error;
        }
      }
    }
    return reply({ success: true, data: { conversation_id: conversation.id, logged: true, member_linked: !!customerId, escalated: status === "escalated", unknown_question_recorded: fallback && !question.redacted } });
  } catch (error) {
    console.error("sk-buddy-ingest error:", error);
    return reply({ success: false, error: "internal_server_error" }, 500);
  }
});
