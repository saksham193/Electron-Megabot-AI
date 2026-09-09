const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { isOnline } = require("./netCheck");
const { safeErrorMetadata, sanitizeText } = require("./safeLog");

let voskProcess = null;
let whisperActive = false;
let isListening = false;
let transcriptCounter = 0;

// ===================== HELPERS =====================
function hasOpenAIKey() {
  return (
    typeof process.env.OPENAI_API_KEY === "string" &&
    process.env.OPENAI_API_KEY.length > 10
  );
}

// ===================== START SPEECH =====================
// Called by main.js through the speech-start IPC handler. This bridge owns the
// speech subprocess choice and forwards only final recognized text to onText.
async function startSpeechRecognition(onText) {
  if (process.env.MEGABOT_DISABLE_MICROPHONE === "1" || process.env.MEGABOT_SMOKE_TEST === "1") {
    console.log("Speech recognition unavailable", {
      code: "MICROPHONE_DISABLED",
    });
    return false;
  }

  if (isListening) {
    console.log("Speech recognition start ignored", {
      reason: "already_listening",
    });
    return false;
  }

  isListening = true;
  transcriptCounter = 0;

  // ---------- TRY WHISPER ----------
  try {
    const online = await isOnline();

    if (online && hasOpenAIKey()) {
      console.log("Speech recognition backend selected", {
        backend: "whisper",
      });

      const { startWhisper } = require("./whisper_service");
      // startWhisper now returns boolean on success
      const ok = startWhisper(onText);
      if (ok) {
        whisperActive = true;
        return true;
      }

      console.warn("Speech recognition backend fallback", {
        from: "whisper",
        to: "vosk",
        reason: "start_failed",
      });
      whisperActive = false;
    } else {
      console.log("Speech recognition backend selected", {
        backend: "vosk",
        reason: "whisper_unavailable",
      });
    }

  } catch (err) {
    console.warn("Speech recognition backend fallback", safeErrorMetadata(err, {
      component: "speech",
      operation: "whisper-start",
    }));
    whisperActive = false;
  }

  // ---------- OFFLINE (VOSK) ----------
  if (voskProcess) {
    console.log("Speech recognition start ignored", {
      backend: "vosk",
      reason: "already_running",
    });
    return true;
  }

  const scriptPath = path.join(__dirname, "vosk_service.py");

  if (!fs.existsSync(scriptPath)) {
    console.error("Speech recognition service unavailable", {
      backend: "vosk",
      code: "SERVICE_SCRIPT_MISSING",
    });
    isListening = false;
    return false;
  }

  const packagedWorker = process.resourcesPath
    ? path.join(process.resourcesPath, "workers", "speech", "speech-service.exe")
    : "";
  const packagedModel = process.resourcesPath
    ? path.join(process.resourcesPath, "workers", "models", "vosk-model-small-en-us-0.15")
    : "";
  const launch = packagedWorker && fs.existsSync(packagedWorker)
    ? {
      command: packagedWorker,
      args: [],
      env: { ...process.env, MEGABOT_VOSK_MODEL_PATH: packagedModel },
      mode: "packaged-worker",
    }
    : {
      command: resolveSpeechPythonCommand(),
      args: [scriptPath],
      env: process.env,
      mode: "python-script",
    };

  console.log("Speech recognition service starting", {
    backend: "vosk",
    mode: launch.mode,
  });

  try {
    voskProcess = spawn(launch.command, launch.args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: launch.env,
    });
  } catch (spawnErr) {
    console.error("Speech recognition spawn failed", safeErrorMetadata(spawnErr, {
      component: "speech",
      operation: "vosk-spawn",
    }));
    isListening = false;
    voskProcess = null;
    return false;
  }

  voskProcess.stdout.on("data", (data) => {
    const lines = data.toString().split("\n");

    for (const line of lines) {
      if (!line.trim()) continue;

      try {
        const parsed = JSON.parse(line);

        // Final Vosk results are forwarded into the renderer autosend path.
        if (parsed.type === "final" && parsed.text && parsed.text.trim()) {
          transcriptCounter = (transcriptCounter % 999999) + 1;
          console.log("Speech final result", {
            backend: "vosk",
            transcriptId: `vosk-final-${String(transcriptCounter).padStart(6, "0")}`,
            textLength: String(parsed.text || "").trim().length,
          });
          onText({
            text: parsed.text,
            isFinal: true,
            transcriptId: parsed.transcriptId || parsed.id || `vosk-final-${String(transcriptCounter).padStart(6, "0")}`,
            createdAt: Date.now(),
          });
        }

        // Partial results are renderer-visible interim text and never submit.
        if (parsed.type === "partial" && parsed.text) {
          transcriptCounter = (transcriptCounter % 999999) + 1;
          console.log("Speech interim result", {
            backend: "vosk",
            textLength: String(parsed.text || "").trim().length,
          });
          onText({
            text: parsed.text,
            isFinal: false,
            transcriptId: parsed.transcriptId || parsed.id || `vosk-interim-${String(transcriptCounter).padStart(6, "0")}`,
            createdAt: Date.now(),
          });
        }

      } catch (err) {
        // Vosk may emit non-JSON startup/status text; keep the listener alive.
      }
    }
  });

  voskProcess.stderr.on("data", (data) => {
    console.error("Speech recognition stderr", {
      backend: "vosk",
      message: sanitizeText(data.toString()),
    });
  });

  voskProcess.on("close", () => {
    console.log("Speech recognition service exited", {
      backend: "vosk",
    });
    voskProcess = null;
    isListening = false;
  });

  voskProcess.on("error", (err) => {
    console.error("Speech recognition process error", safeErrorMetadata(err, {
      component: "speech",
      operation: "vosk-process",
    }));
    try {
      voskProcess.kill();
    } catch (e) {}
    voskProcess = null;
    isListening = false;
  });

  return true;
}

