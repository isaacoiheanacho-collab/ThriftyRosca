import { Router, Request, Response, NextFunction } from "express";
import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { Pool } from "pg";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const scrypt = promisify(scryptCb);
type Session = { sub: string; role: "admin" | "super_admin"; exp: number };
const COOKIE = "thrifty_admin";
function verifySession(req: Request): Session | null {
  const secret = process.env.ADMIN_SESSION_SECRET;
  if (!secret || secret.length < 32) return null;
  const raw = req.headers.cookie ?? "";
  const token = raw.split(";").map(v => v.trim()).find(v => v.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
  if (!token) return null;
  const [body, mac] = decodeURIComponent(token).split(".");
  if (!body || !mac) return null;
  const expected = createHmac("sha256", secret).update(body).digest();
  let actual: Buffer;
  try { actual = Buffer.from(mac, "base64url"); } catch { return null; }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString()) as Session;
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
}
function signSession(payload: Session): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const mac = createHmac("sha256", process.env.ADMIN_SESSION_SECRET!).update(body).digest("base64url");
  return body + "." + mac;
}
async function passwordHash(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }) as Buffer;
  return "scrypt$16384$" + salt.toString("hex") + "$" + key.toString("hex");
}
async function passwordMatches(password: string, stored: string): Promise<boolean> {
  try {
    const [kind, n, saltHex, keyHex] = stored.split("$");
    if (kind !== "scrypt" || n !== "16384" || !saltHex || !keyHex) return false;
    const expected = Buffer.from(keyHex, "hex");
    const actual = await scrypt(password, Buffer.from(saltHex, "hex"), expected.length, { N: 16384, r: 8, p: 1 }) as Buffer;
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch { return false; }
}
function requireSession(pool: Pool, roles?: string[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const session = verifySession(req);
    if (!session) return res.status(401).json({ error: "Sign in required." });
    try {
      const q = await pool.query("SELECT id,name,email,role,active FROM admin_users WHERE id=$1", [session.sub]);
      const user = q.rows[0];
      if (!user || !user.active || user.role !== session.role || (roles && !roles.includes(user.role))) {
        return res.status(403).json({ error: "Administrator access is not active or permitted." });
      }
      (req as Request & { admin?: typeof user }).admin = user;
      next();
    } catch (e) { next(e); }
  };
}
export function startHandoffWorker(pool: Pool): NodeJS.Timeout {
  const tick = async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const rows = await client.query(`
        SELECT id, application_id
        FROM render_handoff_outbox
        WHERE status IN ('pending','failed')
        ORDER BY created_at,id
        FOR UPDATE SKIP LOCKED
        LIMIT 20
      `);
      for (const event of rows.rows) {
        await client.query("UPDATE render_handoff_outbox SET status='processing',attempts=attempts+1 WHERE id=$1",[event.id]);
        await client.query("SELECT assign_application_to_active_admin($1)",[event.application_id]);
        const assigned = await client.query(`
          SELECT ap.application_number, ap.tier, ap.email AS applicant_email,
                 ap.assigned_admin_id, u.email AS admin_email, u.name AS admin_name
          FROM applications ap
          LEFT JOIN admin_users u ON u.id=ap.assigned_admin_id
          WHERE ap.id=$1
        `,[event.application_id]);
        const a = assigned.rows[0];
        if (a?.assigned_admin_id && process.env.BREVO_API_KEY && process.env.BREVO_SENDER_EMAIL) {
          const recipients = [a.admin_email].filter((v): v is string => typeof v === "string" && v.length > 0);
          if (recipients.length) {
            const response = await fetch("https://api.brevo.com/v3/smtp/email",{
              method:"POST",
              headers:{"api-key":process.env.BREVO_API_KEY,"Content-Type":"application/json"},
              body:JSON.stringify({
                sender:{email:process.env.BREVO_SENDER_EMAIL},
                to:recipients.map(email=>({email})),
                subject:"New application assigned to your Thrifty ROSCA cohort queue",
                htmlContent:"<p>Hello "+String(a.admin_name||"Cohort Admin")+",</p><p>Application #"+a.application_number+" has been assigned to your review queue.</p><p>Tier: £"+Number(a.tier).toLocaleString("en-GB")+"</p><p>Please sign in to the administration dashboard to review it.</p>"
              })
            });
            if (!response.ok) throw new Error("Brevo notification HTTP "+response.status);
          }
        }
        await client.query("UPDATE render_handoff_outbox SET status='processed',processed_at=now(),last_error=NULL WHERE id=$1",[event.id]);
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(()=>{});
      console.error("Render outbox worker tick failed",e);
    } finally { client.release(); }
  };
  // Startup pass processes any existing pending handoffs once. Thereafter the worker defaults to hourly polling to minimise idle compute during the pre-launch period. Set HANDOFF_WORKER_INTERVAL_MS=15000 after launch when application volume justifies faster processing.
  void tick();
  const configuredInterval = Number(process.env.HANDOFF_WORKER_INTERVAL_MS);
  const intervalMs = Number.isInteger(configuredInterval) && configuredInterval >= 60000
    ? configuredInterval
    : 60 * 60 * 1000;
  console.log(`Render handoff worker interval: ${intervalMs}ms`);
  return setInterval(() => { void tick(); }, intervalMs);
}

