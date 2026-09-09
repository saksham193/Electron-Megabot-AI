const DEFAULT_MAX_MESSAGE_CHARS = 240;

function sanitizeText(value, maxLength = DEFAULT_MAX_MESSAGE_CHARS) {
  return String(value || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_\-]{8,}\b/g, "sk-[redacted]")
    .replace(/\bPHASE\d*_[A-Z0-9_]*SECRET[A-Z0-9_]*\b/g, "[redacted]")
    .replace(/[A-Z]:\\[^\s"'<>]+/gi, "[path]")
    .trim()
    .slice(0, maxLength);
}

function safeErrorMetadata(error, metadata = {}) {
  const name = sanitizeText(metadata.name || error?.name || "Error", 80) || "Error";
  const code = sanitizeText(metadata.code || error?.code || "", 80) || undefined;
  const status = Number.isFinite(Number(metadata.status)) ? Number(metadata.status) : undefined;
  const durationMs = Number.isFinite(Number(metadata.durationMs)) ? Number(metadata.durationMs) : undefined;
  const message = sanitizeText(
    metadata.message || error?.message || "Operation failed.",
    metadata.maxMessageChars || DEFAULT_MAX_MESSAGE_CHARS
  ) || "Operation failed.";

  const safe = {
    component: sanitizeText(metadata.component || "", 80) || undefined,
    operation: sanitizeText(metadata.operation || "", 80) || undefined,
    requestId: sanitizeText(metadata.requestId || "", 120) || undefined,
    speechSessionId: sanitizeText(metadata.speechSessionId || "", 120) || undefined,
    transcriptId: sanitizeText(metadata.transcriptId || "", 120) || undefined,
    source: sanitizeText(metadata.source || "", 80) || undefined,
    state: sanitizeText(metadata.state || "", 80) || undefined,
    name,
    message,
  };

  if (code) safe.code = code;
  if (status !== undefined) safe.status = status;
  if (durationMs !== undefined) safe.durationMs = durationMs;

  Object.keys(safe).forEach((key) => {
    if (safe[key] === undefined) delete safe[key];
  });

  return safe;
}

module.exports = {
  sanitizeText,
  safeErrorMetadata,
};