function resolveSpeechPythonCommand() {
  if (process.env.MEGABOT_SPEECH_PYTHON_CMD) {
    return process.env.MEGABOT_SPEECH_PYTHON_CMD;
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

function getDiagnostics() {
  const whisper = require("./whisper_service").getWhisperDiagnostics();
  const scriptPath = path.join(__dirname, "vosk_service.py");
  const modelPath = path.join(__dirname, "vosk_models", "vosk-model-small-en-us-0.15");
  const python = resolveSpeechPythonCommand();
  const packagedWorker = process.resourcesPath
    ? path.join(process.resourcesPath, "workers", "speech", "speech-service.exe")
    : "";
  return {
    listening: isListening,
    backend: whisperActive ? "whisper" : (isListening ? "vosk" : null),
    whisper,
    vosk: {
      scriptPresent: fs.existsSync(scriptPath),
      modelPresent: fs.existsSync(modelPath),
      python: packagedWorker && fs.existsSync(packagedWorker) ? packagedWorker : python,
      packagedWorkerPresent: Boolean(packagedWorker && fs.existsSync(packagedWorker)),
      microphoneDisabled: process.env.MEGABOT_DISABLE_MICROPHONE === "1",
      message: fs.existsSync(scriptPath) && fs.existsSync(modelPath)
        ? "Vosk script and model detected."
        : "Vosk unavailable: speech script or model is missing.",
    },
  };
}

// ===================== STOP SPEECH =====================
function stopSpeechRecognition() {
  console.log("Speech recognition stop requested");

  if (!isListening) return;
  isListening = false;

  if (whisperActive) {
    try {
      const { stopWhisper } = require("./whisper_service");
      stopWhisper();
    } catch {}
    whisperActive = false;
  }

  if (voskProcess) {
    voskProcess.kill();
    voskProcess = null;
    console.log("Speech recognition service stopped", {
      backend: "vosk",
    });
  }
}

module.exports = {
  resolveSpeechPythonCommand,
  getDiagnostics,
  startSpeechRecognition,
  stopSpeechRecognition,
};
