// ===================== CORE MODULES =====================
const { app, BrowserWindow, ipcMain, Notification, session, shell } = require("electron");
const path = require("path");
const fs = require("fs");

// ===================== SERVICES =====================
const { extractPdfText } = require("./services/documentProcessor");
const { queryOllama } = require("./services/ollamaService");
const ollamaManager = require("./services/ollamaManager");
const { queryOpenAI } = require("./services/openaiService");
const fileAssistant = require("./services/fileAssistant");
const desktopAutomation = require("./services/desktopAutomation");
const productivityAssistant = require("./services/productivityAssistant");
const workspaceService = require("./services/workspaceService");
const memoryService = require("./services/memoryService");

// Observability: log manager lifecycle events (log-only)
try {
  if (ollamaManager && typeof ollamaManager.on === 'function') {
    ollamaManager.on('starting', () => console.log('[OllamaManager] starting'));
    ollamaManager.on('healthy', () => console.log('[OllamaManager] healthy'));
    ollamaManager.on('unhealthy', (info) => console.log('[OllamaManager] unhealthy', info));
    ollamaManager.on('stopped', (info) => console.log('[OllamaManager] stopped', info));
    ollamaManager.on('not-installed', () => console.log('[OllamaManager] not-installed'));
    ollamaManager.on('unrecoverable', (info) => console.log('[OllamaManager] unrecoverable', info));
    ollamaManager.on('error', (err) => console.error('[OllamaManager] error', err));
  }
} catch (e) {
  console.error('Failed to attach OllamaManager listeners', e);
}

const memory = require("./services/memoryBridge");
const documents = require("./services/documentBridge");
const tts = require("./services/ttsBridge");
const wakeWordService = require("./services/wakeWordService");
const {
  startSpeechRecognition,
  stopSpeechRecognition
} = require("./services/speechBridge");

// ===================== GLOBALS =====================
let mainWindow = null;
let reminderWatcher = null;

// Runtime backend selection is initialized once during app startup from
// settings/env. Keep these globals stable because IPC handlers read them later.
let aiBackend = "none";
let ollamaModel = "llama3.2:3b";
let openaiKey = null;
let currentSettings = {};
let requestCounter = 0;

const OLLAMA_QUERY_TIMEOUT_MS = positiveIntFromEnv("OLLAMA_QUERY_TIMEOUT_MS", 30000);
const OPENAI_QUERY_TIMEOUT_MS = positiveIntFromEnv("OPENAI_QUERY_TIMEOUT_MS", 45000);

// OllamaManager handles installation, startup, health and recovery.

function positiveIntFromEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function nextRequestId() {
  requestCounter = (requestCounter % 999999) + 1;
  return `REQ-${String(requestCounter).padStart(3, "0")}`;
}

function logRequest(requestId, ...args) {
  console.log(`[${requestId}]`, ...args);
}

function isTimeoutError(err) {
  return err?.code === "QUERY_TIMEOUT" || err?.name === "AbortError";
}

// ===================== RUNTIME STATE =====================
// Phase 9A: explicit internal assistant states. Renderer compatibility is kept
// by continuing to emit only the existing speech-state values it understands.
const ASSISTANT_STATES = Object.freeze({
  IDLE: "idle",
  LISTENING: "listening",
  PROCESSING: "processing",
  SPEAKING: "speaking",
  PAUSED: "paused",
  ERROR: "error"
});

let assistantState = ASSISTANT_STATES.IDLE;
let continuousMode = false;
let wakeWordMode = false;
let wakeWordArmed = false;
const WAKE_WORD = "hey megabot";
const WAKE_COOLDOWN_MS = 5000;
let lastWakeDetectedAt = 0;
// Track last recognized speech to prevent duplicate triggers
let lastRecognized = { text: "", ts: 0 };
// Prevent concurrent start attempts
let speechStartInProgress = false;

