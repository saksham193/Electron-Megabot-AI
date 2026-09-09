const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { safeErrorMetadata, sanitizeText } = require("./safeLog");

let wakeProcess = null;
let wakeCallback = null;
let desiredRunning = false;
let intentionallyStopped = false;
let restartTimer = null;

const RESTART_DELAY_MS = 1500;

function pythonCommand() {
  if (process.env.MEGABOT_WAKE_PYTHON_CMD) {
    return process.env.MEGABOT_WAKE_PYTHON_CMD;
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

function clearRestartTimer() {
  if (!restartTimer) return;
  clearTimeout(restartTimer);
  restartTimer = null;
}

function scheduleRestart() {
  if (!desiredRunning || intentionallyStopped || restartTimer) return;

  console.log("[WAKE] Restarting");
  restartTimer = setTimeout(() => {
    restartTimer = null;
    start(wakeCallback);
  }, RESTART_DELAY_MS);
}

function start(onWake) {
  if (process.env.MEGABOT_DISABLE_MICROPHONE === "1" || process.env.MEGABOT_SMOKE_TEST === "1") {
    console.log("[WAKE] Unavailable", {
      code: "MICROPHONE_DISABLED",
    });
    return false;
  }

  wakeCallback = typeof onWake === "function" ? onWake : wakeCallback;
  desiredRunning = true;
  intentionallyStopped = false;

  if (wakeProcess) {
    return true;
  }

  const scriptPath = path.join(__dirname, "wake_word_service.py");

  if (!fs.existsSync(scriptPath)) {
    console.error("[WAKE] Service unavailable", {
      code: "SERVICE_SCRIPT_MISSING",
    });
    return false;
  }

  clearRestartTimer();

  const packagedWorker = process.resourcesPath
    ? path.join(process.resourcesPath, "workers", "wake-word", "wake-word-service.exe")
    : "";
  const packagedModel = process.resourcesPath
    ? path.join(process.resourcesPath, "workers", "models", "vosk-model-small-en-us-0.15")
    : "";
  const launch = packagedWorker && fs.existsSync(packagedWorker)
    ? {
      command: packagedWorker,
      args: [],
      env: { ...process.env, MEGABOT_VOSK_MODEL_PATH: packagedModel },
    }
    : {
      command: pythonCommand(),
      args: [scriptPath],
      env: process.env,
    };

  try {
    wakeProcess = spawn(launch.command, launch.args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: launch.env,
    });
  } catch (err) {
    console.error("[WAKE] Failed to spawn", safeErrorMetadata(err, {
      component: "wake-word",
      operation: "spawn",
    }));
    wakeProcess = null;
    scheduleRestart();
    return false;
  }

  wakeProcess.stdout.on("data", (data) => {
    const lines = data.toString().split("\n");

    for (const line of lines) {
      if (!line.trim()) continue;

      try {
        const parsed = JSON.parse(line);

        if (parsed.type === "status" && parsed.event === "wake_ready") {
          console.log("[WAKE] Listening");
        }

        if (parsed.type === "wake") {
          console.log("[WAKE] Detected");
          wakeCallback?.(parsed.text || "");
        }

        if (parsed.type === "error") {
          console.error("[WAKE] Error", {
            message: sanitizeText(parsed.error),
          });
        }
      } catch {
        console.log("[WAKE] Worker message", {
          message: sanitizeText(line),
        });
      }
    }
  });

  wakeProcess.stderr.on("data", (data) => {
    console.error("[WAKE] stderr", {
      message: sanitizeText(data.toString()),
    });
  });

  wakeProcess.on("close", () => {
    wakeProcess = null;
    if (desiredRunning && !intentionallyStopped) {
      scheduleRestart();
    }
  });

  wakeProcess.on("error", (err) => {
    console.error("[WAKE] Process error", safeErrorMetadata(err, {
      component: "wake-word",
      operation: "process",
    }));
    wakeProcess = null;
    scheduleRestart();
  });

  return true;
}

function pause() {
  if (!wakeProcess) return false;

  console.log("[WAKE] Paused");
  intentionallyStopped = true;
  try {
    wakeProcess.kill();
  } catch {}
  wakeProcess = null;
  return true;
}

function resume() {
  if (!desiredRunning) return false;
  if (wakeProcess) return true;

  intentionallyStopped = false;
  console.log("[WAKE] Resumed");
  return start(wakeCallback);
}

function stop() {
  clearRestartTimer();
  desiredRunning = false;
  intentionallyStopped = true;

  if (!wakeProcess) return true;

  try {
    wakeProcess.kill();
  } catch {}
  wakeProcess = null;
  return true;
}

function isRunning() {
  return Boolean(wakeProcess);
}

module.exports = {
  start,
  pause,
  resume,
  stop,
  isRunning,
};
