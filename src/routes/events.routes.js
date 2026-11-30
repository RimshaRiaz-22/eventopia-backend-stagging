const express = require("express");
const router = express.Router();
const {
  getEventsList,
  getEventDetail,
  getEventByShareToken,
} = require("../controllers/events.controller");
const { optionalAuth } = require("../middlewares/auth.middleware");

/**
 * Public routes (buyer-facing)
 * Routes under /api/events
 */

// Public event listing
router.get("/", getEventsList);
// optionalAuth unlocks completed/cancelled detail for ticket holders
router.get("/:id", optionalAuth, getEventDetail);

// Private link event detail
router.get("/share/:shareToken", getEventByShareToken);

module.exports = router;