function setAssistantState(nextState, reason = "") {
  if (!Object.values(ASSISTANT_STATES).includes(nextState)) {
    console.warn("Unknown assistant state:", nextState);
    return assistantState;
  }

  if (assistantState !== nextState) {
    console.log(
      `Assistant state: ${assistantState} -> ${nextState}` +
      (reason ? ` (${reason})` : "")
    );
  }

  assistantState = nextState;
  return assistantState;
}

function sendSpeechStateToRenderer(state) {
  if (mainWindow) {
    mainWindow.webContents.send("speech-state", state);
  }
}

function stopListeningForState(reason) {
  if (assistantState !== ASSISTANT_STATES.LISTENING) return false;

  stopSpeechRecognition();
  setAssistantState(ASSISTANT_STATES.PAUSED, reason);
  sendSpeechStateToRenderer("stopped");

  return true;
}

function canRunWakeDetection() {
  return (
    wakeWordMode &&
    assistantState === ASSISTANT_STATES.IDLE &&
    !speechStartInProgress
  );
}

function pauseWakeDetection() {
  if (!wakeWordMode) return false;
  return wakeWordService.pause();
}

function resumeWakeDetection() {
  if (!canRunWakeDetection()) return false;
  return wakeWordService.resume();
}

function finishTransientState(state, reason) {
  if (assistantState === state) {
    setAssistantState(ASSISTANT_STATES.IDLE, reason);
    resumeWakeDetection();
  }
}

function normalizeSpeechText(text) {
  return String(text || "").trim();
}

function stripWakeWord(text) {
  return normalizeSpeechText(text)
    .replace(/\bhey\s+mega\s*bot\b/i, "")
    .trim();
}

function sendSpeechTextToRenderer(text) {
  if (!mainWindow) return;

  mainWindow.webContents.send("speech-text", text);
  sendSpeechStateToRenderer("listening");
}

function handleRecognizedSpeech(text) {
  if (assistantState !== ASSISTANT_STATES.LISTENING) {
    console.log("Ignoring speech text while assistant state is:", assistantState);
    return;
  }

  const spokenText = normalizeSpeechText(text);
  if (!spokenText) return;

  // Deduplicate repeated final events (same text within 2s)
  const now = Date.now();
  if (spokenText === lastRecognized.text && now - lastRecognized.ts < 2000) {
    console.log("Ignoring duplicate recognized speech:", spokenText);
    return;
  }
  lastRecognized = { text: spokenText, ts: now };

  const command = wakeWordMode ? stripWakeWord(spokenText) : spokenText;
  sendSpeechTextToRenderer(command || spokenText);

  if (wakeWordMode) {
    wakeWordArmed = false;
  }
}

async function startListeningInternal(reason) {
  if (
    assistantState === ASSISTANT_STATES.PROCESSING ||
    assistantState === ASSISTANT_STATES.SPEAKING
  ) {
    console.log("Speech start ignored while assistant is busy:", assistantState);
    sendSpeechStateToRenderer("stopped");
    return false;
  }

  pauseWakeDetection();

  // Prevent duplicate start requests
  if (assistantState === ASSISTANT_STATES.LISTENING || speechStartInProgress) {
    console.log("Start ignored: already listening or starting");
    return true;
  }

  speechStartInProgress = true;
  // Attempt to start recognition and only mark listening if successful
  try {
    const started = await startSpeechRecognition(handleRecognizedSpeech);
    if (!started) {
      console.log("Speech recognition failed to start");
      setAssistantState(ASSISTANT_STATES.IDLE, reason);
      sendSpeechStateToRenderer("stopped");
      resumeWakeDetection();
      return false;
    }
  } catch (e) {
    console.error("Error starting speech recognition:", e?.message || e);
    setAssistantState(ASSISTANT_STATES.IDLE, reason);
    sendSpeechStateToRenderer("stopped");
    resumeWakeDetection();
    return false;
  } finally {
    speechStartInProgress = false;
  }

  setAssistantState(ASSISTANT_STATES.LISTENING, reason);
  sendSpeechStateToRenderer("listening");
  return true;
}

