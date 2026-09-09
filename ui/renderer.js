// ================= DOM ELEMENTS =================
const chatArea = document.getElementById("chatArea");
const promptInput = document.getElementById("prompt");
const sendBtn = document.getElementById("send");
const logoIcon = document.getElementById("logoIcon");
const micBtn = document.getElementById("micBtn");
const micWave = document.getElementById("micWave");

// ================= SYSTEM PROMPT =================
const SYSTEM_PROMPT = {
  role: "system",
  content: "You are a helpful AI assistant. Reply ONLY to the user's last message. Do not summarize unless explicitly asked.",
};

// ================= SUBMISSION STATE =================
const SUBMISSION_STATES = Object.freeze({
  IDLE: "idle",
  VOICE_LISTENING: "voice-listening",
  VOICE_FINALIZING: "voice-finalizing",
  SUBMITTING: "submitting",
  AWAITING_RESPONSE: "awaiting-response",
  RESETTING: "resetting",
});

const VOICE_AUTOSEND_DELAY_MS = 600;
const ACCEPTED_ID_TTL_MS = 10 * 60 * 1000;
const ACCEPTED_ID_LIMIT = 500;

let submissionState = SUBMISSION_STATES.IDLE;
let inFlightSubmission = null;
let composerRevision = 0;
let composerOwner = null;
let attachedDocuments = [];
let conversationHistory = [];
let autoReadResponsesEnabled = false;
let isListening = false;
let activeSpeechSessionId = "";
let localSpeechSessionCounter = 0;
let localTranscriptCounter = 0;
let micWaveStop = null;

const acceptedSubmissionIds = new Map();
const consumedVoiceTranscriptKeys = new Set();
const pendingVoiceTimers = new Map();
const speechUnsubscribers = [];
const MAX_HISTORY = 10;

function nowMs() {
  return Date.now();
}

function pruneAcceptedSubmissionIds() {
  const now = nowMs();
  for (const [id, expiresAt] of acceptedSubmissionIds) {
    if (expiresAt <= now) acceptedSubmissionIds.delete(id);
  }

  while (acceptedSubmissionIds.size > ACCEPTED_ID_LIMIT) {
    const oldest = acceptedSubmissionIds.keys().next().value;
    if (!oldest) break;
    acceptedSubmissionIds.delete(oldest);
  }
}

function rememberSubmissionId(id) {
  pruneAcceptedSubmissionIds();
  acceptedSubmissionIds.set(id, nowMs() + ACCEPTED_ID_TTL_MS);
  pruneAcceptedSubmissionIds();
}

