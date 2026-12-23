import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ success: false, error: "method_not_allowed" }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL") || "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (!url || !serviceKey || !anonKey || !token || token === authHeader) {
      return reply({ success: false, error: "unauthorized" }, 401);
    }
    const userClient = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: authData, error: authError } = await userClient.auth.getUser(token);
    const user = authData?.user;
    if (authError || !user?.email) return reply({ success: false, error: "unauthorized" }, 401);

    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const email = user.email.toLowerCase();
    const { data: allowed, error: allowError } = await db.from("sk_admin_emails")
      .select("email").eq("email", email).eq("is_active", true).maybeSingle();
    if (allowError || !allowed) return reply({ success: false, error: "admin_not_allowed" }, 403);

    const body = await req.json().catch(() => ({}));
    const action = typeof body.action === "string" ? body.action : "";
    const limit = Math.min(100, Math.max(1, Number.isInteger(body.limit) ? body.limit : 50));

    if (action === "get_buddy_settings") {
      const { data, error } = await db.from("sk_buddy_settings").select("setting_value").eq("setting_key", "public").maybeSingle();
      if (error) throw error;
      return reply({ success: true, data: data?.setting_value || {} });
    }

    if (action === "save_buddy_settings") {
      const name = typeof body.name === "string" ? body.name.trim().slice(0, 40) : "SK Buddy";
      const subtitle = typeof body.subtitle === "string" ? body.subtitle.trim().slice(0, 80) : "SOBBLEKING 線上小幫手";
      const welcome = typeof body.welcome === "string" ? body.welcome.trim().slice(0, 500) : "";
      const launcherSize = Math.max(44, Math.min(76, Number(body.launcher_size) || 54));
      const displayEnabled = body.display_enabled !== false;
      let avatarUrl = typeof body.avatar_url === "string" ? body.avatar_url.slice(0, 1000) : "";
      if (typeof body.avatar_data_url === "string" && body.avatar_data_url) {
        const match = body.avatar_data_url.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
        if (!match) return reply({ success: false, error: "invalid_avatar_file" }, 400);
        const binary = atob(match[2]);
        if (binary.length > 5 * 1024 * 1024) return reply({ success: false, error: "avatar_too_large" }, 413);
        const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
        const ext = match[1] === "image/jpeg" ? "jpg" : match[1].split("/")[1];
        const path = "avatars/" + crypto.randomUUID() + "." + ext;
        const { error: uploadError } = await db.storage.from("sk-buddy-assets").upload(path, bytes, { contentType: match[1], upsert: false, cacheControl: "3600" });
        if (uploadError) throw uploadError;
        avatarUrl = db.storage.from("sk-buddy-assets").getPublicUrl(path).data.publicUrl;
      }
      const settings = { name, subtitle, welcome, launcher_size: launcherSize, display_enabled: displayEnabled, avatar_url: avatarUrl };
      const { data, error } = await db.from("sk_buddy_settings").upsert({
        setting_key: "public", setting_value: settings, updated_at: new Date().toISOString(), updated_by: email,
      }, { onConflict: "setting_key" }).select("setting_value").single();
      if (error) throw error;
      await db.from("sk_admin_audit_logs").insert({ admin_email: email, action: "buddy_save_settings", target_type: "buddy_settings", target_id: "public", details: { name, launcher_size: launcherSize, display_enabled: displayEnabled, avatar_changed: !!body.avatar_data_url } });
      return reply({ success: true, data: data.setting_value });
    }

    if (action === "overview") {
      const [conversations, pending, escalated, templates] = await Promise.all([
        db.from("sk_buddy_conversations").select("id", { count: "exact", head: true }),
        db.from("sk_buddy_unknown_questions").select("id", { count: "exact", head: true }).in("status", ["pending", "in_progress"]),
        db.from("sk_buddy_conversations").select("id", { count: "exact", head: true }).eq("status", "escalated"),
        db.from("sk_buddy_reply_templates").select("id", { count: "exact", head: true }).eq("is_active", true),
      ]);
      for (const r of [conversations, pending, escalated, templates]) if (r.error) throw r.error;
      return reply({ success: true, data: { conversations: conversations.count || 0, pending_unknown: pending.count || 0, escalated: escalated.count || 0, active_templates: templates.count || 0 } });
    }

    if (action === "list_conversations") {
      const status = typeof body.status === "string" ? body.status : "";
      let query = db.from("sk_buddy_conversations")
        .select("id,customer_id,source,status,category,handoff_reason,started_at,last_message_at")
        .order("last_message_at", { ascending: false }).limit(limit);
      if (["active", "escalated", "closed"].includes(status)) query = query.eq("status", status);
      const { data, error } = await query;
      if (error) throw error;
      const ids = (data || []).map((r: any) => r.id);
      let messages: any[] = [];
      if (ids.length) {
        const { data: rows, error: messageError } = await db.from("sk_buddy_messages")
          .select("conversation_id,sender_role,body,created_at").in("conversation_id", ids)
          .order("created_at", { ascending: false }).limit(Math.min(500, limit * 8));
        if (messageError) throw messageError;
        messages = rows || [];
      }
      const latest = new Map<string, any>();
      for (const row of messages) if (!latest.has(row.conversation_id)) latest.set(row.conversation_id, row);
      const customerIds = [...new Set((data || []).map((r: any) => String(r.customer_id || "")).filter(Boolean))];
      const memberMap = new Map<string, any>();
      if (customerIds.length) {
        const { data: members, error: memberError } = await db.from("customers")
          .select("id,display_name,member_code").in("id", customerIds);
        if (memberError) throw memberError;
        for (const member of members || []) memberMap.set(String(member.id), member);
      }
      return reply({ success: true, data: (data || []).map((r: any) => {
        const member = r.customer_id ? memberMap.get(String(r.customer_id)) : null;
        return { ...r, customer_name: member?.display_name || null, member_code: member?.member_code || null, latest_message: latest.get(r.id) || null };
      }) });
    }

    if (action === "get_conversation") {
      const id = typeof body.id === "string" ? body.id : "";
      if (!id) return reply({ success: false, error: "conversation_id_required" }, 400);
      const [{ data: conversation, error: ce }, { data: messages, error: me }] = await Promise.all([
        db.from("sk_buddy_conversations").select("id,customer_id,source,status,category,handoff_reason,started_at,last_message_at").eq("id", id).maybeSingle(),
        db.from("sk_buddy_messages").select("id,sender_role,body,intent,is_fallback,sensitive_redacted,created_at").eq("conversation_id", id).order("created_at", { ascending: true }).limit(300),
      ]);
      if (ce) throw ce;
      if (me) throw me;
      if (!conversation) return reply({ success: false, error: "conversation_not_found" }, 404);
      let member: any = null;
      if (conversation.customer_id) {
        const { data: memberRow, error: memberError } = await db.from("customers")
          .select("display_name,member_code").eq("id", conversation.customer_id).maybeSingle();
        if (memberError) throw memberError;
        member = memberRow;
      }
      return reply({ success: true, data: {
        conversation: { ...conversation, customer_name: member?.display_name || null, member_code: member?.member_code || null },
        messages: messages || [],
      } });
    }

    if (action === "list_unknown_questions") {
      const status = typeof body.status === "string" ? body.status : "";
      const category = typeof body.category === "string" ? body.category.trim() : "";
      const term = typeof body.query === "string" ? body.query.trim().slice(0, 120) : "";
      let query = db.from("sk_buddy_unknown_questions")
        .select("id,normalized_question,sample_question,category,occurrence_count,status,first_seen_at,last_seen_at,last_conversation_id,suggested_reply,resolution_template_id")
        .order("last_seen_at", { ascending: false }).limit(limit);
      if (["pending", "in_progress", "converted", "escalated", "closed"].includes(status)) query = query.eq("status", status);
      if (category) query = query.eq("category", category);
      if (term) query = query.ilike("sample_question", "%" + term.replace(/[%_]/g, "") + "%");
      const { data, error } = await query;
      if (error) throw error;
      return reply({ success: true, data: data || [] });
    }

    if (action === "update_unknown_question") {
      const id = typeof body.id === "string" ? body.id : "";
      if (!id) return reply({ success: false, error: "unknown_question_id_required" }, 400);
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (typeof body.status === "string") {
        if (!["pending", "in_progress", "converted", "escalated", "closed"].includes(body.status)) return reply({ success: false, error: "invalid_status" }, 400);
        patch.status = body.status;
      }
      if (typeof body.category === "string") patch.category = body.category.trim().slice(0, 60) || "待分類";
      if (typeof body.suggested_reply === "string") patch.suggested_reply = body.suggested_reply.trim().slice(0, 4000);
      const { data, error } = await db.from("sk_buddy_unknown_questions").update(patch).eq("id", id)
        .select("id,normalized_question,sample_question,category,occurrence_count,status,first_seen_at,last_seen_at,suggested_reply,resolution_template_id").maybeSingle();
      if (error) throw error;
      if (!data) return reply({ success: false, error: "unknown_question_not_found" }, 404);
      await db.from("sk_admin_audit_logs").insert({ admin_email: email, action: "buddy_update_unknown_question", target_type: "buddy_unknown_question", target_id: id, details: patch });
      return reply({ success: true, data });
    }

    if (action === "list_reply_templates") {
      const { data, error } = await db.from("sk_buddy_reply_templates")
        .select("id,slug,title,category,trigger_keywords,reply_text,is_active,escalate_to_human,priority,created_at,updated_at,updated_by")
        .order("priority", { ascending: true }).order("title", { ascending: true }).limit(200);
      if (error) throw error;
      return reply({ success: true, data: data || [] });
    }

    if (action === "save_reply_template") {
      const slug = typeof body.slug === "string" ? body.slug.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 80) : "";
      const title = typeof body.title === "string" ? body.title.trim().slice(0, 100) : "";
      const category = typeof body.category === "string" ? body.category.trim().slice(0, 60) : "一般問題";
      const replyText = typeof body.reply_text === "string" ? body.reply_text.trim().slice(0, 4000) : "";
      const keywords = Array.isArray(body.trigger_keywords) ? body.trigger_keywords.filter((v: any) => typeof v === "string").map((v: string) => v.trim().slice(0, 40)).filter(Boolean).slice(0, 30) : [];
      if (!slug || !title || !replyText) return reply({ success: false, error: "slug_title_reply_required" }, 400);
      const row = {
        slug, title, category, trigger_keywords: keywords, reply_text: replyText,
        is_active: body.is_active !== false, escalate_to_human: body.escalate_to_human === true,
        priority: Math.max(1, Math.min(9999, Number(body.priority) || 100)),
        updated_at: new Date().toISOString(), updated_by: email,
      };
      const { data, error } = await db.from("sk_buddy_reply_templates").upsert(row, { onConflict: "slug" })
        .select("id,slug,title,category,trigger_keywords,reply_text,is_active,escalate_to_human,priority,created_at,updated_at,updated_by").single();
      if (error) throw error;
      await db.from("sk_admin_audit_logs").insert({ admin_email: email, action: "buddy_save_reply_template", target_type: "buddy_reply_template", target_id: data.id, details: { slug, title, category, is_active: row.is_active, escalate_to_human: row.escalate_to_human } });
      return reply({ success: true, data });
    }

    if (action === "convert_unknown_to_template") {
      const id = typeof body.id === "string" ? body.id : "";
      const slug = typeof body.slug === "string" ? body.slug.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 80) : "";
      const title = typeof body.title === "string" ? body.title.trim().slice(0, 100) : "";
      const replyText = typeof body.reply_text === "string" ? body.reply_text.trim().slice(0, 4000) : "";
      if (!id || !slug || !title || !replyText) return reply({ success: false, error: "id_slug_title_reply_required" }, 400);
      const { data: unknown, error: ue } = await db.from("sk_buddy_unknown_questions").select("id,category").eq("id", id).maybeSingle();
      if (ue) throw ue;
      if (!unknown) return reply({ success: false, error: "unknown_question_not_found" }, 404);
      const keywords = Array.isArray(body.trigger_keywords) ? body.trigger_keywords.filter((v: any) => typeof v === "string").map((v: string) => v.trim().slice(0, 40)).filter(Boolean).slice(0, 30) : [];
      const { data: template, error: te } = await db.from("sk_buddy_reply_templates").upsert({
        slug, title, category: String(body.category || unknown.category || "一般問題").slice(0, 60),
        trigger_keywords: keywords, reply_text: replyText, is_active: body.is_active !== false,
        escalate_to_human: body.escalate_to_human === true, priority: 100,
        updated_at: new Date().toISOString(), updated_by: email,
      }, { onConflict: "slug" }).select("id,slug,title,category,trigger_keywords,reply_text,is_active,escalate_to_human,priority").single();
      if (te) throw te;
      const { data, error } = await db.from("sk_buddy_unknown_questions").update({
        status: "converted", suggested_reply: replyText, resolution_template_id: template.id, updated_at: new Date().toISOString(),
      }).eq("id", id).select("id,status,resolution_template_id").single();
      if (error) throw error;
      await db.from("sk_admin_audit_logs").insert({ admin_email: email, action: "buddy_convert_unknown_to_template", target_type: "buddy_unknown_question", target_id: id, details: { template_id: template.id, slug } });
      return reply({ success: true, data: { unknown_question: data, template } });
    }

    if (action === "update_conversation_status") {
      const id = typeof body.id === "string" ? body.id : "";
      const status = typeof body.status === "string" ? body.status : "";
      if (!id || !["active", "escalated", "closed"].includes(status)) return reply({ success: false, error: "id_and_valid_status_required" }, 400);
      const patch: Record<string, unknown> = { status, updated_at: new Date().toISOString() };
      if (status === "escalated") patch.handoff_reason = String(body.handoff_reason || "管理員標記轉真人").slice(0, 240);
      const { data, error } = await db.from("sk_buddy_conversations").update(patch).eq("id", id).select("id,status,handoff_reason,updated_at").maybeSingle();
      if (error) throw error;
      if (!data) return reply({ success: false, error: "conversation_not_found" }, 404);
      await db.from("sk_admin_audit_logs").insert({ admin_email: email, action: "buddy_update_conversation_status", target_type: "buddy_conversation", target_id: id, details: patch });
      return reply({ success: true, data });
    }

    return reply({ success: false, error: "unknown_action" }, 400);
  } catch (error) {
    console.error("sk-buddy-admin-api error:", error);
    return reply({ success: false, error: "internal_server_error" }, 500);
  }
});
