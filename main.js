// ===================== CORE MODULES =====================
const { app, BrowserWindow, dialog, ipcMain, Notification, safeStorage, session, shell } = require("electron");
const path = require("path");
const fs = require("fs");
const runtimeBootstrap = require("./services/runtimeBootstrap");

let runtimeConfig = null;
try {
  runtimeConfig = runtimeBootstrap.configureBeforeReady(app, process.argv, process.env);
} catch (err) {
  console.error("[Bootstrap] Runtime validation failed", {
    name: err?.name || "Error",
    message: String(err?.message || err)
      .replace(/[\r\n\t]+/g, " ")
      .slice(0, 240),
  });
  process.exit(1);
}

// ===================== SERVICES =====================
const { cleanupStaleOcrDirs, extractPdfContent, getOcrDiagnostics } = require("./services/documentProcessor");
const { queryOllama } = require("./services/ollamaService");
const ollamaManager = require("./services/ollamaManager");
const { queryOpenAI } = require("./services/openaiService");
const fileAssistant = require("./services/fileAssistant");
const desktopAutomation = require("./services/desktopAutomation");
const productivityAssistant = require("./services/productivityAssistant");
const workspaceService = require("./services/workspaceService");
const memoryService = require("./services/memoryService");
const browserSecurity = require("./services/browserSecurity");
const { CONTENT_SECURITY_POLICY } = require("./services/securityPolicy");
const { safeErrorMetadata, sanitizeText } = require("./services/safeLog");
const {
  createSubmissionReplayCache,
  hasMeaningfulText,
  normalizeSubmissionMetadata,
} = require("./services/submissionReplay");
const {
  buildAttachmentSystemMessage,
  getLatestUserMessage,
  getPrimaryUsableAttachment,
  hasAnyAttachment,
  isAttachmentRelativeMessage,
  isCurrentAttachmentRequest,
  normalizeQueryPayload,
} = require("./services/attachmentRouting");

// Observability: log manager lifecycle events (log-only)
try {
  if (ollamaManager && typeof ollamaManager.on === 'function') {
    ollamaManager.on('starting', () => console.log('[OllamaManager] starting'));
    ollamaManager.on('healthy', () => console.log('[OllamaManager] healthy'));
    ollamaManager.on('unhealthy', (info) => console.log('[OllamaManager] unhealthy', {
      code: sanitizeText(info?.code || info?.reason || "unhealthy", 80),
    }));
    ollamaManager.on('stopped', (info) => console.log('[OllamaManager] stopped', {
      code: sanitizeText(info?.code || info?.reason || "stopped", 80),
    }));
    ollamaManager.on('not-installed', () => console.log('[OllamaManager] not-installed'));
    ollamaManager.on('unrecoverable', (info) => console.log('[OllamaManager] unrecoverable', {
      code: sanitizeText(info?.code || info?.reason || "unrecoverable", 80),
    }));
    ollamaManager.on('error', (err) => console.error('[OllamaManager] error', safeErrorMetadata(err, {
      component: "ollama-manager",
      operation: "lifecycle",
    })));
  }
} catch (e) {
  console.error('Failed to attach OllamaManager listeners', safeErrorMetadata(e, {
    component: "main",
    operation: "ollama-listener-setup",
  }));
}

const memory = require("./services/memoryBridge");
const documents = require("./services/documentBridge");
const credentialStore = require("./services/credentialStore");
const fileSelection = require("./services/fileSelection");
const tts = require("./services/ttsBridge");
const wakeWordService = require("./services/wakeWordService");
const {
  startSpeechRecognition,
  stopSpeechRecognition,
  getDiagnostics: getSpeechDiagnostics,
} = require("./services/speechBridge");

// ===================== GLOBALS =====================
let mainWindow = null;
let reminderWatcher = null;

// Runtime backend selection is initialized once during app startup from
// settings/env. Keep these globals stable because IPC handlers read them later.
let aiBackend = "none";
let ollamaModel = "llama3.2:3b";
let currentSettings = {};
const DEFAULT_SETTINGS = Object.freeze({
  use_ollama: true,
  ollama_model: "llama3.2:3b",
  auto_read_responses: false,
  wake_word_enabled: false,
});
let shutdownStarted = false;
let shutdownComplete = false;
let speechSessionCounter = 0;
let activeSpeechSession = null;

const OLLAMA_QUERY_TIMEOUT_MS = positiveIntFromEnv("OLLAMA_QUERY_TIMEOUT_MS", 30000);
const OPENAI_QUERY_TIMEOUT_MS = positiveIntFromEnv("OPENAI_QUERY_TIMEOUT_MS", 45000);
const submissionReplayCache = createSubmissionReplayCache();

// OllamaManager handles installation, startup, health and recovery.

function positiveIntFromEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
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
    mainWindow.webContents.send("speech-state", {
      state,
      speechSessionId: activeSpeechSession?.id || "",
    });
  }
}

