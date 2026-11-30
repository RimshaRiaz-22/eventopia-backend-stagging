const { getStripe, isStripeConfigured } = require("./stripeClient");

/**
 * Attempt Stripe refund for a refund case amount (pence).
 * Returns an honest processor result — never throws for "no PI" / not configured.
 *
 * @param {{ paymentIntentId: string|null, amountPence: number, refundCaseId: number }} args
 */
async function attemptStripeRefund({ paymentIntentId, amountPence, refundCaseId }) {
  const amount = Math.max(0, Math.round(Number(amountPence) || 0));
  if (!amount) {
    return {
      processor_status: "processor_pending",
      processor_refund_id: null,
      processor_error: "Refund amount is zero",
      case_status: "approved",
    };
  }

  const pi = paymentIntentId && String(paymentIntentId).startsWith("pi_")
    ? String(paymentIntentId)
    : null;

  if (!pi) {
    return {
      processor_status: "processor_pending",
      processor_refund_id: null,
      processor_error: "No Stripe payment_intent on order; ledger/ticket updated; card refund pending manual/processor",
      case_status: "approved",
    };
  }

  if (!isStripeConfigured()) {
    return {
      processor_status: "processor_pending",
      processor_refund_id: null,
      processor_error: "STRIPE_SECRET_KEY not configured; card refund pending",
      case_status: "approved",
    };
  }

  try {
    const stripe = getStripe();
    const refund = await stripe.refunds.create(
      {
        payment_intent: pi,
        amount,
        reason: "requested_by_customer",
        metadata: {
          refund_case_id: String(refundCaseId),
        },
      },
      {
        idempotencyKey: `refund_case_${refundCaseId}`,
      }
    );

    const okStatuses = new Set(["succeeded", "pending"]);
    if (okStatuses.has(refund.status)) {
      return {
        processor_status: refund.status === "succeeded" ? "succeeded" : "processing",
        processor_refund_id: refund.id,
        processor_error: null,
        case_status: refund.status === "succeeded" ? "completed" : "processing",
      };
    }

    return {
      processor_status: "failed",
      processor_refund_id: refund.id || null,
      processor_error: `Stripe refund status: ${refund.status}`,
      case_status: "approved",
    };
  } catch (err) {
    return {
      processor_status: "failed",
      processor_refund_id: null,
      processor_error: err.message || "Stripe refund failed",
      case_status: "approved",
    };
  }
}

module.exports = {
  attemptStripeRefund,
};