function handleWakeWordDetected(wakeText) {
  if (!wakeWordMode) return;

  if (
    assistantState !== ASSISTANT_STATES.IDLE ||
    speechStartInProgress
  ) {
    console.log("[WAKE] Cooldown");
    return;
  }

  const now = Date.now();
  if (now - lastWakeDetectedAt < WAKE_COOLDOWN_MS) {
    console.log("[WAKE] Cooldown");
    return;
  }

  lastWakeDetectedAt = now;
  pauseWakeDetection();

  if (mainWindow) {
    mainWindow.webContents.send("wake-word-detected", wakeText || WAKE_WORD);
  }

  startListeningInternal("wake-detected").then((started) => {
    if (!started) {
      resumeWakeDetection();
    }
  });
}

function startWakeWordMode() {
  continuousMode = false;
  wakeWordMode = true;
  wakeWordArmed = false;
  if (!canRunWakeDetection()) return true;
  return wakeWordService.start(handleWakeWordDetected);
}

function stopWakeWordMode() {
  wakeWordMode = false;
  wakeWordArmed = false;
  return wakeWordService.stop();
}

// ===================== CREATE WINDOW =====================
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, "ui", "index.html"));

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

// ===================== SETTINGS =====================
function readSettings() {

  const userSettings = path.join(app.getPath("userData"), "settings.json");
  const localSettings = path.join(__dirname, "settings.json");
  const serviceSettings = path.join(__dirname, "services", "settings.json");

  try {

    if (fs.existsSync(userSettings)) {
      return JSON.parse(fs.readFileSync(userSettings, "utf8"));
    }

    if (fs.existsSync(serviceSettings)) {
      return JSON.parse(fs.readFileSync(serviceSettings, "utf8"));
    }

    if (fs.existsSync(localSettings)) {
      return JSON.parse(fs.readFileSync(localSettings, "utf8"));
    }

  } catch (e) {
    console.error("Settings read error:", e);
  }

  return {};
}

function resolveSettingsPath() {
  return path.join(app.getPath("userData"), "settings.json");
}

function applySettings(settings) {
  currentSettings = {
    use_ollama: Boolean(settings.use_ollama),
    ollama_model: settings.ollama_model || "llama3.2:3b",
    openai_api_key: settings.openai_api_key || "",
    auto_read_responses: Boolean(settings.auto_read_responses),
    wake_word_enabled: Boolean(settings.wake_word_enabled)
  };

  ollamaModel = currentSettings.ollama_model;
  openaiKey = currentSettings.openai_api_key || process.env.OPENAI_API_KEY || null;
  aiBackend = "none";

  if (currentSettings.use_ollama) {
    aiBackend = "ollama";
  } else if (openaiKey) {
    aiBackend = "openai";
  }

  if (currentSettings.wake_word_enabled) {
    startWakeWordMode();
  } else {
    stopWakeWordMode();
  }

  return currentSettings;
}

function saveSettings(settings) {
  const normalized = applySettings(settings);
  const settingsPath = resolveSettingsPath();

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(normalized, null, 2), "utf8");

  return normalized;
}

// ===================== CONTEXT CLEANER =====================
function cleanContext(chunks) {

  const seen = new Set();
  const cleaned = [];

  for (const chunk of chunks) {

    const trimmed = chunk.trim();

    if (!seen.has(trimmed) && trimmed.length > 40) {
      seen.add(trimmed);
      cleaned.push(trimmed);
    }

    if (cleaned.length >= 2) break;
  }

  return cleaned;
}