function stopListeningForState(reason) {
  if (assistantState !== ASSISTANT_STATES.LISTENING) return false;

  const speechSessionId = activeSpeechSession?.id || "";
  invalidateSpeechSession(reason);
  stopSpeechRecognition();
  setAssistantState(ASSISTANT_STATES.PAUSED, reason);
  if (mainWindow) {
    mainWindow.webContents.send("speech-state", {
      state: "stopped",
      speechSessionId,
      reason: sanitizeText(reason, 80),
    });
  }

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

function createSpeechSession(reason) {
  speechSessionCounter = (speechSessionCounter % 999999) + 1;
  activeSpeechSession = {
    id: `speech-${String(speechSessionCounter).padStart(6, "0")}`,
    active: true,
    transcriptCounter: 0,
    reason: sanitizeText(reason, 80),
  };
  return activeSpeechSession;
}

function invalidateSpeechSession(reason) {
  if (!activeSpeechSession) return null;
  const ended = activeSpeechSession;
  ended.active = false;
  ended.endedReason = sanitizeText(reason, 80);
  activeSpeechSession = null;
  return ended;
}

function normalizeSpeechEventPayload(payload, fallbackSessionId) {
  const isObject = payload && typeof payload === "object";
  const text = normalizeSpeechText(isObject ? payload.text : payload);
  const isFinal = isObject ? payload.isFinal !== false : true;

  return {
    text,
    isFinal,
    speechSessionId: sanitizeText(
      isObject ? payload.speechSessionId || fallbackSessionId : fallbackSessionId,
      160
    ),
    transcriptId: sanitizeText(isObject ? payload.transcriptId : "", 160),
    createdAt: Number.isFinite(Number(isObject ? payload.createdAt : null))
      ? Number(payload.createdAt)
      : Date.now(),
  };
}

function stripWakeWord(text) {
  return normalizeSpeechText(text)
    .replace(/\bhey\s+mega\s*bot\b/i, "")
    .trim();
}

function sendSpeechTextToRenderer(event) {
  if (!mainWindow) return;

  mainWindow.webContents.send("speech-text", event);
}

function handleRecognizedSpeech(payload, expectedSessionId) {
  if (assistantState !== ASSISTANT_STATES.LISTENING) {
    console.log("Ignoring speech event while assistant state is:", {
      state: assistantState,
    });
    return;
  }

  const session = activeSpeechSession;
  const event = normalizeSpeechEventPayload(payload, expectedSessionId);
  if (!session || !session.active || event.speechSessionId !== session.id) {
    console.log("Ignoring stale speech event", {
      speechSessionId: event.speechSessionId,
      activeSpeechSessionId: session?.id || "",
      isFinal: event.isFinal,
    });
    return;
  }

  if (!event.text) return;

  const command = wakeWordMode ? stripWakeWord(event.text) : event.text;
  if (!command) {
    console.log("Ignoring speech event with no command content", {
      speechSessionId: session.id,
      isFinal: event.isFinal,
    });
    return;
  }

  if (!event.transcriptId) {
    session.transcriptCounter = (session.transcriptCounter % 999999) + 1;
    event.transcriptId = `${session.id}-transcript-${String(session.transcriptCounter).padStart(6, "0")}`;
  }

  sendSpeechTextToRenderer({
    text: command,
    isFinal: event.isFinal,
    speechSessionId: session.id,
    transcriptId: event.transcriptId,
    createdAt: event.createdAt,
  });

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

  const session = createSpeechSession(reason);
  speechStartInProgress = true;
  // Attempt to start recognition and only mark listening if successful
  try {
    const started = await startSpeechRecognition((event) => handleRecognizedSpeech(event, session.id));
    if (!started) {
      console.log("Speech recognition failed to start");
      invalidateSpeechSession("start failed");
      setAssistantState(ASSISTANT_STATES.IDLE, reason);
      sendSpeechStateToRenderer("stopped");
      resumeWakeDetection();
      return false;
    }
  } catch (e) {
    console.error("Error starting speech recognition", safeErrorMetadata(e, {
      component: "speech",
      operation: "start",
      speechSessionId: session.id,
    }));
    invalidateSpeechSession("start error");
    setAssistantState(ASSISTANT_STATES.IDLE, reason);
    sendSpeechStateToRenderer("stopped");
    resumeWakeDetection();
    return false;
  } finally {
    speechStartInProgress = false;
  }

  if (!activeSpeechSession || activeSpeechSession.id !== session.id) {
    return false;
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
    mainWindow.webContents.send("wake-word-detected", {
      detected: true,
      speechSessionId: "",
    });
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
function isTrustedAppUrl(rawUrl) {
  return browserSecurity.isTrustedAppUrl(rawUrl, path.join(__dirname, "ui", "index.html"));
}

function validateExternalUrl(rawUrl) {
  return browserSecurity.validateExternalUrl(rawUrl);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    show: !runtimeConfig.smokeTest,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false
    }
  });

  mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
    if (!isTrustedAppUrl(targetUrl)) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  mainWindow.loadFile(path.join(__dirname, "ui", "index.html"));

  mainWindow.on("closed", () => {
    invalidateSpeechSession("window closed");
    mainWindow = null;
  });
}

function configureSecurityPolicyHeaders() {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [CONTENT_SECURITY_POLICY],
      },
    });
  });
}

// ===================== SETTINGS =====================
function readSettings() {

  const userSettings = path.join(app.getPath("userData"), "settings.json");
  const localSettings = path.join(__dirname, "settings.json");
  const serviceSettings = path.join(__dirname, "services", "settings.json");

  try {

    if (fs.existsSync(userSettings)) {
      const settings = credentialStore.sanitizeSettings(JSON.parse(fs.readFileSync(userSettings, "utf8")));
      return settings;
    }

    if (fs.existsSync(serviceSettings)) {
      const settings = JSON.parse(fs.readFileSync(serviceSettings, "utf8"));
      const repoInspection = credentialStore.inspectRepositorySettings(settings);
      if (repoInspection.hasInsecureCredentialField) {
        console.warn("Repository settings contain an ignored credential field", {
          file: "services/settings.json",
        });
      }
      const sanitized = credentialStore.sanitizeSettings(settings);
      return sanitized;
    }

    if (fs.existsSync(localSettings)) {
      const settings = JSON.parse(fs.readFileSync(localSettings, "utf8"));
      const repoInspection = credentialStore.inspectRepositorySettings(settings);
      if (repoInspection.hasInsecureCredentialField) {
        console.warn("Repository settings contain an ignored credential field", {
          file: "settings.json",
        });
      }
      const sanitized = credentialStore.sanitizeSettings(settings);
      return sanitized;
    }

  } catch (e) {
    console.error("Settings read error", safeErrorMetadata(e, {
      component: "settings",
      operation: "read",
    }));
  }

  // Packaged builds intentionally exclude repository settings.json files. A
  // first-run installed profile must therefore use the same local defaults as
  // development rather than silently selecting no AI backend.
  return { ...DEFAULT_SETTINGS };
}

function resolveSettingsPath() {
  return path.join(app.getPath("userData"), "settings.json");
}

