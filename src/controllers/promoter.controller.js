const pool = require("../db");
const { ok, fail } = require("../utils/standardResponse");
const { getWalletMeForUser } = require("../services/walletMe.service");
const { UNLOCK_THRESHOLD } = require("../config/credit.config");

/**
 * Get promoter dashboard overview (KPIs, credit unlock, payout, recent events)
 * GET /api/promoters/dashboard/overview
 */
async function getDashboardOverview(req, res) {
  try {
    const promoterId = req.user.id;

    const [
      summaryResult,
      recentEventsResult,
      upcomingPayoutResult,
      walletMe,
    ] = await Promise.all([
      pool.query(
        `SELECT
           COUNT(*)::int AS events_total,
           COUNT(*) FILTER (WHERE e.status = 'draft')::int AS events_draft,
           COUNT(*) FILTER (
             WHERE e.status IN ('published', 'active')
           )::int AS events_active,
           COUNT(*) FILTER (WHERE e.status = 'published')::int AS events_published,
           COUNT(*) FILTER (WHERE e.completion_status = 'completed')::int AS events_completed,
           COALESCE(SUM(e.tickets_sold), 0)::bigint AS tickets_sold_total,
           (SELECT COALESCE(SUM(o.total_amount), 0)::bigint FROM orders o
            JOIN events ev ON ev.id = o.event_id AND ev.promoter_id = $1
            WHERE o.status IN ('PAID', 'confirmed', 'paid')) AS total_revenue,
           (SELECT COALESCE(SUM(o.booking_fee_amount), 0)::bigint FROM orders o
            JOIN events ev ON ev.id = o.event_id AND ev.promoter_id = $1
            WHERE o.status IN ('PAID', 'confirmed', 'paid')) AS booking_fees_total
         FROM events e
         WHERE e.promoter_id = $1`,
        [promoterId]
      ),
      pool.query(
        `SELECT e.id, e.title, e.status, e.completion_status,
                e.start_at AS "startAt", e.end_at AS "endAt",
                e.tickets_sold, e.updated_at AS "updatedAt"
         FROM events e
         WHERE e.promoter_id = $1
         ORDER BY e.updated_at DESC NULLS LAST, e.id DESC
         LIMIT 5`,
        [promoterId]
      ),
      pool.query(
        `SELECT
           COALESCE(SUM(el.net_liability), 0)::numeric AS upcoming_payout_gbp,
           COUNT(*)::int AS pending_count
         FROM escrow_liabilities el
         JOIN promoter_profiles pp ON pp.id = el.promoter_id
         WHERE pp.user_id = $1
           AND el.status IN ('HOLDING', 'PARTIAL_REFUND', 'PAYOUT_ELIGIBLE')`,
        [promoterId]
      ),
      getWalletMeForUser(promoterId, ["promoter"]).catch(() => ({ ok: false })),
    ]);

    const summary = summaryResult.rows[0] || {};
    const payout = upcomingPayoutResult.rows[0] || {};
    const credit =
      walletMe && walletMe.ok
        ? {
            available: Number(walletMe.body.balances?.confirmed ?? 0),
            projected: Number(walletMe.body.balances?.projected ?? 0),
            unlocked: Boolean(walletMe.body.unlock_status?.unlocked),
            ticketsSettled: Number(walletMe.body.unlock_status?.tickets_settled ?? 0),
            ticketsRequired: Number(
              walletMe.body.unlock_status?.tickets_required ?? UNLOCK_THRESHOLD
            ),
            progressPercent: Number(walletMe.body.unlock_status?.progress_percent ?? 0),
            unlockMessage: walletMe.body.unlock_status?.message || null,
            serviceFeeRate: Number(walletMe.body.service_fee?.rate ?? 0),
          }
        : {
            available: 0,
            projected: 0,
            unlocked: false,
            ticketsSettled: 0,
            ticketsRequired: UNLOCK_THRESHOLD,
            progressPercent: 0,
            unlockMessage: `Sell ${UNLOCK_THRESHOLD} settled tickets from concluded events to unlock your credit wallet.`,
            serviceFeeRate: 0.1,
          };

    if (!credit.unlocked && credit.ticketsRequired > 0 && !walletMe?.ok) {
      // keep defaults
    } else if (credit.unlocked) {
      credit.progressPercent = 100;
      credit.ticketsRequired = credit.ticketsRequired || UNLOCK_THRESHOLD;
    }

    const remaining = Math.max(0, credit.ticketsRequired - credit.ticketsSettled);
    if (!credit.unlocked && credit.progressPercent === 0 && credit.ticketsSettled > 0) {
      credit.progressPercent = Number(
        Math.min(100, (credit.ticketsSettled / credit.ticketsRequired) * 100).toFixed(1)
      );
    }

    return ok(res, req, {
      summary: {
        eventsTotal: Number(summary.events_total ?? 0),
        eventsDraft: Number(summary.events_draft ?? 0),
        eventsActive: Number(summary.events_active ?? 0),
        eventsPublished: Number(summary.events_published ?? 0),
        eventsCompleted: Number(summary.events_completed ?? 0),
        ticketsSoldTotal: Number(summary.tickets_sold_total ?? 0),
        totalRevenuePence: Number(summary.total_revenue ?? 0),
        totalRevenueGbp: Number(((Number(summary.total_revenue ?? 0) / 100) || 0).toFixed(2)),
        bookingFeesTotalPence: Number(summary.booking_fees_total ?? 0),
      },
      credit: {
        ...credit,
        ticketsRemaining: remaining,
      },
      payout: {
        upcomingGbp: Number(Number(payout.upcoming_payout_gbp || 0).toFixed(2)),
        pendingCount: Number(payout.pending_count || 0),
      },
      recentEvents: (recentEventsResult.rows || []).map((e) => ({
        id: e.id,
        title: e.title,
        status: e.status,
        completionStatus: e.completion_status,
        ticketsSold: Number(e.tickets_sold ?? 0),
        startAt: e.startAt?.toISOString?.() ?? e.startAt,
        updatedAt: e.updatedAt?.toISOString?.() ?? e.updatedAt,
      })),
    });
  } catch (err) {
    console.error("Get promoter dashboard overview error:", err);
    return fail(res, req, 500, "INTERNAL_ERROR", "Failed to load dashboard overview");
  }
}

/**
 * Get all reward vouchers for authenticated promoter
 * GET /api/promoter/rewards
 */
async function getMyRewards(req, res) {
  try {
    const result = await pool.query(
      `SELECT rv.*, e.title as event_title, e.completed_at
       FROM reward_vouchers rv
       JOIN events e ON e.id = rv.event_id
       WHERE rv.owner_type = 'promoter'
       AND rv.owner_id = $1
       ORDER BY rv.issued_at DESC`,
      [req.user.id]
    );

    return ok(res, req, {
      message: "Promoter rewards retrieved",
      vouchers: result.rows,
    });
  } catch (err) {
    console.error("Get promoter rewards error:", err);
    return fail(res, req, 500, "INTERNAL_ERROR", "Failed to retrieve rewards");
  }
}

module.exports = {
  getDashboardOverview,
  getMyRewards,
};
