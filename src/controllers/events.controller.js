const pool = require("../db");
const { ok, fail } = require("../utils/standardResponse");
const { logEventChange } = require("../middlewares/audit.middleware");
const {
  BUYER_VISIBLE_EVENT_STATUS,
  BUYER_VISIBLE_EVENT_STATUSES,
} = require("../utils/eventStatus");

const BUYER_VISIBLE_STATUS_SQL = BUYER_VISIBLE_EVENT_STATUSES.map((s) => `'${s}'`).join(", ");
const { ensureEscrowLiabilityForEvent, markPayoutEligibleForEvent } = require("../services/escrowLiability.service");
const { completeEventInTransaction, issueRewardsAfterCompletion, CompletionError } = require("../services/eventCompletion.service");
const { getBookingFeePence } = require("../services/tierResolver.service");
const crypto = require("crypto");

/** Face price stays as stored (pence); booking fee always from rate-card tiers. */
function withResolvedBookingFee(tt) {
  const pricePence = Number(tt.priceAmount ?? tt.price_amount ?? 0);
  let feePence = Number(tt.bookingFeeAmount ?? tt.booking_fee_amount ?? 0);
  try {
    if (pricePence >= 1) {
      feePence = getBookingFeePence(pricePence / 100);
    }
  } catch (_) {
    /* keep stored fee if price out of band */
  }
  return {
    ...tt,
    priceAmount: pricePence,
    bookingFeeAmount: feePence,
    totalAmount: pricePence + feePence,
  };
}

/**
 * Validate and parse eventId
 */
function validateEventId(eventId) {
  const eventIdNum = parseInt(eventId, 10);
  if (isNaN(eventIdNum) || eventIdNum <= 0) {
    const error = new Error("Invalid event ID");
    error.status = 404;
    throw error;
  }
  return eventIdNum;
}

/**
 * Generate a secure share token for private link events
 */
function generateShareToken() {
  return crypto.randomBytes(32).toString("hex");
}

/** DB event_type_enum: online | in_person | hybrid | virtual */
const EVENT_FORMAT_DB = ["online", "in_person", "hybrid", "virtual"];
const EVENT_FORMAT_ALIASES = {
  online_live: "online",
  virtual_on_demand: "virtual",
  online: "online",
  in_person: "in_person",
  hybrid: "hybrid",
  virtual: "virtual",
};

function normalizeEventFormat(format) {
  if (format == null || format === "") return format;
  const key = String(format).trim().toLowerCase();
  return EVENT_FORMAT_ALIASES[key] || key;
}

function canManageEventStatus(user) {
  return user?.role === "promoter" || user?.role === "kings_account";
}

async function getEventForStatusAction(client, eventId, user, selectClause) {
  if (!canManageEventStatus(user)) {
    return { unauthorized: true, result: null };
  }

  if (user.role === "kings_account") {
    const result = await client.query(
      `SELECT ${selectClause} FROM events WHERE id = $1`,
      [eventId]
    );
    return { unauthorized: false, result };
  }

  const result = await client.query(
    `SELECT ${selectClause} FROM events WHERE id = $1 AND promoter_id = $2`,
    [eventId, user.id]
  );
  return { unauthorized: false, result };
}

let cachedEventsColumns = null;