function applySettings(settings = DEFAULT_SETTINGS) {
  currentSettings = {
    use_ollama: Boolean(settings.use_ollama),
    ollama_model: settings.ollama_model || "llama3.2:3b",
    auto_read_responses: Boolean(settings.auto_read_responses),
    wake_word_enabled: Boolean(settings.wake_word_enabled)
  };

  ollamaModel = currentSettings.ollama_model;
  aiBackend = "none";

  if (currentSettings.use_ollama) {
    aiBackend = "ollama";
  } else if (credentialStore.hasOpenAIKey().hasOpenAIKey) {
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
  const tempPath = `${settingsPath}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(normalized, null, 2), "utf8");
  fs.renameSync(tempPath, settingsPath);

  return normalized;
}

function getPublicSettings() {
  const credentialState = credentialStore.getPublicCredentialState();
  return {
    ...currentSettings,
    hasOpenAIKey: credentialState.hasOpenAIKey,
    secureStorageAvailable: credentialState.secureStorageAvailable,
    credentialStoreError: credentialState.credentialStoreError,
    aiBackend,
  };
}

function validatePreferencePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { error: "INVALID_SETTINGS_REQUEST", code: "INVALID_SETTINGS_REQUEST" };
  }
  if (
    Object.prototype.hasOwnProperty.call(payload, "openai_api_key") ||
    Object.prototype.hasOwnProperty.call(payload, "openaiApiKey") ||
    Object.prototype.hasOwnProperty.call(payload, "apiKey")
  ) {
    return { error: "INVALID_SETTINGS_REQUEST", code: "INVALID_SETTINGS_REQUEST" };
  }

  return {
    use_ollama: Boolean(payload.use_ollama),
    ollama_model: typeof payload.ollama_model === "string" && payload.ollama_model.trim()
      ? payload.ollama_model.trim().slice(0, 120)
      : "llama3.2:3b",
    auto_read_responses: Boolean(payload.auto_read_responses),
    wake_word_enabled: Boolean(payload.wake_word_enabled),
  };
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

async function askAIForFileAssistant(conversation) {
  if (runtimeConfig.smokeTest) {
    return buildSmokeAIResult(conversation);
  }

  try {
    if (aiBackend === "ollama") {
      const status = await ollamaManager.health({ probe: false });

      if (status.healthy) {
        return await queryOllama(
          conversation,
          ollamaModel,
          { timeoutMs: OLLAMA_QUERY_TIMEOUT_MS }
        );
      }
    }

    if (aiBackend === "openai") {
      const credential = credentialStore.getOpenAIKey();
      if (credential.error || !credential.key) {
        return { error: "OpenAI API key is not configured.", code: credential.code || "OPENAI_KEY_MISSING" };
      }
      return await queryOpenAI(
        conversation,
        credential.key,
        { timeoutMs: OPENAI_QUERY_TIMEOUT_MS }
      );
    }
  } catch (err) {
    console.error("File Assistant AI fallback", safeErrorMetadata(err, {
      component: "file-assistant",
      operation: "ai-fallback",
    }));
  }

  return null;
}

function buildSmokeAIResult(conversation) {
  const messages = Array.isArray(conversation) ? conversation : [];
  const promptLength = messages.reduce((sum, message) => sum + String(message?.content || "").length, 0);
  const hasAttachmentContext = messages.some((message) =>
    String(message?.content || "").includes("ATTACHED DOCUMENT CONTENT:")
  );
  const hasDocumentContext = messages.some((message) =>
    String(message?.content || "").includes("DOCUMENT EXCERPTS")
  );
  const route = hasAttachmentContext
    ? "current-attachment"
    : hasDocumentContext
      ? "normal-chat-with-scoped-context"
      : "normal-chat";

  console.log("[SMOKE] Mock AI backend used", {
    route,
    model: "smoke-mock",
    messageCount: messages.length,
    promptLength,
  });

  return {
    text: `SMOKE_AI_RESPONSE route=${route} messages=${messages.length}`,
    route,
    metadata: {
      backend: "smoke-mock",
      messageCount: messages.length,
      promptLength,
    },
  };
}

async function queryAIBackend(conversation) {
  if (runtimeConfig.smokeTest) {
    return buildSmokeAIResult(conversation);
  }

  let result = null;

  if (aiBackend === "ollama") {
    ollamaManager.recordRequestStart?.();
    try {
      if (ollamaManager.canUseBackend && !ollamaManager.canUseBackend()) {
        ollamaManager.recordRequestFailure?.({ countForCircuit: false });
      } else {
        // Probe current manager health (does a TCP check internally when probe=true)
        const probe = await ollamaManager.health({ probe: true });
        if (!probe.healthy) {
          if (process.env.MEGABOT_DISABLE_OLLAMA_AUTOSTART === "1") {
          } else {
            // Initiate a background start but do not block the user request.
            await ollamaManager.ensureRunning({ startIfMissing: true, wait: false });
          }
        }

        const status = await ollamaManager.health({ probe: false });
        if (status.healthy) {
          result = await queryOllama(
            conversation,
            ollamaModel,
            { timeoutMs: OLLAMA_QUERY_TIMEOUT_MS }
          );

          if (result) {
            ollamaManager.recordRequestSuccess?.();
          } else {
            ollamaManager.recordRequestFailure?.();
            ollamaManager.markUnhealthy("query_failed");
          }
        } else {
          ollamaManager.recordRequestFailure?.();
        }
      }

    } catch (e) {
      if (isTimeoutError(e)) {
        ollamaManager.recordRequestFailure?.({ timeout: true });
        ollamaManager.markUnhealthy("query_timeout");
      } else {
        console.error("Ollama manager error at query time", safeErrorMetadata(e, {
          component: "ollama-manager",
          operation: "query",
        }));
        ollamaManager.recordRequestFailure?.();
        ollamaManager.markUnhealthy("query_error");
      }
    }
  }

  if (!result && aiBackend === "openai") {

    try {
      const credential = credentialStore.getOpenAIKey();
      if (credential.error || !credential.key) {
        return {
          error: "OpenAI API key is not configured. Add it in Settings or switch back to Ollama.",
          code: credential.code || "OPENAI_KEY_MISSING",
        };
      }
      result = await queryOpenAI(
        conversation,
        credential.key,
        { timeoutMs: OPENAI_QUERY_TIMEOUT_MS }
      );
    } catch (e) {
      if (isTimeoutError(e)) {
        console.error(`OpenAI query timed out after ${OPENAI_QUERY_TIMEOUT_MS}ms`);
      } else {
        console.error("OpenAI query failed", safeErrorMetadata(e, {
          component: "openai",
          operation: "query",
        }));
      }
    }

  }

  return result;
}

function notifyReminder(reminder) {
  const message = `Reminder: ${reminder.text}`;
  console.log("[PRODUCTIVITY] Reminder notification", {
    textLength: String(reminder?.text || "").length,
  });

  try {
    if (process.env.MEGABOT_SUPPRESS_NOTIFICATIONS !== "1" && Notification && Notification.isSupported()) {
      new Notification({
        title: "Megabot Reminder",
        body: reminder.text,
      }).show();
    }
  } catch (err) {
    console.log("[PRODUCTIVITY] Notification failed", safeErrorMetadata(err, {
      component: "productivity",
      operation: "notification",
    }));
  }
}

function isPathInside(parent, child) {
  const resolveExisting = (value) => {
    const resolved = path.resolve(value);
    try {
      return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  };

  const relative = path.relative(resolveExisting(parent), resolveExisting(child));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function getPackagedResourceStatus() {
  const resourcesPath = process.resourcesPath || "";
  const documentPreflight = typeof documents.getPackagedWorkerPreflight === "function"
    ? documents.getPackagedWorkerPreflight()
    : {};
  const documentWorker = resourcesPath && documentPreflight.workerExecutable
    ? path.join(resourcesPath, documentPreflight.workerExecutable)
    : "";
  const workerManifest = resourcesPath
    ? path.join(resourcesPath, "workers", "workers.manifest.json")
    : "";
  const ttsWorker = resourcesPath
    ? path.join(resourcesPath, "workers", "tts", "tts-service.exe")
    : "";
  const speechWorker = resourcesPath
    ? path.join(resourcesPath, "workers", "speech", "speech-service.exe")
    : "";
  const wakeWorker = resourcesPath
    ? path.join(resourcesPath, "workers", "wake-word", "wake-word-service.exe")
    : "";
  const voskModel = resourcesPath
    ? path.join(resourcesPath, "workers", "models", "vosk-model-small-en-us-0.15")
    : "";
  const ocrConverter = resourcesPath
    ? path.join(resourcesPath, "bin", process.platform === "win32" ? "pdftoppm.exe" : "pdftoppm")
    : "";

  return {
    resourcesPath: resourcesPath ? path.basename(resourcesPath) : "",
    workerManifestPresent: Boolean(workerManifest && fs.existsSync(workerManifest)),
    documentWorkerPresent: Boolean(documentWorker && fs.existsSync(documentWorker)),
    documentWorkerPreflightOk: Boolean(documentPreflight.ok),
    documentWorkerPreflightCode: documentPreflight.code || "",
    documentWorkerHashValidated: Boolean(documentPreflight.hashValidated),
    ttsWorkerPresent: Boolean(ttsWorker && fs.existsSync(ttsWorker)),
    speechWorkerPresent: Boolean(speechWorker && fs.existsSync(speechWorker)),
    wakeWorkerPresent: Boolean(wakeWorker && fs.existsSync(wakeWorker)),
    voskModelPresent: Boolean(voskModel && fs.existsSync(voskModel)),
    ocrConverterPresent: Boolean(ocrConverter && fs.existsSync(ocrConverter)),
  };
}

function createSmokeFixtures() {
  const root = process.env.MEGABOT_DISCOVERY_ROOT;
  if (!root) return { root: "", fileCount: 0 };

  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, "smoke-report.txt"),
    "Synthetic smoke report for route verification only.\n",
    "utf8"
  );
  return { root, fileCount: 1 };
}

function waitForRendererLoad() {
  if (!mainWindow) return Promise.reject(new Error("Smoke-test window was not created."));
  const isLoading = typeof mainWindow.webContents.isLoadingMainFrame === "function"
    ? mainWindow.webContents.isLoadingMainFrame()
    : mainWindow.webContents.isLoading();
  if (!isLoading) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Renderer did not finish loading."));
    }, 15000);
    const cleanup = () => {
      clearTimeout(timeout);
      mainWindow.webContents.removeListener("did-finish-load", onLoad);
      mainWindow.webContents.removeListener("did-fail-load", onFail);
    };
    const onLoad = () => {
      cleanup();
      resolve();
    };
    const onFail = (_event, errorCode, errorDescription) => {
      cleanup();
      reject(new Error(`Renderer load failed: ${errorCode} ${errorDescription}`));
    };
    mainWindow.webContents.once("did-finish-load", onLoad);
    mainWindow.webContents.once("did-fail-load", onFail);
  });
}

async function runRendererSmokeScript() {
  const script = `
    (async () => {
      const results = {};
      const pass = (name, value) => { results[name] = { pass: Boolean(value) }; };
      let activeUserId = "";
      const username = "phase6b_" + Date.now();
      const password = "Phase6B-test-password";
      pass("api_surface", Boolean(window.api && window.workspace && window.settings && window.speech));

      const settings = await window.settings.getPublicSettings();
      pass("settings", Boolean(settings && typeof settings === "object"));

      const created = await window.workspace.createAccount({ username, password, bio: "smoke" });
      pass("workspace_create", Boolean(created && created.user && !created.error));
      const loggedIn = await window.workspace.login({ username, password, remember: false });
      pass("workspace_login", Boolean(loggedIn && loggedIn.user && !loggedIn.error));
      activeUserId = loggedIn && loggedIn.user ? loggedIn.user.id : "";

      const normal = await window.api.queryAI({
        conversation: [{ role: "user", content: "hello smoke normal chat" }],
        submission: { id: "phase6b-normal", source: "manual-click", createdAt: Date.now() },
      });
      pass("normal_chat", Boolean(normal && (normal.route === "normal-chat" || normal.route === "normal-chat-with-scoped-context")));

      const current = await window.api.queryAI({
        conversation: [{ role: "user", content: "summarise this pdf" }],
        attachments: [{
          name: "phase6b-current.pdf",
          type: "application/pdf",
          size: 64,
          text: "Synthetic current attachment text for route verification only."
        }],
        submission: { id: "phase6b-current", source: "manual-click", createdAt: Date.now() },
      });
      pass("current_attachment", Boolean(current && current.route === "current-attachment"));

      const missingAttachment = await window.api.queryAI({
        conversation: [{ role: "user", content: "summarise this pdf" }],
        submission: { id: "phase6b-missing-attachment", source: "manual-click", createdAt: Date.now() },
      });
      pass("attachment_required_guard", Boolean(missingAttachment && !missingAttachment.route && /attach/i.test(missingAttachment.text || "")));

      const automation = await window.api.queryAI({
        conversation: [{ role: "user", content: "open calculator" }],
        submission: { id: "phase6b-automation", source: "manual-click", createdAt: Date.now() },
      });
      pass("automation_route", Boolean(automation && /would|open|launch/i.test(automation.text || "")));

      const files = await window.api.queryAI({
        conversation: [{ role: "user", content: "find smoke report txt file" }],
        submission: { id: "phase6b-file", source: "manual-click", createdAt: Date.now() },
      });
      pass("file_route", Boolean(files && /smoke-report\\.txt/i.test(files.text || "")));

      const productivity = await window.api.queryAI({
        conversation: [{ role: "user", content: "add task phase6b smoke task" }],
        submission: { id: "phase6b-productivity", source: "manual-click", createdAt: Date.now() },
      });
      pass("productivity_route", Boolean(productivity && /Task added/i.test(productivity.text || "")));

      const memory = await window.api.queryAI({
        conversation: [{ role: "user", content: "remember that the phase6b smoke color is blue" }],
        submission: { id: "phase6b-memory", source: "manual-click", createdAt: Date.now() },
      });
      pass("memory_route", Boolean(memory && /remember/i.test(memory.text || "")));

      const speech = await window.speech.start();
      pass("speech_disabled", speech === false);
      await window.speech.stop();

      const logout = await window.workspace.logout();
      pass("workspace_logout", Boolean(logout && logout.success));

      return { results, userId: activeUserId };
    })();
  `;

  return mainWindow.webContents.executeJavaScript(script, true);
}

function sourceSet(results) {
  return new Set((results?.results || []).map((item) => item.source).filter(Boolean));
}

async function runDocumentWorkerSmokeChecks(mode, rendererUserId, addCheck) {
  const preflight = documents.getPackagedWorkerPreflight
    ? documents.getPackagedWorkerPreflight()
    : { ok: false, code: "NO_PREFLIGHT_API" };
  addCheck("document_worker_preflight", Boolean(preflight.ok), {
    code: preflight.code || "",
    manifestPresent: Boolean(preflight.manifestPresent),
    documentWorkerPresent: Boolean(preflight.documentWorkerPresent),
    hashValidated: Boolean(preflight.hashValidated),
  });

  const startedAt = Date.now();
  const health = await documents.serviceHealth();
  addCheck("document_worker_readiness", health?.status === "ok" && health?.schema_version === 2, {
    startupOrHealthMs: Date.now() - startedAt,
    migrationStatus: health?.migration?.status || "",
    storeError: health?.store_error || "",
  });

  if (mode === "upgrade") {
    const legacySearch = await documents.searchDocs({
      userId: "phase6c-upgrade-user",
      query: "legacy unscoped document",
      limit: 5,
    });
    addCheck("legacy_documents_quarantined", health?.migration?.status === "legacy_quarantined", {
      legacyDocumentCount: health?.migration?.legacy_document_count || 0,
      legacyChunkCount: health?.migration?.legacy_chunk_count || 0,
    });
    addCheck("legacy_documents_unsearchable", (legacySearch?.results || []).length === 0, {
      resultCount: (legacySearch?.results || []).length,
    });
  }

  const userA = `${rendererUserId || "phase6c"}-doc-a`;
  const userB = `${rendererUserId || "phase6c"}-doc-b`;
  const sourceA = "phase6c-alpha.pdf";
  const sourceB = "phase6c-beta.pdf";

  const ingestA = await documents.ingestDocument({
    userId: userA,
    source: sourceA,
    extractedText: "alpha citrus ledger release candidate scoped text",
    mimeType: "application/pdf",
  });
  const duplicateA = await documents.ingestDocument({
    userId: userA,
    source: sourceA,
    extractedText: "alpha citrus ledger release candidate scoped text",
    mimeType: "application/pdf",
  });
  const ingestB = await documents.ingestDocument({
    userId: userB,
    source: sourceB,
    extractedText: "beta mineral archive release candidate scoped text",
    mimeType: "application/pdf",
  });

  const documentAId = ingestA?.document?.document_id;
  const documentBId = ingestB?.document?.document_id;
  addCheck("document_scoped_ingest", Boolean(documentAId && documentBId && !ingestA.error && !ingestB.error), {
    chunksA: ingestA?.chunks || 0,
    chunksB: ingestB?.chunks || 0,
  });
  addCheck("document_duplicate_ingest", Boolean(duplicateA?.existing && duplicateA?.document?.document_id === documentAId));

  const searchA = await documents.searchDocs({
    userId: userA,
    query: "alpha citrus ledger",
    limit: 5,
  });
  const searchBForA = await documents.searchDocs({
    userId: userB,
    query: "alpha citrus ledger",
    limit: 5,
  });
  const searchB = await documents.searchDocs({
    userId: userB,
    query: "beta mineral archive",
    limit: 5,
  });
  const sourcesA = sourceSet(searchA);
  const sourcesBForA = sourceSet(searchBForA);
  const sourcesB = sourceSet(searchB);
  addCheck("document_user_isolation", sourcesA.has(sourceA) && !sourcesBForA.has(sourceA) && sourcesB.has(sourceB), {
    userAResultCount: (searchA?.results || []).length,
    userBForAResultCount: (searchBForA?.results || []).length,
    userBResultCount: (searchB?.results || []).length,
  });

  const purgeA = await documents.deleteUserDocuments({ userId: userA });
  const afterPurgeA = await documents.searchDocs({
    userId: userA,
    query: "alpha citrus ledger",
    limit: 5,
  });
  const afterPurgeB = await documents.searchDocs({
    userId: userB,
    query: "beta mineral archive",
    limit: 5,
  });
  addCheck("document_account_purge", Boolean(
    purgeA?.deleted &&
    (afterPurgeA?.results || []).length === 0 &&
    sourceSet(afterPurgeB).has(sourceB)
  ), {
    deletedDocuments: purgeA?.documents_deleted || 0,
    deletedChunks: purgeA?.chunks_deleted || 0,
  });

  await documents.stopDocumentService({ timeoutMs: 2000 });
  const restartStartedAt = Date.now();
  const restartSearch = await documents.searchDocs({
    userId: userB,
    query: "beta mineral archive",
    limit: 5,
  });
  addCheck("document_restart_reload", sourceSet(restartSearch).has(sourceB), {
    restartSearchMs: Date.now() - restartStartedAt,
    resultCount: (restartSearch?.results || []).length,
  });

  const finalStop = await documents.stopDocumentService({ timeoutMs: 2000 });
  addCheck("document_worker_shutdown", finalStop?.status === "stopped", {
    forced: Boolean(finalStop?.forced),
  });
}

async function runPackagedSmokeTest() {
  const checks = {};
  const failures = [];
  const startedAt = Date.now();

  const addCheck = (name, pass, metadata = {}) => {
    checks[name] = { pass: Boolean(pass), ...metadata };
    if (!pass) failures.push(name);
  };

  try {
    const profile = app.getPath("userData");
    const expectedProfile = runtimeConfig.testProfile;
    const fixtures = createSmokeFixtures();
    const resources = getPackagedResourceStatus();

    addCheck("profile_override", path.resolve(profile) === path.resolve(expectedProfile), {
      userDataBasename: path.basename(profile),
    });
    addCheck("profile_under_temp", isPathInside(require("os").tmpdir(), profile), {
      userDataBasename: path.basename(profile),
    });
    addCheck("discovery_fixture_root", Boolean(fixtures.root && isPathInside(profile, fixtures.root)), {
      fileCount: fixtures.fileCount,
    });

    await waitForRendererLoad();
    const rendererPayload = await runRendererSmokeScript();
    const rendererResults = rendererPayload?.results || rendererPayload || {};
    for (const [name, result] of Object.entries(rendererResults)) {
      addCheck(name, Boolean(result?.pass));
    }

    addCheck("ollama_autostart_disabled", process.env.MEGABOT_DISABLE_OLLAMA_AUTOSTART === "1");
    addCheck("microphone_disabled", process.env.MEGABOT_DISABLE_MICROPHONE === "1");
    addCheck("document_worker_packaged", resources.documentWorkerPresent && resources.workerManifestPresent && resources.documentWorkerPreflightOk, {
      documentWorkerPresent: resources.documentWorkerPresent,
      workerManifestPresent: resources.workerManifestPresent,
      preflightCode: resources.documentWorkerPreflightCode,
      hashValidated: resources.documentWorkerHashValidated,
    });
    await runDocumentWorkerSmokeChecks(runtimeConfig.smokeMode, rendererPayload?.userId || "", addCheck);
    addCheck("ocr_policy_explicit", true, {
      bundledConverter: resources.ocrConverterPresent,
      policy: resources.ocrConverterPresent ? "bundled" : "optional-unavailable",
    });

    await documents.stopDocumentService({ timeoutMs: 1000 });
    await tts.stopTTS({ timeoutMs: 1000 });
    stopWakeWordMode();
    stopSpeechRecognition();

    const passed = failures.length === 0;
    runtimeBootstrap.writeSmokeStatus({
      passed,
      exitCode: passed ? 0 : 1,
      durationMs: Date.now() - startedAt,
      profileBasename: path.basename(profile),
      mode: runtimeConfig.smokeMode,
      checks,
      failures,
      resources,
    });

    app.exit(passed ? 0 : 1);
  } catch (err) {
    runtimeBootstrap.writeSmokeStatus({
      passed: false,
      exitCode: 1,
      durationMs: Date.now() - startedAt,
      checks,
      failures: [...failures, "smoke_exception"],
      error: safeErrorMetadata(err, {
        component: "smoke-test",
        operation: "run",
      }),
    });

    try {
      await documents.stopDocumentService({ timeoutMs: 1000 });
    } catch {}
    try {
      await tts.stopTTS({ timeoutMs: 1000 });
    } catch {}
    try {
      stopWakeWordMode();
      stopSpeechRecognition();
    } catch {}
    app.exit(1);
  }
}

// ===================== APP READY =====================
app.whenReady().then(async () => {

  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback) => {
      callback(Boolean(!runtimeConfig.smokeTest && permission === "media" && mainWindow && webContents === mainWindow.webContents));
    }
  );

  if (typeof session.defaultSession.setPermissionCheckHandler === "function") {
    session.defaultSession.setPermissionCheckHandler((webContents, permission) => (
      Boolean(!runtimeConfig.smokeTest && permission === "media" && mainWindow && webContents === mainWindow.webContents)
    ));
  }

  configureSecurityPolicyHeaders();

  credentialStore.initializeCredentialStore({
    userDataPath: app.getPath("userData"),
    safeStorage,
  });

  const userSettingsPath = resolveSettingsPath();
  let startupSettings = readSettings();
  if (fs.existsSync(userSettingsPath)) {
    try {
      const rawUserSettings = JSON.parse(fs.readFileSync(userSettingsPath, "utf8"));
      const migration = credentialStore.migrateLegacyCredentials({
        settings: rawUserSettings,
        settingsPath: userSettingsPath,
      });
      if (migration.error) {
        console.warn("Legacy credential migration skipped", {
          code: migration.code || migration.error,
        });
      } else if (migration.migrated) {
        console.log("Legacy credential migration complete", {
          migrated: true,
        });
        startupSettings = migration.settings;
      }
    } catch (err) {
      console.warn("Legacy credential migration skipped", {
        code: "SETTINGS_READ_FAILED",
      });
    }
  }

  applySettings(startupSettings);

  try {
    await workspaceService.initWorkspace();
    console.log("Workspace layer initialized");
  } catch (err) {
    console.error("Workspace initialization failed", safeErrorMetadata(err, {
      component: "workspace",
      operation: "init",
    }));
  }

  try {
    await cleanupStaleOcrDirs();
  } catch (err) {
    console.warn("[OCR] Startup cleanup failed", {
      code: err?.code || "OCR_CLEANUP_FAILED",
    });
  }

  reminderWatcher = productivityAssistant.startReminderWatcher({
    notify: notifyReminder,
    speak: (text) => {
      if (currentSettings.auto_read_responses) {
        tts.speak(text);
      }
    },
  });

  createWindow();

  // ===== OLLAMA LIFECYCLE =====
  if (aiBackend === "ollama") {
    try {
      const initResult = ollamaManager.init();

      if (!initResult.installed) {
        console.error("Ollama executable was not found.");
      } else if (process.env.MEGABOT_DISABLE_OLLAMA_AUTOSTART === "1") {
        console.log("Ollama autostart disabled for this runtime");
      } else {
        ollamaManager
          .ensureRunning({ startIfMissing: true, wait: false })
          .then((started) => {
            if (!started) {
              console.warn("Ollama background startup did not report ready.");
            }
          })
          .catch((err) => {
            console.error("Ollama background startup failed", safeErrorMetadata(err, {
              component: "ollama-manager",
              operation: "startup",
            }));
          });
      }
    } catch (err) {
      console.error("Ollama manager initialization failed", safeErrorMetadata(err, {
        component: "ollama-manager",
        operation: "startup",
      }));
    }
  }

  if (runtimeConfig.smokeTest) {
    await runPackagedSmokeTest();
    return;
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
ipcMain.handle("query-ai", async (_, payload) => {
  stopListeningForState("processing user request");
  setAssistantState(ASSISTANT_STATES.PROCESSING, "query-ai");

  console.log("🤖 query-ai handler triggered");

  try {

    const {
      conversation,
      attachments,
    } = normalizeQueryPayload(payload);
    const submissionResult = normalizeSubmissionMetadata(payload?.submission);
    if (submissionResult.error) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "invalid submission metadata");
      return {
        error: "Invalid submission.",
        code: submissionResult.code,
      };
    }

    const submission = submissionResult.submission;
    const userMessage = String(getLatestUserMessage(conversation) || "").trim();
    const attachmentRelativeMessage = isAttachmentRelativeMessage(userMessage);
    const primaryAttachment = getPrimaryUsableAttachment(attachments);
    // A readable attachment is authoritative for document-style questions,
    // even when the question does not repeat words such as "PDF" or
    // "document" (for example, "What is the student's name?"). Keep other
    // command-like requests eligible for the existing tool routes.
    const implicitAttachmentQuestion = /^(summari[sz]e|tell me|what|who|when|where|why|how|which|describe|explain|extract|list|give|identify)\b/i.test(userMessage);
    const currentAttachmentIntent = isCurrentAttachmentRequest(userMessage, attachments) ||
      Boolean(primaryAttachment && hasMeaningfulText(userMessage) && implicitAttachmentQuestion);
    const attachmentNames = attachments.map((attachment) => attachment.name).filter(Boolean);

    if (!hasMeaningfulText(userMessage) && !hasAnyAttachment(attachments)) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "empty query ignored");
      return {
        error: "Please enter a message or attach a readable PDF.",
        code: "EMPTY_SUBMISSION",
      };
    }

    const replayResult = submissionReplayCache.accept(submission);
    if (!replayResult.accepted) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "duplicate submission ignored");
      return {
        error: "Duplicate submission ignored.",
        code: replayResult.code || "DUPLICATE_SUBMISSION",
      };
    }

    if (attachmentRelativeMessage && hasAnyAttachment(attachments) && !primaryAttachment) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "attachment extraction empty");
      return {
        text: "I could not extract readable text from the attached PDF. Please try another PDF or use an OCR-supported version.",
      };
    }

    if (attachmentRelativeMessage && !hasAnyAttachment(attachments)) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "attachment-relative request without attachment");
      return {
        text: "Please attach the PDF you want me to summarize, or specify the exact file location.",
      };
    }

    if (currentAttachmentIntent) {
      const attachmentContext = buildAttachmentSystemMessage(primaryAttachment);

      if (!attachmentContext) {
        finishTransientState(ASSISTANT_STATES.PROCESSING, "attachment context unavailable");
        return {
          text: "I could not extract readable text from the attached PDF. Please try another PDF or use an OCR-supported version.",
        };
      }

      // Isolate an authoritative current attachment from stale conversation
      // history. The current attachment request must contain only the active
      // system instructions, this attachment, and the current user question.
      // Normal chat below continues to use the full conversation history.
      const currentUserMessage = [...conversation]
        .reverse()
        .find((message) => message.role === "user") || {
          role: "user",
          content: userMessage,
        };
      const enhancedConversation = [
        ...conversation.filter((message) => message.role === "system"),
        attachmentContext,
        currentUserMessage,
      ];

      const result = await queryAIBackend(enhancedConversation);

      if (!result) {
        finishTransientState(ASSISTANT_STATES.PROCESSING, "backend unavailable");
        return { error: "AI backend unavailable." };
      }

      console.log("âœ… AI response received");

      const currentUser = workspaceService.getCurrentUser();
      if (currentUser) {
        memoryService.detectMemory(userMessage, currentUser.id);
      }

      finishTransientState(ASSISTANT_STATES.PROCESSING, "query-ai complete");
      return result;
    }

    const automationResult = await desktopAutomation.handle(userMessage, {
      shell,
      dryRun: runtimeConfig.smokeTest,
    });

    if (automationResult) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "desktop automation complete");
      return automationResult;
    }

    const fileAssistantResult = await fileAssistant.handle(userMessage, {
      hasCurrentAttachment: hasAnyAttachment(attachments),
      isCurrentAttachmentRequest: currentAttachmentIntent,
      attachmentNames,
      askAI: (fileConversation) =>
        askAIForFileAssistant(fileConversation),
      openPath: (targetPath) => runtimeConfig.smokeTest
        ? Promise.resolve("")
        : shell.openPath(targetPath),
    });

    if (fileAssistantResult) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "file assistant complete");
      return fileAssistantResult;
    }

    const productivityResult = await productivityAssistant.handle(userMessage, {
      askAI: (productivityConversation) =>
        askAIForFileAssistant(productivityConversation),
    });

    if (productivityResult) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "productivity complete");
      return productivityResult;
    }

    const currentUser = workspaceService.getCurrentUser();

    // ===== MEMORY COMMAND HANDLER =====
    const memoryCommandResult = await memoryService.handleCommand(userMessage, currentUser);
    if (memoryCommandResult) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "memory command complete");
      return memoryCommandResult;
    }

    // ===== MEMORY RETRIEVAL =====
    const relevantMemories = currentUser
      ? memoryService.searchMemory(currentUser.id, userMessage, 10)
      : [];
    const memoryContext = memoryService.formatContext(relevantMemories);

    console.log("Memory context metadata:", {
      count: relevantMemories.length,
      injected: Boolean(memoryContext),
    });

    // ===== DOCUMENT SEARCH =====
    let docResult = { results: [] };
    if (currentUser?.id) {
      docResult = await documents.searchDocs({
        query: userMessage,
        userId: currentUser.id,
        limit: 5,
      });

      if (docResult?.error) {
        docResult = { results: [] };
      }
    }

    let docChunks = (docResult?.results || []).map(d =>
      `[SOURCE: ${d.source}]\n${d.text}`
    );

    console.log("Document result metadata:", {
      resultCount: docChunks.length,
    });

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
    console.log("🧠 Sending request to AI backend...");

    // ===== AI CALL =====
    const result = await queryAIBackend(enhancedConversation);

    if (!result) {
      finishTransientState(ASSISTANT_STATES.PROCESSING, "backend unavailable");
      return { error: "AI backend unavailable." };
    }

    console.log("✅ AI response received");

    // ===== AUTOMATIC MEMORY DETECTION =====
    if (currentUser) {
      memoryService.detectMemory(userMessage, currentUser.id);
    }

    finishTransientState(ASSISTANT_STATES.PROCESSING, "query-ai complete");
    return result;

  } catch (err) {

    console.error("AI pipeline error", safeErrorMetadata(err, {
      component: "main",
      operation: "query-ai",
    }));
    setAssistantState(ASSISTANT_STATES.ERROR, "query-ai failed");
    finishTransientState(ASSISTANT_STATES.ERROR, "query-ai error returned");

    return { error: "AI processing failed." };

  }

});

// ===================== PDF IPC =====================
ipcMain.handle("select-document", async (event) => {
  try {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender) || mainWindow;
    const result = await dialog.showOpenDialog(ownerWindow, {
      title: "Select PDF",
      properties: ["openFile"],
      filters: [
        { name: "PDF Documents", extensions: ["pdf"] },
      ],
    });

    if (result.canceled || !result.filePaths?.[0]) {
      return { canceled: true };
    }

    return await fileSelection.registerSelectedDocument(result.filePaths[0], {
      ownerWebContentsId: event.sender.id,
      expectedType: "application/pdf",
    });
  } catch (err) {
    console.error("Document selection failed", {
      code: err?.code || "FILE_SELECTION_FAILED",
    });
    return {
      error: "FILE_SELECTION_INVALID",
      code: "FILE_SELECTION_INVALID",
      message: "The selected document could not be validated.",
    };
  }
});

// PDF upload has two paths by design: Node extracts text for the renderer, then
// the Python document service indexes the same file for later retrieval.
// Phase 3 accepts only a validated, single-use selection token from main.
ipcMain.handle("extract-pdf", async (event, payload) => {

  try {

    const selected = await fileSelection.consumeSelectedDocument(payload, {
      ownerWebContentsId: event.sender.id,
    });

    if (selected?.error) {
      return {
        text: "",
        error: selected.error,
        code: selected.code,
        message: selected.message,
      };
    }

    const requestedChatId = typeof payload === "object" ? payload?.chatId : null;
    const extraction = await extractPdfContent(selected.filePath);
    const text = extraction.text || "";
    const currentUser = workspaceService.getCurrentUser();

    if (currentUser?.id) {
      const safeChatId = requestedChatId && workspaceService.chatBelongsToCurrentUser(requestedChatId)
        ? requestedChatId
        : null;

      const ingestResult = await documents.ingestDocument({
        filePath: selected.filePath,
        extractedText: text,
        source: selected.name,
        mimeType: selected.type,
        size: selected.size,
        userId: currentUser.id,
        chatId: safeChatId,
      });

      if (ingestResult?.error) {
        console.warn("Persistent document ingestion failed", {
          code: ingestResult.code || ingestResult.error,
          userId: currentUser.id,
        });
      } else {
        console.log("Persistent document ingestion complete", {
          documentId: ingestResult.document?.document_id,
          source: ingestResult.document?.source,
          chunks: ingestResult.chunks,
          existing: Boolean(ingestResult.existing),
        });
      }
    } else {
      console.log("Persistent document ingestion skipped", {
        reason: "no_authenticated_user",
      });
    }

    return {
      text,
      textLength: extraction.textLength,
      pageCount: extraction.pageCount,
      wasOcrUsed: extraction.wasOcrUsed,
      wasTruncated: extraction.wasTruncated,
      truncationReason: extraction.truncationReason,
      name: selected.name,
      type: selected.type,
      size: selected.size,
    };

  } catch (err) {

    console.error("PDF extraction failed", {
      code: err?.code || "EXTRACTION_FAILED",
    });

    return {
      text: "",
      error: err?.code || "EXTRACTION_FAILED",
      code: err?.code || "EXTRACTION_FAILED",
      message: "PDF extraction failed.",
    };

  }

});

// ===================== WORKSPACE IPC =====================
ipcMain.handle("workspace-create-account", (_, payload) => workspaceService.createAccount(payload || {}));
ipcMain.handle("workspace-login", (_, payload) => workspaceService.login(payload || {}));
ipcMain.handle("workspace-logout", () => {
  const speechSessionId = activeSpeechSession?.id || "";
  invalidateSpeechSession("workspace-logout");
  stopSpeechRecognition();
  if (mainWindow) {
    mainWindow.webContents.send("speech-state", {
      state: "stopped",
      speechSessionId,
      reason: "workspace-logout",
    });
  }
  return workspaceService.logout();
});
ipcMain.handle("workspace-get-current-user", () => workspaceService.getCurrentUser());
ipcMain.handle("workspace-get-remembered-username", () => workspaceService.getRememberedUsername());
ipcMain.handle("workspace-list-users", () => workspaceService.listUsers());
ipcMain.handle("workspace-update-profile", (_, payload) => workspaceService.updateProfile(payload || {}));
ipcMain.handle("workspace-change-password", (_, payload) => workspaceService.changePassword(payload || {}));
ipcMain.handle("workspace-delete-account", async (_, payload) =>
  workspaceService.deleteAccount(payload || {}, {
    beforeDeleteUserData: async (userId) => {
      invalidateSpeechSession("workspace-delete-account");
      stopSpeechRecognition();
      const result = await documents.deleteUserDocuments({ userId });
      if (result?.error) {
        console.warn("Document cleanup before account deletion failed", {
          code: result.code || result.error,
        });
      }
      return result;
    },
  })
);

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
  return getPublicSettings();
});

ipcMain.handle("save-settings", (_, settings) => {
  try {
    const preferences = validatePreferencePayload(settings);
    if (preferences.error) return preferences;
    return {
      settings: saveSettings(preferences),
      aiBackend
    };
  } catch (err) {
    console.error("Settings save error", safeErrorMetadata(err, {
      component: "settings",
      operation: "save",
    }));
    return { error: "INVALID_SETTINGS_REQUEST", code: "INVALID_SETTINGS_REQUEST" };
  }
});

ipcMain.handle("settings-update-preferences", (_, payload) => {
  try {
    const preferences = validatePreferencePayload(payload);
    if (preferences.error) return preferences;
    return {
      settings: saveSettings(preferences),
      aiBackend,
    };
  } catch (err) {
    console.error("Settings update error", safeErrorMetadata(err, {
      component: "settings",
      operation: "update",
    }));
    return { error: "INVALID_SETTINGS_REQUEST", code: "INVALID_SETTINGS_REQUEST" };
  }
});

ipcMain.handle("settings-set-openai-key", (_, payload) => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { error: "INVALID_CREDENTIAL", code: "INVALID_CREDENTIAL" };
  }
  const result = credentialStore.setOpenAIKey(payload.apiKey);
  if (result.error) return result;
  applySettings(currentSettings);
  return {
    success: true,
    hasOpenAIKey: true,
    settings: getPublicSettings(),
  };
});

ipcMain.handle("settings-clear-openai-key", () => {
  const result = credentialStore.deleteOpenAIKey();
  if (result.error) return result;
  applySettings(currentSettings);
  return {
    success: true,
    hasOpenAIKey: false,
    settings: getPublicSettings(),
  };
});

ipcMain.handle("open-external-url", async (_, rawUrl) => {
  const validated = validateExternalUrl(rawUrl);
  if (validated.error) return validated;
  if (runtimeConfig.smokeTest) {
    return { success: true, blocked: true, reason: "smoke-test" };
  }
  await shell.openExternal(validated.url);
  return { success: true };
});

ipcMain.handle("service-health", async () => {
  const ollama = await (ollamaManager && ollamaManager.health ? ollamaManager.health({ probe: false }) : { running: false, healthy: false });
  if (ollamaManager?.getDiagnostics) {
    ollama.diagnostics = ollamaManager.getDiagnostics();
  }

  return {
    memory: memory.health ? memory.health() : { running: false },
    documents: documents.health ? documents.health() : { running: false },
    tts: tts.health ? tts.health() : { running: false },
    ocr: getOcrDiagnostics(),
    speech: getSpeechDiagnostics(),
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
  const speechSessionId = activeSpeechSession?.id || "";
  invalidateSpeechSession("speech-stop");
  stopSpeechRecognition();
  setAssistantState(ASSISTANT_STATES.IDLE, "speech-stop");

  if (mainWindow) {
    mainWindow.webContents.send("speech-state", {
      state: "stopped",
      speechSessionId,
      reason: "speech-stop",
    });
  }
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
  const speechSessionId = activeSpeechSession?.id || "";
  invalidateSpeechSession("continuous-stop");
  stopSpeechRecognition();
  setAssistantState(ASSISTANT_STATES.IDLE, "continuous-stop");
  if (mainWindow) {
    mainWindow.webContents.send("speech-state", {
      state: "stopped",
      speechSessionId,
      reason: "continuous-stop",
    });
  }
  return true;
});

// ===================== WAKE WORD MODE =====================
ipcMain.handle("wake-word-start", () => {
  return startWakeWordMode();
});

ipcMain.handle("wake-word-stop", () => {
  stopWakeWordMode();
  invalidateSpeechSession("wake-word-stop");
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

async function shutdownServices() {

  console.log("Shutting down services...");

  try {
    if (reminderWatcher) {
      clearInterval(reminderWatcher);
      reminderWatcher = null;
    }
  } catch (e) {
    console.log("Reminder watcher shutdown error", safeErrorMetadata(e, {
      component: "main",
      operation: "shutdown-reminders",
    }));
  }

  try {
    stopWakeWordMode();
    invalidateSpeechSession("shutdown");
    stopSpeechRecognition();
  } catch (e) {
    console.log("Voice shutdown error", safeErrorMetadata(e, {
      component: "speech",
      operation: "shutdown",
    }));
  }

  try {

    if (memory?.stopMemoryService) {
      console.log("🧠 Stopping memory service...");
      await memory.stopMemoryService();
    }

  } catch (e) {
    console.log("Memory service shutdown error", safeErrorMetadata(e, {
      component: "memory",
      operation: "shutdown",
    }));
  }

  try {

    if (documents?.stopDocumentService) {
      console.log("📄 Stopping document service...");
      await documents.stopDocumentService();
    }

  } catch (e) {
    console.log("Document service shutdown error", safeErrorMetadata(e, {
      component: "documents",
      operation: "shutdown",
    }));
  }

  try {
    if (tts?.stopTTS) {
      console.log("Stopping TTS service...");
      await tts.stopTTS();
    }
  } catch (e) {
    console.log("TTS service shutdown error", safeErrorMetadata(e, {
      component: "tts",
      operation: "shutdown",
    }));
  }

  try {
    if (ollamaManager && typeof ollamaManager.stop === 'function') {
      console.log("Stopping Ollama manager...");
      try { ollamaManager.stop(); } catch (e) {
        console.log('Error stopping manager', safeErrorMetadata(e, {
          component: "ollama-manager",
          operation: "stop",
        }));
      }
    }
  } catch (e) {
    console.log("Error during Ollama manager shutdown", safeErrorMetadata(e, {
      component: "ollama-manager",
      operation: "shutdown",
    }));
  }

}

// ===================== CLEAN SHUTDOWN =====================
app.on("before-quit", (event) => {
  if (shutdownComplete) return;

  event.preventDefault();
  if (shutdownStarted) return;

  shutdownStarted = true;
  shutdownServices()
    .catch((err) => {
      console.log("Service shutdown failed", safeErrorMetadata(err, {
        component: "main",
        operation: "shutdown",
      }));
    })
    .finally(() => {
      shutdownComplete = true;
      app.quit();
    });
});
