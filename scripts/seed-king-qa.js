/**
 * Seed a local/QA King (kings_account) user. Never runs in production.
 *
 * Usage:
 *   ALLOW_KING_QA_SEED=true KING_QA_EMAIL=... KING_QA_PASSWORD=... node scripts/seed-king-qa.js
 *
 * Or set the same vars in .env (do not commit real passwords).
 */

require("dotenv").config();
const bcrypt = require("bcryptjs");
const pool = require("../src/db");

async function seedKingQa() {
  const nodeEnv = process.env.NODE_ENV || "development";
  if (nodeEnv === "production") {
    console.error("Refused: seed-king-qa is disabled when NODE_ENV=production.");
    process.exit(1);
  }

  if (process.env.ALLOW_KING_QA_SEED !== "true") {
    console.error("Refused: set ALLOW_KING_QA_SEED=true to run this script.");
    process.exit(1);
  }

  const email = (process.env.KING_QA_EMAIL || "").trim().toLowerCase();
  const password = process.env.KING_QA_PASSWORD || "";

  if (!email || !email.includes("@")) {
    console.error("Set KING_QA_EMAIL to a valid email.");
    process.exit(1);
  }

  if (!password || password.length < 8) {
    console.error("Set KING_QA_PASSWORD (min 8 characters).");
    process.exit(1);
  }

  const passwordHash = await bcrypt.hash(password, 12);

  try {
    await pool.query("BEGIN");

    const existing = await pool.query(
      `SELECT id, role FROM users WHERE lower(email) = $1`,
      [email]
    );

    let userId;
    if (existing.rowCount > 0) {
      userId = existing.rows[0].id;
      await pool.query(
        `UPDATE users
         SET password_hash = $1,
             role = 'kings_account',
             status = 'active',
             account_status = 'active',
             email_status = 'verified',
             email_verified_at = COALESCE(email_verified_at, NOW()),
             roles_version = COALESCE(roles_version, 1) + 1,
             updated_at = NOW()
         WHERE id = $2`,
        [passwordHash, userId]
      );
      console.log(`Updated existing user ${userId} to kings_account.`);
    } else {
      const inserted = await pool.query(
        `INSERT INTO users (
           email, password_hash, role, status, account_status,
           email_status, email_verified_at, name
         ) VALUES ($1, $2, 'kings_account', 'active', 'active', 'verified', NOW(), 'King QA')
         RETURNING id`,
        [email, passwordHash]
      );
      userId = inserted.rows[0].id;
      console.log(`Created kings_account user ${userId}.`);
    }

    await pool.query("COMMIT");
    console.log("King QA seed complete.");
    console.log(`Email: ${email}`);
    console.log("Role: kings_account");
    console.log("Login: /login → toggle Kings Account → email + password (no OTP).");
  } catch (err) {
    await pool.query("ROLLBACK");
    console.error("Seed failed:", err.message);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

seedKingQa();