async function getEventsColumnSet(client) {
  if (cachedEventsColumns) return cachedEventsColumns;
  const columnsResult = await client.query(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'events'`
  );
  cachedEventsColumns = new Set(columnsResult.rows.map((r) => r.column_name));
  return cachedEventsColumns;
}

/**
 * Phase E2: Create event
 * POST /promoter/events
 * Creates draft event with derived hierarchy attribution
 */
async function createEvent(req, res) {
  const client = await pool.connect();
  try {
    const promoterId = req.user.id;

    // Phase E0: Guard - Check if promoter is active
    if (req.user.account_status !== 'active') {
      return fail(res, req, 403, "FORBIDDEN", "Active promoter account required to create events");
    }

    const {
      title,
      description,
      startAt,
      endAt,
      timezone = "Europe/London",
      format: rawFormat = "in_person", // DB: in_person | online | virtual | hybrid (FE may send online_live / virtual_on_demand)
      accessMode = "ticketed", // ticketed, guest_list, mixed
      visibilityMode = "public", // public, private_link
      city,
      venueName,
      venueAddress,
      lat,
      lng,
      categoryId,
      tagIds,
      tagNames,
    } = req.body;

    const format = normalizeEventFormat(rawFormat);

    // Validation: the fields the Add Event form marks as required
    const missing = [];
    if (!title || !String(title).trim()) missing.push("title");
    if (!startAt) missing.push("startAt");
    if (!endAt) missing.push("endAt");
    if (!city || !String(city).trim()) missing.push("city");
    if (missing.length > 0) {
      return fail(res, req, 400, "VALIDATION_FAILED", `Required: ${missing.join(", ")}`);
    }
    if (!EVENT_FORMAT_DB.includes(format)) {
      return fail(res, req, 400, "VALIDATION_FAILED", "format must be in_person, online, virtual or hybrid");
    }
    if (!["ticketed", "guest_list", "mixed"].includes(accessMode)) {
      return fail(res, req, 400, "VALIDATION_FAILED", "accessMode must be ticketed, guest_list or mixed");
    }
    if (!["public", "private_link"].includes(visibilityMode)) {
      return fail(res, req, 400, "VALIDATION_FAILED", "visibilityMode must be public or private_link");
    }
    const startDate = new Date(startAt);
    const endDate = new Date(endAt);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      return fail(res, req, 400, "VALIDATION_FAILED", "startAt and endAt must be valid dates");
    }
    if (endDate < startDate) {
      return fail(res, req, 400, "VALIDATION_FAILED", "endAt cannot be before startAt");
    }

    await client.query("BEGIN");

    // Generate share token if visibility mode is private_link
    let shareToken = null;
    if (visibilityMode === 'private_link') {
      shareToken = generateShareToken();
    }

    const eventColumns = await getEventsColumnSet(client);
    const insertColumns = [
      "promoter_id",
      "title", "description", "start_at", "end_at", "timezone",
      "format", "access_mode", "visibility", "share_token",
      "venue_name", "venue_address", "lat", "lng",
      "category_id", "status", "ticketing_required"
    ];
    const insertValues = [
      promoterId,
      title || null,
      description || null,
      startAt || null,
      endAt || null,
      timezone,
      format,
      accessMode,
      visibilityMode,
      shareToken,
      venueName || null,
      venueAddress || null,
      lat ?? null,
      lng ?? null,
      categoryId || null,
      "draft",
      true
    ];

    // Escrow is held per territory, so every event needs one: the promoter's territory, else the default (1).
    if (eventColumns.has("territory_id")) {
      const territoryResult = await client.query(
        `SELECT territory_id FROM promoter_profiles WHERE user_id = $1 LIMIT 1`,
        [promoterId]
      );
      insertColumns.push("territory_id");
      insertValues.push(territoryResult.rows[0]?.territory_id || 1);
    }

    if (eventColumns.has("city_display")) {
      insertColumns.push("city_display");
      insertValues.push(city || null);
    }
    if (eventColumns.has("city")) {
      insertColumns.push("city");
      insertValues.push(city || null);
    }

    const placeholders = insertValues.map((_, i) => `$${i + 1}`).join(", ");
    const eventResult = await client.query(
      `INSERT INTO events (${insertColumns.join(", ")})
       VALUES (${placeholders})
       RETURNING id`,
      insertValues
    );

    const eventId = eventResult.rows[0].id;

    // Handle tags if provided
    if (tagIds || tagNames) {
      await attachTagsToEvent(client, eventId, tagIds, tagNames);
    }

    await client.query("COMMIT");

    return ok(res, req, { id: eventId, message: "Event created successfully" });
  } catch (err) {
    await client.query("ROLLBACK");
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  } finally {
    client.release();
  }
}

/**
 * Phase E2: Update event
 * PATCH /promoter/events/:eventId
 */
async function updateEvent(req, res) {
  const client = await pool.connect();
  try {
    const eventId = validateEventId(req.params.eventId);
    const promoterId = req.user.id;

    const {
      title,
      description,
      startAt,
      endAt,
      timezone,
      format: rawFormat, // DB: in_person | online | virtual | hybrid
      accessMode, // ticketed, guest_list, mixed
      visibilityMode, // public, private_link
      city,
      venueName,
      venueAddress,
      lat,
      lng,
      categoryId,
      tagIds,
      tagNames,
      resetShareToken, // boolean flag to regenerate share token
    } = req.body;

    await client.query("BEGIN");

    // Check ownership
    const checkResult = await client.query(
      `SELECT status, visibility, share_token FROM events WHERE id = $1 AND promoter_id = $2`,
      [eventId, promoterId]
    );

    if (checkResult.rowCount === 0) {
      await client.query("ROLLBACK");
      return fail(res, req, 404, "NOT_FOUND", "Event not found");
    }

    const event = checkResult.rows[0];

    // Phase E0: Guard - Cannot edit cancelled or cancellation-requested events
    if (event.status === 'cancelled' || event.status === 'cancellation_requested') {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "INVALID_STATE", "Cancelled or cancellation-requested events cannot be edited");
    }
    if (event.status === 'completed') {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "INVALID_STATE", "Completed events cannot be edited");
    }

    // Build dynamic update
    const fields = [];
    const values = [];
    let idx = 1;

    const addField = (column, value) => {
      fields.push(`${column} = $${idx++}`);
      values.push(value);
    };

    if (title !== undefined) addField("title", title);
    if (description !== undefined) addField("description", description);
    if (startAt !== undefined) addField("start_at", startAt);
    if (endAt !== undefined) addField("end_at", endAt);
    if (timezone !== undefined) addField("timezone", timezone);
    if (rawFormat !== undefined) {
      const format = normalizeEventFormat(rawFormat);
      if (!EVENT_FORMAT_DB.includes(format)) {
        await client.query("ROLLBACK");
        return fail(res, req, 400, "VALIDATION_FAILED", "format must be in_person, online, virtual or hybrid");
      }
      addField("format", format);
    }
    if (accessMode !== undefined) addField("access_mode", accessMode);
    if (visibilityMode !== undefined) addField("visibility", visibilityMode);
    const eventColumns = await getEventsColumnSet(client);
    if (city !== undefined) {
      if (eventColumns.has("city_display")) addField("city_display", city);
      if (eventColumns.has("city")) addField("city", city);
    }
    if (venueName !== undefined) addField("venue_name", venueName);
    if (venueAddress !== undefined) addField("venue_address", venueAddress);
    if (lat !== undefined) addField("lat", lat);
    if (lng !== undefined) addField("lng", lng);
    if (categoryId !== undefined) addField("category_id", categoryId);

    // Handle share token reset
    if (resetShareToken || (visibilityMode === 'private_link' && !event.share_token)) {
      const newShareToken = generateShareToken();
      addField("share_token", newShareToken);
    }

    if (fields.length > 0) {
      fields.push(`updated_at = NOW()`);
      values.push(eventId);
      await client.query(
        `UPDATE events SET ${fields.join(", ")} WHERE id = $${idx}`,
        values
      );
    }

    // Handle tag updates if provided
    if (tagIds !== undefined || tagNames !== undefined) {
      await attachTagsToEvent(client, eventId, tagIds, tagNames);
    }

    await client.query("COMMIT");

    return ok(res, req, { id: eventId });
  } catch (err) {
    await client.query("ROLLBACK");
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  } finally {
    client.release();
  }
}

/**
 * Helper function to attach tags to an event
 */
async function attachTagsToEvent(client, eventId, tagIds, tagNames) {
  const tagIdArray = Array.isArray(tagIds) ? tagIds : tagIds ? [tagIds] : [];
  const tagNameArray = Array.isArray(tagNames) ? tagNames : tagNames ? [tagNames] : [];

  let allTagIds = [...tagIdArray];

  // Auto-create tags from names if provided
  if (tagNameArray.length > 0) {
    for (const tagName of tagNameArray) {
      if (!tagName || typeof tagName !== 'string') continue;

      // Check if tag exists (case-insensitive)
      const existingTag = await client.query(
        `SELECT id FROM tags WHERE LOWER(name) = LOWER($1)`,
        [tagName]
      );

      let tagId;
      if (existingTag.rowCount > 0) {
        tagId = existingTag.rows[0].id;
      } else {
        // Create new tag
        const slug = tagName.toLowerCase()
          .replace(/[^a-z0-9\s-]/g, '')
          .replace(/\s+/g, '-')
          .trim();

        const newTagResult = await client.query(
          `INSERT INTO tags (name, slug) VALUES ($1, $2) RETURNING id`,
          [tagName, slug]
        );
        tagId = newTagResult.rows[0].id;
      }

      allTagIds.push(tagId);
    }
  }

  // Replace existing tags
  await client.query(`DELETE FROM event_tags WHERE event_id = $1`, [eventId]);
  if (allTagIds.length > 0) {
    const uniqueTagIds = [...new Set(allTagIds)];
    const placeholders = uniqueTagIds.map((_, i) => `($1, $${i + 2})`).join(",");
    await client.query(
      `INSERT INTO event_tags (event_id, tag_id) VALUES ${placeholders} ON CONFLICT DO NOTHING`,
      [eventId, ...uniqueTagIds]
    );
  }
}

/**
 * Phase E3: Upload event image
 * POST /promoter/events/:eventId/images
 */
async function uploadEventImage(req, res) {
  try {
    const eventId = validateEventId(req.params.eventId);
    const { type } = req.query; // 'cover' or 'gallery'

    if (!req.file) {
      return fail(res, req, 400, "NO_FILE", "Image file is required");
    }

    const url = `/uploads/${req.file.filename}`;

    if (type === 'cover') {
      // Update event_media table
      const result = await pool.query(
        `INSERT INTO event_media (event_id, file_url, file_type, is_cover, sort_order)
         VALUES ($1, $2, 'image', true, 0)
         RETURNING id`,
        [eventId, url]
      );

      // Unset any existing cover images
      await pool.query(
        `UPDATE event_media SET is_cover = false WHERE event_id = $1 AND id != $2`,
        [eventId, result.rows[0].id]
      );

      // Update legacy events table field for backward compatibility
      await pool.query(
        `UPDATE events SET cover_image_url = $1, updated_at = NOW() WHERE id = $2`,
        [url, eventId]
      );

      return ok(res, req, {
        mediaId: result.rows[0].id,
        coverImageUrl: url
      });
    } else if (type === 'gallery') {
      // Check gallery limit (max 10 images)
      const countResult = await pool.query(
        `SELECT COUNT(*) FROM event_media WHERE event_id = $1 AND is_cover = false`,
        [eventId]
      );

      const galleryCount = parseInt(countResult.rows[0].count);

      if (galleryCount >= 10) {
        return fail(res, req, 400, "GALLERY_LIMIT_EXCEEDED", "Maximum 10 gallery images allowed");
      }

      // Get next sort order
      const sortResult = await pool.query(
        `SELECT COALESCE(MAX(sort_order), -1) + 1 as next_sort
         FROM event_media WHERE event_id = $1`,
        [eventId]
      );

      const nextSortOrder = parseInt(sortResult.rows[0].next_sort);

      // Insert into event_media table
      const result = await pool.query(
        `INSERT INTO event_media (event_id, file_url, file_type, is_cover, sort_order)
         VALUES ($1, $2, 'image', false, $3)
         RETURNING id`,
        [eventId, url, nextSortOrder]
      );

      // Update legacy gallery array for backward compatibility
      await pool.query(
        `UPDATE events
         SET gallery_image_urls =
           CASE
             WHEN gallery_image_urls IS NULL THEN ARRAY[$1]::text[]
             ELSE array_append(gallery_image_urls, $1)
           END,
           updated_at = NOW()
         WHERE id = $2`,
        [url, eventId]
      );

      return ok(res, req, {
        id: result.rows[0].id,
        mediaId: result.rows[0].id,
        imageUrl: url,
        sortOrder: nextSortOrder
      });
    } else {
      return fail(res, req, 400, "INVALID_TYPE", "Type must be 'cover' or 'gallery'");
    }
  } catch (err) {
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  }
}

/**
 * Phase E3: Set event category
 * PUT /promoter/events/:eventId/category
 */
async function setEventCategory(req, res) {
  const eventId = validateEventId(req.params.eventId);
  const { categoryId } = req.body;

  await pool.query(
    `UPDATE events SET category_id = $1, updated_at = NOW() WHERE id = $2`,
    [categoryId || null, eventId]
  );

  return ok(res, req, { message: "Category updated successfully" });
}

/**
 * Phase E3: Set event tags
 * PUT /promoter/events/:eventId/tags
 */
async function setEventTags(req, res) {
  const client = await pool.connect();
  try {
    const eventId = validateEventId(req.params.eventId);
    const { tagIds, tagNames } = req.body;

    await attachTagsToEvent(client, eventId, tagIds, tagNames);

    await client.query("COMMIT");
    return ok(res, req, { message: "Tags updated successfully" });
  } catch (err) {
    await client.query("ROLLBACK");
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  } finally {
    client.release();
  }
}

/**
 * Shared validation for submit/publish readiness
 */
async function getEventSubmissionMissingFields(client, event, eventId) {
  const missingFields = [];

  if (!event.title) missingFields.push("title");
  if (!event.description) missingFields.push("description");
  if (!event.start_at) missingFields.push("startAt");
  if (!event.end_at) missingFields.push("endAt");
  if (!event.city_display) missingFields.push("city");
  if (!event.format) missingFields.push("format");
  if (!event.access_mode) missingFields.push("accessMode");

  // Require at least 1 active ticket type for ticketed or mixed events
  if (event.access_mode === 'ticketed' || event.access_mode === 'mixed') {
    const ticketCountResult = await client.query(
      `SELECT COUNT(*) as count FROM ticket_types WHERE event_id = $1 AND status = 'active'`,
      [eventId]
    );

    if (parseInt(ticketCountResult.rows[0].count, 10) === 0) {
      missingFields.push("At least 1 active ticket type");
    }
  }

  return missingFields;
}

/**
 * Phase E4: Submit event for admin approval
 * POST /promoter/events/:eventId/submit
 */
async function submitEvent(req, res) {
  const client = await pool.connect();
  try {
    const eventId = validateEventId(req.params.eventId);
    await client.query("BEGIN");

    const { unauthorized, result: eventResult } = await getEventForStatusAction(
      client,
      eventId,
      req.user,
      "status, title, description, start_at, end_at, city_display, format, access_mode, venue_name, venue_address, cover_image_url"
    );

    if (unauthorized) {
      await client.query("ROLLBACK");
      return fail(res, req, 403, "FORBIDDEN", "Only promoters or kings_account can update event status");
    }

    if (eventResult.rowCount === 0) {
      await client.query("ROLLBACK");
      return fail(res, req, 404, "NOT_FOUND", "Event not found");
    }

    const event = eventResult.rows[0];

    if (event.status === 'pending_approval') {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "INVALID_STATE", "Event is already pending approval");
    }

    if (event.status === 'published') {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "INVALID_STATE", "Published events cannot be submitted for approval");
    }

    if (event.status === 'cancelled' || event.status === 'cancellation_requested') {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "INVALID_STATE", "Cancelled or cancellation-requested events cannot be submitted for approval");
    }

    if (event.status === 'completed') {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "INVALID_STATE", "Completed events cannot be submitted for approval");
    }

    const missingFields = await getEventSubmissionMissingFields(client, event, eventId);

    if (missingFields.length > 0) {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "VALIDATION_FAILED",
        `Cannot submit for approval. Missing required: ${missingFields.join(", ")}`);
    }

    await client.query(
      `UPDATE events SET status = 'pending_approval', updated_at = NOW() WHERE id = $1`,
      [eventId]
    );

    await client.query("COMMIT");
    await logEventChange(req, 'submitted_for_approval', eventId);

    return ok(res, req, {
      id: parseInt(eventId, 10),
      status: 'pending_approval',
      message: "Event submitted for admin approval"
    });
  } catch (err) {
    await client.query("ROLLBACK");
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  } finally {
    client.release();
  }
}

/**
 * Phase E4: Publish event
 * POST /promoter/events/:eventId/publish
 */
async function publishEvent(req, res) {
  const client = await pool.connect();
  try {
    const eventId = validateEventId(req.params.eventId);
    await client.query("BEGIN");

    const { unauthorized, result: eventResult } = await getEventForStatusAction(
      client,
      eventId,
      req.user,
      "status, title, description, start_at, end_at, city_display, format, access_mode, venue_name, venue_address, cover_image_url"
    );

    if (unauthorized) {
      await client.query("ROLLBACK");
      return fail(res, req, 403, "FORBIDDEN", "Only promoters or kings_account can update event status");
    }

    if (eventResult.rowCount === 0) {
      await client.query("ROLLBACK");
      return fail(res, req, 404, "NOT_FOUND", "Event not found");
    }

    const event = eventResult.rows[0];

    if (event.status === 'published') {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "INVALID_STATE", "Event is already published");
    }

    if (event.status === 'cancelled' || event.status === 'cancellation_requested') {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "INVALID_STATE", "Cancelled or cancellation-requested events cannot be published");
    }

    if (event.status === 'completed') {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "INVALID_STATE", "Completed events cannot be published");
    }

    // Phase E4: Publish validation (client-aligned)
    const missingFields = await getEventSubmissionMissingFields(client, event, eventId);

    if (missingFields.length > 0) {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "VALIDATION_FAILED",
        `Cannot publish. Missing required: ${missingFields.join(", ")}`);
    }

    await client.query(
      `UPDATE events SET status = 'published', published_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [eventId]
    );

    try {
      await ensureEscrowLiabilityForEvent(eventId, { client });
    } catch (liabilityErr) {
      console.warn("[publishEvent] liability sync skipped:", liabilityErr.message);
    }

    await client.query("COMMIT");
    await logEventChange(req, 'published', eventId);

    return ok(res, req, { id: parseInt(eventId, 10), status: 'published', publishedAt: new Date().toISOString() });
  } catch (err) {
    await client.query("ROLLBACK");
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  } finally {
    client.release();
  }
}

