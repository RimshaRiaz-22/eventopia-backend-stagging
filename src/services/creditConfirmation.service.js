/**
 * Credit confirmation: when an event completes, the credit earned on its ticket sales stops being
 * "projected" and becomes confirmed, available credit.
 *
 * For every PROJECTED CREDIT_ALLOCATION row of the event (promoter and referrer):
 *   - credit_ledger.metadata_json.status  PROJECTED -> CONFIRMED
 *   - credit_wallets.projected_balance    goes down by the amount
 *   - credit_wallets.available_balance    goes up by net (promoter: gross minus provisional 10% service fee;
 *                                         referrer: full amount)
 *
 * Promoter service fee (provisional SERVICE_FEE_RATE):
 *   - credit_ledger SERVICE_FEE_DEDUCTION row
 *   - service_fee_statements monthly rollup
 *   - ledger_entries SERVICE_FEE audit row
 *
 * Idempotent: only PROJECTED rows are touched, so running it twice for an event changes nothing.
 */

const { createLedgerEntry } = require("./ledgerCore.service");
const { SERVICE_FEE_RATE } = require("../config/credit.config");

/**
 * @param {import("pg").PoolClient} client - client with an open transaction (or any client)
 * @param {number|string} eventId
 * @returns {Promise<{rows: number, totals: Array<{user_id: string, role: string, amount: number, fee_pence?: number, net_pence?: number}>}>}
 */
async function confirmCreditForEvent(client, eventId) {
  const eventRes = await client.query(
    `SELECT id, territory_id FROM events WHERE id = $1 LIMIT 1`,
    [eventId]
  );
  const territoryId = eventRes.rows[0]?.territory_id ?? null;

  const confirmed = await client.query(
    `UPDATE credit_ledger
     SET metadata_json = COALESCE(metadata_json, '{}'::jsonb)
                         || jsonb_build_object('status', 'CONFIRMED', 'confirmed_at', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
     WHERE event_id = $1
       AND entry_type = 'CREDIT_ALLOCATION'
       AND COALESCE(metadata_json->>'status', 'PROJECTED') = 'PROJECTED'
     RETURNING user_id, role, amount, metadata_json`,
    [eventId]
  );

  const totals = new Map();
  for (const row of confirmed.rows) {
    const key = `${row.user_id}:${row.role}`;
    const current = totals.get(key) || { user_id: row.user_id, role: row.role, amount: 0 };
    current.amount += Number(row.amount) || 0;
    totals.set(key, current);
  }

  const statementMonth = new Date().toISOString().slice(0, 7); // YYYY-MM UTC-ish from ISO
  const resultTotals = [];

  for (const { user_id, role, amount } of totals.values()) {
    if (amount <= 0) continue;

    const applyFee = role === "promoter";
    const feePence = applyFee ? Math.round(amount * SERVICE_FEE_RATE) : 0;
    const netPence = amount - feePence;

    await client.query(
      `UPDATE credit_wallets
       SET projected_balance = GREATEST(projected_balance - $3, 0),
           available_balance = available_balance + $4,
           updated_at = NOW()
       WHERE user_id = $1 AND role = $2`,
      [user_id, role, amount, netPence]
    );

    if (feePence > 0) {
      await client.query(
        `INSERT INTO credit_ledger (user_id, role, event_id, entry_type, amount, metadata_json)
         VALUES ($1, $2, $3, 'SERVICE_FEE_DEDUCTION', $4, $5::jsonb)`,
        [
          user_id,
          role,
          eventId,
          feePence,
          JSON.stringify({
            status: "POSTED",
            rate: SERVICE_FEE_RATE,
            gross_pence: amount,
            net_pence: netPence,
            event_id: Number(eventId),
          }),
        ]
      );

      const existing = await client.query(
        `SELECT id FROM service_fee_statements
         WHERE user_id = $1 AND role = $2 AND statement_month = $3
         LIMIT 1`,
        [user_id, role, statementMonth]
      );

      if (existing.rowCount > 0) {
        await client.query(
          `UPDATE service_fee_statements
           SET gross_credit = gross_credit + $2,
               service_fee_amount = service_fee_amount + $3,
               net_credit = net_credit + $4,
               service_fee_rate = $5,
               generated_at = NOW()
           WHERE id = $1`,
          [existing.rows[0].id, amount, feePence, netPence, SERVICE_FEE_RATE]
        );
      } else {
        // territory_id on this table FKs territory_licence_inventory (legacy), not territories — leave null.
        await client.query(
          `INSERT INTO service_fee_statements
             (user_id, role, statement_month, gross_credit, service_fee_rate, service_fee_amount, net_credit)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            user_id,
            role,
            statementMonth,
            amount,
            SERVICE_FEE_RATE,
            feePence,
            netPence,
          ]
        );
      }

      if (territoryId != null) {
        await createLedgerEntry(
          {
            entry_type: "SERVICE_FEE",
            user_id,
            role,
            territory_id: territoryId,
            amount: feePence,
            rate_applied: SERVICE_FEE_RATE,
            gross_credit: amount,
            net_credit: netPence,
            reference_id: Number(eventId),
            reference_type: "EVENT",
            status: "POSTED",
          },
          { client }
        );
      }
    }

    resultTotals.push({
      user_id: String(user_id),
      role,
      amount,
      fee_pence: feePence,
      net_pence: netPence,
    });
  }

  return { rows: confirmed.rowCount, totals: resultTotals };
}

module.exports = { confirmCreditForEvent };
