const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const EventEmitter = require("events");
const { app, BrowserWindow } = require("electron");

const args = process.argv.slice(2);

function argValue(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

const appRoot = path.resolve(
  argValue("--app-root") ||
  path.join(__dirname, "release", "megabot-desktop-assistant-1.0.0-phase6b-win32-x64", "resources", "app")
);
const mode = argValue("--mode") || "clean";
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `megabot-phase6-${mode}-`));
const userData = path.join(tempRoot, "userData");
const cwd = path.join(tempRoot, "cwd");
const documentStore = path.join(userData, "document_store.json");
const result = {
  mode,
  appRoot,
  tempRoot,
  checks: {},
  routeEvidence: [],
  errors: [],
};
let exitCode = 0;

fs.mkdirSync(userData, { recursive: true });
fs.mkdirSync(cwd, { recursive: true });
process.chdir(cwd);

process.env.MEGABOT_USER_DATA_DIR = userData;
process.env.MEGABOT_DATA_DIR = path.join(userData, "data");
process.env.MEGABOT_DOCUMENT_STORE_PATH = documentStore;
process.env.MEGABOT_DOCUMENT_DETERMINISTIC_EMBEDDINGS = "1";
process.env.MEGABOT_DOCUMENT_READINESS_TIMEOUT_MS = "10000";
const verifierPython = path.join(__dirname, ".venv", "Scripts", "python.exe");
if (fs.existsSync(verifierPython)) {
  process.env.MEGABOT_DOCUMENT_PYTHON_CMD = verifierPython;
}

app.setPath("userData", userData);
app.on("window-all-closed", () => {});

function writeStartupState() {
  if (mode === "upgrade") {
    fs.writeFileSync(path.join(userData, "settings.json"), JSON.stringify({
      use_ollama: true,
      ollama_model: "phase6-mock-model",
      auto_read_responses: false,
      wake_word_enabled: false,
      openai_api_key: "sk-PHASE6_UPGRADE_FAKE_KEY_71AC",
    }, null, 2));

    fs.writeFileSync(documentStore, JSON.stringify({
      documents: [
        {
          source: "legacy-unscoped.pdf",
          text: "PHASE6_LEGACY_UNSCOPED_MARKER must be quarantined",
        },
      ],
      chunks: [
        {
          source: "legacy-unscoped.pdf",
          text: "PHASE6_LEGACY_UNSCOPED_MARKER must be quarantined",
        },
      ],
    }, null, 2));
    return;
  }

  fs.writeFileSync(path.join(userData, "settings.json"), JSON.stringify({
    use_ollama: true,
    ollama_model: "phase6-mock-model",
    auto_read_responses: false,
    wake_word_enabled: false,
  }, null, 2));
}

function sanitizeEvidence(conversation, model, options = {}) {
  const joined = conversation.map((message) => String(message.content || "")).join("\n");
  return {
    requestId: options.requestId || "",
    model,
    messageCount: conversation.length,
    promptLength: joined.length,
    hasCurrentAttachment: joined.includes("PHASE6_CURRENT_ATTACHMENT_MARKER"),
    hasHistoricalDocument: joined.includes("PHASE6_HISTORICAL_RAG_MARKER"),
    hasMemory: joined.toLowerCase().includes("cerulean"),
    hasLegacyQuarantineMarker: joined.includes("PHASE6_LEGACY_UNSCOPED_MARKER"),
  };
}

class MockOllamaManager extends EventEmitter {
  init() {}
  canUseBackend() { return true; }
  async ensureRunning() { return true; }
  async health() { return { healthy: true, running: true, source: "phase6-mock" }; }
  recordRequestStart() {}
  recordRequestSuccess() {}
  recordRequestFailure() {}
  markUnhealthy() {}
  stop() {}
}

