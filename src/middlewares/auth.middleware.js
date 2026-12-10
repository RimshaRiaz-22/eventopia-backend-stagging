const pool = require("../db");
const { validateAccessToken, SESSION_EXPIRED_CODE } = require("../services/session.service");
const { fail } = require("../utils/standardResponse");
const { resolveUserName } = require("../utils/userDisplayName");

/**
 * Optional auth: attach req.user when a valid Bearer token is present.
 * Never fails the request for missing/invalid tokens (used by public routes
 * that unlock extra access for signed-in buyers, e.g. completed event detail).
 */
async function optionalAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) return next();

    const parts = authHeader.split(" ");
    if (parts.length !== 2 || parts[0] !== "Bearer" || !parts[1]) {
      return next();
    }

    const sessionInfo = await validateAccessToken(parts[1]);
    const userResult = await pool.query(
      `SELECT u.* FROM users u WHERE u.id = $1`,
      [sessionInfo.userId]
    );
    if (userResult.rowCount === 0) return next();

    const user = userResult.rows[0];
    const sessionRoles = sessionInfo.roles || [];
    const userRoles =
      sessionRoles.filter((role) => role !== null && role !== undefined) ||
      (user.role ? [user.role] : []);

    let promoterId = null;
    if (userRoles.includes("promoter")) {
      const profileResult = await pool.query(
        "SELECT id FROM promoter_profiles WHERE user_id = $1",
        [user.id]
      );
      if (profileResult.rowCount > 0) {
        promoterId = profileResult.rows[0].id;
      }
    }

    req.user = {
      id: user.id,
      email: user.email,
      name: resolveUserName(user.name, user.email),
      city: user.city,
      avatar_url: user.avatar_url,
      status: user.status,
      role: user.role,
      account_status: user.account_status,
      roles_version: user.roles_version || 1,
      promoter_id: promoterId,
      created_at: user.created_at,
      updated_at: user.updated_at,
    };
    req.userRoles = userRoles;
    req.sessionId = sessionInfo.sessionId;
    return next();
  } catch (_) {
    return next();
  }
}

async function requireAuth(req, res, next) {
  try {
    // 1. Require Authorization header
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return res.status(401).json({
        error: true,
        message: "Authorization header required",
        data: null,
      });
    }

    // 2. Require Bearer token
    const parts = authHeader.split(" ");
    if (parts.length !== 2 || parts[0] !== "Bearer") {
      return res.status(401).json({
        error: true,
        message: "Invalid Authorization format. Use: Bearer <token>",
        data: null,
      });
    }

    const accessToken = parts[1];

    // 3. Validate JWT access token and session
    const sessionInfo = await validateAccessToken(accessToken);

    // 4. Load full user data
    const userResult = await pool.query(
      `
      SELECT u.*
      FROM users u
      WHERE u.id = $1
      `,
      [sessionInfo.userId]
    );

    if (userResult.rowCount === 0) {
      return res.status(401).json({
        error: true,
        message: "User not found",
        data: null,
      });
    }

    const user = userResult.rows[0];

    // Filter out NULL roles and use session roles or fallback to user.role
    const sessionRoles = sessionInfo.roles || [];
    const userRoles = sessionRoles.filter(role => role !== null && role !== undefined) || (user.role ? [user.role] : []);

    // 5a. For promoter users, look up their promoter_profile.id from user.id
    let promoterId = null;
    if (userRoles.includes('promoter')) {
      const profileResult = await pool.query(
        'SELECT id FROM promoter_profiles WHERE user_id = $1',
        [user.id]
      );
      if (profileResult.rowCount > 0) {
        promoterId = profileResult.rows[0].id;
      }
    }

    // 5b. Attach user and session info to request
    req.user = {
      id: user.id,
      email: user.email,
      name: resolveUserName(user.name, user.email),
      city: user.city,
      avatar_url: user.avatar_url,
      status: user.status,
      role: user.role,
      account_status: user.account_status,
      roles_version: user.roles_version || 1,
      promoter_id: promoterId,
      created_at: user.created_at,
      updated_at: user.updated_at,
    };

    req.userRoles = userRoles;
    req.sessionId = sessionInfo.sessionId;

    next();
  } catch (err) {
    return res.status(401).json({
      error: true,
      // SESSION_EXPIRED tells the client to clear its login and send the user to the login page.
      ...(err.code === SESSION_EXPIRED_CODE ? { code: SESSION_EXPIRED_CODE } : {}),
      message: err.message || "Authentication failed",
      data: null,
    });
  }
}

/**
 * RBAC Middleware - Check if user has required role
 * Usage: requireRole('admin'), requireRole('promoter'), etc.
 */
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.userRoles || req.userRoles.length === 0) {
      return res.status(403).json({
        error: true,
        message: "Access denied. No roles assigned.",
        data: null,
      });
    }

    // Check if user has at least one of the required roles
    const hasRole = allowedRoles.some((role) => req.userRoles.includes(role));

    if (!hasRole) {
      return res.status(403).json({
        error: true,
        message: `Access denied. Required role: ${allowedRoles.join(" or ")}`,
        data: null,
      });
    }

    next();
  };
}

/**
 * Middleware to check if user has admin role
 */
function requireAdmin(req, res, next) {
  if (!req.userRoles || !req.userRoles.includes("admin")) {
    return res.status(403).json({
      error: true,
      message: "Access denied. Admin role required.",
      data: null,
    });
  }
  next();
}

/**
 * Middleware to check if user has founder or admin role (Phase 10 King's Account)
 */
