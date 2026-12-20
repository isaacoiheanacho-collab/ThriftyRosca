import { createHmac, timingSafeEqual } from "node:crypto";
import { Router, Request, Response, NextFunction } from "express";
import { Pool } from "pg";

type AdminSession = { sub: string; role: "admin" | "super_admin"; exp: number };
const COOKIE = "thrifty_admin";

function readSession(req: Request): AdminSession | null {
  try {
    const secret = process.env.ADMIN_SESSION_SECRET;
    if (!secret || secret.length < 32) return null;
    const raw = (req.headers.cookie ?? "").split(";").map(v => v.trim()).find(v => v.startsWith(COOKIE + "="));
    if (!raw) return null;
    const token = decodeURIComponent(raw.slice(COOKIE.length + 1));
    const [body, signature] = token.split(".");
    if (!body || !signature) return null;
    const expected = createHmac("sha256", secret).update(body).digest();
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as AdminSession;
    if (!payload.sub || !["admin", "super_admin"].includes(payload.role) || payload.exp <= Date.now()) return null;
    return payload;
  } catch { return null; }
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const session = readSession(req);
  if (!session) return res.status(401).json({ error: "Please sign in to the administration dashboard." });
  (req as Request & { adminSession?: AdminSession }).adminSession = session;
  next();
}

function requireSuperAdmin(req: Request, res: Response, next: NextFunction) {
  const session = (req as Request & { adminSession?: AdminSession }).adminSession;
  if (!session || session.role !== "super_admin") return res.status(403).json({ error: "Super Admin access required." });
  next();
}

