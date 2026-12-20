const {pool}=require("../../lib/db");const {send,method,originOk}=require("../../lib/http");const {session,hashPassword}=require("../../lib/auth");
module.exports=async(req,res)=>{
 const s=session(req);
 if(!s||s.role!=="super_admin")return send(res,403,{error:"Super Admin access required."});
 if(!originOk(req))return send(res,403,{error:"Request origin not allowed."});
 if(!method(req,res,["GET","POST"]))return;
 try{
  if(req.method==="GET"){
   const q=await pool.query("SELECT id,name,email,role,batch_index,allocation_order,max_capacity,active,created_at FROM admin_users ORDER BY role,allocation_order NULLS FIRST,created_at");
   return send(res,200,{users:q.rows});
  }
  const name=String(req.body?.name||"").trim(),email=String(req.body?.email||"").trim().toLowerCase(),password=String(req.body?.password||"");
  if(!name||name.length>120||!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)||email.length>254||password.length<12||password.length>200)
   return send(res,400,{error:"Provide a name, valid email and password of at least 12 characters."});
  const hash=await hashPassword(password);
  const c=await pool.connect();
  try{
   await c.query("BEGIN");
   await c.query("SELECT pg_advisory_xact_lock(hashtext('thriftyrosca:sequential-admin-allocation'))");
   const next=await c.query("SELECT COALESCE(MAX(allocation_order),0)+1 AS next_order FROM admin_users WHERE role='admin'");
   const order=Number(next.rows[0].next_order);
   const q=await c.query("INSERT INTO admin_users(name,email,password_hash,role,batch_index,allocation_order) VALUES($1,$2,$3,'admin',$4,$4) RETURNING id,name,email,role,batch_index,allocation_order,max_capacity,active",[name,email,hash,order]);
   await c.query("INSERT INTO audit_logs(actor_admin_id,action,target_type,target_id,metadata) VALUES($1,'admin_user_created','admin_user',$2,$3)",[s.sub,q.rows[0].id,JSON.stringify({email,allocation_order:order,max_cohorts:10,member_capacity:1000})]);
   await c.query("COMMIT");
   return send(res,201,{user:q.rows[0],message:"Cohort Admin created. Allocation order is automatic; applications will be routed to this administrator only after earlier administrators reach 1,000 admitted members."});
  }catch(e){await c.query("ROLLBACK").catch(()=>{});if(e.code==="23505")return send(res,409,{error:"That email is already registered."});throw e;}finally{c.release();}
 }catch(e){console.error("admin users",e.message);return send(res,503,{error:"Unable to manage admin users."});}
};