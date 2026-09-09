const DEFAULT_REPLAY_TTL_MS = 10 * 60 * 1000;
const DEFAULT_REPLAY_LIMIT = 1000;
const MAX_ID_CHARS = 160;

const ALLOWED_SUBMISSION_SOURCES = new Set([
  "manual-click",
  "manual-enter",
  "voice-final",
  "automation-ui",
  "legacy",
]);

function boundedString(value, maxLength = MAX_ID_CHARS) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

function hasMeaningfulText(value) {
  const text = String(value || "").trim();
  if (!text) return false;
  return /[\p{L}\p{N}]/u.test(text);
}

function normalizeSubmissionMetadata(submission) {
  if (submission === undefined || submission === null) {
    return { submission: null };
  }

  if (!submission || typeof submission !== "object" || Array.isArray(submission)) {
    return {
      error: "INVALID_SUBMISSION",
      code: "INVALID_SUBMISSION",
    };
  }

  const id = boundedString(submission.id);
  if (!id) {
    return {
      error: "INVALID_SUBMISSION_ID",
      code: "INVALID_SUBMISSION_ID",
    };
  }

  const source = boundedString(submission.source, 40) || "legacy";
  if (!ALLOWED_SUBMISSION_SOURCES.has(source)) {
    return {
      error: "INVALID_SUBMISSION_SOURCE",
      code: "INVALID_SUBMISSION_SOURCE",
    };
  }

  return {
    submission: {
      id,
      source,
      speechSessionId: boundedString(submission.speechSessionId),
      transcriptId: boundedString(submission.transcriptId),
      createdAt: Number.isFinite(Number(submission.createdAt))
        ? Number(submission.createdAt)
        : Date.now(),
    },
  };
}

function createSubmissionReplayCache(options = {}) {
  const ttlMs = Number.isFinite(Number(options.ttlMs)) && Number(options.ttlMs) > 0
    ? Number(options.ttlMs)
    : DEFAULT_REPLAY_TTL_MS;
  const maxEntries = Number.isFinite(Number(options.maxEntries)) && Number(options.maxEntries) > 0
    ? Number(options.maxEntries)
    : DEFAULT_REPLAY_LIMIT;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const entries = new Map();

  function prune(currentTime = now()) {
    for (const [id, record] of entries) {
      if (record.expiresAt <= currentTime) {
        entries.delete(id);
      }
    }

    while (entries.size > maxEntries) {
      const oldestId = entries.keys().next().value;
      if (oldestId === undefined) break;
      entries.delete(oldestId);
    }
  }

  function accept(submission) {
    prune();

    if (!submission?.id) {
      return {
        accepted: true,
        replayProtected: false,
      };
    }

    if (entries.has(submission.id)) {
      return {
        accepted: false,
        replayProtected: true,
        error: "DUPLICATE_SUBMISSION",
        code: "DUPLICATE_SUBMISSION",
      };
    }

    entries.set(submission.id, {
      source: submission.source || "legacy",
      expiresAt: now() + ttlMs,
    });
    prune();

    return {
      accepted: true,
      replayProtected: true,
    };
  }

  return {
    accept,
    prune,
    size: () => entries.size,
    snapshot: () => Array.from(entries.keys()),
    ttlMs,
    maxEntries,
  };
}

module.exports = {
  ALLOWED_SUBMISSION_SOURCES,
  DEFAULT_REPLAY_LIMIT,
  DEFAULT_REPLAY_TTL_MS,
  createSubmissionReplayCache,
  hasMeaningfulText,
  normalizeSubmissionMetadata,
};