async function askAIForFileAssistant(conversation, requestId) {
  try {
    if (aiBackend === "ollama") {
      const status = await ollamaManager.health({ probe: false });

      if (status.healthy) {
        return await queryOllama(
          conversation,
          ollamaModel,
          { requestId: `${requestId}-FILES`, timeoutMs: OLLAMA_QUERY_TIMEOUT_MS }
        );
      }
    }

    if (aiBackend === "openai" && openaiKey) {
      return await queryOpenAI(
        conversation,
        openaiKey,
        { requestId: `${requestId}-FILES`, timeoutMs: OPENAI_QUERY_TIMEOUT_MS }
      );
    }
  } catch (err) {
    logRequest(requestId, "File Assistant AI fallback:", err?.message || err);
  }

  return null;
}

function notifyReminder(reminder) {
  const message = `Reminder: ${reminder.text}`;
  console.log("[PRODUCTIVITY]", message);

  try {
    if (Notification && Notification.isSupported()) {
      new Notification({
        title: "Megabot Reminder",
        body: reminder.text,
      }).show();
    }
  } catch (err) {
    console.log("[PRODUCTIVITY] Notification failed:", err?.message || err);
  }
}

// ===================== APP READY =====================
app.whenReady().then(async () => {

  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback) => {
      callback(permission === "media");
    }
  );

  applySettings(readSettings());

  try {
    await workspaceService.initWorkspace();
    console.log("Workspace layer initialized");
  } catch (err) {
    console.error("Workspace initialization failed:", err);
  }

  console.log("AI Backend:", aiBackend);

  // Start long-lived Python-backed services before the renderer begins sending
  // IPC requests. These bridges currently keep their own subprocess state.
  memory.startMemoryService();
  documents.startDocumentService();
  tts.startTTS();
  reminderWatcher = productivityAssistant.startReminderWatcher({
    notify: notifyReminder,
    speak: (text) => {
      if (currentSettings.auto_read_responses) {
        tts.speak(text);
      }
    },
  });

  createWindow();

  // ===== MODEL WARMUP via OllamaManager =====
  if (aiBackend === "ollama") {
    try {
      console.log("Ensuring Ollama is running via manager...");
      // Initialize manager (discovers binary)
      ollamaManager.init();

      // Try to ensure Ollama is running; allow manager to start it if missing.
      // Request the manager to wait for readiness at startup (blocking warmup).
      const ensured = await ollamaManager.ensureRunning({ startIfMissing: true, wait: true });

      if (ensured) {
        const warmupRequestId = `${nextRequestId()}-WARMUP`;
        console.log("Warming up AI model...");
        await queryOllama(
          [{ role: "user", content: "ping" }],
          ollamaModel,
          { requestId: warmupRequestId, timeoutMs: OLLAMA_QUERY_TIMEOUT_MS }
        );
        console.log("AI warm-up complete");
      } else {
        console.log("Ollama not running and manager cannot start it (not installed or failed)");
      }
    } catch (err) {
      console.log("Ollama ensure/start failed:", err);
    }
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// ===================== AI IPC =====================
// Renderer sends the visible conversation. Main enriches it with semantic
// memory and document excerpts, then calls the selected AI backend.
ipcMain.handle("query-ai", async (_, conversation) => {
  const requestId = nextRequestId();

  stopListeningForState("processing user request");
  setAssistantState(ASSISTANT_STATES.PROCESSING, "query-ai");
  logRequest(requestId, "Query received");

  console.log("🤖 query-ai handler triggered");

  try {

    const userMessage = conversation[conversation.length - 1].content;

    const automationResult = await desktopAutomation.handle(userMessage, {
      shell,
    });

    if (automationResult) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "desktop automation complete");
      logRequest(requestId, "Desktop Automation handled request");
      return automationResult;
    }

    const fileAssistantResult = await fileAssistant.handle(userMessage, {
      askAI: (fileConversation) =>
        askAIForFileAssistant(fileConversation, requestId),
      openPath: (targetPath) => shell.openPath(targetPath),
    });

    if (fileAssistantResult) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "file assistant complete");
      logRequest(requestId, "File Assistant handled request");
      return fileAssistantResult;
    }

    const productivityResult = await productivityAssistant.handle(userMessage, {
      askAI: (productivityConversation) =>
        askAIForFileAssistant(productivityConversation, requestId),
    });

    if (productivityResult) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "productivity complete");
      logRequest(requestId, "Productivity handled request");
      return productivityResult;
    }

    const currentUser = workspaceService.getCurrentUser();

    // ===== MEMORY COMMAND HANDLER =====
    const memoryCommandResult = await memoryService.handleCommand(userMessage, currentUser);
    if (memoryCommandResult) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "memory command complete");
      logRequest(requestId, "Memory command handled request");
      return memoryCommandResult;
    }

    // ===== MEMORY RETRIEVAL =====
    const relevantMemories = currentUser
      ? memoryService.searchMemory(currentUser.id, userMessage, 10)
      : [];
    const memoryContext = memoryService.formatContext(relevantMemories);

    console.log("Memory context:", memoryContext || "None");

    // ===== DOCUMENT SEARCH =====
    const docResult = await documents.searchDocs(userMessage);

    let docChunks = (docResult?.results || []).map(d =>
      `[SOURCE: ${d.source}]\n${d.text}`
    );

    console.log("Document result:", docChunks);

    const bestChunks = cleanContext(docChunks);
    const docContext = bestChunks.join("\n\n");

    // ===== SYSTEM PROMPT =====
    const systemPrompt = `
You are an AI assistant inside a desktop application.

The user can upload PDF documents.

If document excerpts appear below, they are text
retrieved from the user's uploaded PDFs.

Rules:

• These excerpts ARE the documents
• Use them to answer questions
• If multiple topics appear, explain each separately

USER MEMORY
${memoryContext || "None"}

DOCUMENT EXCERPTS
${docContext || "None"}
`;

    const enhancedConversation = [
      { role: "system", content: systemPrompt },
      ...conversation
    ];
    logRequest(requestId, "Sending request to AI backend:", aiBackend);

    console.log("🧠 Sending request to AI backend...");

    // ===== AI CALL =====
    let result = null;

    if (aiBackend === "ollama") {
      ollamaManager.recordRequestStart?.();

      try {
        if (ollamaManager.canUseBackend && !ollamaManager.canUseBackend()) {
          logRequest(requestId, "Ollama circuit open; skipping backend call");
          ollamaManager.recordRequestFailure?.({ countForCircuit: false });
        } else {
          // Probe current manager health (does a TCP check internally when probe=true)
          const probe = await ollamaManager.health({ probe: true });
          if (!probe.healthy) {
            logRequest(requestId, "Ollama not healthy; initiating background start via manager");
            // Initiate a background start but do not block the user request.
            await ollamaManager.ensureRunning({ startIfMissing: true, wait: false });
          }

          const status = await ollamaManager.health({ probe: false });
          if (status.healthy) {
            logRequest(requestId, "Sending to Ollama");
            result = await queryOllama(
              enhancedConversation,
              ollamaModel,
              { requestId, timeoutMs: OLLAMA_QUERY_TIMEOUT_MS }
            );

            if (result) {
              ollamaManager.recordRequestSuccess?.();
            } else {
              logRequest(requestId, "Ollama query failed; marking manager unhealthy");
              ollamaManager.recordRequestFailure?.();
              ollamaManager.markUnhealthy('query_failed');
            }
          } else {
            logRequest(requestId, "Ollama unavailable after health probe");
            ollamaManager.recordRequestFailure?.();
          }
        }

      } catch (e) {
        if (isTimeoutError(e)) {
          logRequest(requestId, `Ollama query timed out after ${OLLAMA_QUERY_TIMEOUT_MS}ms`);
          ollamaManager.recordRequestFailure?.({ timeout: true });
          ollamaManager.markUnhealthy('query_timeout');
        } else {
          logRequest(requestId, 'Ollama manager error at query time:', e);
          ollamaManager.recordRequestFailure?.();
          ollamaManager.markUnhealthy('query_error');
        }
      }
    }

    if (!result && aiBackend === "openai") {

      try {
        logRequest(requestId, "Sending to OpenAI");
        result = await queryOpenAI(
          enhancedConversation,
          openaiKey,
          { requestId, timeoutMs: OPENAI_QUERY_TIMEOUT_MS }
        );
      } catch (e) {
        if (isTimeoutError(e)) {
          logRequest(requestId, `OpenAI query timed out after ${OPENAI_QUERY_TIMEOUT_MS}ms`);
        } else {
          logRequest(requestId, "OpenAI query failed:", e);
        }
      }

    }

    if (!result) {
      logRequest(requestId, "Returning controlled backend unavailable error");
      finishTransientState(ASSISTANT_STATES.PROCESSING, "backend unavailable");
      return { error: "AI backend unavailable." };
    }

    console.log("✅ AI response received");

    logRequest(requestId, "Response received");

    // ===== AUTOMATIC MEMORY DETECTION =====
    if (currentUser) {
      memoryService.detectMemory(userMessage, currentUser.id);
    }

    finishTransientState(ASSISTANT_STATES.PROCESSING, "query-ai complete");
    logRequest(requestId, "Request complete");
    return result;

  } catch (err) {

    console.error(`[${requestId}] AI pipeline error:`, err);
    setAssistantState(ASSISTANT_STATES.ERROR, "query-ai failed");
    finishTransientState(ASSISTANT_STATES.ERROR, "query-ai error returned");

    return { error: "AI processing failed." };

  }

});

