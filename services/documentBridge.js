const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { getDocumentStorePath } = require("./runtimePaths");

let docProcess = null;
let pendingRequests = new Map();
let nextRequestId = 1;
let serviceReady = false;
let serviceState = "stopped";
let startPromise = null;
let resolveStart = null;
let readinessTimer = null;
let stdoutBuffer = "";
let stoppingPromise = null;
let intentionalShutdown = false;
let storeErrorCode = null;

const REQUEST_TIMEOUT_MS = 60000;
const READINESS_TIMEOUT_MS = 15000;
const STOP_TIMEOUT_MS = 5000;
const MAX_QUERY_CHARS = 4000;
const MAX_LIMIT = 20;
const WORKER_MANIFEST_RELATIVE = path.join("workers", "workers.manifest.json");
const DOCUMENT_WORKER_KEY = "documents";
const DOCUMENT_WORKER_PROTOCOL_VERSION = 1;

let packagedWorkerPreflight = null;

function safeError(code, message = code) {
  return {
    error: code,
    code,
    message,
  };
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function sanitizeText(value, maxLength = 240) {
  return String(value || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function resolveDocumentStorePath() {
  return getDocumentStorePath();
}

function isPackagedApplicationResource() {
  if (!process.resourcesPath) return false;
  const appResource = path.join(process.resourcesPath, "app");
  const relative = path.relative(appResource, __dirname);
  return Boolean(relative || relative === "") && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function isPathInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function sanitizeRelativeWorkerPath(value) {
  if (typeof value !== "string") return "";
  const normalized = value.replace(/\\/g, "/").trim();
  if (!normalized || normalized.startsWith("/") || /^[a-z]:/i.test(normalized)) return "";
  const parts = normalized.split("/").filter(Boolean);
  if (parts.includes("..") || parts[0] !== "workers") return "";
  return parts.join(path.sep);
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const handle = fs.openSync(filePath, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead = 0;
    do {
      bytesRead = fs.readSync(handle, buffer, 0, buffer.length, null);
      if (bytesRead > 0) hash.update(buffer.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    fs.closeSync(handle);
  }
  return hash.digest("hex");
}

function getPackagedWorkerPreflight() {
  if (!isPackagedApplicationResource()) {
    return {
      packaged: false,
      ok: true,
      code: "DEVELOPMENT_MODE",
    };
  }

  if (packagedWorkerPreflight) return { ...packagedWorkerPreflight };

  const resourcesPath = process.resourcesPath || "";
  const manifestPath = path.join(resourcesPath, WORKER_MANIFEST_RELATIVE);
  const base = {
    packaged: true,
    manifestPresent: false,
    documentWorkerPresent: false,
    hashValidated: false,
    protocolVersion: null,
    workerExecutable: "",
    ok: false,
  };

  try {
    if (!fs.existsSync(manifestPath)) {
      packagedWorkerPreflight = {
        ...base,
        code: "DOCUMENT_WORKER_MANIFEST_MISSING",
      };
      return { ...packagedWorkerPreflight };
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const entry = manifest?.workers?.[DOCUMENT_WORKER_KEY];
    const relativeExecutable = sanitizeRelativeWorkerPath(entry?.executable);
    const protocolVersion = Number(entry?.protocol_version);
    const expectedHash = typeof entry?.sha256 === "string" ? entry.sha256.toLowerCase() : "";

    if (manifest?.schema_version !== 1 || !entry || entry.required !== true || !relativeExecutable) {
      packagedWorkerPreflight = {
        ...base,
        manifestPresent: true,
        code: "DOCUMENT_WORKER_MANIFEST_INVALID",
      };
      return { ...packagedWorkerPreflight };
    }

    const workerPath = path.join(resourcesPath, relativeExecutable);
    if (!isPathInside(resourcesPath, workerPath)) {
      packagedWorkerPreflight = {
        ...base,
        manifestPresent: true,
        protocolVersion,
        code: "DOCUMENT_WORKER_PATH_INVALID",
      };
      return { ...packagedWorkerPreflight };
    }

    if (protocolVersion !== DOCUMENT_WORKER_PROTOCOL_VERSION) {
      packagedWorkerPreflight = {
        ...base,
        manifestPresent: true,
        protocolVersion,
        code: "DOCUMENT_WORKER_PROTOCOL_UNSUPPORTED",
      };
      return { ...packagedWorkerPreflight };
    }

    if (!fs.existsSync(workerPath) || !fs.statSync(workerPath).isFile()) {
      packagedWorkerPreflight = {
        ...base,
        manifestPresent: true,
        protocolVersion,
        code: "DOCUMENT_WORKER_MISSING",
      };
      return { ...packagedWorkerPreflight };
    }

    let hashValidated = false;
    if (/^[a-f0-9]{64}$/.test(expectedHash)) {
      const actualHash = sha256File(workerPath).toLowerCase();
      if (actualHash !== expectedHash) {
        packagedWorkerPreflight = {
          ...base,
          manifestPresent: true,
          documentWorkerPresent: true,
          protocolVersion,
          code: "DOCUMENT_WORKER_HASH_MISMATCH",
        };
        return { ...packagedWorkerPreflight };
      }
      hashValidated = true;
    }

    packagedWorkerPreflight = {
      ...base,
      manifestPresent: true,
      documentWorkerPresent: true,
      hashValidated,
      protocolVersion,
      workerExecutable: relativeExecutable.replace(/\\/g, "/"),
      ok: true,
      code: "OK",
    };
    return { ...packagedWorkerPreflight };
  } catch {
    packagedWorkerPreflight = {
      ...base,
      manifestPresent: fs.existsSync(manifestPath),
      code: "DOCUMENT_WORKER_PREFLIGHT_FAILED",
    };
    return { ...packagedWorkerPreflight };
  }
}

function resolvePackagedDocumentWorker() {
  const preflight = getPackagedWorkerPreflight();
  if (!preflight.packaged) return null;
  if (!preflight.ok) {
    return {
      error: preflight.code || "DOCUMENT_WORKER_UNAVAILABLE",
      code: preflight.code || "DOCUMENT_WORKER_UNAVAILABLE",
      message: "Packaged document worker is not available.",
    };
  }

  return {
    command: path.join(process.resourcesPath, preflight.workerExecutable),
    args: [],
    mode: "packaged-worker",
  };
}

function resolvePythonCommand() {
  if (process.env.MEGABOT_DOCUMENT_PYTHON_CMD) {
    return process.env.MEGABOT_DOCUMENT_PYTHON_CMD;
  }

  if (isPackagedApplicationResource()) return null;

  if (process.platform !== "win32") return "python3";

  const venvPython = path.join(__dirname, "..", ".venv", "Scripts", "python.exe");
  if (fs.existsSync(venvPython)) return venvPython;

  return "python";
}

function resolveDocumentLaunch() {
  if (isPackagedApplicationResource()) {
    return resolvePackagedDocumentWorker();
  }

  const pythonCmd = resolvePythonCommand();
  if (!pythonCmd) return null;

  return {
    command: pythonCmd,
    args: [resolveDocumentScriptPath()],
    mode: "python-script",
  };
}

function resolveDocumentScriptPath() {
  if (process.env.MEGABOT_DOCUMENT_SERVICE_SCRIPT) {
    return path.resolve(process.env.MEGABOT_DOCUMENT_SERVICE_SCRIPT);
  }

  return path.join(__dirname, "documentService.py");
}

function settleStart(result) {
  if (readinessTimer) {
    clearTimeout(readinessTimer);
    readinessTimer = null;
  }

  if (resolveStart) {
    resolveStart(result);
  }

  resolveStart = null;
  startPromise = null;
}

function rejectPending(code, message = code) {
  for (const [id, pending] of pendingRequests.entries()) {
    clearTimeout(pending.timeout);
    pending.resolve({ error: code, code, message, id });
  }

  pendingRequests.clear();
}

function handleLifecycleMessage(parsed) {
  if (parsed.status !== "document_service_ready") return false;

  serviceState = "ready";
  serviceReady = !parsed.store_error;
  storeErrorCode = parsed.store_error || null;

  if (parsed.store_error) {
    console.warn("Document service ready with store error", {
      code: parsed.store_error,
    });
  }

  settleStart({
    status: "ready",
    ready: serviceReady,
    storeErrorCode,
  });

  return true;
}

function handleServiceLine(line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }

  if (handleLifecycleMessage(parsed)) return;
  if (parsed.status && !parsed.id) return;

  if (parsed.id && pendingRequests.has(parsed.id)) {
    const pending = pendingRequests.get(parsed.id);
    clearTimeout(pending.timeout);
    pendingRequests.delete(parsed.id);
    pending.resolve(parsed);
  }
}

function handleProcessEnd(child, code, signal) {
  if (docProcess && child !== docProcess) {
    return;
  }

  const expected = intentionalShutdown || serviceState === "stopping";
  console.log("Document service exited", {
    code,
    signal,
    expected,
  });

  docProcess = null;
  serviceReady = false;
  storeErrorCode = null;
  stdoutBuffer = "";

  if (readinessTimer) {
    clearTimeout(readinessTimer);
    readinessTimer = null;
  }

  if (serviceState === "starting") {
    settleStart(safeError("SERVICE_NOT_READY", "Document service did not become ready."));
  }

  rejectPending("DOCUMENT_SERVICE_UNAVAILABLE", "Document service stopped.");
  serviceState = expected ? "stopped" : "failed";
  intentionalShutdown = false;
}

// Long-lived Python document service. Phase 2 requires every persistent
// document operation to carry trusted user scope; Phase 3 starts it lazily.
function startDocumentService() {
  if (serviceState === "ready" && docProcess) {
    return Promise.resolve({ status: "ready", ready: serviceReady, storeErrorCode });
  }

  if (serviceState === "starting" && startPromise) {
    return startPromise;
  }

  if (serviceState === "stopping") {
    return Promise.resolve(safeError("SERVICE_STOPPING", "Document service is stopping."));
  }

  const launch = resolveDocumentLaunch();
  const storePath = resolveDocumentStorePath();

  if (launch?.error) {
    serviceState = "failed";
    return Promise.resolve(safeError(
      launch.code || launch.error,
      launch.message || "Packaged document worker is not available."
    ));
  }

  if (!launch?.command) {
    serviceState = "failed";
    return Promise.resolve(safeError(
      "DOCUMENT_WORKER_MISSING",
      "Packaged document worker is not available."
    ));
  }

  serviceState = "starting";
  serviceReady = false;
  storeErrorCode = null;
  stdoutBuffer = "";
  intentionalShutdown = false;

  startPromise = new Promise((resolve) => {
    resolveStart = resolve;
  });

  try {
    const childEnv = {
      ...process.env,
      MEGABOT_DOCUMENT_STORE_PATH: storePath,
      PYTHONUNBUFFERED: "1",
    };
    if (launch.mode === "packaged-worker") {
      childEnv.MEGABOT_DOCUMENT_DETERMINISTIC_EMBEDDINGS = "1";
    }

    docProcess = spawn(launch.command, launch.args, {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    serviceState = "failed";
    settleStart(safeError("DOCUMENT_SERVICE_UNAVAILABLE", sanitizeText(err?.message)));
    return startPromise;
  }

  console.log("Document service starting", {
    pid: docProcess.pid,
    mode: launch.mode,
    store: path.basename(storePath),
  });

  const readinessTimeoutMs = Number(process.env.MEGABOT_DOCUMENT_READINESS_TIMEOUT_MS) > 0
    ? Number(process.env.MEGABOT_DOCUMENT_READINESS_TIMEOUT_MS)
    : READINESS_TIMEOUT_MS;

  readinessTimer = setTimeout(() => {
    if (serviceState !== "starting") return;
    serviceState = "failed";
    console.warn("Document service readiness timeout", {
      pid: docProcess?.pid,
      timeoutMs: readinessTimeoutMs,
    });
    settleStart(safeError("SERVICE_NOT_READY", "Document service readiness timed out."));
    try {
      docProcess?.kill();
    } catch {}
  }, readinessTimeoutMs);

  docProcess.stdout.on("data", (data) => {
    stdoutBuffer += data.toString();
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() || "";

    for (const line of lines) {
      if (line.trim()) handleServiceLine(line.trim());
    }
  });

  docProcess.stdin.on("error", () => {});

  docProcess.stderr.on("data", (data) => {
    console.error("Document service stderr", {
      length: data.length,
      message: sanitizeText(data.toString()),
    });
  });

  const child = docProcess;

  docProcess.on("error", (err) => {
    if (docProcess && child !== docProcess) return;
    serviceState = "failed";
    console.error("Document service process error", {
      code: err?.code,
      message: sanitizeText(err?.message),
    });
    settleStart(safeError("DOCUMENT_SERVICE_UNAVAILABLE", "Document service failed to start."));
    rejectPending("DOCUMENT_SERVICE_UNAVAILABLE", "Document service process failed.");
  });

  docProcess.on("close", (code, signal) => handleProcessEnd(child, code, signal));
  docProcess.on("exit", () => {});

  return startPromise;
}

async function ensureReady(fallbackValue) {
  const result = await startDocumentService();
  if (result?.error && serviceState !== "ready") {
    return result;
  }

  if (!docProcess || serviceState !== "ready") {
    return fallbackValue || safeError("SERVICE_NOT_READY", "Document service is not ready.");
  }

  return null;
}

async function sendRequest(payload, fallbackValue) {
  if (serviceState === "stopping") {
    return { ...fallbackValue, error: "service_stopping", code: "SERVICE_STOPPING" };
  }

  const startError = await ensureReady(fallbackValue);
  if (startError) {
    return { ...fallbackValue, ...startError };
  }

  return new Promise((resolve) => {
    const id = nextRequestId++;
    const timeout = setTimeout(() => {
      if (!pendingRequests.has(id)) return;
      pendingRequests.delete(id);
      resolve({ ...fallbackValue, error: "timeout", code: "DOCUMENT_SERVICE_UNAVAILABLE", id });
    }, REQUEST_TIMEOUT_MS);

    pendingRequests.set(id, { resolve, timeout });

    try {
      docProcess.stdin.write(
        JSON.stringify({
          id,
          ...payload
        }) + "\n"
      );
    } catch {
      clearTimeout(timeout);
      pendingRequests.delete(id);
      resolve({ ...fallbackValue, error: "write_failed", code: "DOCUMENT_SERVICE_UNAVAILABLE", id });
    }
  });
}

function normalizeLimit(limit) {
  const value = Number(limit);
  if (!Number.isFinite(value)) return 5;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(value)));
}

function validateScope(userId) {
  if (!isNonEmptyString(userId)) {
    return safeError("AUTH_SCOPE_REQUIRED", "Document operation requires authenticated user scope.");
  }
  return null;
}

function validateDocumentId(documentId) {
  if (documentId == null) return null;
  if (!isNonEmptyString(documentId)) {
    return safeError("INVALID_DOCUMENT_SCOPE", "Document ID must be a non-empty string.");
  }
  return null;
}

function normalizeChatId(chatId) {
  return isNonEmptyString(chatId) ? String(chatId).trim() : null;
}

function ingestDocument(payload = {}) {
  if (!payload || typeof payload !== "object") {
    return Promise.resolve(safeError("INVALID_REQUEST", "Document ingestion requires a structured payload."));
  }

  const scopeError = validateScope(payload.userId);
  if (scopeError) return Promise.resolve(scopeError);

  const filePath = isNonEmptyString(payload.filePath) ? String(payload.filePath) : null;
  const extractedText = typeof payload.extractedText === "string" ? payload.extractedText : null;
  if (!filePath && extractedText == null) {
    return Promise.resolve(safeError("INVALID_REQUEST", "Document ingestion requires a file path or extracted text."));
  }

  return sendRequest(
    {
      type: "ingest",
      filePath,
      extractedText,
      source: isNonEmptyString(payload.source) ? path.basename(String(payload.source)) : (filePath ? path.basename(filePath) : "document.pdf"),
      mimeType: isNonEmptyString(payload.mimeType) ? String(payload.mimeType) : "application/pdf",
      size: Number.isFinite(Number(payload.size)) && Number(payload.size) >= 0 ? Number(payload.size) : null,
      userId: String(payload.userId).trim(),
      chatId: normalizeChatId(payload.chatId),
    },
    safeError("DOCUMENT_SERVICE_UNAVAILABLE", "Document service unavailable.")
  );
}

function searchDocs(payload = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return Promise.resolve(safeError("INVALID_REQUEST", "Document search requires a structured payload."));
  }

  const scopeError = validateScope(payload.userId);
  if (scopeError) return Promise.resolve(scopeError);

  if (!isNonEmptyString(payload.query)) {
    return Promise.resolve(safeError("INVALID_REQUEST", "Document search requires a query."));
  }

  const documentError = validateDocumentId(payload.documentId);
  if (documentError) return Promise.resolve(documentError);

  return sendRequest(
    {
      type: "search",
      query: String(payload.query).slice(0, MAX_QUERY_CHARS),
      userId: String(payload.userId).trim(),
      chatId: normalizeChatId(payload.chatId),
      documentId: isNonEmptyString(payload.documentId) ? String(payload.documentId).trim() : null,
      limit: normalizeLimit(payload.limit),
    },
    { results: [], error: "service_not_running", code: "DOCUMENT_SERVICE_UNAVAILABLE" }
  );
}

function deleteDocument(payload = {}) {
  if (!payload || typeof payload !== "object") {
    return Promise.resolve(safeError("INVALID_REQUEST", "Document deletion requires a structured payload."));
  }

  const scopeError = validateScope(payload.userId);
  if (scopeError) return Promise.resolve(scopeError);

  const documentError = validateDocumentId(payload.documentId);
  if (documentError || !payload.documentId) {
    return Promise.resolve(documentError || safeError("INVALID_REQUEST", "Document deletion requires a document ID."));
  }

  return sendRequest(
    {
      type: "delete_document",
      userId: String(payload.userId).trim(),
      documentId: String(payload.documentId).trim(),
    },
    safeError("DOCUMENT_SERVICE_UNAVAILABLE", "Document service unavailable.")
  );
}

function deleteUserDocuments(payload = {}) {
  if (!payload || typeof payload !== "object") {
    return Promise.resolve(safeError("INVALID_REQUEST", "User document deletion requires a structured payload."));
  }

  const scopeError = validateScope(payload.userId);
  if (scopeError) return Promise.resolve(scopeError);

  return sendRequest(
    {
      type: "delete_user_documents",
      userId: String(payload.userId).trim(),
    },
    safeError("DOCUMENT_SERVICE_UNAVAILABLE", "Document service unavailable.")
  );
}

function listDocuments(payload = {}) {
  if (!payload || typeof payload !== "object") {
    return Promise.resolve(safeError("INVALID_REQUEST", "Document listing requires a structured payload."));
  }

  const scopeError = validateScope(payload.userId);
  if (scopeError) return Promise.resolve(scopeError);

  return sendRequest(
    {
      type: "list_docs",
      userId: String(payload.userId).trim(),
    },
    safeError("DOCUMENT_SERVICE_UNAVAILABLE", "Document service unavailable.")
  );
}

function ingestPdf(filePath, options = {}) {
  return ingestDocument({
    filePath,
    userId: options.userId,
    chatId: options.chatId,
    source: options.source || filePath,
    mimeType: options.mimeType || "application/pdf",
    size: options.size,
  });
}

async function stopDocumentService(options = {}) {
  if (!docProcess) {
    serviceState = "stopped";
    serviceReady = false;
    return { status: "stopped" };
  }

  if (serviceState === "stopping" && stoppingPromise) return stoppingPromise;

  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : STOP_TIMEOUT_MS;
  serviceState = "stopping";
  serviceReady = false;
  intentionalShutdown = true;
  rejectPending("SERVICE_STOPPING", "Document service is stopping.");

  stoppingPromise = new Promise((resolve) => {
    const child = docProcess;
    const finish = (forced = false) => {
      clearTimeout(timer);
      stoppingPromise = null;
      resolve({ status: "stopped", forced });
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish(true);
    }, timeoutMs);

    child.once("close", () => finish(false));

    try {
      child.stdin.write(JSON.stringify({ type: "shutdown" }) + "\n");
    } catch {
      try {
        child.kill();
      } catch {}
    }
  });

  return stoppingPromise;
}

function health() {
  return {
    running: Boolean(docProcess),
    ready: serviceReady,
    pending: pendingRequests.size,
    state: serviceState,
    pid: docProcess?.pid || null,
    store: path.basename(resolveDocumentStorePath()),
    storeErrorCode,
    packagedWorker: getPackagedWorkerPreflight(),
  };
}

async function serviceHealth() {
  return sendRequest(
    { type: "health" },
    safeError("DOCUMENT_SERVICE_UNAVAILABLE", "Document service unavailable.")
  );
}

async function getDocumentOverview() {
  return {
    error: "AUTH_SCOPE_REQUIRED",
    code: "AUTH_SCOPE_REQUIRED",
    results: [],
  };
}

module.exports = {
  startDocumentService,
  stopDocumentService,
  ingestDocument,
  ingestPdf,
  searchDocs,
  deleteDocument,
  deleteUserDocuments,
  listDocuments,
  getDocumentOverview,
  getPackagedWorkerPreflight,
  health,
  serviceHealth,
};
