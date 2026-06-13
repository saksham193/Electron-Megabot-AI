const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { isOnline } = require("./netCheck");

let voskProcess = null;
let whisperActive = false;
let isListening = false;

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
  if (isListening) {
    console.log("Already listening");
    return false;
  }

  isListening = true;

  // ---------- TRY WHISPER ----------
  try {
    const online = await isOnline();

    if (online && hasOpenAIKey()) {
      console.log("Online + API -> Whisper");

      const { startWhisper } = require("./whisper_service");
      // startWhisper now returns boolean on success
      const ok = startWhisper(onText);
      if (ok) {
        whisperActive = true;
        return true;
      }

      console.warn("Whisper start failed, falling back to Vosk");
      whisperActive = false;
    } else {
      console.log("Whisper unavailable -> fallback to Vosk");
    }

  } catch (err) {
    console.warn("Whisper failed -> fallback to Vosk", err?.message || err);
    whisperActive = false;
  }

  // ---------- OFFLINE (VOSK) ----------
  if (voskProcess) {
    console.log("Vosk already running");
    return true;
  }

  const pythonCmd =
    process.platform === "win32"
      ? path.join(process.cwd(), ".venv", "Scripts", "python.exe")
      : "python3";
  const scriptPath = path.join(__dirname, "vosk_service.py");

  if (!fs.existsSync(scriptPath)) {
    console.error("vosk_service.py not found");
    isListening = false;
    return false;
  }

  console.log("Starting Vosk...");

  try {
    voskProcess = spawn(pythonCmd, [scriptPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (spawnErr) {
    console.error("Failed to spawn Vosk:", spawnErr?.message || spawnErr);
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

        // Only final Vosk results are forwarded into the renderer autosend path.
        if (parsed.type === "final" && parsed.text && parsed.text.trim()) {
          console.log("Vosk Final:", parsed.text);
          onText(parsed.text);
        }

        // Partial results stay diagnostic and do not affect chat submission.
        if (parsed.type === "partial" && parsed.text) {
          console.log("Partial:", parsed.text);
        }

      } catch (err) {
        // Vosk may emit non-JSON startup/status text; keep the listener alive.
      }
    }
  });

  voskProcess.stderr.on("data", (data) => {
    console.error("Vosk error:", data.toString());
  });

  voskProcess.on("close", () => {
    console.log("Vosk exited");
    voskProcess = null;
    isListening = false;
  });

  voskProcess.on("error", (err) => {
    console.error("Vosk process error:", err?.message || err);
    try {
      voskProcess.kill();
    } catch (e) {}
    voskProcess = null;
    isListening = false;
  });

  return true;
}

// ===================== STOP SPEECH =====================
function stopSpeechRecognition() {
  console.log("stopSpeechRecognition CALLED");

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
    console.log("Vosk stopped");
  }
}

module.exports = {
  startSpeechRecognition,
  stopSpeechRecognition,
};
