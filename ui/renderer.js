// ================= DOM ELEMENTS =================
const chatArea = document.getElementById('chatArea');
const promptInput = document.getElementById('prompt');
const sendBtn = document.getElementById('send');
const logoIcon = document.getElementById('logoIcon');
const micBtn = document.getElementById('micBtn');
const micWave = document.getElementById('micWave');

let speechTimeout = null;
let speechBuffer = "";
let autoReadResponsesEnabled = false;

// ================= SYSTEM PROMPT =================
const SYSTEM_PROMPT = {
  role: 'system',
  content: 'You are a helpful AI assistant. Reply ONLY to the user’s last message. Do not summarize unless explicitly asked.'
};

// ================= MIC CONTROL =================
let isListening = false;

micBtn.addEventListener("click", async () => {
  if (!window.speech) return;

  // Renderer must not be the source of truth for listening state.
  // Ask main to start/stop and rely on `speech-state` events to update UI.
  micBtn.disabled = true; // prevent rapid double clicks

  try {
    if (isListening) {
      console.log("🛑 Requesting stop...");
      await window.speech.stop();
    } else {
      console.log("🎤 Requesting start...");
      await window.speech.start();
    }
  } catch (err) {
    console.error("Speech control error:", err?.message || err);
  } finally {
    setTimeout(() => { micBtn.disabled = false; }, 300);
  }

});

// ================= CONVERSATION MEMORY =================
// Renderer keeps short chat history only. Semantic memory is owned by main.js
// through the Python memory service.
let conversationHistory = [];
const MAX_HISTORY = 10;

function clearChatArea() {
  const welcome = chatArea.querySelector(".welcome");
  chatArea.innerHTML = "";
  if (welcome) {
    chatArea.appendChild(welcome);
  }
}

function renderChatMessages(messages = []) {
  clearChatArea();
  const welcome = chatArea.querySelector(".welcome");
  if (welcome) welcome.remove();

  messages.forEach((message) => {
    const className = message.role === "assistant" ? "from-bot" : "from-user";
    appendMessage(message.content, className);
  });

  conversationHistory = messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .slice(-MAX_HISTORY)
    .map((message) => ({
      role: message.role,
      content: message.content,
    }));
}

window.addEventListener("megabot-chat-opened", (event) => {
  renderChatMessages(event.detail?.messages || []);
});

window.addEventListener("megabot-chat-cleared", () => {
  clearChatArea();
  conversationHistory = [];
});

// ================= ATTACHMENTS =================
let attachedDocuments = []; // each item: { name, text }

// ================= TTS CONTROLS =================
function normalizeCommandText(text) {
  return String(text || "")
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/g, "");
}

function isReadLastResponseCommand(text) {
  const command = normalizeCommandText(text);

  return [
    "read that aloud",
    "read it aloud",
    "read the last answer",
    "read the last response",
    "speak the last answer",
    "speak the last response",
    "read your response",
    "read your last response"
  ].includes(command);
}

function isReadPdfCommand(text) {
  const command = normalizeCommandText(text);

  return [
    "read this pdf aloud",
    "read the pdf aloud",
    "read the document",
    "read this document",
    "speak this pdf",
    "speak the pdf",
    "read uploaded pdf",
    "read the uploaded pdf"
  ].includes(command);
}

function getDocumentText() {
  return attachedDocuments
    .map(d => {
      if (typeof d.text === "string") return d.text;
      if (d.text && typeof d.text.text === "string") return d.text.text;
      return "";
    })
    .join("\n\n---\n\n")
    .trim();
}

function speakText(text) {
  const textToSpeak = String(text || "").trim();
  if (!textToSpeak) return null;

  return window.api.speakText(textToSpeak);
}

function getLastAssistantMessageText() {
  const assistantMessages = chatArea.querySelectorAll(".message.from-bot");
  const lastMessage = assistantMessages[assistantMessages.length - 1];

  if (lastMessage?.dataset?.ttsText) {
    return lastMessage.dataset.ttsText;
  }

  const lastAssistantEntry = [...conversationHistory]
    .reverse()
    .find(entry => entry.role === "assistant");

  return lastAssistantEntry?.content || "";
}

async function loadTTSSettings() {
  if (!window.settings) return;

  const settings = await window.settings.get();
  autoReadResponsesEnabled = Boolean(settings.auto_read_responses);
}

loadTTSSettings();

