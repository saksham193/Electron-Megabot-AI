const fs = require("fs");
const path = require("path");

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

// Online speech path. The active speech bridge calls this only when the
// machine is online and OPENAI_API_KEY is present.
function startWhisper(onText) {
  if (!process.env.OPENAI_API_KEY) return false;

  if (!recorder) recorder = require("node-record-lpcm16");

  // Use module-level filePath so stopWhisper can read it later
  filePath = path.join(__dirname, "speech.wav");

  whisperCallback = typeof onText === "function" ? onText : null;

  recording = recorder.record({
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
    console.error("Whisper init error:", e?.message || e);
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
        console.error("Whisper callback error:", cbErr?.message || cbErr);
      }
    }
  } catch (err) {
    console.error("Whisper error:", err?.message || err);
  } finally {
    whisperCallback = null;
  }
}

module.exports = {
  startWhisper,
  stopWhisper,
};