/**
 * Phase E4: Pause event
 * POST /promoter/events/:eventId/pause
 */
async function pauseEvent(req, res) {
  const client = await pool.connect();
  try {
    const eventId = validateEventId(req.params.eventId);
    await client.query("BEGIN");

    const { unauthorized, result } = await getEventForStatusAction(
      client,
      eventId,
      req.user,
      "status"
    );

    if (unauthorized) {
      await client.query("ROLLBACK");
      return fail(res, req, 403, "FORBIDDEN", "Only promoters or kings_account can update event status");
    }

    const currentStatus = result.rows[0]?.status;
    if (result.rowCount === 0 || !["published", "active"].includes(currentStatus)) {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "INVALID_STATE", "Only published (or legacy active) events can be paused");
    }

    await client.query(
      `UPDATE events SET status = 'unpublished', updated_at = NOW() WHERE id = $1`,
      [eventId]
    );

    await client.query("COMMIT");
    await logEventChange(req, 'paused', eventId);

    return ok(res, req, { id: parseInt(eventId, 10), status: 'unpublished' });
  } catch (err) {
    await client.query("ROLLBACK");
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  } finally {
    client.release();
  }
}

/**
 * Phase E4: Cancel event
 * POST /promoter/events/:eventId/cancel
 */
async function cancelEvent(req, res) {
  const client = await pool.connect();
  try {
    const eventId = validateEventId(req.params.eventId);
    const { reason } = req.body; // cancel_reason is optional but recommended

    await client.query("BEGIN");

    const { unauthorized, result } = await getEventForStatusAction(
      client,
      eventId,
      req.user,
      "status"
    );

    if (unauthorized) {
      await client.query("ROLLBACK");
      return fail(res, req, 403, "FORBIDDEN", "Only promoters or kings_account can update event status");
    }

    if (result.rowCount === 0) {
      await client.query("ROLLBACK");
      return fail(res, req, 404, "NOT_FOUND", "Event not found");
    }

    if (result.rows[0].status === 'cancelled') {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "INVALID_STATE", "Event is already cancelled");
    }
    if (result.rows[0].status === 'cancellation_requested') {
      await client.query("ROLLBACK");
      return fail(res, req, 409, "DUPLICATE_REQUEST", "Cancellation request already submitted and pending admin review");
    }
    if (result.rows[0].status === 'completed') {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "INVALID_STATE", "Completed events cannot be cancelled");
    }

    // Events that were never published (draft / pending_approval) have never
    // been visible to buyers, so they can be cancelled immediately without
    // going through admin review.
    const neverPublished = result.rows[0].status === 'draft' || result.rows[0].status === 'pending_approval';

    const nextStatus = neverPublished ? 'cancelled' : 'cancellation_requested';

    await client.query(
      `UPDATE events
       SET status = $1::event_status_enum,
           cancel_reason = $2,
           cancelled_at = CASE WHEN $1::event_status_enum = 'cancelled' THEN NOW() ELSE cancelled_at END,
           updated_at = NOW()
       WHERE id = $3`,
      [nextStatus, reason || null, eventId]
    );

    await client.query("COMMIT");
    await logEventChange(req, neverPublished ? 'cancelled' : 'cancellation_requested', eventId, { cancelReason: reason });

    return ok(res, req, neverPublished
      ? { id: parseInt(eventId, 10), status: 'cancelled', message: 'Event cancelled.' }
      : {
          id: parseInt(eventId, 10),
          status: 'cancellation_requested',
          message: 'Cancellation request submitted. Awaiting admin approval.'
        });
  } catch (err) {
    await client.query("ROLLBACK");
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  } finally {
    client.release();
  }
}

