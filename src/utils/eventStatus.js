const BUYER_VISIBLE_EVENT_STATUS = "published";

/** Live statuses buyers can see. `active` is legacy from old King approve path. */
const BUYER_VISIBLE_EVENT_STATUSES = ["published", "active"];

function isBuyerVisibleEventStatus(status) {
  return BUYER_VISIBLE_EVENT_STATUSES.includes(status);
}

module.exports = {
  BUYER_VISIBLE_EVENT_STATUS,
  BUYER_VISIBLE_EVENT_STATUSES,
  isBuyerVisibleEventStatus,
};