function requireFounderOrAdmin(req, res, next) {
  if (!req.userRoles || req.userRoles.length === 0) {
    return res.status(403).json({
      error: true,
      message: "Access denied. Founder or admin role required.",
      data: null,
    });
  }
  const hasAccess = req.userRoles.includes("founder") || req.userRoles.includes("admin");
  if (!hasAccess) {
    return res.status(403).json({
      error: true,
      message: "Access denied. Founder or admin role required.",
      data: null,
    });
  }
  next();
}

/**
 * Middleware for King's Account ledger APIs: requires kings_account role.
 * Returns 403 with code WRONG_ROLE if user does not have kings_account.
 */
function requireKingsAccount(req, res, next) {
  if (!req.userRoles || req.userRoles.length === 0) {
    return fail(res, req, 403, "WRONG_ROLE", "King's Account role required");
  }
  if (!req.userRoles.includes("kings_account")) {
    return fail(res, req, 403, "WRONG_ROLE", "King's Account role required");
  }
  next();
}

/**
 * Middleware to check if user has promoter role
 */
function requirePromoter(req, res, next) {
  if (!req.userRoles || !req.userRoles.includes('promoter')) {
    return res.status(403).json({
      error: true,
      message: "Promoter role required",
      data: null,
    });
  }
  next();
}

/**
 * Middleware to check if user is an active promoter
 */
async function requireActivePromoter(req, res, next) {
  if (!req.userRoles || !req.userRoles.includes('promoter')) {
    return res.status(403).json({
      error: true,
      message: "Promoter role required",
      data: null,
    });
  }
  if (req.user.account_status !== 'active') {
    return res.status(403).json({
      error: true,
      message: "Active promoter account required",
      data: null,
    });
  }
  next();
}

/**
 * Middleware to verify event ownership
 */
async function requireEventOwnership(req, res, next) {
  const { eventId } = req.params;

  // Convert eventId to number, return 404 if invalid
  const eventIdNum = parseInt(eventId, 10);
  if (isNaN(eventIdNum) || eventIdNum <= 0) {
    return res.status(404).json({
      error: true,
      message: "Event not found",
      data: null,
    });
  }

  const result = await pool.query(
    `SELECT promoter_id FROM events WHERE id = $1`,
    [eventIdNum]
  );

  if (result.rowCount === 0) {
    return res.status(404).json({
      error: true,
      message: "Event not found",
      data: null,
    });
  }
  if (result.rows[0].promoter_id !== req.user.id) {
    return res.status(403).json({
      error: true,
      message: "You cannot access this event",
      data: null,
    });
  }
  next();
}

/**
 * Middleware to verify ticket type ownership (for promoters)
 */
async function requireTicketTypeOwnership(req, res, next) {
  const { ticketTypeId } = req.params;

  // Convert ticketTypeId to number, return 404 if invalid
  const ticketTypeIdNum = parseInt(ticketTypeId, 10);
  if (isNaN(ticketTypeIdNum) || ticketTypeIdNum <= 0) {
    return res.status(404).json({
      error: true,
      message: "Ticket type not found",
      data: null,
    });
  }

  const result = await pool.query(
    `SELECT e.promoter_id FROM ticket_types tt
     JOIN events e ON e.id = tt.event_id
     WHERE tt.id = $1`,
    [ticketTypeIdNum]
  );

  if (result.rowCount === 0) {
    return res.status(404).json({
      error: true,
      message: "Ticket type not found",
      data: null,
    });
  }

  if (result.rows[0].promoter_id !== req.user.id) {
    return res.status(403).json({
      error: true,
      message: "You cannot access this ticket type",
      data: null,
    });
  }

  next();
}

/**
 * Middleware to verify order ownership (for buyers)
 */
async function requireOrderOwnership(req, res, next) {
  const { orderId } = req.params;

  // Convert orderId to number, return 404 if invalid
  const orderIdNum = parseInt(orderId, 10);
  if (isNaN(orderIdNum) || orderIdNum <= 0) {
    return res.status(404).json({
      error: true,
      message: "Order not found",
      data: null,
    });
  }

  const result = await pool.query(
    `SELECT buyer_user_id FROM orders WHERE id = $1`,
    [orderIdNum]
  );

  if (result.rowCount === 0) {
    return res.status(404).json({
      error: true,
      message: "Order not found",
      data: null,
    });
  }

  if (result.rows[0].buyer_user_id !== req.user.id) {
    return res.status(403).json({
      error: true,
      message: "You cannot access this order",
      data: null,
    });
  }

  next();
}

/**
 * Middleware to verify ticket ownership
 */
async function requireTicketOwnership(req, res, next) {
  const { ticketId } = req.params;

  // Convert ticketId to number, return 404 if invalid
  const ticketIdNum = parseInt(ticketId, 10);
  if (isNaN(ticketIdNum) || ticketIdNum <= 0) {
    return res.status(404).json({
      error: true,
      message: "Ticket not found",
      data: null,
    });
  }

  const result = await pool.query(
    `SELECT o.buyer_user_id FROM tickets t
     JOIN order_items oi ON oi.id = t.order_item_id
     JOIN orders o ON o.id = oi.order_id
     WHERE t.id = $1`,
    [ticketIdNum]
  );

  if (result.rowCount === 0) {
    return res.status(404).json({
      error: true,
      message: "Ticket not found",
      data: null,
    });
  }

  if (result.rows[0].buyer_user_id !== req.user.id) {
    return res.status(403).json({
      error: true,
      message: "You cannot access this ticket",
      data: null,
    });
  }

  next();
}

module.exports = {
  requireAuth,
  optionalAuth,
  requireRole,
  requireAdmin,
  requireFounderOrAdmin,
  requireKingsAccount,
  requirePromoter,
  requireActivePromoter,
  requireEventOwnership,
  requireTicketTypeOwnership,
  requireOrderOwnership,
  requireTicketOwnership,
};
