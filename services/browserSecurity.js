const path = require("path");

function safeError(code, message = code) {
  return { error: code, code, message };
}

function isTrustedAppUrl(rawUrl, expectedIndexPath) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    if (parsed.protocol !== "file:") return false;
    const targetPath = path.normalize(decodeURIComponent(parsed.pathname || ""));
    const expectedPath = path.normalize(String(expectedIndexPath || ""));
    return targetPath.endsWith(expectedPath) || targetPath.endsWith(path.normalize(path.join("ui", "index.html")));
  } catch {
    return false;
  }
}

function validateExternalUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    if (parsed.protocol !== "https:") {
      return safeError("EXTERNAL_URL_BLOCKED", "External URL is not allowed.");
    }
    if (parsed.username || parsed.password) {
      return safeError("EXTERNAL_URL_BLOCKED", "External URL is not allowed.");
    }
    return { url: parsed.toString() };
  } catch {
    return safeError("EXTERNAL_URL_BLOCKED", "External URL is not allowed.");
  }
}

module.exports = {
  isTrustedAppUrl,
  validateExternalUrl,
};
