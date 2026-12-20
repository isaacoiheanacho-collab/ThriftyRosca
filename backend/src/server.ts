import "dotenv/config";
import path from "node:path";
import express, { NextFunction, Request, Response } from "express";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import { Pool } from "pg";
import { randomBytes } from "node:crypto";
import { operationsRouter, startHandoffWorker } from "./operations";

const app = express();
const port = Number(process.env.PORT ?? 4000);
const host = process.env.HOST ?? "0.0.0.0";
const publicDirectory = path.resolve(__dirname, "../../frontend/public");
const pool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false },
  max: 10,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000
}) : null;

const categories = {
  tier1: { principal: 20000000, minimumIncome: 380000 },
  tier2: { principal: 30000000, minimumIncome: 550000 },
  tier3: { principal: 45000000, minimumIncome: 800000 }
} as const;
type Category = keyof typeof categories;
const isCategory = (value: unknown): value is Category =>
  typeof value === "string" && Object.prototype.hasOwnProperty.call(categories, value);
const slotMultiplier = (slot: number, spread: number): number =>
  1 + (1 - (2 * (slot - 1)) / 99) * (spread / 100);
const poundsToPence = (pounds: number): number => Math.round(pounds * 100);

app.disable("x-powered-by");
const allowedOrigins = (process.env.CORS_ORIGIN ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
if (allowedOrigins.length > 0) {
  app.use(cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error("Origin not allowed by CORS"));
      }
    },
    methods: ["GET", "POST", "PATCH", "OPTIONS"],
    credentials: true,
    allowedHeaders: ["Content-Type", "Accept"],
    maxAge: 600
  }));
}
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
      imgSrc: ["'self'", "data:", "https://images.unsplash.com"],
      scriptSrc: ["'self'"],
      connectSrc: ["'self'", "https://api.web3forms.com"],
      formAction: ["'self'", "https://api.web3forms.com"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: process.env.NODE_ENV === "production" ? [] : null
    }
  }
}));
app.use(express.json({ limit: "32kb" }));

if (pool) {
  app.use("/api/v1", operationsRouter(pool));
  startHandoffWorker(pool);
}

app.get("/api/health", (_req: Request, res: Response) => {
  res.status(200).json({
    status: "ok",
    service: "thrifty-rosca-api",
    version: "0.1.0",
    timestamp: new Date().toISOString()
  });
});

// Slot availability is authoritative only when the PostgreSQL migration is installed.
app.get("/api/slots", async (req: Request, res: Response) => {
  const category = req.query.category;
  if (!isCategory(category)) {
    res.status(400).json({ error: "A valid property category is required." });
    return;
  }
  if (!pool) {
    res.status(503).json({ error: "Slot availability is not configured. Please try again later." });
    return;
  }
  try {
    const result = await pool.query(
      `SELECT slot_number, status
       FROM property_cohort_registrations
       WHERE category = $1 AND status IN ('pending_review', 'reserved', 'confirmed')`,
      [category]
    );
    const occupied = new Map<number, string>(
      result.rows.map((row: { slot_number: number; status: string }) => [Number(row.slot_number), row.status])
    );
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      category,
      slots: Array.from({ length: 100 }, (_, index) => {
        const slotNumber = index + 1;
        return { slotNumber, status: occupied.get(slotNumber) ?? "available" };
      })
    });
  } catch (error) {
    console.error("Could not load cohort slot availability", error);
    res.status(503).json({ error: "Live slot availability is temporarily unavailable." });
  }
});

const registrationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many registration attempts. Please try again later." }
});

app.post("/api/registrations", registrationLimiter, async (req: Request, res: Response) => {
  if (!pool) {
    res.status(503).json({ error: "Registration is not configured yet. No slot has been reserved." });
    return;
  }
  const body = req.body as Record<string, unknown>;
  const fullName = typeof body.fullName === "string" ? body.fullName.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const category = body.category;
  const slotNumber = Number(body.slotNumber);
  const spread = Number(body.tvcSpreadPercent);
  const availableDeposit = Number(body.availableDeposit);
  const netMonthlyIncome = Number(body.netMonthlyIncome);

  if (fullName.length < 2 || fullName.length > 120 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      !isCategory(category) || !Number.isInteger(slotNumber) || slotNumber < 1 || slotNumber > 100 ||
      ![15, 25, 35].includes(spread) || !Number.isFinite(availableDeposit) || availableDeposit < 0 ||
      !Number.isFinite(netMonthlyIncome) || netMonthlyIncome < 0) {
    res.status(400).json({ error: "Please provide valid registration details, category, slot, TVC spread and financial figures." });
    return;
  }

  const tier = categories[category];
  const requiredDeposit = Math.round(tier.principal * 0.2 * slotMultiplier(slotNumber, spread));
  const submittedDeposit = poundsToPence(availableDeposit);
  const submittedIncome = poundsToPence(netMonthlyIncome);
  if (submittedDeposit < requiredDeposit || submittedIncome < tier.minimumIncome) {
    res.status(422).json({
      error: "The supplied figures do not meet the indicative entry threshold for this category and slot.",
      requiredDepositPence: requiredDeposit,
      minimumMonthlyIncomePence: tier.minimumIncome
    });
    return;
  }

  const reference = "THR-" + randomBytes(5).toString("hex").toUpperCase();
  try {
    const inserted = await pool.query(
      `INSERT INTO property_cohort_registrations
        (reference, full_name, email, category, slot_number, tvc_spread_percent,
         available_deposit_pence, net_monthly_income_pence, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending_review')
       RETURNING reference, status, category, slot_number`,
      [reference, fullName, email, category, slotNumber, spread, submittedDeposit, submittedIncome]
    );
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json({
      reference: inserted.rows[0].reference,
      status: inserted.rows[0].status,
      category: inserted.rows[0].category,
      slotNumber: inserted.rows[0].slot_number,
      message: "Your registration request has been received. The slot is pending review and is not confirmed membership."
    });
  } catch (error: unknown) {
    const code = (error as { code?: string })?.code;
    if (code === "23505") {
      res.status(409).json({ error: "That slot has just been taken or reserved. Please choose another available slot." });
      return;
    }
    if (code === "42P01") {
      res.status(503).json({ error: "The registration database migration has not been installed yet." });
      return;
    }
    console.error("Could not record cohort registration", error);
    res.status(503).json({ error: "Registration could not be saved. No slot has been reserved." });
  }
});



app.use(express.static(publicDirectory, {
  index: "index.html",
  extensions: ["html"]
}));

app.use((req: Request, res: Response) => {
  if (req.path.startsWith("/api/")) {
    res.status(404).json({ error: "API route not found" });
    return;
  }
  res.status(404).sendFile(path.join(publicDirectory, "index.html"));
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error("Unhandled request error", error);
  res.status(500).json({ error: "An unexpected server error occurred" });
});

app.listen(port, host, () => {
  console.log(`Thrifty ROSCA API listening on http://${host}:${port}`);
});
