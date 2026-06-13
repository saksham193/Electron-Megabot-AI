const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");

let wakeProcess = null;
let wakeCallback = null;
let desiredRunning = false;
let intentionallyStopped = false;
let restartTimer = null;

const RESTART_DELAY_MS = 1500;

function pythonCommand() {
  return process.platform === "win32"
    ? path.join(process.cwd(), ".venv", "Scripts", "python.exe")
    : "python3";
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
  wakeCallback = typeof onWake === "function" ? onWake : wakeCallback;
  desiredRunning = true;
  intentionallyStopped = false;

  if (wakeProcess) {
    return true;
  }

  const scriptPath = path.join(__dirname, "wake_word_service.py");

  if (!fs.existsSync(scriptPath)) {
    console.error("[WAKE] wake_word_service.py not found");
    return false;
  }

  clearRestartTimer();

  try {
    wakeProcess = spawn(pythonCommand(), [scriptPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    console.error("[WAKE] Failed to spawn:", err?.message || err);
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
          console.error("[WAKE] Error:", parsed.error);
        }
      } catch {
        console.log("[WAKE]", line);
      }
    }
  });

  wakeProcess.stderr.on("data", (data) => {
    console.error("[WAKE] Error:", data.toString());
  });

  wakeProcess.on("close", () => {
    wakeProcess = null;
    if (desiredRunning && !intentionallyStopped) {
      scheduleRestart();
    }
  });

  wakeProcess.on("error", (err) => {
    console.error("[WAKE] Process error:", err?.message || err);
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