window.addEventListener("megabot-settings-saved", (event) => {
  autoReadResponsesEnabled = Boolean(event.detail?.auto_read_responses);
});

// ================= BOT PERSONALITY =================
function setBotThinking(isThinking) {

  const eyes = document.querySelectorAll('.eye-left, .eye-right');
  const sensor = document.querySelector('.sensor-light');

  if (isThinking) {
    logoIcon.classList.add('thinking');
    eyes.forEach(e => e.style.fill = '#ffd600');
    if (sensor) sensor.style.animationDuration = '0.5s';
  } else {
    logoIcon.classList.remove('thinking');
    eyes.forEach(e => e.style.fill = '#4fc3f7');
    if (sensor) sensor.style.animationDuration = '2s';
  }

}

//=================== Send Message ==========================
async function sendMessage(text = null) {

  const userText = text || promptInput.value.trim();
  console.log("📤 Sending message:", userText);

  if (!userText && attachedDocuments.length === 0) return;

  appendMessage(userText || "📄 Attached document(s)", "from-user");

  if (userText && isReadLastResponseCommand(userText)) {
    speakText(getLastAssistantMessageText());
    resetComposer();
    return;
  }

  if (userText && isReadPdfCommand(userText)) {
    const documentText = getDocumentText();

    if (documentText) {
      speakText(documentText);
    } else {
      appendMessage("No PDF is currently loaded.", "from-bot");
    }

    resetComposer();
    return;
  }

  const pdfText = attachedDocuments.length > 0 ? getDocumentText() : null;

  console.log("📏 PDF chars:", pdfText ? pdfText.length : 0);

  setBotThinking(true);

  try {

    const response = await window.api.queryAI(
      [
        SYSTEM_PROMPT,
        ...conversationHistory,
        {
          role: "user",
          content: userText || "Describe the attached document."
        }
      ],
      pdfText
    );

    setBotThinking(false);

    if (response.error) {
      appendMessage(response.error, "from-bot");
      return;
    }

    appendMessage(response.text, "from-bot");
    // ✅ Correct TTS call
    if (autoReadResponsesEnabled) {
      speakText(response.text);
    }


    const userContent = userText || "Describe the attached document.";

    conversationHistory.push({
      role: "user",
      content: userContent
    });

    conversationHistory.push({
      role: "assistant",
      content: response.text
    });

    conversationHistory = conversationHistory.slice(-MAX_HISTORY);

    if (window.workspace && window.megabotWorkspace) {
      let chatId = window.megabotWorkspace.getActiveChatId();
      if (!chatId) {
        const created = await window.megabotWorkspace.createNewChat();
        chatId = created?.id || window.megabotWorkspace.getActiveChatId();
      }

      if (chatId) {
        await window.workspace.addMessage(chatId, "user", userContent);
        await window.workspace.addMessage(chatId, "assistant", response.text);
        await window.megabotWorkspace.refreshChatHistory();
      }
    }

  }
  catch (err) {

    console.error(err);
    setBotThinking(false);
    appendMessage("System Error: Could not connect to AI.", "from-bot");

  }

  resetComposer();

}

// ================= UI HELPERS =================
function resetComposer() {
  attachedDocuments = [];
  promptInput.value = "";
  filePreview.classList.add("hidden");
  fileInput.value = "";
}

function appendMessage(text, className) {

  const msg = document.createElement('div');
  msg.className = `message ${className}`;
  msg.innerText = text;

  if (className.includes("from-bot")) {
    msg.dataset.ttsText = text;

    const readBtn = document.createElement("button");
    readBtn.className = "message-read-btn";
    readBtn.type = "button";
    readBtn.title = "Read this message";
    readBtn.setAttribute("aria-label", "Read this message");
    readBtn.innerHTML = '<i class="fas fa-volume-up"></i>';
    readBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      speakText(msg.dataset.ttsText);
    });

    msg.appendChild(readBtn);
  }

  chatArea.appendChild(msg);
  chatArea.scrollTop = chatArea.scrollHeight;

}

// ================= EVENTS =================
sendBtn.addEventListener('click', () => sendMessage());

promptInput.addEventListener('keydown', (e) => {

  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }

});

promptInput.addEventListener('input', () => {
  logoIcon.style.transform = 'rotate(-8deg) scale(1.05)';
});

promptInput.addEventListener('blur', () => {
  logoIcon.style.transform = 'rotate(0deg) scale(1)';
});

