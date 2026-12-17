const { Pool, neonConfig } = require("@neondatabase/serverless");
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5, idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000 });
module.exports = { pool };