const { spawn } = require("child_process");

let ttsProcess = null;
let nextRequestId = 1;
const pendingSpeech = new Map();
const completionListeners = new Set();

function notifyComplete(result) {
  for (const listener of completionListeners) {
    try {
      listener(result);
    } catch (err) {
      console.error("TTS completion listener error:", err);
    }
  }
}

// Long-lived TTS subprocess. speak() queues text and resolves when the Python
// worker reports completion. Existing callers may still ignore the Promise.
function startTTS() {

  ttsProcess = spawn("python", ["services/tts_service.py"]);

  ttsProcess.stdout.on("data", (data) => {
    const lines = data.toString().split("\n");

    for (const line of lines) {
      if (!line.trim()) continue;

      try {
        const parsed = JSON.parse(line);
        console.log("TTS:", parsed);

        if (parsed.status === "completed" || parsed.error) {
          const pending = pendingSpeech.get(parsed.id);

          if (pending) {
            clearTimeout(pending.timeout);
            pendingSpeech.delete(parsed.id);
            pending.resolve(parsed);
          }

          notifyComplete(parsed);
        }
      } catch (err) {
        console.log("TTS:", line);
      }
    }
  });

  ttsProcess.stderr.on("data", (data) => {
    console.error("TTS ERROR:", data.toString());
  });

  ttsProcess.on("close", (code) => {
    console.log(`TTS service exited with code ${code}`);
    ttsProcess = null;

    for (const [id, pending] of pendingSpeech.entries()) {
      clearTimeout(pending.timeout);
      pending.resolve({ error: "tts_service_closed", id });
    }

    pendingSpeech.clear();
  });

}

function speak(text) {

  return new Promise((resolve) => {

    if (!ttsProcess) {
      console.log("TTS process not started");
      return resolve({ error: "service_not_running" });
    }

    const id = nextRequestId++;

    const timeout = setTimeout(() => {
      if (!pendingSpeech.has(id)) return;
      pendingSpeech.delete(id);
      resolve({ error: "tts_timeout", id });
      notifyComplete({ error: "tts_timeout", id });
    }, 120000);

    pendingSpeech.set(id, { resolve, timeout });

    const payload = JSON.stringify({
      id,
      type: "speak",
      text: text
    });

    ttsProcess.stdin.write(payload + "\n", "utf-8");
  });
}

function onComplete(listener) {
  completionListeners.add(listener);

  return () => {
    completionListeners.delete(listener);
  };
}

module.exports = {
  startTTS,
  speak,
  onComplete
};
