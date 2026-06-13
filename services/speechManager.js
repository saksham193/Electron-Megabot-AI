const { startSpeechRecognition, stopSpeechRecognition } =
  require("./speechBridge");

const { startWhisper, stopWhisper } =
  require("./whisper_service");

const { isOnline } = require("./netCheck");

let activeEngine = null;

async function start(onText) {
  const online = await isOnline();

  if (online) {
    console.log("🌐 Online → Whisper STT");
    activeEngine = "whisper";
    startWhisper(onText);
  } else {
    console.log("🖥️ Offline → Vosk STT");
    activeEngine = "vosk";
    startSpeechRecognition(onText);
  }
}

function stop() {
  if (activeEngine === "whisper") {
    stopWhisper();
  }

  if (activeEngine === "vosk") {
    stopSpeechRecognition();
  }

  activeEngine = null;
}

module.exports = { start, stop };