function installMocks() {
  const originalLoad = Module._load;
  const mockOllamaManager = new MockOllamaManager();

  Module._load = function patchedLoad(request, parent, isMain) {
    const parentFile = parent?.filename ? path.resolve(parent.filename) : "";
    const fromPackagedApp = parentFile.startsWith(appRoot);

    if (fromPackagedApp && request === "./services/ollamaManager") {
      return mockOllamaManager;
    }

    if (fromPackagedApp && request === "./services/ollamaService") {
      return {
        checkOllama: async () => true,
        queryOllama: async (conversation, model, options = {}) => {
          const evidence = sanitizeEvidence(conversation, model, options);
          const latestUserMessage = [...conversation]
            .reverse()
            .find((message) => message.role === "user")?.content || "";
          result.routeEvidence.push(evidence);
          if (/hello there/i.test(latestUserMessage)) return { text: "PHASE6_NORMAL_CHAT_ROUTE_OK" };
          if (evidence.hasCurrentAttachment) return { text: "PHASE6_CURRENT_ATTACHMENT_ROUTE_OK" };
          if (evidence.hasHistoricalDocument) return { text: "PHASE6_HISTORICAL_RAG_ROUTE_OK" };
          if (evidence.hasMemory) return { text: "PHASE6_MEMORY_CONTEXT_ROUTE_OK" };
          return { text: "PHASE6_NORMAL_CHAT_ROUTE_OK" };
        },
      };
    }

    if (fromPackagedApp && request === "./services/desktopAutomation") {
      return {
        handle: async (message) => {
          if (/open calculator/i.test(message)) {
            return { text: "PHASE6_AUTOMATION_ROUTE_OK" };
          }
          return null;
        },
      };
    }

    if (fromPackagedApp && request === "./services/fileAssistant") {
      return {
        handle: async (message) => {
          if (/mock filesystem/i.test(message)) {
            return { text: "PHASE6_FILE_ASSISTANT_ROUTE_OK" };
          }
          return null;
        },
      };
    }

    if (fromPackagedApp && request === "./services/speechBridge") {
      return {
        startSpeechRecognition: async () => false,
        stopSpeechRecognition: () => true,
      };
    }

    if (fromPackagedApp && request === "./services/wakeWordService") {
      return {
        start: () => true,
        stop: () => true,
        pause: () => true,
        resume: () => true,
        health: () => ({ running: false }),
      };
    }

    if (fromPackagedApp && request === "./services/ttsBridge") {
      return {
        speak: async () => ({ success: true }),
        stopTTS: async () => ({ status: "stopped" }),
        health: () => ({ running: false }),
      };
    }

    return originalLoad.call(this, request, parent, isMain);
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForWindow() {
  for (let i = 0; i < 100; i += 1) {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) return win;
    await wait(100);
  }
  throw new Error("Packaged app window did not open.");
}

async function waitForLoad(win) {
  if (!win.webContents.isLoading()) return;
  await new Promise((resolve) => win.webContents.once("did-finish-load", resolve));
}

async function rendererEval(win, script) {
  return win.webContents.executeJavaScript(script, true);
}

async function createAndLogin(win, username) {
  const created = await rendererEval(win, `
    window.workspace.createAccount({
      username: ${JSON.stringify(username)},
      password: "phase6pass",
      bio: "Phase 6 test account"
    })
  `);
  assert(!created?.error, created?.error || "account creation failed");

  const login = await rendererEval(win, `
    window.workspace.login({
      username: ${JSON.stringify(username)},
      password: "phase6pass",
      remember: true
    })
  `);
  assert(login?.user?.id, login?.error || "login failed");
  return login.user;
}

async function query(win, message, attachments = [], idSuffix = "") {
  return rendererEval(win, `
    window.api.queryAI({
      conversation: [{ role: "user", content: ${JSON.stringify(message)} }],
      attachments: ${JSON.stringify(attachments)},
      submission: {
        id: ${JSON.stringify(`phase6-${mode}-${idSuffix || crypto.randomUUID()}`)},
        source: "manual-click",
        createdAt: Date.now()
      }
    })
  `);
}

async function runClean(win) {
  const user = await createAndLogin(win, "phase6clean");
  result.checks.login = Boolean(user.id);

  const settings = await rendererEval(win, "window.settings.getPublicSettings()");
  result.checks.settingsNoCredential = settings.hasOpenAIKey === false && !("openai_api_key" in settings);

  const chat = await rendererEval(win, "window.workspace.createChat('Phase 6 Clean Chat')");
  assert(chat?.chat?.id, "chat creation failed");
  result.checks.workspaceChat = true;

  const currentAttachment = await query(win, "summarise this pdf", [{
    name: "phase6-current.pdf",
    path: "",
    type: "application/pdf",
    size: 128,
    text: "PHASE6_CURRENT_ATTACHMENT_MARKER only current attachment content",
  }], "current");
  result.checks.currentAttachment = currentAttachment?.text === "PHASE6_CURRENT_ATTACHMENT_ROUTE_OK";

  const documents = require(path.join(appRoot, "services", "documentBridge"));
  const ingest = await documents.ingestDocument({
    userId: user.id,
    source: "phase6-historical.pdf",
    extractedText: "PHASE6_HISTORICAL_RAG_MARKER scoped historical document",
  });
  assert(!ingest?.error, ingest?.code || "document ingest failed");

  const historical = await query(win, "what says PHASE6_HISTORICAL_RAG_MARKER", [], "historical");
  result.checks.historicalRag = historical?.text === "PHASE6_HISTORICAL_RAG_ROUTE_OK";

  const fileRoute = await query(win, "summarize mock filesystem report", [], "file");
  result.checks.fileAssistant = fileRoute?.text === "PHASE6_FILE_ASSISTANT_ROUTE_OK";

  const automationRoute = await query(win, "open calculator", [], "automation");
  result.checks.automation = automationRoute?.text === "PHASE6_AUTOMATION_ROUTE_OK";

  const productivityRoute = await query(win, "add task phase six packaged smoke", [], "productivity");
  result.checks.productivity = /Task added/i.test(productivityRoute?.text || "");

  const memoryStore = await query(win, "remember that my favorite color is cerulean", [], "memory-store");
  const memoryRecall = await query(win, "what is my favorite color?", [], "memory-recall");
  result.checks.memory = /remember/i.test(memoryStore?.text || "") && /cerulean/i.test(memoryRecall?.text || "");

  const normalChat = await query(win, "hello there", [], "normal");
  result.checks.normalChat = normalChat?.text === "PHASE6_NORMAL_CHAT_ROUTE_OK";

  const malformed = await rendererEval(win, "window.api.queryAI(null)");
  result.checks.malformedPayload = malformed?.code === "EMPTY_SUBMISSION";

  const speechStart = await rendererEval(win, "window.speech.start()");
  result.checks.deniedOrUnavailableMicSafe = speechStart === false;

  const logout = await rendererEval(win, "window.workspace.logout()");
  const afterLogout = await rendererEval(win, "window.workspace.getCurrentUser()");
  result.checks.logout = logout?.success === true && afterLogout === null;

  await rendererEval(win, `
    window.workspace.login({ username: "phase6clean", password: "phase6pass", remember: false })
  `);
  const deleteResult = await rendererEval(win, `
    window.workspace.deleteAccount({ password: "phase6pass" })
  `);
  const afterDelete = await documents.searchDocs({
    userId: user.id,
    query: "PHASE6_HISTORICAL_RAG_MARKER",
    limit: 5,
  });
  result.checks.accountDeletionDocuments = deleteResult?.success === true && (afterDelete.results || []).length === 0;

  result.checks.documentStoreInitialized = fs.existsSync(documentStore);
  result.checks.noPlaintextCredentialFile = !fs.existsSync(path.join(userData, "credentials.json"));
}

async function runUpgrade(win) {
  const documents = require(path.join(appRoot, "services", "documentBridge"));
  const health = await documents.serviceHealth();
  result.checks.legacyDocumentsQuarantined = health?.migration?.status === "legacy_quarantined";

  const settingsPath = path.join(userData, "settings.json");
  const settingsText = fs.readFileSync(settingsPath, "utf8");
  const credentialsText = fs.existsSync(path.join(userData, "credentials.json"))
    ? fs.readFileSync(path.join(userData, "credentials.json"), "utf8")
    : "";
  result.checks.legacyCredentialNotInSettings = !settingsText.includes("PHASE6_UPGRADE_FAKE_KEY");
  result.checks.legacyCredentialNotPlaintext = !credentialsText.includes("PHASE6_UPGRADE_FAKE_KEY");

  const healthAgain = await documents.serviceHealth();
  result.checks.migrationIdempotent = healthAgain?.migration?.status === "legacy_quarantined";

  const search = await documents.searchDocs({
    userId: "phase6-upgrade-user",
    query: "PHASE6_LEGACY_UNSCOPED_MARKER",
    limit: 5,
  });
  result.checks.legacyNotSearchable = Array.isArray(search.results) && search.results.length === 0;
}

async function runFailure(win) {
  process.env.MEGABOT_DOCUMENT_PYTHON_CMD = path.join(tempRoot, "missing-python.exe");
  const documents = require(path.join(appRoot, "services", "documentBridge"));
  await documents.stopDocumentService();

  const docFailure = await documents.searchDocs({
    userId: "phase6-failure-user",
    query: "anything",
    limit: 1,
  });
  result.checks.missingPythonSafe = Boolean(docFailure?.error);

  const malformed = await rendererEval(win, "window.api.queryAI({ submission: { id: '' } })");
  result.checks.malformedRendererIpcSafe = malformed?.code === "EMPTY_SUBMISSION" || Boolean(malformed?.error);

  const settings = await rendererEval(win, `
    window.settings.updatePreferences({
      use_ollama: false,
      ollama_model: "",
      auto_read_responses: false,
      wake_word_enabled: false
    })
  `);
  const openAiWithoutKey = await query(win, "hello without openai key", [], "openai-missing");
  result.checks.openAiWithoutKeySafe = Boolean(settings) && Boolean(openAiWithoutKey?.error);
}

async function main() {
  writeStartupState();
  installMocks();

  require(path.join(appRoot, "main.js"));

  await app.whenReady();
  const win = await waitForWindow();
  await waitForLoad(win);

  if (mode === "clean") await runClean(win);
  else if (mode === "upgrade") await runUpgrade(win);
  else if (mode === "failure") await runFailure(win);
  else throw new Error(`Unknown mode: ${mode}`);

  result.passed = Object.values(result.checks).every(Boolean);
  assert.strictEqual(result.passed, true, JSON.stringify(result.checks, null, 2));

  console.log(JSON.stringify({
    mode: result.mode,
    passed: result.passed,
    checks: result.checks,
    routeEvidence: result.routeEvidence,
  }, null, 2));
}

main()
  .catch((error) => {
    exitCode = 1;
    result.errors.push(error?.message || String(error));
    console.error(JSON.stringify({
      mode: result.mode,
      passed: false,
      checks: result.checks,
      errors: result.errors,
      routeEvidence: result.routeEvidence,
    }, null, 2));
  })
  .finally(async () => {
    try {
      const documents = require(path.join(appRoot, "services", "documentBridge"));
      await documents.stopDocumentService();
    } catch {}
    try {
      const workspaceDb = require(path.join(appRoot, "services", "workspaceDb"));
      workspaceDb.closeWorkspaceDb();
    } catch {}
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
    app.exit(exitCode);
  });