// ===================== PDF IPC =====================
// PDF upload has two paths by design: Node extracts text for the renderer, then
// the Python document service indexes the same file for later retrieval.
ipcMain.handle("extract-pdf", async (_, filePath) => {

  try {

    const text = await extractPdfText(filePath);

    await documents.ingestPdf(filePath);

    return { text };

  } catch (err) {

    console.error("PDF extraction failed:", err);

    return { error: "Failed to extract PDF text" };

  }

});

// ===================== WORKSPACE IPC =====================
ipcMain.handle("workspace-create-account", (_, payload) => workspaceService.createAccount(payload || {}));
ipcMain.handle("workspace-login", (_, payload) => workspaceService.login(payload || {}));
ipcMain.handle("workspace-logout", () => workspaceService.logout());
ipcMain.handle("workspace-get-current-user", () => workspaceService.getCurrentUser());
ipcMain.handle("workspace-get-remembered-username", () => workspaceService.getRememberedUsername());
ipcMain.handle("workspace-list-users", () => workspaceService.listUsers());
ipcMain.handle("workspace-update-profile", (_, payload) => workspaceService.updateProfile(payload || {}));
ipcMain.handle("workspace-change-password", (_, payload) => workspaceService.changePassword(payload || {}));
ipcMain.handle("workspace-delete-account", (_, payload) => workspaceService.deleteAccount(payload || {}));