export function operationsRouter(pool: Pool): Router {
  const router = Router();
  const auth = requireSession(pool);
  const superAdmin = requireSession(pool, ["super_admin"]);

  router.post("/auth/login", async (req, res) => {
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const password = String(req.body?.password ?? "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length > 200) return res.status(400).json({ error: "Invalid credentials." });
    try {
      const q = await pool.query("SELECT id,name,email,password_hash,role,active FROM admin_users WHERE lower(email)=$1", [email]);
      const u = q.rows[0];
      if (!u || !u.active || !(await passwordMatches(password, u.password_hash))) return res.status(401).json({ error: "Email or password is incorrect." });
      const token = signSession({ sub: u.id, role: u.role, exp: Date.now() + 8 * 60 * 60 * 1000 });
      res.setHeader("Set-Cookie", COOKIE + "=" + token + "; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=28800");
      await pool.query("INSERT INTO audit_logs(actor_admin_id,action,target_type,target_id) VALUES($1,'admin_login_render','admin_user',$1)", [u.id]);
      return res.json({ user: { id: u.id, name: u.name, email: u.email, role: u.role } });
    } catch (e) { console.error("Render admin login", e); return res.status(503).json({ error: "Sign-in temporarily unavailable." }); }
  });

  router.get("/auth/me", auth, (req, res) => res.json({ user: (req as Request & { admin?: unknown }).admin }));
  router.post("/auth/logout", (_req, res) => {
    res.setHeader("Set-Cookie", COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=0");
    res.status(204).end();
  });

  // Vercel submits a durable outbox event after its application transaction commits.
  // This endpoint is private server-to-server and is safe to retry.
  router.post("/internal/handoff/process", async (req, res) => {
    const expected = process.env.VERCEL_RENDER_SHARED_SECRET;
    const supplied = req.header("x-thrifty-handoff-secret") ?? "";
    if (!expected || expected.length < 32 || supplied.length !== expected.length ||
        !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) {
      return res.status(401).json({ error: "Unauthorized handoff." });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const pending = await client.query(`
        SELECT id, application_id
        FROM render_handoff_outbox
        WHERE status IN ('pending','failed')
        ORDER BY created_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT 25
      `);
      const processed: string[] = [];
      for (const row of pending.rows) {
        await client.query("UPDATE render_handoff_outbox SET status='processing',attempts=attempts+1 WHERE id=$1", [row.id]);
        await client.query("SELECT assign_application_to_active_admin($1)", [row.application_id]);
        await client.query("UPDATE render_handoff_outbox SET status='processed',processed_at=now(),last_error=NULL WHERE id=$1", [row.id]);
        processed.push(row.application_id);
      }
      await client.query("COMMIT");
      return res.json({ ok: true, processed_count: processed.length, application_ids: processed });
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Render handoff processing failed", e);
      return res.status(503).json({ error: "Handoff processing failed; events remain retryable." });
    } finally { client.release(); }
  });

  router.get("/admin/users", superAdmin, async (_req, res) => {
    const q = await pool.query("SELECT id,name,email,role,allocation_order,max_capacity,active,created_at FROM admin_users ORDER BY role,allocation_order NULLS FIRST,created_at");
    res.json({ users: q.rows });
  });
  router.post("/admin/users", superAdmin, async (req, res) => {
    const name = String(req.body?.name ?? "").trim();
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const password = String(req.body?.password ?? "");
    if (!name || name.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 12 || password.length > 200) return res.status(400).json({ error: "Provide a name, valid email and password of at least 12 characters." });
    const hash = await passwordHash(password);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('thriftyrosca:sequential-admin-allocation'))");
      const q = await client.query("INSERT INTO admin_users(name,email,password_hash,role,batch_index,allocation_order) SELECT $1,$2,$3,'admin',COALESCE(MAX(batch_index),0)+1,COALESCE(MAX(allocation_order),0)+1 FROM admin_users WHERE role='admin' RETURNING id,name,email,role,allocation_order,max_capacity,active", [name,email,hash]);
      await client.query("INSERT INTO audit_logs(actor_admin_id,action,target_type,target_id,metadata) VALUES($1,'admin_user_created','admin_user',$2,$3)", [(req as Request & {admin:{id:string}}).admin.id,q.rows[0].id,JSON.stringify({allocation_order:q.rows[0].allocation_order})]);
      await client.query("COMMIT");
      return res.status(201).json({ user: q.rows[0] });
    } catch (e: any) { await client.query("ROLLBACK").catch(()=>{}); if (e.code === "23505") return res.status(409).json({error:"That email is already registered."}); throw e; }
    finally { client.release(); }
  });

  router.get("/admin/applications", auth, async (req, res) => {
    const a = (req as Request & {admin:{id:string;role:string}}).admin;
    const search = String(req.query.q ?? "").trim().slice(0, 120);
    const tier = String(req.query.tier ?? "").trim();
    const status = String(req.query.status ?? "").trim();
    const q = await pool.query(`SELECT ap.id,ap.application_number,ap.first_name,ap.last_name,ap.email,ap.tier,ap.calculated_band,ap.status,ap.created_at,ap.assigned_admin_id,sl.slot_number,sl.delivery_month FROM applications ap LEFT JOIN slots sl ON sl.id=ap.selected_slot_id WHERE ($1::boolean OR ap.assigned_admin_id=$2) AND ($3='' OR ap.tier::text=$3) AND ($4='' OR ap.status=$4) AND ($5='' OR ap.application_number::text ILIKE '%'||$5||'%' OR ap.first_name ILIKE '%'||$5||'%' OR ap.last_name ILIKE '%'||$5||'%' OR ap.email ILIKE '%'||$5||'%') ORDER BY ap.created_at DESC LIMIT 250`, [a.role === "super_admin",a.id,tier,status,search]);
    res.setHeader("Cache-Control","no-store"); res.json({applications:q.rows});
  });
  router.get("/admin/documents/:id/download", auth, async (req, res) => {
    const a = (req as Request & {admin:{id:string;role:string}}).admin;
    try {
      const q = await pool.query(`SELECT d.storage_key,d.original_name,d.mime_type
        FROM application_documents d
        JOIN applications ap ON ap.id=d.application_id
        WHERE d.id=$1 AND ($2::boolean OR ap.assigned_admin_id=$3)`,[req.params.id,a.role==="super_admin",a.id]);
      if (!q.rowCount) return res.status(404).json({error:"Document not found or access denied."});
      const required=["AWS_ACCESS_KEY_ID","AWS_SECRET_ACCESS_KEY","AWS_REGION","AWS_ENDPOINT_URL_S3","S3_BUCKET_NAME"];
      if(required.some(k=>!process.env[k])) return res.status(503).json({error:"Secure document storage is not configured on Render."});
      const s3=new S3Client({region:process.env.AWS_REGION,endpoint:process.env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,credentials:{accessKeyId:process.env.AWS_ACCESS_KEY_ID!,secretAccessKey:process.env.AWS_SECRET_ACCESS_KEY!}});
      const d=q.rows[0];
      const url=await getSignedUrl(s3,new GetObjectCommand({Bucket:process.env.S3_BUCKET_NAME!,Key:d.storage_key,ResponseContentType:d.mime_type,ResponseContentDisposition:"attachment; filename*=UTF-8''"+encodeURIComponent(d.original_name)}),{expiresIn:120});
      res.setHeader("Cache-Control","no-store");
      return res.redirect(302,url);
    } catch(e) { console.error("Secure document download",e); return res.status(503).json({error:"Unable to prepare secure document download."}); }
  });
  router.get("/admin/applications/:id", auth, async (req, res) => {
    const a = (req as Request & {admin:{id:string;role:string}}).admin;
    const q = await pool.query(`SELECT ap.*,sl.slot_number,sl.delivery_month,sl.deposit_amount,sl.monthly_amount,sl.total_amount FROM applications ap LEFT JOIN slots sl ON sl.id=ap.selected_slot_id WHERE ap.id=$1 AND ($2::boolean OR ap.assigned_admin_id=$3)`,[req.params.id,a.role==="super_admin",a.id]);
    if(!q.rowCount) return res.status(404).json({error:"Application not found."});
    const d = await pool.query("SELECT id,doc_type,original_name,mime_type,size_bytes,uploaded_at,storage_key FROM application_documents WHERE application_id=$1 ORDER BY uploaded_at",[req.params.id]);
    const documents = d.rows.map(x=>({...x,download_url:null}));
    res.setHeader("Cache-Control","no-store");
    return res.json({application:q.rows[0],documents:d.rows.map(x=>({...x,download_url:"/api/v1/admin/documents/"+x.id+"/download"}))});
  });
  router.patch("/admin/applications/:id", auth, async (req, res) => {
    const a=(req as Request & {admin:{id:string;role:string}}).admin;
    const status=String(req.body?.status??"");
    const notes=typeof req.body?.internal_notes==="string"?req.body.internal_notes.slice(0,10000):null;
    if(!["under_review","approved","rejected","documents_requested","waitlisted"].includes(status)) return res.status(400).json({error:"Invalid review action."});
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const q=await client.query("SELECT selected_slot_id FROM applications WHERE id=$1 AND ($2::boolean OR assigned_admin_id=$3) FOR UPDATE",[req.params.id,a.role==="super_admin",a.id]);
      if(!q.rowCount){await client.query("ROLLBACK");return res.status(404).json({error:"Application not found."});}
      await client.query("UPDATE applications SET status=$1,internal_notes=COALESCE($2,internal_notes),updated_at=now() WHERE id=$3",[status,notes,req.params.id]);
      if(status==="rejected"&&q.rows[0].selected_slot_id) await client.query("UPDATE slots SET status='available' WHERE id=$1 AND status='pending_review'",[q.rows[0].selected_slot_id]);
      if(status==="approved"&&q.rows[0].selected_slot_id) await client.query("UPDATE slots SET status='reserved' WHERE id=$1 AND status='pending_review'",[q.rows[0].selected_slot_id]);
      await client.query("INSERT INTO audit_logs(actor_admin_id,action,target_type,target_id,metadata) VALUES($1,$2,'application',$3,$4)",[a.id,"application_"+status,req.params.id,JSON.stringify({notes_changed:notes!==null})]);
      await client.query("COMMIT");
      return res.json({ok:true,status});
    }catch(e){await client.query("ROLLBACK").catch(()=>{});console.error("Render review update",e);return res.status(503).json({error:"Unable to save application review."});}
    finally{client.release();}
  });
  router.get("/admin/audit-logs", superAdmin, async (_req,res)=>{
    const q=await pool.query("SELECT l.id,l.created_at,l.action,l.target_type,l.target_id,l.metadata,u.name AS actor_name FROM audit_logs l LEFT JOIN admin_users u ON u.id=l.actor_admin_id ORDER BY l.created_at DESC LIMIT 500");
    return res.json({logs:q.rows});
  });
  router.get("/admin/cohorts", auth, async (req, res) => {
    const a = (req as Request & {admin:{id:string;role:string}}).admin;
    const q = await pool.query(`SELECT c.id,c.admin_id,c.admin_cohort_number,c.tier,c.status,c.created_at,count(cm.id)::integer AS member_count FROM cohorts c LEFT JOIN cohort_members cm ON cm.cohort_id=c.id WHERE ($1::boolean OR c.admin_id=$2) GROUP BY c.id ORDER BY c.admin_id,c.admin_cohort_number`, [a.role === "super_admin",a.id]);
    res.setHeader("Cache-Control","no-store"); res.json({cohorts:q.rows});
  });
  router.get("/admin/overview", superAdmin, async (_req, res) => {
    const q = await pool.query(`SELECT u.id,u.name,u.email,u.allocation_order,u.active,count(DISTINCT c.id)::integer AS cohorts,count(cm.id)::integer AS members FROM admin_users u LEFT JOIN cohorts c ON c.admin_id=u.id LEFT JOIN cohort_members cm ON cm.cohort_id=c.id WHERE u.role='admin' GROUP BY u.id ORDER BY u.allocation_order`);
    res.json({ administrators:q.rows });
  });
  router.post("/admin/applications/:id/admit", auth, async (req, res) => {
    const a = (req as Request & {admin:{id:string;role:string}}).admin;
    if (a.role !== "admin") return res.status(403).json({error:"A Cohort Admin must perform cohort admission."});
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const assigned = await client.query("SELECT assigned_admin_id FROM applications WHERE id=$1 FOR UPDATE", [req.params.id]);
      if (!assigned.rowCount || assigned.rows[0].assigned_admin_id !== a.id) { await client.query("ROLLBACK"); return res.status(404).json({error:"Assigned application not found."}); }
      const admitted = await client.query("SELECT admit_application_to_admin_cohort($1,$2) AS cohort_id", [req.params.id,a.id]);
      await client.query("INSERT INTO audit_logs(actor_admin_id,action,target_type,target_id,metadata) VALUES($1,'application_admitted_to_cohort','application',$2,$3)", [a.id,req.params.id,JSON.stringify({cohort_id:admitted.rows[0].cohort_id})]);
      await client.query("COMMIT"); return res.json({ok:true,cohort_id:admitted.rows[0].cohort_id});
    } catch (e) { await client.query("ROLLBACK").catch(()=>{}); console.error("cohort admission",e); return res.status(409).json({error:"Application could not be admitted. Check approval and cohort capacity."}); }
    finally { client.release(); }
  });
  return router;
}
