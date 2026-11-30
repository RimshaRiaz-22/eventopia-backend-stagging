

const express = require('express');
const escrowController = require('../controllers/escrow.controller');
const { requireAuth, requireRole } = require('../middlewares/auth.middleware');

const router = express.Router();


router.get(
  '/coverage/:territory_id',
  requireAuth,
  requireRole('finance', 'kings_account', 'admin'),
  escrowController.getCoverageRatio.bind(escrowController)
);

router.get(
  '/promoter/finance/escrow',
  requireAuth,
  requireRole('promoter', 'finance', 'kings_account', 'admin'),
  escrowController.getPromoterEscrowView.bind(escrowController)
);


router.get( '/interest/:territory_id', requireAuth, requireRole('finance', 'kings_account', 'admin'),
  escrowController.getInterestHistory.bind(escrowController)
);

router.get(
  '/payouts',
  requireAuth,
  requireRole('finance', 'kings_account', 'admin'),
  escrowController.listPayouts.bind(escrowController)
);

router.post(
  '/payouts/:liability_id/approve',
  requireAuth,
  requireRole('finance', 'kings_account', 'admin'),
  escrowController.approvePayout.bind(escrowController)
);

module.exports = router;