ipcMain.handle("workspace-create-chat", (_, title) => workspaceService.createChat(title));
ipcMain.handle("workspace-list-chats", () => workspaceService.listChats());
ipcMain.handle("workspace-get-chat", (_, chatId) => workspaceService.getChat(chatId));
ipcMain.handle("workspace-rename-chat", (_, payload) =>
  workspaceService.renameChat(payload?.chatId, payload?.title)
);
ipcMain.handle("workspace-delete-chat", (_, chatId) => workspaceService.deleteChat(chatId));
ipcMain.handle("workspace-search-chats", (_, query) => workspaceService.searchChats(query));
ipcMain.handle("workspace-add-message", (_, payload) =>
  workspaceService.addMessage(payload?.chatId, payload?.role, payload?.content)
);

// ===================== SETTINGS IPC =====================
ipcMain.handle("get-settings", () => {
  return currentSettings;
});

ipcMain.handle("save-settings", (_, settings) => {
  try {
    return {
      settings: saveSettings(settings),
      aiBackend
    };
  } catch (err) {
    console.error("Settings save error:", err);
    return { error: "Failed to save settings" };
  }
});

ipcMain.handle("service-health", async () => {
  const ollama = await (ollamaManager && ollamaManager.health ? ollamaManager.health({ probe: false }) : { running: false, healthy: false });
  if (ollamaManager?.getDiagnostics) {
    ollama.diagnostics = ollamaManager.getDiagnostics();
  }

  return {
    memory: memory.health ? memory.health() : { running: false },
    documents: documents.health ? documents.health() : { running: false },
    assistantState,
    continuousMode,
    wakeWordMode,
    wakeWordListening: wakeWordService.isRunning(),
    aiBackend,
    ollama
  };
});

