/**
 * Derive a display name from an email local-part when the user has no profile name.
 * Example: "dev9@mailinator.com" -> "Dev9", "john.doe@x.com" -> "John Doe"
 */
function nameFromEmail(email) {
  if (!email || typeof email !== "string") return null;
  const local = email.trim().split("@")[0];
  if (!local) return null;

  const cleaned = local
    .replace(/[._+\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return local;

  return cleaned
    .split(" ")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Prefer stored name; otherwise derive from email.
 */
function resolveUserName(name, email) {
  if (name && typeof name === "string" && name.trim()) return name.trim();
  return nameFromEmail(email);
}

module.exports = {
  nameFromEmail,
  resolveUserName,
};
