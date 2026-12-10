const { Pool } = require("pg");

const host = process.env.DB_HOST || "";
const databaseUrl = process.env.DATABASE_URL || "";
const isNeon = host.includes("neon.tech") || databaseUrl.includes("neon.tech");
const sslFlag = String(process.env.DB_SSL || "").toLowerCase();
const urlWantsSsl = /sslmode=(require|verify-full|verify-ca)/i.test(databaseUrl);

// SSL when explicitly requested, Neon, or URL asks for it.
// Do not force SSL for every production deploy (internal Coolify Postgres often has no TLS).
const useSsl =
  sslFlag === "true" ||
  sslFlag === "1" ||
  sslFlag === "require" ||
  isNeon ||
  urlWantsSsl;

function buildPoolConfig() {
  const connectionTimeoutMillis = Number(process.env.DB_CONNECT_TIMEOUT_MS) || 15000;
  const idleTimeoutMillis = Number(process.env.DB_IDLE_TIMEOUT_MS) || 30000;
  const max = Number(process.env.DB_POOL_MAX) || 10;

  const common = {
    max,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
  };

  // Prefer a full connection string when provided (Coolify / Neon / managed Postgres).
  if (databaseUrl) {
    return {
      connectionString: databaseUrl,
      ...common,
    };
  }

  return {
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 5432,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    ...common,
  };
}

const pool = new Pool(buildPoolConfig());

// Idle client errors should not kill the whole API process.
pool.on("error", (err) => {
  console.error("[db] Unexpected error on idle client:", err.code || err.message);
});

const RETRYABLE = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ENOTFOUND",
  "57P01",
  "57P02",
  "57P03",
  "53300",
  "08000",
  "08001",
  "08006",
]);

function isRetryableDbError(err) {
  if (!err) return false;
  if (RETRYABLE.has(err.code)) return true;
  if (err.message && /timeout|ECONNRESET|terminating connection/i.test(err.message)) {
    return true;
  }
  return false;
}

/**
 * Query with short retries for transient network/DB blips.
 * Does not fix a permanently unreachable DB_HOST — that still needs env/network.
 */
async function queryWithRetry(text, params, options = {}) {
  const retries = Number(options.retries ?? process.env.DB_QUERY_RETRIES ?? 2);
  const baseDelayMs = Number(options.delayMs ?? 400);
  let lastErr;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await pool.query(text, params);
    } catch (err) {
      lastErr = err;
      if (attempt >= retries || !isRetryableDbError(err)) throw err;
      const wait = baseDelayMs * (attempt + 1);
      console.warn(
        `[db] query retry ${attempt + 1}/${retries} after ${err.code || err.message} (wait ${wait}ms)`
      );
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  throw lastErr;
}

// Patch pool.query so existing callers (walletMe, etc.) get retries automatically.
const rawQuery = pool.query.bind(pool);
pool.query = async function patchedQuery(textOrConfig, params) {
  const retries = Number(process.env.DB_QUERY_RETRIES ?? 2);
  const baseDelayMs = 400;
  let lastErr;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      if (typeof textOrConfig === "string") {
        return await rawQuery(textOrConfig, params);
      }
      return await rawQuery(textOrConfig);
    } catch (err) {
      lastErr = err;
      if (attempt >= retries || !isRetryableDbError(err)) throw err;
      const wait = baseDelayMs * (attempt + 1);
      console.warn(
        `[db] query retry ${attempt + 1}/${retries} after ${err.code || err.message} (wait ${wait}ms)`
      );
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  throw lastErr;
};

pool.queryWithRetry = queryWithRetry;
pool.isRetryableDbError = isRetryableDbError;
pool.rawQuery = rawQuery;

module.exports = pool;
