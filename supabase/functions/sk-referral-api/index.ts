import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const corsHeaders = {"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type","Access-Control-Allow-Methods":"POST, OPTIONS"};
function respond(body:Record<string,unknown>,status=200){return new Response(JSON.stringify(body),{status,headers:{...corsHeaders,"Content-Type":"application/json"}});}
function calcDiscount(type:string,value:number,total:number,max:number|null=null){let n=type==="fixed"?Math.floor(value):Math.floor(total*value/100);if(max!==null)n=Math.min(n,max);return Math.max(0,Math.min(n,total));}
Deno.serve(async(req)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:corsHeaders});
 if(req.method!=="POST")return respond({success:false,error:"method_not_allowed"},405);
 try{
  const body=await req.json(),token=typeof body.access_token==="string"?body.access_token:"",action=String(body.action||"");
  if(!token)return respond({success:false,error:"line_access_token_required"},400);
  const profileResponse=await fetch("https://api.line.me/v2/profile",{headers:{Authorization:`Bearer ${token}`}});
  if(!profileResponse.ok)return respond({success:false,error:"line_authentication_failed"},401);
  const profile=await profileResponse.json();if(!profile.userId)return respond({success:false,error:"line_user_not_found"},401);
  const url=Deno.env.get("SUPABASE_URL"),key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if(!url||!key)return respond({success:false,error:"server_not_configured"},500);
  const admin=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data:customer,error:customerError}=await admin.from("customers").select("id,referral_code").eq("line_user_id",profile.userId).maybeSingle();
  if(customerError)throw customerError;if(!customer?.id)return respond({success:false,error:"member_record_not_found"},404);

  if(action==="checkout-preview"){
   const {count:orderCount,error:ordersError}=await admin.from("sk_orders").select("id",{count:"exact",head:true}).eq("customer_id",customer.id);
   if(ordersError)throw ordersError;
   // First-order discounts are never automatic. Members must enter an issued coupon code.
   return respond({success:true,first_order_eligible:false,first_order_discount:0,manual_coupon_required:true,order_count:Number(orderCount||0)});
  }

  if(action==="bind"){
   const referralCode=typeof body.referral_code==="string"?body.referral_code.trim().toUpperCase():"";
   if(!referralCode)return respond({success:false,error:"referral_code_required"},400);
   const {data,error}=await admin.rpc("sk_bind_referral",{p_referred_customer_id:customer.id,p_referral_code:referralCode});
   if(error){const message=String(error.message||"");const safe=["invalid_referral_code","referral_program_inactive","referral_code_not_found","self_referral_not_allowed","customer_has_prior_order","referral_already_bound"];return respond({success:false,error:safe.find(x=>message.includes(x))||"referral_binding_failed"},400);}
   return respond({success:true,...data});
  }

  if(action==="apply-code"){
   const inputCode=typeof body.code==="string"?body.code.trim().toUpperCase():"";
   const amount=Number(body.order_amount);
   if(!inputCode||inputCode.length>50||!Number.isSafeInteger(amount)||amount<0)return respond({success:false,error:"invalid_coupon_request"},400);
   let coupon:any=null,kind="member";
   const memberLookup=await admin.from("sk_member_coupons").select("id,code,title,discount_type,discount_value,min_order_amount,max_discount,starts_at,expires_at,status").eq("customer_id",customer.id).eq("code",inputCode).maybeSingle();
   if(memberLookup.error)throw memberLookup.error;
   if(memberLookup.data){coupon=memberLookup.data;}
   else{
    const publicLookup=await admin.from("sk_coupons").select("id,code,title,discount_type,discount_value,min_order_amount,max_discount,total_limit,per_customer_limit,starts_at,ends_at,is_active,audience,target_member_ids").eq("code",inputCode).maybeSingle();
    if(publicLookup.error)throw publicLookup.error;
    if(publicLookup.data){coupon=publicLookup.data;kind="public";}
   }
   let wasReferral=false;
   if(!coupon){
    // SKN-prefixed values are coupon codes only; never route them into referral binding.
    if(/^SKN[0-9]{8}$/.test(inputCode))return respond({success:false,error:"coupon_or_referral_not_found"},400);
    const {data:bound,error:bindError}=await admin.rpc("sk_bind_referral",{p_referred_customer_id:customer.id,p_referral_code:inputCode});
    if(bindError){
     const message=String(bindError.message||"");
     const safe=["referral_program_inactive","referral_code_not_found","self_referral_not_allowed","customer_has_prior_order","referral_already_bound"];
     return respond({success:false,error:safe.find(x=>message.includes(x))||"coupon_or_referral_not_found"},400);
    }
    wasReferral=true;
    return respond({success:true,coupon_code:"",coupon_title:"好友推薦綁定",discount_amount:0,order_amount:amount,was_referral:true,referral_message:"推薦關係已成功綁定；被推薦人完成首筆有效訂單後，推薦人依階級領取優惠券。"});
   }
   if(kind==="member"){
    if(coupon.status!=="available")return respond({success:false,error:"coupon_not_available"},400);
    if(coupon.starts_at&&new Date(coupon.starts_at).getTime()>Date.now())return respond({success:false,error:"coupon_not_started"},400);
    if(coupon.expires_at&&new Date(coupon.expires_at).getTime()<=Date.now())return respond({success:false,error:"coupon_expired"},400);
    if(amount<Number(coupon.min_order_amount||0))return respond({success:false,error:"coupon_minimum_not_met"},400);
   }else{
    if(!coupon.is_active)return respond({success:false,error:"coupon_invalid_or_inactive"},400);
    if(coupon.starts_at&&new Date(coupon.starts_at).getTime()>Date.now())return respond({success:false,error:"coupon_not_started"},400);
    if(coupon.ends_at&&new Date(coupon.ends_at).getTime()<=Date.now())return respond({success:false,error:"coupon_expired"},400);
    if(amount<Number(coupon.min_order_amount||0))return respond({success:false,error:"coupon_minimum_not_met"},400);
    if(coupon.audience==="selected"&&!(Array.isArray(coupon.target_member_ids)&&coupon.target_member_ids.includes(customer.id)))return respond({success:false,error:"coupon_not_eligible"},400);
    if(coupon.audience==="new_members"){
     const {count:priorOrders,error:priorError}=await admin.from("sk_orders").select("id",{count:"exact",head:true}).eq("customer_id",customer.id);
     if(priorError)throw priorError;if(Number(priorOrders||0)>0)return respond({success:false,error:"coupon_not_eligible"},400);
    }
    const [{count:totalUsed,error:totalError},{count:memberUsed,error:memberError}]=await Promise.all([
     admin.from("sk_coupon_redemptions").select("id",{count:"exact",head:true}).eq("coupon_id",coupon.id),
     admin.from("sk_coupon_redemptions").select("id",{count:"exact",head:true}).eq("coupon_id",coupon.id).eq("customer_id",customer.id)
    ]);
    if(totalError)throw totalError;if(memberError)throw memberError;
    if(coupon.total_limit!==null&&Number(totalUsed||0)>=coupon.total_limit)return respond({success:false,error:"coupon_total_limit_reached"},400);
    if(Number(memberUsed||0)>=coupon.per_customer_limit)return respond({success:false,error:"coupon_customer_limit_reached"},400);
   }
   const discount=calcDiscount(coupon.discount_type,Number(coupon.discount_value),amount,coupon.max_discount===null?null:Number(coupon.max_discount));
   if(discount<=0)return respond({success:false,error:"coupon_discount_invalid"},400);
   return respond({success:true,coupon_code:coupon.code,coupon_title:coupon.title,discount_amount:discount,order_amount:amount,was_referral:wasReferral,referral_message:wasReferral?"推薦碼綁定成功，已發放新客優惠券。":""});
  }

  if(action==="member-data"){
   const [{data:coupons,error:couponsError},{data:referrals,error:referralsError},{data:settings,error:settingsError}]=await Promise.all([
    admin.from("sk_member_coupons").select("id,code,title,discount_type,discount_value,min_order_amount,max_discount,source_type,issued_at,starts_at,expires_at,status").eq("customer_id",customer.id).order("issued_at",{ascending:false}).limit(100),
    admin.from("sk_referrals").select("id,status,created_at,qualified_at").eq("referrer_customer_id",customer.id).order("created_at",{ascending:false}).limit(500),
    admin.from("sk_referral_settings").select("milestone_tiers").eq("id",true).maybeSingle()
   ]);
   if(couponsError)throw couponsError;if(referralsError)throw referralsError;if(settingsError)throw settingsError;
   return respond({success:true,member:{referral_code:customer.referral_code},coupons:coupons||[],milestone_tiers:Array.isArray(settings?.milestone_tiers)?settings.milestone_tiers:[],referral_summary:{total:(referrals||[]).length,qualified:(referrals||[]).filter((x:any)=>x.status==="qualified").length,pending:(referrals||[]).filter((x:any)=>x.status==="pending").length}});
  }
  return respond({success:false,error:"unsupported_action"},400);
 }catch(error){console.error("sk-referral-api error:",error);return respond({success:false,error:"internal_server_error"},500);}
});