const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

let ttsProcess = null;
let nextRequestId = 1;
let serviceState = "stopped";
let serviceReady = false;
let startPromise = null;
let resolveStart = null;
let readinessTimer = null;
let stdoutBuffer = "";
let stoppingPromise = null;
let intentionalShutdown = false;

const pendingSpeech = new Map();
const completionListeners = new Set();

const SPEAK_TIMEOUT_MS = 120000;
const READINESS_TIMEOUT_MS = 15000;
const STOP_TIMEOUT_MS = 5000;

function sanitizeText(value, maxLength = 240) {
  return String(value || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function safeError(code, message = code) {
  return { error: code, code, message };
}

function resolvePythonCommand() {
  if (process.env.MEGABOT_TTS_PYTHON_CMD) {
    return process.env.MEGABOT_TTS_PYTHON_CMD;
  }

  if (process.platform !== "win32") return "python3";

  const candidates = [
    path.join(process.resourcesPath || "", "workers", "python", "python.exe"),
    path.join(__dirname, "..", ".venv", "Scripts", "python.exe"),
    path.join(process.cwd(), ".venv", "Scripts", "python.exe"),
  ];

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }

  return "python";
}

function resolveTtsScriptPath() {
  if (process.env.MEGABOT_TTS_SERVICE_SCRIPT) {
    return path.resolve(process.env.MEGABOT_TTS_SERVICE_SCRIPT);
  }

  return path.join(__dirname, "tts_service.py");
}

function notifyComplete(result) {
  for (const listener of completionListeners) {
    try {
      listener(result);
    } catch (err) {
      console.error("TTS completion listener error", {
        message: sanitizeText(err?.message || err),
      });
    }
  }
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
  for (const [id, pending] of pendingSpeech.entries()) {
    clearTimeout(pending.timeout);
    const result = { error: code, code, message, id };
    pending.resolve(result);
    notifyComplete(result);
  }
  pendingSpeech.clear();
}

function handleLine(line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }

  if (parsed.status === "tts_service_ready") {
    serviceState = "ready";
    serviceReady = true;
    settleStart({ status: "ready" });
    return;
  }

  if (parsed.status === "completed" || parsed.error) {
    const pending = pendingSpeech.get(parsed.id);
    const safeResult = parsed.error
      ? { id: parsed.id, error: "tts_failed", code: "TTS_FAILED", message: sanitizeText(parsed.error) }
      : parsed;

    if (pending) {
      clearTimeout(pending.timeout);
      pendingSpeech.delete(parsed.id);
      pending.resolve(safeResult);
    }

    notifyComplete(safeResult);
  }
}

function handleClose(code, signal) {
  const expected = intentionalShutdown || serviceState === "stopping";
  console.log("TTS service exited", { code, signal, expected });

  ttsProcess = null;
  serviceReady = false;
  stdoutBuffer = "";
  if (serviceState === "starting") {
    settleStart(safeError("SERVICE_NOT_READY", "TTS service did not become ready."));
  }
  rejectPending("TTS_SERVICE_UNAVAILABLE", "TTS service stopped.");
  serviceState = expected ? "stopped" : "failed";
  intentionalShutdown = false;
}