export function createOpsRouter(pool: Pool) {
  const router = Router();
  router.use(requireAdmin);

  router.get("/me", async (req, res) => {
    const s = (req as Request & { adminSession?: AdminSession }).adminSession!;
    const result = await pool.query(
      "SELECT id,name,email,role,allocation_order,active FROM admin_users WHERE id=$1",
      [s.sub]
    );
    if (!result.rowCount || !result.rows[0].active) return res.status(401).json({ error: "Administrator account is inactive." });
    res.setHeader("Cache-Control", "no-store");
    return res.json({ admin: result.rows[0] });
  });

  router.get("/summary", async (req, res) => {
    const s = (req as Request & { adminSession?: AdminSession }).adminSession!;
    const adminFilter = s.role === "super_admin" ? null : s.sub;
    const [applications, cohorts, admins] = await Promise.all([
      pool.query(
        `SELECT status,count(*)::integer AS count FROM applications
         WHERE ($1::uuid IS NULL OR assigned_admin_id=$1) GROUP BY status ORDER BY status`,
        [adminFilter]
      ),
      pool.query(
        `SELECT c.id,c.admin_id,c.admin_cohort_number,c.tier,c.status,count(cm.id)::integer AS member_count
         FROM cohorts c LEFT JOIN cohort_members cm ON cm.cohort_id=c.id
         WHERE ($1::uuid IS NULL OR c.admin_id=$1)
         GROUP BY c.id ORDER BY c.admin_id,c.admin_cohort_number`,
        [adminFilter]
      ),
      s.role === "super_admin"
        ? pool.query(`SELECT a.id,a.name,a.email,a.allocation_order,a.active,
             count(cm.id)::integer AS admitted_members,
             count(DISTINCT c.id)::integer AS cohort_count
           FROM admin_users a LEFT JOIN cohorts c ON c.admin_id=a.id
           LEFT JOIN cohort_members cm ON cm.cohort_id=c.id
           WHERE a.role='admin' GROUP BY a.id ORDER BY a.allocation_order`)
        : Promise.resolve({ rows: [] as unknown[] })
    ]);
    res.setHeader("Cache-Control", "no-store");
    return res.json({ application_counts: applications.rows, cohorts: cohorts.rows, administrators: admins.rows });
  });

  router.get("/applications", async (req, res) => {
    const s = (req as Request & { adminSession?: AdminSession }).adminSession!;
    const page = Math.max(1, Math.min(10000, Number(req.query.page) || 1));
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 25));
    const status = typeof req.query.status === "string" ? req.query.status : null;
    const adminId = s.role === "super_admin" && typeof req.query.admin_id === "string" ? req.query.admin_id : s.role === "admin" ? s.sub : null;
    const result = await pool.query(
      `SELECT a.id,a.application_number,a.first_name,a.last_name,a.email,a.phone,a.tier,
              a.status,a.created_at,a.updated_at,a.assigned_admin_id,s.slot_number,s.delivery_month
       FROM applications a LEFT JOIN slots s ON s.id=a.selected_slot_id
       WHERE ($1::uuid IS NULL OR a.assigned_admin_id=$1)
         AND ($2::text IS NULL OR a.status=$2)
       ORDER BY a.created_at DESC LIMIT $3 OFFSET $4`,
      [adminId, status, limit, (page - 1) * limit]
    );
    res.setHeader("Cache-Control", "no-store");
    return res.json({ applications: result.rows, page, limit });
  });

  router.get("/cohorts", async (req, res) => {
    const s = (req as Request & { adminSession?: AdminSession }).adminSession!;
    const adminId = s.role === "super_admin" && typeof req.query.admin_id === "string" ? req.query.admin_id : s.role === "admin" ? s.sub : null;
    const result = await pool.query(
      `SELECT c.id,c.admin_id,c.admin_cohort_number,c.tier,c.status,c.created_at,
              count(cm.id)::integer AS member_count
       FROM cohorts c LEFT JOIN cohort_members cm ON cm.cohort_id=c.id
       WHERE ($1::uuid IS NULL OR c.admin_id=$1)
       GROUP BY c.id ORDER BY c.admin_id,c.admin_cohort_number`,
      [adminId]
    );
    res.setHeader("Cache-Control", "no-store");
    return res.json({ cohorts: result.rows });
  });

  router.post("/applications/:id/decision", async (req, res) => {
    const s = (req as Request & { adminSession?: AdminSession }).adminSession!;
    const decision = req.body?.decision;
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 4000) : "";
    if (!["approved", "rejected", "documents_requested", "waitlisted"].includes(decision)) {
      return res.status(400).json({ error: "Choose a valid application decision." });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const app = await client.query(
        "SELECT id,assigned_admin_id,status FROM applications WHERE id=$1 FOR UPDATE",
        [req.params.id]
      );
      if (!app.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "Application not found." }); }
      if (s.role !== "super_admin" && app.rows[0].assigned_admin_id !== s.sub) {
        await client.query("ROLLBACK"); return res.status(403).json({ error: "This application is not assigned to your account." });
      }
      if (["approved", "rejected"].includes(app.rows[0].status)) {
        await client.query("ROLLBACK"); return res.status(409).json({ error: "A final decision has already been recorded." });
      }
      await client.query(
        "UPDATE applications SET status=$1,internal_notes=CASE WHEN $2='' THEN internal_notes ELSE $2 END,updated_at=now() WHERE id=$3",
        [decision, note, req.params.id]
      );
      await client.query(
        "INSERT INTO audit_logs(actor_admin_id,action,target_type,target_id,metadata) VALUES($1,$2,'application',$3,$4)",
        [s.sub, "application_" + decision, req.params.id, JSON.stringify({ note })]
      );
      await client.query("COMMIT");
      return res.json({ success: true, application_id: req.params.id, status: decision });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  });

  router.post("/applications/:id/admit", async (req, res) => {
    const s = (req as Request & { adminSession?: AdminSession }).adminSession!;
    if (s.role !== "admin") return res.status(403).json({ error: "A Cohort Admin must perform cohort admission." });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query("SELECT admit_application_to_admin_cohort($1,$2) AS cohort_id", [req.params.id, s.sub]);
      await client.query(
        "INSERT INTO audit_logs(actor_admin_id,action,target_type,target_id,metadata) VALUES($1,'application_admitted','application',$2,$3)",
        [s.sub, req.params.id, JSON.stringify({ cohort_id: result.rows[0].cohort_id })]
      );
      await client.query("COMMIT");
      return res.status(201).json({ success: true, cohort_id: result.rows[0].cohort_id });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      const code = (error as { code?: string }).code;
      if (code === "P0001" || code === "23505") return res.status(409).json({ error: (error as Error).message });
      throw error;
    } finally { client.release(); }
  });

  router.post("/admins", requireSuperAdmin, async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (name.length < 2 || name.length > 120 || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email) || password.length < 12 || password.length > 200) {
      return res.status(400).json({ error: "Provide a valid name, email and password of at least 12 characters." });
    }
    const { randomBytes, scrypt } = await import("node:crypto");
    const salt = randomBytes(16);
    const passwordHash = await new Promise<string>((resolve, reject) => {
      scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (error, key) => error ? reject(error) : resolve("scrypt$16384$" + salt.toString("hex") + "$" + key.toString("hex")));
    });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('thriftyrosca:sequential-admin-allocation'))");
      const order = await client.query("SELECT COALESCE(MAX(allocation_order),0)+1 AS next_order FROM admin_users WHERE role='admin'");
      const created = await client.query(
        "INSERT INTO admin_users(name,email,password_hash,role,batch_index,allocation_order) VALUES($1,$2,$3,'admin',$4,$4) RETURNING id,name,email,role,allocation_order,active",
        [name, email, passwordHash, Number(order.rows[0].next_order)]
      );
      await client.query(
        "INSERT INTO audit_logs(actor_admin_id,action,target_type,target_id,metadata) VALUES($1,'admin_user_created','admin_user',$2,$3)",
        [(req as Request & { adminSession?: AdminSession }).adminSession!.sub, created.rows[0].id, JSON.stringify({ email, allocation_order: created.rows[0].allocation_order })]
      );
      await client.query("COMMIT");
      return res.status(201).json({ admin: created.rows[0] });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if ((error as { code?: string }).code === "23505") return res.status(409).json({ error: "That email is already registered." });
      throw error;
    } finally { client.release(); }
  });

  return router;
}