function sanitizeTextForLog(value, maxLength = 240) {
  return String(value || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_\-]{8,}\b/g, "sk-[redacted]")
    .replace(/\bPHASE\d*_[A-Z0-9_]*SECRET[A-Z0-9_]*\b/g, "[redacted]")
    .replace(/[A-Z]:\\[^\s"'<>]+/gi, "[path]")
    .trim()
    .slice(0, maxLength);
}

function safeErrorMetadata(error, metadata = {}) {
  return {
    component: metadata.component || "renderer",
    operation: metadata.operation || "unknown",
    source: metadata.source || undefined,
    state: submissionState,
    name: sanitizeTextForLog(error?.name || "Error", 80) || "Error",
    code: sanitizeTextForLog(error?.code || "", 80) || undefined,
    message: sanitizeTextForLog(error?.message || "Operation failed."),
    speechSessionId: sanitizeTextForLog(metadata.speechSessionId || "", 120) || undefined,
    transcriptId: sanitizeTextForLog(metadata.transcriptId || "", 120) || undefined,
  };
}

function setSubmissionState(nextState) {
  submissionState = nextState;
}

function generateId(prefix) {
  if (window.crypto?.randomUUID) {
    return `${prefix}-${window.crypto.randomUUID()}`;
  }

  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function normalizeSubmissionText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function hasMeaningfulText(value) {
  const text = normalizeSubmissionText(value);
  if (!text) return false;
  return /[\p{L}\p{N}]/u.test(text);
}

function setComposerValue(value, owner = null) {
  promptInput.value = String(value || "");
  composerRevision += 1;
  composerOwner = owner ? { ...owner, revision: composerRevision } : null;
  resizePrompt();
  return composerRevision;
}

function markUserComposerEdit() {
  composerRevision += 1;
  composerOwner = {
    source: "user",
    revision: composerRevision,
  };
}

function clearComposerIfRevision(revision) {
  if (revision !== undefined && revision !== null && composerRevision !== revision) {
    return false;
  }

  promptInput.value = "";
  composerRevision += 1;
  composerOwner = null;
  resizePrompt();
  return true;
}

function setSendBusy(isBusy) {
  if (sendBtn) sendBtn.disabled = Boolean(isBusy);
}

function setBotThinking(isThinking) {
  const eyes = document.querySelectorAll(".eye-left, .eye-right");
  const sensor = document.querySelector(".sensor-light");

  if (isThinking) {
    logoIcon.classList.add("thinking");
    eyes.forEach((eye) => { eye.style.fill = "#ffd600"; });
    if (sensor) sensor.style.animationDuration = "0.5s";
  } else {
    logoIcon.classList.remove("thinking");
    eyes.forEach((eye) => { eye.style.fill = "#4fc3f7"; });
    if (sensor) sensor.style.animationDuration = "2s";
  }
}

function resizePrompt() {
  if (!promptInput) return;
  promptInput.style.height = "auto";
  promptInput.style.height = `${Math.min(promptInput.scrollHeight, 120)}px`;
}

function canAcceptSubmission() {
  return !inFlightSubmission && (
    submissionState === SUBMISSION_STATES.IDLE ||
    submissionState === SUBMISSION_STATES.VOICE_LISTENING ||
    submissionState === SUBMISSION_STATES.VOICE_FINALIZING
  );
}

function clearAttachmentPreview() {
  attachedDocuments = [];
  if (fileInput) fileInput.value = "";
  if (filePreview) {
    filePreview.innerHTML = "";
    filePreview.classList.add("hidden");
  }
}

function resetComposer(options = {}) {
  clearComposerIfRevision(options.revision);
  clearAttachmentPreview();
}

function getAttachmentSnapshot() {
  return attachedDocuments.map((document) => {
    const text = typeof document.text === "string" ? document.text : "";

    return {
      name: document.name || "",
      path: document.path || "",
      type: document.type || "",
      size: Number.isFinite(document.size) ? document.size : null,
      text,
      textLength: text.length,
      pageCount: Number.isFinite(Number(document.pageCount)) ? Number(document.pageCount) : null,
      wasOcrUsed: Boolean(document.wasOcrUsed),
      wasTruncated: Boolean(document.wasTruncated),
      truncationReason: document.truncationReason || null,
    };
  });
}

function getDocumentText(documents = attachedDocuments) {
  return documents
    .map((document) => (typeof document.text === "string" ? document.text : ""))
    .join("\n\n---\n\n")
    .trim();
}

function appendMessage(text, className) {
  const msg = document.createElement("div");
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

function clearChatArea() {
  const welcome = chatArea.querySelector(".welcome");
  chatArea.innerHTML = "";
  if (welcome) chatArea.appendChild(welcome);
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
    "read your last response",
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
    "read the uploaded pdf",
  ].includes(command);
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
    .find((entry) => entry.role === "assistant");

  return lastAssistantEntry?.content || "";
}

async function persistConversation(userContent, assistantContent) {
  if (!window.workspace || !window.megabotWorkspace) return;

  try {
    let chatId = window.megabotWorkspace.getActiveChatId();
    if (!chatId) {
      const created = await window.megabotWorkspace.createNewChat();
      chatId = created?.id || window.megabotWorkspace.getActiveChatId();
    }

    if (chatId) {
      await window.workspace.addMessage(chatId, "user", userContent);
      await window.workspace.addMessage(chatId, "assistant", assistantContent);
      await window.megabotWorkspace.refreshChatHistory();
    }
  } catch (err) {
    console.error("Workspace message persistence failed", safeErrorMetadata(err, {
      operation: "workspace-add-message",
    }));
  }
}

function buildSubmissionMetadata(options) {
  const source = options.source || "automation-ui";
  const id = options.submissionId || generateId(source);

  return {
    id,
    source,
    speechSessionId: options.speechSessionId || "",
    transcriptId: options.transcriptId || "",
    createdAt: options.createdAt || Date.now(),
  };
}

function buildSubmissionSnapshot(options = {}) {
  const source = options.source || "automation-ui";
  const explicitText = options.text !== undefined && options.text !== null;
  const text = normalizeSubmissionText(explicitText ? options.text : promptInput.value);
  const attachmentSnapshot = getAttachmentSnapshot();
  const revision = Number.isFinite(Number(options.composerRevision))
    ? Number(options.composerRevision)
    : composerRevision;
  const submission = buildSubmissionMetadata(options);

  return {
    text,
    userContent: text || "Describe the attached document.",
    attachments: attachmentSnapshot,
    conversation: [
      SYSTEM_PROMPT,
      ...conversationHistory,
      {
        role: "user",
        content: text || "Describe the attached document.",
      },
    ],
    revision,
    source,
    submission,
    voiceTranscriptKey: options.voiceTranscriptKey || "",
  };
}

function rejectSubmission(reason, metadata = {}) {
  console.log("Submission ignored", {
    reason,
    source: metadata.source || "",
    state: submissionState,
    speechSessionId: metadata.speechSessionId || "",
    transcriptId: metadata.transcriptId || "",
  });
  return { accepted: false, reason };
}

async function submitMessage(options = {}) {
  const snapshot = buildSubmissionSnapshot(options);

  if (!hasMeaningfulText(snapshot.text) && snapshot.attachments.length === 0) {
    return rejectSubmission("empty", snapshot.submission);
  }

  if (!canAcceptSubmission()) {
    return rejectSubmission("busy", snapshot.submission);
  }

  pruneAcceptedSubmissionIds();
  if (acceptedSubmissionIds.has(snapshot.submission.id)) {
    return rejectSubmission("duplicate-submission-id", snapshot.submission);
  }

  if (snapshot.voiceTranscriptKey) {
    if (consumedVoiceTranscriptKeys.has(snapshot.voiceTranscriptKey)) {
      return rejectSubmission("duplicate-voice-transcript", snapshot.submission);
    }
    consumedVoiceTranscriptKeys.add(snapshot.voiceTranscriptKey);
  }

  rememberSubmissionId(snapshot.submission.id);
  inFlightSubmission = snapshot;
  setSubmissionState(SUBMISSION_STATES.SUBMITTING);
  setSendBusy(true);

  clearComposerIfRevision(snapshot.revision);
  clearAttachmentPreview();
  appendMessage(snapshot.text || "Attached document(s)", "from-user");

  if (isReadLastResponseCommand(snapshot.text)) {
    speakText(getLastAssistantMessageText());
    inFlightSubmission = null;
    setSendBusy(false);
    setSubmissionState(isListening ? SUBMISSION_STATES.VOICE_LISTENING : SUBMISSION_STATES.IDLE);
    return { accepted: true, localCommand: true };
  }

  if (isReadPdfCommand(snapshot.text)) {
    const documentText = getDocumentText(snapshot.attachments);
    if (documentText) {
      speakText(documentText);
    } else {
      appendMessage("No PDF is currently loaded.", "from-bot");
    }
    inFlightSubmission = null;
    setSendBusy(false);
    setSubmissionState(isListening ? SUBMISSION_STATES.VOICE_LISTENING : SUBMISSION_STATES.IDLE);
    return { accepted: true, localCommand: true };
  }

  const attachmentLog = snapshot.attachments.map((attachment) => ({
    name: attachment.name,
    type: attachment.type,
    size: attachment.size,
    textLength: attachment.textLength,
  }));
  const pdfChars = snapshot.attachments.reduce((total, attachment) => (
    total + (Number.isFinite(attachment.textLength) ? attachment.textLength : 0)
  ), 0);

  console.log("Submission accepted", {
    source: snapshot.source,
    submissionId: snapshot.submission.id,
    speechSessionId: snapshot.submission.speechSessionId || "",
    transcriptId: snapshot.submission.transcriptId || "",
    textLength: snapshot.text.length,
    attachmentCount: snapshot.attachments.length,
    pdfChars,
  });
  console.log("Attachment prepared", attachmentLog);

  setSubmissionState(SUBMISSION_STATES.AWAITING_RESPONSE);
  setBotThinking(true);

  try {
    const response = await window.api.queryAI({
      conversation: snapshot.conversation,
      attachments: snapshot.attachments,
      submission: snapshot.submission,
    });

    setBotThinking(false);

    if (response?.error) {
      appendMessage(response.error, "from-bot");
      return { accepted: true, response };
    }

    const assistantText = response?.text || "";
    appendMessage(assistantText, "from-bot");

    if (autoReadResponsesEnabled) {
      speakText(assistantText);
    }

    conversationHistory.push({
      role: "user",
      content: snapshot.userContent,
    });
    conversationHistory.push({
      role: "assistant",
      content: assistantText,
    });
    conversationHistory = conversationHistory.slice(-MAX_HISTORY);

    await persistConversation(snapshot.userContent, assistantText);
    return { accepted: true, response };
  } catch (err) {
    console.error("AI request failed", safeErrorMetadata(err, {
      operation: "query-ai",
      source: snapshot.source,
      speechSessionId: snapshot.submission.speechSessionId,
      transcriptId: snapshot.submission.transcriptId,
    }));
    setBotThinking(false);
    appendMessage("System Error: Could not connect to AI.", "from-bot");
    return {
      accepted: true,
      error: "AI_REQUEST_FAILED",
    };
  } finally {
    inFlightSubmission = null;
    setSendBusy(false);
    setSubmissionState(isListening ? SUBMISSION_STATES.VOICE_LISTENING : SUBMISSION_STATES.IDLE);
  }
}

async function sendMessage(text = null) {
  return submitMessage({
    text,
    source: "automation-ui",
  });
}

// ================= TTS SETTINGS =================
async function loadTTSSettings() {
  if (!window.settings) return;

  try {
    const settings = await window.settings.get();
    autoReadResponsesEnabled = Boolean(settings.auto_read_responses);
  } catch (err) {
    console.error("Settings load failed", safeErrorMetadata(err, {
      operation: "load-tts-settings",
    }));
  }
}

loadTTSSettings();

window.addEventListener("megabot-settings-saved", (event) => {
  autoReadResponsesEnabled = Boolean(event.detail?.auto_read_responses);
});

// ================= VOICE LIFECYCLE =================
function nextLocalSpeechSessionId() {
  localSpeechSessionCounter = (localSpeechSessionCounter % 999999) + 1;
  return `renderer-speech-${String(localSpeechSessionCounter).padStart(6, "0")}`;
}

function nextLocalTranscriptId() {
  localTranscriptCounter = (localTranscriptCounter % 999999) + 1;
  return `renderer-transcript-${String(localTranscriptCounter).padStart(6, "0")}`;
}

function voiceTranscriptKey(event) {
  return `${event.speechSessionId || ""}:${event.transcriptId || ""}`;
}

function cancelVoiceTimer(key) {
  const timer = pendingVoiceTimers.get(key);
  if (!timer) return false;
  clearTimeout(timer);
  pendingVoiceTimers.delete(key);
  return true;
}

function cancelAllVoiceTimers() {
  for (const key of pendingVoiceTimers.keys()) {
    cancelVoiceTimer(key);
  }
}

function invalidateVoiceSession(reason = "stopped") {
  cancelAllVoiceTimers();
  if (
    !inFlightSubmission &&
    composerOwner?.source &&
    String(composerOwner.source).startsWith("voice")
  ) {
    clearComposerIfRevision(composerOwner.revision);
  }
  activeSpeechSessionId = "";
  isListening = false;
  stopMicWave();
  micBtn?.classList.remove("listening");
  micWave?.classList.add("hidden");
  if (!inFlightSubmission) {
    setSubmissionState(SUBMISSION_STATES.IDLE);
  }
  console.log("Voice session invalidated", {
    reason,
    state: submissionState,
  });
}

function activateVoiceSession(speechSessionId) {
  if (activeSpeechSessionId && speechSessionId && speechSessionId !== activeSpeechSessionId) {
    cancelAllVoiceTimers();
  }
  activeSpeechSessionId = speechSessionId || activeSpeechSessionId || nextLocalSpeechSessionId();
  isListening = true;
  if (!inFlightSubmission) {
    setSubmissionState(SUBMISSION_STATES.VOICE_LISTENING);
  }
  micBtn?.classList.add("listening");
  micWave?.classList.remove("hidden");
  startMicWave();
}

function normalizeSpeechEvent(event) {
  if (event && typeof event === "object") {
    return {
      text: String(event.text || ""),
      isFinal: event.isFinal !== false,
      speechSessionId: String(event.speechSessionId || activeSpeechSessionId || ""),
      transcriptId: String(event.transcriptId || nextLocalTranscriptId()),
      createdAt: Number.isFinite(Number(event.createdAt)) ? Number(event.createdAt) : Date.now(),
    };
  }

  return {
    text: String(event || ""),
    isFinal: true,
    speechSessionId: activeSpeechSessionId || nextLocalSpeechSessionId(),
    transcriptId: nextLocalTranscriptId(),
    createdAt: Date.now(),
  };
}

function isCurrentSpeechEvent(event) {
  return Boolean(
    event.speechSessionId &&
    activeSpeechSessionId &&
    event.speechSessionId === activeSpeechSessionId &&
    isListening
  );
}

function handleInterimSpeech(event) {
  if (!isCurrentSpeechEvent(event) || inFlightSubmission) return;
  if (!event.text) return;

  setComposerValue(event.text, {
    source: "voice-interim",
    speechSessionId: event.speechSessionId,
    transcriptId: event.transcriptId,
  });
}

function handleFinalSpeech(event) {
  if (!isCurrentSpeechEvent(event)) {
    console.log("Ignoring stale final speech event", {
      speechSessionId: event.speechSessionId || "",
      transcriptId: event.transcriptId || "",
    });
    return;
  }

  const text = normalizeSubmissionText(event.text);
  if (!hasMeaningfulText(text)) {
    console.log("Ignoring empty final speech event", {
      speechSessionId: event.speechSessionId,
      transcriptId: event.transcriptId,
    });
    return;
  }

  const key = voiceTranscriptKey(event);
  if (pendingVoiceTimers.has(key) || consumedVoiceTranscriptKeys.has(key)) {
    console.log("Ignoring duplicate final speech event", {
      speechSessionId: event.speechSessionId,
      transcriptId: event.transcriptId,
    });
    return;
  }

  const revision = setComposerValue(text, {
    source: "voice-final",
    speechSessionId: event.speechSessionId,
    transcriptId: event.transcriptId,
  });

  setSubmissionState(SUBMISSION_STATES.VOICE_FINALIZING);
  const timer = setTimeout(() => {
    pendingVoiceTimers.delete(key);

    if (!isCurrentSpeechEvent(event)) {
      return;
    }

    if (composerRevision !== revision) {
      console.log("Voice final canceled by composer revision", {
        speechSessionId: event.speechSessionId,
        transcriptId: event.transcriptId,
      });
      return;
    }

    submitMessage({
      text,
      source: "voice-final",
      submissionId: `voice-${event.speechSessionId}-${event.transcriptId}`,
      speechSessionId: event.speechSessionId,
      transcriptId: event.transcriptId,
      createdAt: event.createdAt,
      composerRevision: revision,
      voiceTranscriptKey: key,
    });
  }, VOICE_AUTOSEND_DELAY_MS);

  pendingVoiceTimers.set(key, timer);
}

function handleSpeechText(event) {
  const speechEvent = normalizeSpeechEvent(event);
  console.log("Speech event received", {
    isFinal: speechEvent.isFinal,
    speechSessionId: speechEvent.speechSessionId,
    transcriptId: speechEvent.transcriptId,
    textLength: speechEvent.text.length,
  });

  if (speechEvent.isFinal) {
    handleFinalSpeech(speechEvent);
  } else {
    handleInterimSpeech(speechEvent);
  }
}

function handleSpeechState(payload) {
  const state = typeof payload === "string" ? payload : payload?.state;
  const speechSessionId = typeof payload === "object" ? payload.speechSessionId : "";

  if (state === "listening") {
    activateVoiceSession(speechSessionId);
    return;
  }

  invalidateVoiceSession(state || "stopped");
}

async function toggleMic() {
  if (!window.speech || micBtn?.dataset.busy === "true") return;

  micBtn.dataset.busy = "true";

  try {
    const result = isListening
      ? await window.speech.stop()
      : await window.speech.start();

    if (!result && !isListening) {
      invalidateVoiceSession("start-failed");
      appendMessage("Voice input is unavailable. You can still type your message.", "from-bot");
    }
  } catch (err) {
    console.error("Speech control failed", safeErrorMetadata(err, {
      operation: isListening ? "speech-stop" : "speech-start",
      speechSessionId: activeSpeechSessionId,
    }));
    invalidateVoiceSession("control-error");
    appendMessage("Voice input is unavailable. You can still type your message.", "from-bot");
  } finally {
    setTimeout(() => {
      if (micBtn) micBtn.dataset.busy = "false";
    }, 300);
  }
}

function bindSpeechHandlers() {
  if (!window.speech || speechUnsubscribers.length > 0) return;

  speechUnsubscribers.push(window.speech.onText(handleSpeechText));
  speechUnsubscribers.push(window.speech.onState(handleSpeechState));
  speechUnsubscribers.push(window.speech.onWakeWordDetected(() => {
    console.log("Wake word detected", {
      state: submissionState,
      isListening,
    });
  }));
}

function cleanupSpeechHandlers(reason = "cleanup") {
  invalidateVoiceSession(reason);
  while (speechUnsubscribers.length) {
    const unsubscribe = speechUnsubscribers.pop();
    try {
      unsubscribe?.();
    } catch (err) {
      console.error("Speech listener cleanup failed", safeErrorMetadata(err, {
        operation: "speech-listener-cleanup",
      }));
    }
  }
}

// ================= MIC VISUALIZER =================
async function startMicWave() {
  if (micWaveStop || !navigator.mediaDevices?.getUserMedia) return;

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const AudioContextImpl = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextImpl) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }

    const audioCtx = new AudioContextImpl();
    const analyser = audioCtx.createAnalyser();
    const source = audioCtx.createMediaStreamSource(stream);
    let running = true;

    source.connect(analyser);
    analyser.fftSize = 256;
    const data = new Uint8Array(analyser.frequencyBinCount);

    function animate() {
      if (!running) return;
      analyser.getByteFrequencyData(data);
      const volume = Math.max(...data);
      micWave.style.opacity = Math.min(1, volume / 60);
      requestAnimationFrame(animate);
    }

    micWaveStop = () => {
      running = false;
      stream.getTracks().forEach((track) => track.stop());
      try {
        audioCtx.close();
      } catch {}
      micWaveStop = null;
    };

    animate();
  } catch (err) {
    console.warn("Microphone visualizer unavailable", safeErrorMetadata(err, {
      operation: "mic-visualizer",
      speechSessionId: activeSpeechSessionId,
    }));
    stopMicWave();
  }
}

