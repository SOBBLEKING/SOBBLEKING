import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const corsHeaders = {"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type","Access-Control-Allow-Methods":"GET, OPTIONS"};
Deno.serve(async req=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:corsHeaders});
 if(req.method!=="GET")return new Response(JSON.stringify({success:false,error:"method_not_allowed"}),{status:405,headers:{...corsHeaders,"Content-Type":"application/json"}});
 try{
  const url=Deno.env.get("SUPABASE_URL"),key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");if(!url||!key)throw new Error("server_not_configured");
  const db=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data,error}=await db.from("sk_admin_settings").select("setting_value").eq("setting_key","payment_method_operations").maybeSingle();if(error)throw error;
  const saved=data?.setting_value||{},banks={taishin:saved?.taishin?.enabled!==false,post:saved?.post?.enabled!==false,cathay:saved?.cathay?.enabled!==false};
  return new Response(JSON.stringify({success:true,banks}),{headers:{...corsHeaders,"Content-Type":"application/json","Cache-Control":"no-store"}});
 }catch(e){console.error("payment-method-settings:",e);return new Response(JSON.stringify({success:false,error:"settings_unavailable"}),{status:500,headers:{...corsHeaders,"Content-Type":"application/json"}});}
});