/**
 * Phase E4: Republish event (from unpublished state)
 * POST /promoter/events/:eventId/republish
 */
async function republishEvent(req, res) {
  const client = await pool.connect();
  try {
    const eventId = validateEventId(req.params.eventId);
    await client.query("BEGIN");

    const { unauthorized, result } = await getEventForStatusAction(
      client,
      eventId,
      req.user,
      "status"
    );

    if (unauthorized) {
      await client.query("ROLLBACK");
      return fail(res, req, 403, "FORBIDDEN", "Only promoters or kings_account can update event status");
    }

    if (result.rowCount === 0 || result.rows[0].status !== 'unpublished') {
      await client.query("ROLLBACK");
      return fail(res, req, 400, "INVALID_STATE", "Only unpublished events can be republished");
    }

    await client.query(
      `UPDATE events SET status = 'published', published_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [eventId]
    );

    try {
      await ensureEscrowLiabilityForEvent(eventId, { client });
    } catch (liabilityErr) {
      console.warn("[republishEvent] liability sync skipped:", liabilityErr.message);
    }

    await client.query("COMMIT");
    await logEventChange(req, 'republished', eventId);

    return ok(res, req, { id: parseInt(eventId, 10), status: 'published' });
  } catch (err) {
    await client.query("ROLLBACK");
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  } finally {
    client.release();
  }
}

/**
 * Phase E2: Get promoter's events
 * GET /promoter/events
 */
async function getPromoterEvents(req, res) {
  const { status, sort = "updated", page = "1", pageSize = "20", search } = req.query;
  const promoterId = req.user.id;

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const pageSizeNum = Math.min(50, Math.max(1, parseInt(pageSize, 10) || 20));
  const offset = (pageNum - 1) * pageSizeNum;

  const conditions = ["e.promoter_id = $1"];
  const params = [promoterId];
  let paramCount = 2;

  if (status) {
    conditions.push(`e.status = $${paramCount++}`);
    params.push(status);
  }

  const searchTrim = typeof search === "string" ? search.trim() : "";
  if (searchTrim.length > 0) {
    conditions.push(`(
      e.title ILIKE $${paramCount} OR
      e.venue_name ILIKE $${paramCount} OR
      e.city_display ILIKE $${paramCount}
    )`);
    params.push(`%${searchTrim}%`);
    paramCount++;
  }

  const orderBy = sort === "created" ? "e.created_at DESC" :
    sort === "start" ? "e.start_at ASC" :
      sort === "title" ? "e.title ASC" :
        sort === "tickets" ? "e.tickets_sold DESC" : "e.updated_at DESC";

  const whereClause = `WHERE ${conditions.join(" AND ")}`;
  const countQuery = `SELECT COUNT(*) as total FROM events e ${whereClause}`;
  const countResult = await pool.query(countQuery, params);
  const total = parseInt(countResult.rows[0].total, 10);

  const eventsQuery = `
    SELECT e.id, e.title, e.status, e.visibility AS "visibility_mode", e.start_at as "startAt",
           e.end_at as "endAt", e.city_display AS city, e.venue_name as "venueName",
           e.format, e.access_mode, e.cover_image_url as "coverImageUrl",
           e.gallery_image_urls as "galleryImageUrls", e.tickets_sold,
           (SELECT SUM(tt.capacity_total)::int FROM ticket_types tt WHERE tt.event_id = e.id) AS "capacityTotal",
           (SELECT COUNT(*)::int FROM event_views ev WHERE ev.event_id = e.id) AS "views_count",
           e.published_at as "publishedAt", e.share_token
    FROM events e ${whereClause}
    ORDER BY ${orderBy}
    LIMIT $${paramCount} OFFSET $${paramCount + 1}
  `;
  params.push(pageSizeNum, offset);
  const eventsResult = await pool.query(eventsQuery, params);

  return ok(res, req, {
    items: eventsResult.rows,
    pagination: { page: pageNum, pageSize: pageSizeNum, total }
  });
}

/**
 * Phase E2: Get single event for promoter
 * GET /promoter/events/:eventId
 */
async function getPromoterEventDetail(req, res) {
  const eventId = validateEventId(req.params.eventId);

  const eventResult = await pool.query(
    `SELECT
       e.*,
       u.name as promoter_name,
       c.name as category_name,
       t.name as territory_name
     FROM events e
     LEFT JOIN users u ON u.id = e.promoter_id
     LEFT JOIN categories c ON c.id = e.category_id
     LEFT JOIN territories t ON t.id = e.territory_id
     WHERE e.id = $1 AND e.promoter_id = $2`,
    [eventId, req.user.id]
  );

  if (eventResult.rowCount === 0) {
    return fail(res, req, 404, "NOT_FOUND", "Event not found");
  }

  const event = eventResult.rows[0];

  // Get tags
  const tagsResult = await pool.query(
    `SELECT t.id, t.name, t.slug
     FROM event_tags et
     JOIN tags t ON t.id = et.tag_id
     WHERE et.event_id = $1
     ORDER BY t.sort_order, t.name`,
    [eventId]
  );

  event.tags = tagsResult.rows;

  // API / older docs use visibility_mode + city; DB columns are visibility + city_display
  event.visibility_mode = event.visibility;
  event.city = event.city_display ?? event.city;

  // Get ticket types with availability
  const ticketTypesResult = await pool.query(
    `SELECT
      id, name, description, currency, price_amount as "priceAmount",
      booking_fee_amount as "bookingFeeAmount",
      (price_amount + booking_fee_amount) as "totalAmount",
      sales_start_at as "salesStartAt",
      sales_end_at as "salesEndAt",
      capacity_total as "capacityTotal",
      qty_sold as "capacitySold",
      per_order_limit as "perOrderLimit",
      visibility,
      status,
      sort_order as "sortOrder"
     FROM ticket_types
     WHERE event_id = $1
     ORDER BY sort_order, name`,
    [eventId]
  );

  event.ticketTypes = ticketTypesResult.rows.map((tt) => {
    const capacityTotal = tt.capacityTotal;
    const capacitySold = tt.capacitySold || 0;
    const capacityRemaining = capacityTotal
      ? capacityTotal - capacitySold
      : null;

    return withResolvedBookingFee({
      id: tt.id,
      name: tt.name,
      description: tt.description,
      currency: tt.currency,
      priceAmount: tt.priceAmount,
      bookingFeeAmount: tt.bookingFeeAmount,
      totalAmount: parseInt(tt.totalAmount, 10),
      salesStartAt: tt.salesStartAt,
      salesEndAt: tt.salesEndAt,
      capacityTotal: capacityTotal,
      capacitySold: capacitySold,
      capacityRemaining: capacityRemaining,
      perOrderLimit: tt.perOrderLimit,
      visibility: tt.visibility,
      status: tt.status,
      sortOrder: tt.sortOrder,
    });
  });

  return ok(res, req, event);
}

/**
 * Phase E5: Public event listing (buyers)
 * GET /events
 */
async function getEventsList(req, res) {
  try {
    const {
      city,
      categoryId,
      tagIds,
      dateFrom,
      dateTo,
      search,
      sort = "recent",
      page = "1",
      pageSize = "20",
    } = req.query;

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const pageSizeNum = Math.min(50, Math.max(1, parseInt(pageSize, 10) || 20));
    const offset = (pageNum - 1) * pageSizeNum;

    // Build WHERE conditions
    const conditions = [`e.status IN (${BUYER_VISIBLE_STATUS_SQL})`, "e.visibility = 'public'"];
    const params = [];
    let paramCount = 1;

    if (city && String(city).trim()) {
      // Case-insensitive city match ("Lahore" matches "lahore")
      conditions.push(`LOWER(TRIM(e.city_display)) = LOWER(TRIM($${paramCount++}))`);
      params.push(String(city).trim());
    }

    // Inclusive filter on event start date.
    // One bound alone = that calendar day only.
    // Both bounds = start_at date between dateFrom and dateTo inclusive.
    if (dateFrom || dateTo) {
      const from = dateFrom || dateTo;
      const to = dateTo || dateFrom;
      conditions.push(`e.start_at::date >= $${paramCount++}::date`);
      params.push(from);
      conditions.push(`e.start_at::date <= $${paramCount++}::date`);
      params.push(to);
    }

    if (categoryId) {
      conditions.push(`e.category_id = $${paramCount++}`);
      params.push(categoryId);
    }

    if (search) {
      conditions.push(`(e.title ILIKE $${paramCount} OR e.venue_name ILIKE $${paramCount})`);
      params.push(`%${search}%`);
      paramCount++;
    }

    // Handle tagIds filter
    let tagJoin = "";
    if (tagIds) {
      const tagIdArray = Array.isArray(tagIds)
        ? tagIds
        : tagIds.split(",").map(t => t.trim()).filter(Boolean);
      if (tagIdArray.length > 0) {
        const tagPlaceholders = tagIdArray.map((_, i) => `$${paramCount + i}`).join(",");
        tagJoin = `INNER JOIN event_tags et ON et.event_id = e.id AND et.tag_id IN (${tagPlaceholders})`;
        params.push(...tagIdArray);
        paramCount += tagIdArray.length;
      }
    }

    // Last ticket purchase first by default ("ticket bought now" rises to top).
    // Fallback: newest event created.
    const recentTicketJoin = `
      LEFT JOIN LATERAL (
        SELECT MAX(t.created_at) AS last_ticket_at
        FROM tickets t
        WHERE t.event_id = e.id
      ) lt ON TRUE`;

    let orderBy = "";
    switch (sort) {
      case "newest":
        orderBy = "e.created_at DESC, e.id DESC";
        break;
      case "popular":
        orderBy = "e.tickets_sold DESC, e.id DESC";
        break;
      case "soonest":
        orderBy = "e.start_at ASC, e.id ASC";
        break;
      case "recent":
      default:
        orderBy = "lt.last_ticket_at DESC NULLS LAST, e.created_at DESC, e.id DESC";
        break;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    // Count total
    const countQuery = `
      SELECT COUNT(DISTINCT e.id) as total
      FROM events e
      ${tagJoin}
      ${whereClause}
    `;
    const countResult = await pool.query(countQuery, params);
    const total = parseInt(countResult.rows[0].total, 10);

    // Get events with pagination
    // Include order-by columns in SELECT for PostgreSQL DISTINCT compatibility.
    const eventsQuery = `
      SELECT DISTINCT
        e.id,
        e.title,
        e.start_at as "startAt",
        e.end_at as "endAt",
        e.city_display AS city,
        e.venue_name as "venueName",
        e.format,
        e.access_mode,
        e.category_id,
        e.tickets_sold,
        e.cover_image_url as "coverImageUrl",
        e.created_at,
        lt.last_ticket_at
      FROM events e
      ${tagJoin}
      ${recentTicketJoin}
      ${whereClause}
      ORDER BY ${orderBy}
      LIMIT $${paramCount} OFFSET $${paramCount + 1}
    `;
    params.push(pageSizeNum, offset);
    const eventsResult = await pool.query(eventsQuery, params);

    const eventIds = eventsResult.rows.map(e => e.id);
    if (eventIds.length === 0) {
      return ok(res, req, {
        items: [],
        pagination: { page: pageNum, pageSize: pageSizeNum, total: 0 },
      });
    }

    // Get categories and tags for each event
    const categoriesResult = await pool.query(
      `SELECT id, name, slug FROM categories WHERE id = ANY($1::bigint[])`,
      [eventsResult.rows.map(e => e.category_id).filter(Boolean)]
    );
    const categoriesMap = new Map(categoriesResult.rows.map(c => [c.id, c]));

    const eventTagsResult = await pool.query(
      `SELECT et.event_id, t.id, t.name, t.slug
       FROM event_tags et
       JOIN tags t ON t.id = et.tag_id
       WHERE et.event_id = ANY($1::bigint[])
       ORDER BY et.event_id, t.sort_order, t.name`,
      [eventIds]
    );
    const tagsByEvent = new Map();
    for (const row of eventTagsResult.rows) {
      if (!tagsByEvent.has(row.event_id)) {
        tagsByEvent.set(row.event_id, []);
      }
      tagsByEvent.get(row.event_id).push({
        id: row.id,
        name: row.name,
        slug: row.slug,
      });
    }

    // Build response items
    const items = eventsResult.rows.map(event => {
      const category = event.category_id ? categoriesMap.get(event.category_id) : null;
      return {
        id: event.id,
        title: event.title,
        startAt: event.startAt,
        endAt: event.endAt,
        city: event.city,
        venueName: event.venueName,
        format: event.format,
        accessMode: event.access_mode,
        category: category ? { id: category.id, name: category.name, slug: category.slug } : null,
        tags: tagsByEvent.get(event.id) || [],
        coverImageUrl: event.coverImageUrl || null,
        ticketsSold: event.tickets_sold,
      };
    });

    return ok(res, req, { items, pagination: { page: pageNum, pageSize: pageSizeNum, total } });
  } catch (err) {
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  }
}

/**
 * Phase E5: Public event detail (buyers)
 * GET /events/:id
 *
 * Live public events (published/active) are always visible.
 * Completed/cancelled public events are visible only to authenticated buyers
 * who hold a paid ticket for that event (read-only; no ticket types for purchase).
 */
async function getEventDetail(req, res) {
  try {
    const eventId = validateEventId(req.params.id);

    // Live buyer-visible + public events
    let eventResult = await pool.query(
      `SELECT
        e.*,
        u.name as promoter_name
       FROM events e
       LEFT JOIN users u ON u.id = e.promoter_id
       WHERE e.id = $1 AND e.status IN (${BUYER_VISIBLE_STATUS_SQL}) AND e.visibility = 'public'`,
      [eventId]
    );

    let allowTicketPurchase = true;

    if (eventResult.rowCount === 0) {
      // Ended events: ticket holders only (optionalAuth may set req.user)
      const endedResult = await pool.query(
        `SELECT
          e.*,
          u.name as promoter_name
         FROM events e
         LEFT JOIN users u ON u.id = e.promoter_id
         WHERE e.id = $1
           AND e.status IN ('completed', 'cancelled')
           AND e.visibility = 'public'`,
        [eventId]
      );

      if (endedResult.rowCount === 0) {
        return fail(res, req, 404, "NOT_FOUND", "Event not found or not accessible");
      }

      const userId = req.user?.id;
      if (!userId) {
        return fail(res, req, 404, "NOT_FOUND", "Event not found or not accessible");
      }

      const ticketHold = await pool.query(
        `SELECT 1
         FROM tickets t
         JOIN orders o ON o.id = t.order_id
         WHERE t.event_id = $1
           AND o.buyer_user_id = $2
           AND o.payment_status = 'paid'
         LIMIT 1`,
        [eventId, userId]
      );

      if (ticketHold.rowCount === 0) {
        return fail(res, req, 404, "NOT_FOUND", "Event not found or not accessible");
      }

      eventResult = endedResult;
      allowTicketPurchase = false;
    }

    const event = eventResult.rows[0];

    // Get category
    let category = null;
    if (event.category_id) {
      const catResult = await pool.query(
        `SELECT id, name, slug FROM categories WHERE id = $1`,
        [event.category_id]
      );
      if (catResult.rowCount > 0) {
        category = catResult.rows[0];
      }
    }

    // Get tags
    const tagsResult = await pool.query(
      `SELECT t.id, t.name, t.slug
       FROM event_tags et
       JOIN tags t ON t.id = et.tag_id
       WHERE et.event_id = $1
       ORDER BY t.sort_order, t.name`,
      [eventId]
    );

    // Ticket types only for live purchasable events
    let ticketTypes = [];
    if (
      allowTicketPurchase &&
      (event.access_mode === "ticketed" || event.access_mode === "mixed")
    ) {
      const ticketTypesResult = await pool.query(
        `SELECT
          id, name, description, currency, price_amount as "priceAmount",
          booking_fee_amount as "bookingFeeAmount",
          (price_amount + booking_fee_amount) as "totalAmount",
          sales_start_at as "salesStartAt",
          sales_end_at as "salesEndAt",
          capacity_total as "capacityTotal",
          qty_sold as "capacitySold",
          per_order_limit as "perOrderLimit",
          visibility,
          status
         FROM ticket_types
         WHERE event_id = $1 AND status != 'hidden' AND visibility = 'public'
         ORDER BY sort_order, name`,
        [eventId]
      );

      ticketTypes = ticketTypesResult.rows.map((tt) => {
        const capacityTotal = tt.capacityTotal;
        const capacitySold = tt.capacitySold || 0;
        const capacityRemaining = capacityTotal
          ? capacityTotal - capacitySold
          : null; // Unlimited if capacity_total is null

        return withResolvedBookingFee({
          id: tt.id,
          name: tt.name,
          description: tt.description,
          currency: tt.currency,
          priceAmount: tt.priceAmount,
          bookingFeeAmount: tt.bookingFeeAmount,
          totalAmount: parseInt(tt.totalAmount, 10),
          salesStartAt: tt.salesStartAt,
          salesEndAt: tt.salesEndAt,
          capacityTotal: capacityTotal,
          capacitySold: capacitySold,
          capacityRemaining: capacityRemaining,
          perOrderLimit: tt.perOrderLimit,
          status: tt.status,
        });
      });
    }

    const response = {
      event: {
        id: event.id,
        title: event.title,
        description: event.description,
        status: event.status,
        startAt: event.start_at,
        endAt: event.end_at,
        timezone: event.timezone,
        city: event.city_display ?? event.city,
        venueName: event.venue_name,
        venueAddress: event.venue_address,
        format: event.format,
        accessMode: event.access_mode,
        category: category ? { id: category.id, name: category.name, slug: category.slug } : null,
        tags: tagsResult.rows,
        promoter: event.promoter_name ? { name: event.promoter_name } : null,
        images: {
          coverImageUrl: event.cover_image_url,
          galleryImageUrls: event.gallery_image_urls || [],
        },
      },
      ticketTypes,
    };

    return ok(res, req, response);
  } catch (err) {
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  }
}

/**
 * Phase E5: Private link event detail
 * GET /events/share/:shareToken
 */
async function getEventByShareToken(req, res) {
  try {
    const { shareToken } = req.params;

    // Only buyer-visible + private_link events
    const eventResult = await pool.query(
      `SELECT
        e.*,
        u.name as promoter_name
       FROM events e
       LEFT JOIN users u ON u.id = e.promoter_id
       WHERE e.share_token = $1 AND e.status IN (${BUYER_VISIBLE_STATUS_SQL}) AND e.visibility = 'private_link'`,
      [shareToken]
    );

    if (eventResult.rowCount === 0) {
      return fail(res, req, 404, "NOT_FOUND", "Event not found or not accessible");
    }

    const event = eventResult.rows[0];

    // Generate access grant for this event
    const { generateAccessGrant } = require('../services/access.service');
    const accessGrant = generateAccessGrant(event.id, req.user?.id);

    // Set access grant cookie (httpOnly for security, secure in production)
    res.cookie('event_access_grant', accessGrant, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      maxAge: 30 * 60 * 1000, // 30 minutes
      sameSite: 'strict'
    });

    // Get category
    let category = null;
    if (event.category_id) {
      const catResult = await pool.query(
        `SELECT id, name, slug FROM categories WHERE id = $1`,
        [event.category_id]
      );
      if (catResult.rowCount > 0) {
        category = catResult.rows[0];
      }
    }

    // Get tags
    const tagsResult = await pool.query(
      `SELECT t.id, t.name, t.slug
       FROM event_tags et
       JOIN tags t ON t.id = et.tag_id
       WHERE et.event_id = $1
       ORDER BY t.sort_order, t.name`,
      [event.id]
    );

    // Get ticket types (if access mode includes ticketed)
    let ticketTypes = [];
    if (event.access_mode === 'ticketed' || event.access_mode === 'mixed') {
      const ticketTypesResult = await pool.query(
        `SELECT
          id, name, currency, price_amount as "priceAmount",
          booking_fee_amount as "bookingFeeAmount",
          (price_amount + booking_fee_amount) as "totalAmount",
          sales_start_at as "salesStartAt",
          sales_end_at as "salesEndAt",
          capacity_total as "capacityTotal",
          status
         FROM ticket_types
         WHERE event_id = $1 AND status != 'hidden'
         ORDER BY sort_order, name`,
        [event.id]
      );

      ticketTypes = ticketTypesResult.rows.map((tt) =>
        withResolvedBookingFee({
          id: tt.id,
          name: tt.name,
          currency: tt.currency,
          priceAmount: tt.priceAmount,
          bookingFeeAmount: tt.bookingFeeAmount,
          totalAmount: parseInt(tt.totalAmount, 10),
          salesStartAt: tt.salesStartAt,
          salesEndAt: tt.salesEndAt,
          capacityTotal: tt.capacityTotal,
          remaining: null,
          status: tt.status,
        })
      );
    }

    const response = {
      event: {
        id: event.id,
        title: event.title,
        description: event.description,
        startAt: event.start_at,
        endAt: event.end_at,
        timezone: event.timezone,
        city: event.city_display ?? event.city,
        venueName: event.venue_name,
        venueAddress: event.venue_address,
        format: event.format,
        accessMode: event.access_mode,
        category: category ? { id: category.id, name: category.name, slug: category.slug } : null,
        tags: tagsResult.rows,
        promoter: event.promoter_name ? { name: event.promoter_name } : null,
        images: {
          coverImageUrl: event.cover_image_url,
          galleryImageUrls: event.gallery_image_urls || [],
        },
      },
      ticketTypes,
    };

    return ok(res, req, response);
  } catch (err) {
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  }
}

/**
 * Phase E6: Event performance metrics
 * GET /promoter/events/:eventId/performance
 *
 * Sold / revenue from paid tickets; check-in counts from ticket status.
 * Amounts are integer pence for FE display.
 */
async function getEventPerformance(req, res) {
  try {
    const eventId = validateEventId(req.params.eventId);

    const eventResult = await pool.query(
      `SELECT e.tickets_sold,
              (SELECT COUNT(*)::int FROM event_views ev WHERE ev.event_id = e.id) AS views_count
       FROM events e WHERE e.id = $1`,
      [eventId]
    );

    if (eventResult.rowCount === 0) {
      return fail(res, req, 404, "NOT_FOUND", "Event not found");
    }

    const ticketsSold = Number(eventResult.rows[0]?.tickets_sold || 0);
    const viewsCount = Number(eventResult.rows[0]?.views_count || 0);
    const conversionRate = viewsCount > 0 ? (ticketsSold / viewsCount) * 100 : 0;

    // Paid ticket finance (face + booking fee) + status breakdown
    const financeResult = await pool.query(
      `SELECT
         COUNT(*)::int AS ticket_count,
         COALESCE(SUM(oi.ticket_price_amount), 0)::bigint AS gross_face_pence,
         COALESCE(SUM(oi.ticket_booking_fee_amount), 0)::bigint AS booking_fees_pence,
         COALESCE(SUM(CASE WHEN UPPER(t.status) = 'USED' THEN 1 ELSE 0 END), 0)::int AS checked_in_count,
         COALESCE(SUM(CASE WHEN UPPER(t.status) = 'ACTIVE' THEN 1 ELSE 0 END), 0)::int AS active_count,
         COALESCE(SUM(CASE WHEN UPPER(t.status) IN ('REFUNDED', 'CANCELLED') THEN 1 ELSE 0 END), 0)::int AS refunded_count,
         COALESCE(SUM(
           CASE WHEN UPPER(t.status) IN ('REFUNDED', 'CANCELLED')
             THEN oi.ticket_price_amount + oi.ticket_booking_fee_amount
             ELSE 0
           END
         ), 0)::bigint AS refunds_total_pence
       FROM tickets t
       JOIN order_items oi ON oi.id = t.order_item_id
       JOIN orders o ON o.id = t.order_id
       WHERE t.event_id = $1
         AND LOWER(o.payment_status) = 'paid'`,
      [eventId]
    );

    const fin = financeResult.rows[0] || {};
    const paidTicketCount = Number(fin.ticket_count || 0);
    const grossRevenue = Number(fin.gross_face_pence || 0);
    const bookingFeesCollected = Number(fin.booking_fees_pence || 0);
    const refundsTotal = Number(fin.refunds_total_pence || 0);
    const checkedInCount = Number(fin.checked_in_count || 0);
    const activeCount = Number(fin.active_count || 0);
    const refundedCount = Number(fin.refunded_count || 0);

    const performance = {
      eventId: parseInt(eventId, 10),
      ticketsSold: Math.max(ticketsSold, paidTicketCount),
      paidTicketCount,
      viewsCount,
      conversionRate: Math.round(conversionRate * 100) / 100,
      grossRevenue,
      bookingFeesCollected,
      refundsTotal,
      checkedInCount,
      activeCount,
      refundedCount,
      generatedAt: new Date().toISOString(),
    };

    return ok(res, req, performance);
  } catch (err) {
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  }
}

/**
 * Phase E7: Complete event (manual)
 * POST /promoter/events/:eventId/complete
 */
async function completeEvent(req, res) {
  const client = await pool.connect();
  try {
    const eventId = validateEventId(req.params.eventId);
    await client.query("BEGIN");

    const { unauthorized, result } = await getEventForStatusAction(client, eventId, req.user, "status");

    if (unauthorized) {
      await client.query("ROLLBACK");
      return fail(res, req, 403, "FORBIDDEN", "Only promoters or kings_account can update event status");
    }

    if (result.rowCount === 0) {
      await client.query("ROLLBACK");
      return fail(res, req, 404, "NOT_FOUND", "Event not found");
    }

    // A promoter can complete only after the event has ended; the King can complete early.
    const isKing = req.user.role === "kings_account";
    const completed = await completeEventInTransaction(client, eventId, {
      actorId: req.user.id,
      requireEnded: !isKing,
    });

    await client.query("COMMIT");
    await logEventChange(req, 'completed', eventId);

    const rewards = await issueRewardsAfterCompletion(eventId, req.user.id);

    return ok(res, req, {
      id: completed.id,
      status: 'completed',
      completionStatus: 'completed',
      completedAt: completed.completedAt,
      rewards,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    if (err instanceof CompletionError) return fail(res, req, err.status, err.code, err.message);
    return fail(res, req, 500, "INTERNAL_ERROR", err.message);
  } finally {
    client.release();
  }
}

/**
 * Delete event cover image
 * DELETE /promoter/events/:eventId/cover
 */
async function deleteEventCover(req, res) {
  const eventId = validateEventId(req.params.eventId);

  const result = await pool.query(
    `SELECT cover_image_url, promoter_id FROM events WHERE id = $1`,
    [eventId]
  );

  if (result.rowCount === 0) {
    return fail(res, req, 404, "NOT_FOUND", "Event not found");
  }

  if (result.rows[0].promoter_id !== req.user.id) {
    return fail(res, req, 403, "FORBIDDEN", "You cannot edit this event");
  }

  const coverImageUrl = result.rows[0].cover_image_url;

  if (!coverImageUrl) {
    return fail(res, req, 400, "NO_IMAGE", "No cover image to delete");
  }

  await pool.query(
    `UPDATE events SET cover_image_url = NULL, updated_at = NOW() WHERE id = $1`,
    [eventId]
  );

  await logEventChange(req, 'image_deleted', eventId, {
    fieldName: 'cover_image_url',
    oldValue: coverImageUrl,
    newValue: null
  });

  return ok(res, req, { message: "Cover image deleted successfully" });
}

/**
 * Delete an event (promoter can only delete their own events)
 * DELETE /api/promoters/events/:eventId
 */
async function deleteEvent(req, res) {
  const eventId = validateEventId(req.params.eventId);
  const promoterId = req.user.id;

  // Check if event exists and belongs to the promoter
  const eventResult = await pool.query(
    `SELECT id, title, promoter_id, status, tickets_sold FROM events WHERE id = $1`,
    [eventId]
  );

  if (eventResult.rowCount === 0) {
    return fail(res, req, 404, "NOT_FOUND", "Event not found");
  }

  const event = eventResult.rows[0];

  // Check ownership
  if (event.promoter_id !== promoterId) {
    return fail(res, req, 403, "FORBIDDEN", "You cannot delete this event");
  }

  // Check if event has tickets sold
  if (event.tickets_sold > 0) {
    return fail(res, req, 400, "TICKETS_SOLD", "Cannot delete event with tickets sold. Consider cancelling the event instead.");
  }

  // Check if event is active (published)
  if (event.status === 'published') {
    return fail(res, req, 400, "CANNOT_DELETE", "Cannot delete a published event. Please cancel or pause the event first.");
  }

  // Delete event (cascade will handle related records)
  await pool.query('DELETE FROM events WHERE id = $1', [eventId]);

  await logEventChange(req, 'event_deleted', eventId, {
    eventTitle: event.title,
    oldStatus: event.status
  });

  return ok(res, req, { message: "Event deleted successfully", eventId });
}

/**
 * Delete gallery image
 * DELETE /promoter/events/:eventId/gallery/:imageId
 */
async function deleteEventGalleryImage(req, res) {
  const eventId = validateEventId(req.params.eventId);
  const imageId = parseInt(req.params.imageId, 10);

  // Check event ownership
  const eventResult = await pool.query(
    `SELECT promoter_id FROM events WHERE id = $1`,
    [eventId]
  );

  if (eventResult.rowCount === 0) {
    return fail(res, req, 404, "NOT_FOUND", "Event not found");
  }

  if (eventResult.rows[0].promoter_id !== req.user.id) {
    return fail(res, req, 403, "FORBIDDEN", "You cannot edit this event");
  }

  // Delete from event_media table
  const result = await pool.query(
    `DELETE FROM event_media WHERE id = $1 AND event_id = $2 RETURNING file_url`,
    [imageId, eventId]
  );

  if (result.rowCount === 0) {
    return fail(res, req, 404, "IMAGE_NOT_FOUND", "Image not found");
  }

  const deletedImageUrl = result.rows[0].file_url;

  // Update legacy gallery array for backward compatibility
  await pool.query(
    `UPDATE events
     SET gallery_image_urls = array_remove(gallery_image_urls, $1),
         updated_at = NOW()
     WHERE id = $2`,
    [deletedImageUrl, eventId]
  );

  await logEventChange(req, 'image_deleted', eventId, {
    fieldName: 'gallery_image_urls',
    oldValue: deletedImageUrl,
    newValue: null
  });

  return ok(res, req, { message: "Gallery image deleted successfully" });
}

/**
 * Reorder gallery images
 * PATCH /promoter/events/:eventId/images/reorder
 */
async function reorderGalleryImages(req, res) {
  const eventId = validateEventId(req.params.eventId);
  const { imageOrder } = req.body;

  if (!Array.isArray(imageOrder)) {
    return fail(res, req, 400, "VALIDATION_FAILED", "imageOrder must be an array");
  }

  // Update sort_order for each media item
  for (let i = 0; i < imageOrder.length; i++) {
    await pool.query(
      `UPDATE event_media SET sort_order = $1 WHERE id = $2 AND event_id = $3`,
      [i, imageOrder[i], eventId]
    );
  }

  // Update legacy gallery array for backward compatibility
  // Get the URLs in the new order
  const mediaResult = await pool.query(
    `SELECT file_url FROM event_media WHERE event_id = $1 AND is_cover = false ORDER BY sort_order ASC`,
    [eventId]
  );

  const galleryUrls = mediaResult.rows.map(row => row.file_url);

  await pool.query(
    `UPDATE events SET gallery_image_urls = $1, updated_at = NOW() WHERE id = $2`,
    [galleryUrls, eventId]
  );

  await logEventChange(req, 'image_reordered', eventId);

  return ok(res, req, { message: "Gallery images reordered successfully" });
}

module.exports = {
  createEvent,
  updateEvent,
  getPromoterEvents,
  getPromoterEventDetail,
  uploadEventImage,
  setEventCategory,
  setEventTags,
  submitEvent,
  publishEvent,
  pauseEvent,
  cancelEvent,
  republishEvent,
  getEventsList,
  getEventDetail,
  getEventByShareToken,
  getEventPerformance,
  completeEvent,
  deleteEventCover,
  deleteEventGalleryImage,
  reorderGalleryImages,
  deleteEvent,
};