function stopMicWave() {
  if (!micWaveStop) return;
  micWaveStop();
  if (micWave) micWave.style.opacity = "";
}

// ================= EVENTS =================
window.addEventListener("megabot-chat-opened", (event) => {
  renderChatMessages(event.detail?.messages || []);
});

window.addEventListener("megabot-chat-cleared", () => {
  clearChatArea();
  conversationHistory = [];
});

window.addEventListener("megabot-workspace-logout", () => {
  cleanupSpeechHandlers("workspace-logout");
});

window.addEventListener("megabot-workspace-login", () => {
  bindSpeechHandlers();
});

window.addEventListener("beforeunload", () => {
  cleanupSpeechHandlers("beforeunload");
});

sendBtn.addEventListener("click", () => {
  submitMessage({
    source: "manual-click",
  });
});

promptInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    submitMessage({
      source: "manual-enter",
    });
  }
});

promptInput.addEventListener("input", () => {
  markUserComposerEdit();
  logoIcon.style.transform = "rotate(-8deg) scale(1.05)";
});

promptInput.addEventListener("blur", () => {
  logoIcon.style.transform = "rotate(0deg) scale(1)";
});

logoIcon.addEventListener("click", () => {
  logoIcon.animate(
    [
      { transform: "scale(1) translateY(0)" },
      { transform: "scale(1.2) translateY(-10px)", offset: 0.5 },
      { transform: "scale(1) translateY(0)" },
    ],
    {
      duration: 400,
      easing: "ease-out",
    },
  );
});

