const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

let memoryProcess = null;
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

const REQUEST_TIMEOUT_MS = 30000;
const READINESS_TIMEOUT_MS = 20000;
const STOP_TIMEOUT_MS = 5000;

function safeError(code, message = code) {
  return { error: code, code, message };
}

function sanitizeText(value, maxLength = 240) {
  return String(value || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function resolvePythonCommand() {
  if (process.env.MEGABOT_MEMORY_PYTHON_CMD) {
    return process.env.MEGABOT_MEMORY_PYTHON_CMD;
  }

  if (process.platform !== "win32") return "python3";

  const resourcesApp = process.resourcesPath ? path.join(process.resourcesPath, "app") : "";
  const packagedApp = resourcesApp &&
    !path.relative(resourcesApp, __dirname).startsWith("..") &&
    !path.isAbsolute(path.relative(resourcesApp, __dirname));
  const packagedWorker = process.resourcesPath
    ? path.join(process.resourcesPath, "workers", "memory-service.exe")
    : "";
  if (packagedWorker && fs.existsSync(packagedWorker)) return packagedWorker;
  if (packagedApp) return null;

  const candidates = [
    path.join(__dirname, "..", ".venv", "Scripts", "python.exe"),
    path.join(process.cwd(), ".venv", "Scripts", "python.exe"),
  ];

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }

  return "python";
}

function resolveMemoryScriptPath() {
  if (process.env.MEGABOT_MEMORY_SERVICE_SCRIPT) {
    return path.resolve(process.env.MEGABOT_MEMORY_SERVICE_SCRIPT);
  }

  return path.join(__dirname, "memoryService.py");
}

function settleStart(result) {
  if (readinessTimer) {
    clearTimeout(readinessTimer);
    readinessTimer = null;
  }
  if (resolveStart) resolveStart(result);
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

function handleLine(line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }

  if (parsed.status === "memory_service_ready") {
    serviceState = "ready";
    serviceReady = true;
    settleStart({ status: "ready" });
    return;
  }

  if (parsed.id && pendingRequests.has(parsed.id)) {
    const pending = pendingRequests.get(parsed.id);
    clearTimeout(pending.timeout);
    pendingRequests.delete(parsed.id);
    pending.resolve(parsed);
  }
}

function handleClose(code, signal) {
  const expected = intentionalShutdown || serviceState === "stopping";
  console.log("Memory service exited", { code, signal, expected });

  memoryProcess = null;
  serviceReady = false;
  stdoutBuffer = "";
  if (serviceState === "starting") {
    settleStart(safeError("SERVICE_NOT_READY", "Memory service did not become ready."));
  }
  rejectPending("MEMORY_SERVICE_UNAVAILABLE", "Memory service stopped.");
  serviceState = expected ? "stopped" : "failed";
  intentionalShutdown = false;
}

function startMemoryService() {
  if (serviceState === "ready" && memoryProcess) {
    return Promise.resolve({ status: "ready" });
  }
  if (serviceState === "starting" && startPromise) return startPromise;
  if (serviceState === "stopping") {
    return Promise.resolve(safeError("SERVICE_STOPPING", "Memory service is stopping."));
  }

  const pythonCmd = resolvePythonCommand();
  const scriptPath = resolveMemoryScriptPath();
  const packagedMemoryWorker = process.resourcesPath
    ? path.join(process.resourcesPath, "workers", "memory-service.exe")
    : "";
  const workerArgs = packagedMemoryWorker && path.resolve(pythonCmd || "") === path.resolve(packagedMemoryWorker)
    ? []
    : [scriptPath];

  if (!pythonCmd) {
    serviceState = "failed";
    return Promise.resolve(safeError(
      "MEMORY_WORKER_MISSING",
      "Packaged memory worker is not available."
    ));
  }

  serviceState = "starting";
  serviceReady = false;
  stdoutBuffer = "";
  intentionalShutdown = false;

  startPromise = new Promise((resolve) => {
    resolveStart = resolve;
  });

  try {
    memoryProcess = spawn(pythonCmd, workerArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    serviceState = "failed";
    settleStart(safeError("MEMORY_SERVICE_UNAVAILABLE", sanitizeText(err?.message)));
    return startPromise;
  }

  console.log("Memory service starting", { pid: memoryProcess.pid });

  readinessTimer = setTimeout(() => {
    if (serviceState !== "starting") return;
    serviceState = "failed";
    settleStart(safeError("SERVICE_NOT_READY", "Memory service readiness timed out."));
    try {
      memoryProcess?.kill();
    } catch {}
  }, READINESS_TIMEOUT_MS);

  memoryProcess.stdout.on("data", (data) => {
    stdoutBuffer += data.toString();
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() || "";
    for (const line of lines) {
      if (line.trim()) handleLine(line.trim());
    }
  });

  memoryProcess.stdin.on("error", () => {});

  memoryProcess.stderr.on("data", (data) => {
    console.error("Memory service stderr", {
      length: data.length,
      message: sanitizeText(data.toString()),
    });
  });

  memoryProcess.on("error", (err) => {
    serviceState = "failed";
    console.error("Memory service process error", {
      code: err?.code,
      message: sanitizeText(err?.message),
    });
    settleStart(safeError("MEMORY_SERVICE_UNAVAILABLE", "Memory service failed to start."));
    rejectPending("MEMORY_SERVICE_UNAVAILABLE", "Memory service process failed.");
  });

  memoryProcess.on("close", handleClose);
  memoryProcess.on("exit", () => {});

  return startPromise;
}

async function ensureReady(fallbackValue) {
  const result = await startMemoryService();
  if (result?.error && serviceState !== "ready") return result;
  if (!memoryProcess || serviceState !== "ready") {
    return fallbackValue || safeError("SERVICE_NOT_READY", "Memory service is not ready.");
  }
  return null;
}

async function sendRequest(payload, fallbackValue) {
  if (serviceState === "stopping") {
    return { ...fallbackValue, error: "service_stopping", code: "SERVICE_STOPPING" };
  }

  const startError = await ensureReady(fallbackValue);
  if (startError) return { ...fallbackValue, ...startError };

  return new Promise((resolve) => {
    const id = nextRequestId++;
    const timeout = setTimeout(() => {
      if (!pendingRequests.has(id)) return;
      pendingRequests.delete(id);
      resolve({ ...fallbackValue, error: "timeout", code: "MEMORY_SERVICE_UNAVAILABLE", id });
    }, REQUEST_TIMEOUT_MS);

    pendingRequests.set(id, { resolve, timeout });

    try {
      memoryProcess.stdin.write(
        JSON.stringify({
          id,
          ...payload
        }) + "\n"
      );
    } catch {
      clearTimeout(timeout);
      pendingRequests.delete(id);
      resolve({ ...fallbackValue, error: "write_failed", code: "MEMORY_SERVICE_UNAVAILABLE", id });
    }
  });
}

function addMemory(text) {
  return sendRequest(
    {
      type: "add",
      text,
    },
    { error: "service_not_running", code: "MEMORY_SERVICE_UNAVAILABLE" }
  );
}

function searchMemory(text) {
  return sendRequest(
    {
      type: "search",
      text,
    },
    { results: [], error: "service_not_running", code: "MEMORY_SERVICE_UNAVAILABLE" }
  );
}

function health() {
  return {
    running: Boolean(memoryProcess),
    ready: serviceReady,
    pending: pendingRequests.size,
    state: serviceState,
    pid: memoryProcess?.pid || null,
  };
}

async function stopMemoryService(options = {}) {
  if (!memoryProcess) {
    serviceState = "stopped";
    serviceReady = false;
    return { status: "stopped" };
  }

  if (serviceState === "stopping" && stoppingPromise) return stoppingPromise;

  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : STOP_TIMEOUT_MS;
  serviceState = "stopping";
  serviceReady = false;
  intentionalShutdown = true;
  rejectPending("SERVICE_STOPPING", "Memory service is stopping.");

  stoppingPromise = new Promise((resolve) => {
    const child = memoryProcess;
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

module.exports = {
  startMemoryService,
  stopMemoryService,
  addMemory,
  searchMemory,
  health
};
