const fs = require("fs");
const os = require("os");
const path = require("path");
const { safeErrorMetadata } = require("./safeLog");

let recorder = null;
let recording = null;
let openaiClient = null;
let filePath = null;
let isRecording = false;
let whisperCallback = null;

function ensureOpenAI() {
  if (!openaiClient) {
    const OpenAI = require("openai");
    openaiClient = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
    });
  }
}

function loadRecorder() {
  if (recorder) return recorder;

  try {
    recorder = require("node-record-lpcm16");
    return recorder;
  } catch (err) {
    console.warn("Whisper recorder unavailable", {
      code: err?.code || "RECORDER_UNAVAILABLE",
    });
    return null;
  }
}

function isWhisperRecorderAvailable() {
  return Boolean(loadRecorder());
}

function getWhisperDiagnostics() {
  let recorderAvailable = false;
  let recorderError = "";
  try {
    recorderAvailable = Boolean(loadRecorder());
    if (!recorderAvailable) recorderError = "node-record-lpcm16 is not installed.";
  } catch (err) {
    recorderError = err?.code || "RECORDER_UNAVAILABLE";
  }
  return {
    available: recorderAvailable && Boolean(process.env.OPENAI_API_KEY),
    recorderAvailable,
    apiKeyConfigured: Boolean(process.env.OPENAI_API_KEY),
    message: recorderAvailable
      ? (process.env.OPENAI_API_KEY ? "Whisper recorder and API configuration detected." : "Whisper unavailable: OPENAI_API_KEY is not configured.")
      : `Whisper unavailable: ${recorderError}`,
  };
}

function resolveSpeechTempPath() {
  const root = process.env.MEGABOT_SPEECH_TMP_DIR ||
    process.env.MEGABOT_USER_DATA_DIR ||
    os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  return path.join(root, `speech-${Date.now()}-${Math.random().toString(16).slice(2)}.wav`);
}

// Online speech path. The active speech bridge calls this only when the
// machine is online and OPENAI_API_KEY is present.
function startWhisper(onText) {
  if (!process.env.OPENAI_API_KEY) return false;
  if (process.env.MEGABOT_DISABLE_MICROPHONE === "1") return false;

  const activeRecorder = loadRecorder();
  if (!activeRecorder) return false;

  // Use module-level filePath so stopWhisper can read it later
  filePath = resolveSpeechTempPath();

  whisperCallback = typeof onText === "function" ? onText : null;

  recording = activeRecorder.record({
    sampleRate: 16000,
    threshold: 0,
    verbose: false,
  });

  recording.stream().pipe(fs.createWriteStream(filePath));
  isRecording = true;

  // Initialize OpenAI client early so stopWhisper can use it
  try {
    ensureOpenAI();
  } catch (e) {
    console.error("Whisper init error", safeErrorMetadata(e, {
      component: "speech",
      operation: "whisper-init",
    }));
  }

  return true;
}

async function stopWhisper() {
  if (!recording) return;

  recording.stop();
  recording = null;
  isRecording = false;

  try {
    ensureOpenAI();

    const response = await openaiClient.audio.transcriptions.create({
      file: fs.createReadStream(filePath),
      model: "whisper-1",
    });

    if (response && response.text && whisperCallback) {
      try {
        whisperCallback(response.text);
      } catch (cbErr) {
        console.error("Whisper callback error", safeErrorMetadata(cbErr, {
          component: "speech",
          operation: "whisper-callback",
        }));
      }
    }
  } catch (err) {
    console.error("Whisper error", safeErrorMetadata(err, {
      component: "speech",
      operation: "whisper-transcribe",
    }));
  } finally {
    whisperCallback = null;
    if (filePath) {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {}
      filePath = null;
    }
  }
}

module.exports = {
  isWhisperRecorderAvailable,
  getWhisperDiagnostics,
  startWhisper,
  stopWhisper,
};