// ===================== SPEECH =====================
// Manual mic behavior is renderer-driven. Main only starts/stops recognition
// and relays speech-state/speech-text events back through preload listeners.
ipcMain.handle("speech-start", () => {

  return startListeningInternal("speech-start");

});

ipcMain.handle("speech-stop", () => {

  continuousMode = false;
  wakeWordArmed = false;
  stopSpeechRecognition();
  setAssistantState(ASSISTANT_STATES.IDLE, "speech-stop");

  sendSpeechStateToRenderer("stopped");
  resumeWakeDetection();

  return true;

});

// ===================== CONTINUOUS MODE =====================
ipcMain.handle("continuous-start", () => {
  continuousMode = true;
  stopWakeWordMode();
  wakeWordArmed = false;
  return startListeningInternal("continuous-start");
});

ipcMain.handle("continuous-stop", () => {
  continuousMode = false;
  wakeWordArmed = false;
  stopSpeechRecognition();
  setAssistantState(ASSISTANT_STATES.IDLE, "continuous-stop");
  sendSpeechStateToRenderer("stopped");
  return true;
});

// ===================== WAKE WORD MODE =====================
ipcMain.handle("wake-word-start", () => {
  return startWakeWordMode();
});

ipcMain.handle("wake-word-stop", () => {
  stopWakeWordMode();
  setAssistantState(ASSISTANT_STATES.IDLE, "wake-word-stop");
  return true;
});

// ================= TTS IPC =================
// Queue handoff with completion reporting from the Python TTS worker.
ipcMain.handle("speak-text", async (event, text) => {
  pauseWakeDetection();
  stopListeningForState("speaking response");
  setAssistantState(ASSISTANT_STATES.SPEAKING, "speak-text");
  const result = await tts.speak(text);
  finishTransientState(ASSISTANT_STATES.SPEAKING, "tts complete");

  if (mainWindow) {
    mainWindow.webContents.send("tts-complete", result);
  }

  if (continuousMode) {
    startListeningInternal("continuous-resume");
  } else {
    resumeWakeDetection();
  }

  return result;
});

// ===================== CLEAN SHUTDOWN =====================
app.on("before-quit", () => {

  console.log("Shutting down services...");

  try {
    if (reminderWatcher) {
      clearInterval(reminderWatcher);
      reminderWatcher = null;
    }
  } catch (e) {
    console.log("Reminder watcher shutdown error:", e);
  }

  try {
    stopWakeWordMode();
    stopSpeechRecognition();
  } catch (e) {
    console.log("Voice shutdown error:", e);
  }

  try {

    if (memory?.stopMemoryService) {
      console.log("🧠 Stopping memory service...");
      memory.stopMemoryService();
    }

  } catch (e) {
    console.log("Memory service shutdown error:", e);
  }

  try {

    if (documents?.stopDocumentService) {
      console.log("📄 Stopping document service...");
      documents.stopDocumentService();
    }

  } catch (e) {
    console.log("Document service shutdown error:", e);
  }

  try {
    if (ollamaManager && typeof ollamaManager.stop === 'function') {
      console.log("Stopping Ollama manager...");
      try { ollamaManager.stop(); } catch (e) { console.log('Error stopping manager:', e); }
    }
  } catch (e) {
    console.log("Error during Ollama manager shutdown:", e);
  }

});