promptInput.addEventListener("input", resizePrompt);
micBtn?.addEventListener("click", toggleMic);
micBtn?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    toggleMic();
  }
});

// ================= ATTACH PDF =================
const attachBtn = document.getElementById("attachBtn");
const fileInput = document.getElementById("fileInput");
const filePreview = document.getElementById("filePreview");

attachBtn.addEventListener("click", async () => {
  clearAttachmentPreview();

  const selected = await window.docs.selectDocument();
  if (!selected || selected.canceled) return;
  if (selected.error) {
    appendMessage(selected.message || "PDF selection failed.", "from-bot");
    return;
  }

  filePreview.classList.remove("hidden");
  filePreview.innerHTML = `
    <div class="pdf-icon">PDF</div>
    <div class="pdf-name"></div>
    <div class="pdf-remove">x</div>
  `;
  const nameEl = filePreview.querySelector(".pdf-name");
  if (nameEl) nameEl.textContent = selected.name || "Selected PDF";

  const result = await window.docs.extractSelectedDocument({
    selectionToken: selected.selectionToken,
    expectedType: selected.type,
    chatId: window.megabotWorkspace?.getActiveChatId?.() || null,
  });

  const extractedText = typeof result.text === "string" ? result.text : "";
  console.log("PDF extraction complete", {
    textLength: extractedText.length,
  });

  if (result.error || !extractedText) {
    appendMessage(result.message || "PDF reading failed.", "from-bot");
    clearAttachmentPreview();
    return;
  }

  attachedDocuments = [{
    name: result.name || selected.name,
    path: "",
    type: result.type || selected.type,
    size: result.size || selected.size,
    text: extractedText,
    textLength: extractedText.length,
    pageCount: result.pageCount || null,
    wasOcrUsed: Boolean(result.wasOcrUsed),
    wasTruncated: Boolean(result.wasTruncated),
    truncationReason: result.truncationReason || null,
  }];

  const removeBtn = filePreview.querySelector(".pdf-remove");
  if (removeBtn) {
    removeBtn.onclick = () => {
      clearAttachmentPreview();
    };
  }
});

// ================= TTS COMPLETION =================
if (window.api?.onTTSComplete) {
  window.api.onTTSComplete((result) => {
    console.log("TTS complete", {
      status: result?.status || (result?.error ? "error" : "unknown"),
      code: result?.code || "",
    });
  });
}

bindSpeechHandlers();

if (new URLSearchParams(window.location.search).has("phase5Harness")) {
  window.megabotVoiceDiagnostics = () => ({
    submissionState,
    inFlight: Boolean(inFlightSubmission),
    composerRevision,
    composerValue: promptInput.value,
    composerOwner,
    activeSpeechSessionId,
    pendingVoiceTimers: pendingVoiceTimers.size,
    acceptedSubmissionCount: acceptedSubmissionIds.size,
    consumedVoiceTranscriptCount: consumedVoiceTranscriptKeys.size,
    speechListenerCount: speechUnsubscribers.length,
    isListening,
    sendDisabled: Boolean(sendBtn.disabled),
  });

  window.megabotSubmitForHarness = (options = {}) => submitMessage(options);
}