function startTTS() {
  if (process.env.MEGABOT_SMOKE_TEST === "1") {
    serviceState = "unavailable";
    return Promise.resolve(safeError("TTS_UNAVAILABLE", "TTS is disabled in smoke-test mode."));
  }

  if (serviceState === "ready" && ttsProcess) return Promise.resolve({ status: "ready" });
  if (serviceState === "starting" && startPromise) return startPromise;
  if (serviceState === "stopping") return Promise.resolve(safeError("SERVICE_STOPPING", "TTS service is stopping."));

  const scriptPath = resolveTtsScriptPath();
  serviceState = "starting";
  serviceReady = false;
  stdoutBuffer = "";
  intentionalShutdown = false;

  startPromise = new Promise((resolve) => {
    resolveStart = resolve;
  });

  const packagedWorker = process.resourcesPath
    ? path.join(process.resourcesPath, "workers", "tts", "tts-service.exe")
    : "";
  const launch = packagedWorker && fs.existsSync(packagedWorker)
    ? { command: packagedWorker, args: [] }
    : { command: resolvePythonCommand(), args: [scriptPath] };

  try {
    ttsProcess = spawn(launch.command, launch.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    serviceState = "failed";
    settleStart(safeError("TTS_SERVICE_UNAVAILABLE", sanitizeText(err?.message)));
    return startPromise;
  }

  console.log("TTS service starting", { pid: ttsProcess.pid });

  readinessTimer = setTimeout(() => {
    if (serviceState !== "starting") return;
    serviceState = "failed";
    settleStart(safeError("SERVICE_NOT_READY", "TTS service readiness timed out."));
    try {
      ttsProcess?.kill();
    } catch {}
  }, READINESS_TIMEOUT_MS);

  ttsProcess.stdout.on("data", (data) => {
    stdoutBuffer += data.toString();
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() || "";
    for (const line of lines) {
      if (line.trim()) handleLine(line.trim());
    }
  });

  ttsProcess.stdin.on("error", () => {});

  ttsProcess.stderr.on("data", (data) => {
    console.error("TTS service stderr", {
      length: data.length,
      message: sanitizeText(data.toString()),
    });
  });

  ttsProcess.on("error", (err) => {
    serviceState = "failed";
    console.error("TTS service process error", {
      code: err?.code,
      message: sanitizeText(err?.message),
    });
    settleStart(safeError("TTS_SERVICE_UNAVAILABLE", "TTS service failed to start."));
    rejectPending("TTS_SERVICE_UNAVAILABLE", "TTS service process failed.");
  });

  ttsProcess.on("close", handleClose);
  ttsProcess.on("exit", () => {});

  return startPromise;
}

async function speak(text) {
  const startResult = await startTTS();
  if (startResult?.error || !ttsProcess || serviceState !== "ready") {
    const result = startResult?.error
      ? startResult
      : safeError("SERVICE_NOT_READY", "TTS service is not ready.");
    notifyComplete(result);
    return result;
  }

  return new Promise((resolve) => {
    const id = nextRequestId++;
    const timeout = setTimeout(() => {
      if (!pendingSpeech.has(id)) return;
      pendingSpeech.delete(id);
      const result = { error: "tts_timeout", code: "TTS_TIMEOUT", id };
      resolve(result);
      notifyComplete(result);
    }, SPEAK_TIMEOUT_MS);

    pendingSpeech.set(id, { resolve, timeout });

    const payload = JSON.stringify({
      id,
      type: "speak",
      text: String(text || ""),
    });

    try {
      ttsProcess.stdin.write(payload + "\n", "utf-8");
    } catch {
      clearTimeout(timeout);
      pendingSpeech.delete(id);
      const result = { error: "tts_write_failed", code: "TTS_SERVICE_UNAVAILABLE", id };
      resolve(result);
      notifyComplete(result);
    }
  });
}

async function stopTTS(options = {}) {
  if (!ttsProcess) {
    serviceState = "stopped";
    serviceReady = false;
    return { status: "stopped" };
  }

  if (serviceState === "stopping" && stoppingPromise) return stoppingPromise;

  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : STOP_TIMEOUT_MS;
  serviceState = "stopping";
  serviceReady = false;
  intentionalShutdown = true;
  rejectPending("SERVICE_STOPPING", "TTS service is stopping.");

  stoppingPromise = new Promise((resolve) => {
    const child = ttsProcess;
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

function onComplete(listener) {
  completionListeners.add(listener);

  return () => {
    completionListeners.delete(listener);
  };
}

function health() {
  const python = resolvePythonCommand();
  const script = resolveTtsScriptPath();
  return {
    running: Boolean(ttsProcess),
    ready: serviceReady,
    pending: pendingSpeech.size,
    state: serviceState,
    pid: ttsProcess?.pid || null,
    python,
    scriptPresent: Boolean(script && fs.existsSync(script)),
    message: script && fs.existsSync(script)
      ? "TTS worker script detected; runtime availability depends on Python/pyttsx3."
      : "TTS unavailable: tts_service.py was not found.",
  };
}

module.exports = {
  startTTS,
  stopTTS,
  speak,
  onComplete,
  health,
};
