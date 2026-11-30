/**
 * Credit system provisional config (moldable until Build Lock #4 / Credit Manual approved).
 *
 * Single source for:
 *  - per-ticket credit splits (allocateCredit + Credit Engine UI)
 *  - wallet unlock gate (settled tickets)
 *  - service fee rate on confirmed promoter credit
 *
 * The Guru role no longer exists, so the share that used to be credited to a Guru (`retained`)
 * is kept by Eventopia. It is not credited to any role, except that an active promoter referral
 * is paid out of it.
 */

/** Settled-ticket unlock gate for promoter credit wallet (Build Lock / Revised Modules). */
const UNLOCK_THRESHOLD = 225;

/** Deducted at source from gross confirmed promoter credit (not ticket face value). */
const SERVICE_FEE_RATE = 0.1;

/**
 * Per-ticket credit split in pence, by price tier.
 * allocateCredit pays from this; Credit Engine displays the same numbers.
 */
const TIER_CREDIT_SPLITS_PENCE = {
  1: { promoter: 50, retained: 30 },
  2: { promoter: 65, retained: 40 },
  3: { promoter: 95, retained: 55 },
  4: { promoter: 130, retained: 75 },
  5: { promoter: 180, retained: 100 },
  6: { promoter: 250, retained: 140 },
};

module.exports = {
  UNLOCK_THRESHOLD,
  SERVICE_FEE_RATE,
  TIER_CREDIT_SPLITS_PENCE,
};