logoIcon.addEventListener('click', () => {

  logoIcon.animate(
    [
      { transform: 'scale(1) translateY(0)' },
      { transform: 'scale(1.2) translateY(-10px)', offset: 0.5 },
      { transform: 'scale(1) translateY(0)' }
    ],
    {
      duration: 400,
      easing: 'ease-out'
    }
  );

});

// ================= AUTO TEXTAREA RESIZE =================
const textarea = document.getElementById("prompt");

textarea.addEventListener("input", () => {

  textarea.style.height = "auto";
  textarea.style.height = Math.min(textarea.scrollHeight, 120) + "px";

});

// ================= ATTACH PDF =================
const attachBtn = document.getElementById("attachBtn");
const fileInput = document.getElementById("fileInput");
const filePreview = document.getElementById("filePreview");

attachBtn.addEventListener("click", () => {
  fileInput.click();
});

fileInput.addEventListener("change", async () => {

  const file = fileInput.files[0];

  if (!file || !file.path) {
    appendMessage("File access denied. Restart app.", "from-bot");
    return;
  }

  if (file.type !== "application/pdf") return;

  filePreview.classList.remove("hidden");

  filePreview.innerHTML = `
    <div class="pdf-icon">📄</div>
    <div class="pdf-name">${file.name}</div>
    <div class="pdf-remove">✕</div>
  `;

  const result = await window.docs.extractPdf(file.path);

  let extractedText = "";

  if (typeof result.text === "string") {
    extractedText = result.text;
  }
  else if (result.text && typeof result.text.text === "string") {
    extractedText = result.text.text;
  }

  console.log("📄 EXTRACTED PDF TEXT (chars):", extractedText.length);

  if (result.error || !extractedText) {

    appendMessage("PDF reading failed.", "from-bot");
    filePreview.classList.add("hidden");
    return;

  }

  attachedDocuments.push({
    name: file.name,
    text: extractedText
  });

  filePreview.querySelector(".pdf-remove").onclick = () => {

    attachedDocuments = attachedDocuments.filter(doc => doc.name !== file.name);
    fileInput.value = "";
    filePreview.classList.add("hidden");

  };

});

// ================= VOSK SPEECH =================

// Final speech text is buffered briefly, then submitted automatically. Keep the
// debounce timing stable until voice-state coordination is introduced.
// Guard against double-binding handlers in case of hot reloads.
if (window.speech && !window._speechHandlersBound) {
  window._speechHandlersBound = true;

  window.speech.onText((text) => {

  console.log("🎤 Renderer received:", text);

  if (speechTimeout) clearTimeout(speechTimeout);

  speechBuffer = text;

  promptInput.value = speechBuffer;

  promptInput.style.height = "auto";
  promptInput.style.height = Math.min(promptInput.scrollHeight, 120) + "px";

  speechTimeout = setTimeout(() => {

    const message = speechBuffer.trim();

    if (message.length > 0) {
      sendMessage(message);
    }

    speechBuffer = "";

  }, 600);

  });

  // Update UI state solely from main's speech-state events
  window.speech.onState((state) => {
    if (state === "listening") {
      isListening = true;
      micBtn.classList.add("listening");
      micWave.classList.remove("hidden");
    } else {
      isListening = false;
      micBtn.classList.remove("listening");
      micWave.classList.add("hidden");
    }
  });

  window.speech.onWakeWordDetected((wakeWord) => {
    console.log("Wake word detected:", wakeWord);
  });

}

// ================= SPEECH STATE SYNC =================
// Speech state handlers are bound above when _speechHandlersBound is set.

if (window.api && window.api.onTTSComplete) {
  window.api.onTTSComplete((result) => {
    console.log("TTS complete:", result);
  });
}

// ================= MIC VISUALIZER =================
async function bindMicWave() {

  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });

  const audioCtx = new AudioContext();
  const analyser = audioCtx.createAnalyser();
  const source = audioCtx.createMediaStreamSource(stream);

  analyser.fftSize = 256;

  source.connect(analyser);

  const data = new Uint8Array(analyser.frequencyBinCount);

  function animate() {

    analyser.getByteFrequencyData(data);

    const volume = Math.max(...data);

    micWave.style.opacity = Math.min(1, volume / 60);

    requestAnimationFrame(animate);

  }

  animate();

}

bindMicWave();
