const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const MAX_PDF_BYTES = 50 * 1024 * 1024;
const SELECTION_TOKEN_TTL_MS = 5 * 60 * 1000;
const ALLOWED_DOCUMENT_TYPES = new Map([
  [".pdf", "application/pdf"],
]);

const selections = new Map();

function safeError(code, message = code) {
  return { error: code, code, message };
}

function nowMs(options = {}) {
  return typeof options.now === "function" ? Number(options.now()) : Date.now();
}

function normalizeExpectedType(value) {
  return typeof value === "string" && value.trim()
    ? value.trim().toLowerCase()
    : "application/pdf";
}

function typeForExtension(filePath) {
  return ALLOWED_DOCUMENT_TYPES.get(path.extname(String(filePath || "")).toLowerCase()) || null;
}

function displayName(filePath) {
  return path.basename(String(filePath || "")) || "document.pdf";
}

async function readPdfSignature(canonicalPath) {
  const handle = await fs.promises.open(canonicalPath, "r");
  try {
    const buffer = Buffer.alloc(5);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead === 5 && buffer.toString("latin1") === "%PDF-";
  } finally {
    await handle.close();
  }
}

async function validateDocumentPath(filePath, options = {}) {
  const expectedType = normalizeExpectedType(options.expectedType);
  if (expectedType !== "application/pdf") {
    return safeError("FILE_TYPE_NOT_ALLOWED", "Only PDF documents are currently supported.");
  }

  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) {
    return safeError("FILE_SELECTION_INVALID", "A valid selected file is required.");
  }

  const selectedExtensionType = typeForExtension(filePath);
  if (selectedExtensionType !== "application/pdf") {
    return safeError("FILE_TYPE_NOT_ALLOWED", "Only PDF documents are currently supported.");
  }

  let canonicalPath;
  try {
    canonicalPath = await fs.promises.realpath(filePath);
  } catch {
    return safeError("FILE_NOT_FOUND", "The selected file no longer exists.");
  }

  let stat;
  try {
    stat = await fs.promises.stat(canonicalPath);
  } catch {
    return safeError("FILE_NOT_FOUND", "The selected file no longer exists.");
  }

  if (!stat.isFile()) {
    return safeError("FILE_NOT_REGULAR", "The selected item is not a regular file.");
  }

  if (stat.size <= 0 || stat.size > MAX_PDF_BYTES) {
    return safeError("FILE_TOO_LARGE", "The selected PDF is too large to process safely.");
  }

  const signatureOk = await readPdfSignature(canonicalPath);
  if (!signatureOk) {
    return safeError("FILE_SIGNATURE_INVALID", "The selected file is not a valid PDF.");
  }

  if (options.registered) {
    const registered = options.registered;
    if (canonicalPath !== registered.canonicalPath) {
      return safeError("FILE_CHANGED", "The selected file changed after selection.");
    }

    const mtimeChanged = Math.abs(Number(stat.mtimeMs) - Number(registered.mtimeMs)) > 1;
    if (stat.size !== registered.size || mtimeChanged) {
      return safeError("FILE_CHANGED", "The selected file changed after selection.");
    }
  }

  return {
    canonicalPath,
    name: displayName(filePath),
    type: "application/pdf",
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

function pruneExpiredSelections(options = {}) {
  const current = nowMs(options);
  let removed = 0;
  for (const [token, selection] of selections.entries()) {
    if (selection.expiresAt <= current || selection.consumed) {
      selections.delete(token);
      removed += 1;
    }
  }
  return removed;
}

async function registerSelectedDocument(filePath, options = {}) {
  pruneExpiredSelections(options);

  const validation = await validateDocumentPath(filePath, {
    expectedType: options.expectedType || "application/pdf",
  });
  if (validation.error) return validation;

  const selectionToken = crypto.randomUUID();
  const createdAt = nowMs(options);
  const expiresAt = createdAt + SELECTION_TOKEN_TTL_MS;
  const selection = {
    selectionToken,
    originalPath: filePath,
    canonicalPath: validation.canonicalPath,
    name: validation.name,
    type: validation.type,
    size: validation.size,
    mtimeMs: validation.mtimeMs,
    ownerWebContentsId: options.ownerWebContentsId ?? null,
    createdAt,
    expiresAt,
    consumed: false,
  };

  selections.set(selectionToken, selection);

  return {
    selectionToken,
    name: selection.name,
    type: selection.type,
    size: selection.size,
    expiresAt,
  };
}

async function consumeSelectedDocument(payload = {}, options = {}) {
  if (!payload || typeof payload !== "object") {
    return safeError("FILE_SELECTION_REQUIRED", "Please select a document first.");
  }

  const selectionToken = typeof payload.selectionToken === "string"
    ? payload.selectionToken
    : "";
  if (!selectionToken) {
    return safeError("FILE_SELECTION_REQUIRED", "Please select a document first.");
  }

  const selection = selections.get(selectionToken);
  if (!selection) {
    return safeError("FILE_SELECTION_INVALID", "The selected document authorization is invalid.");
  }

  if (selection.expiresAt <= nowMs(options)) {
    selections.delete(selectionToken);
    return safeError("FILE_SELECTION_EXPIRED", "The selected document authorization expired.");
  }

  if (
    selection.ownerWebContentsId !== null &&
    options.ownerWebContentsId !== undefined &&
    selection.ownerWebContentsId !== options.ownerWebContentsId
  ) {
    return safeError("FILE_SELECTION_INVALID", "The selected document authorization is invalid.");
  }

  if (selection.consumed) {
    selections.delete(selectionToken);
    return safeError("FILE_SELECTION_INVALID", "The selected document authorization was already used.");
  }

  selection.consumed = true;

  const validation = await validateDocumentPath(selection.originalPath, {
    expectedType: payload.expectedType || selection.type,
    registered: selection,
  });
  selections.delete(selectionToken);
  if (validation.error) return validation;

  return {
    filePath: validation.canonicalPath,
    name: selection.name,
    type: selection.type,
    size: validation.size,
  };
}

function clearSelections() {
  selections.clear();
}

function selectionCount() {
  return selections.size;
}

module.exports = {
  ALLOWED_DOCUMENT_TYPES,
  MAX_PDF_BYTES,
  SELECTION_TOKEN_TTL_MS,
  clearSelections,
  consumeSelectedDocument,
  pruneExpiredSelections,
  registerSelectedDocument,
  selectionCount,
  validateDocumentPath,
};
