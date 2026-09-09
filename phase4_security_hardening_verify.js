const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const credentialStore = require("./services/credentialStore");
const { queryOpenAI } = require("./services/openaiService");
const browserSecurity = require("./services/browserSecurity");
const { CONTENT_SECURITY_POLICY } = require("./services/securityPolicy");

const projectRoot = __dirname;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "megabot-phase4-"));
const userData = path.join(tempRoot, "userData");
const settingsPath = path.join(userData, "settings.json");

fs.mkdirSync(userData, { recursive: true });

const MARKERS = {
  openai: "sk-PHASE4_OPENAI_SECRET_71AC9E",
  legacy: "sk-PHASE4_LEGACY_SECRET_22BD4F",
  corrupt: "PHASE4_CORRUPT_SECRET_90E317",
};

const productionPaths = [
  path.join(projectRoot, "services", "settings.json"),
  path.join(projectRoot, "document_store.json"),
  path.join(projectRoot, "data", "workspace.sqlite"),
  path.join(projectRoot, "data", "users"),
];

const passMessages = [];
const capturedLogs = [];
const originalConsole = {
  log: console.log,
  warn: console.warn,
  error: console.error,
};

console.log = (...args) => capturedLogs.push({ stream: "stdout", args });
console.warn = (...args) => capturedLogs.push({ stream: "stderr", args });
console.error = (...args) => capturedLogs.push({ stream: "stderr", args });

function pass(name) {
  passMessages.push(`PASS ${name}`);
}

function snapshotPath(targetPath) {
  if (!fs.existsSync(targetPath)) return { exists: false };
  const stat = fs.statSync(targetPath);
  if (!stat.isDirectory()) {
    return {
      exists: true,
      type: "file",
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      hash: crypto.createHash("sha256").update(fs.readFileSync(targetPath)).digest("hex"),
    };
  }

  const entries = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(targetPath, full);
      const childStat = fs.statSync(full);
      entries.push({
        rel,
        type: childStat.isDirectory() ? "dir" : "file",
        size: childStat.size,
        mtimeMs: childStat.mtimeMs,
      });
      if (childStat.isDirectory()) walk(full);
    }
  };
  walk(targetPath);
  return { exists: true, type: "dir", entries };
}

const productionBefore = productionPaths.map(snapshotPath);

function makeSafeStorage(options = {}) {
  return {
    isEncryptionAvailable: () => options.available !== false,
    encryptString: (value) => {
      if (options.failEncrypt) throw new Error("encrypt failed");
      return Buffer.from(`enc:${Buffer.from(String(value), "utf8").toString("base64")}`, "utf8");
    },
    decryptString: (buffer) => {
      if (options.failDecrypt) throw new Error("decrypt failed");
      const raw = Buffer.from(buffer).toString("utf8");
      if (!raw.startsWith("enc:")) throw new Error("bad ciphertext");
      return Buffer.from(raw.slice(4), "base64").toString("utf8");
    },
  };
}

function initializeStore(suffix, safeStorage = makeSafeStorage()) {
  const root = path.join(userData, suffix);
  fs.mkdirSync(root, { recursive: true });
  credentialStore.initializeCredentialStore({
    userDataPath: root,
    safeStorage,
  });
  return {
    root,
    credentialPath: credentialStore.getCredentialStorePathForTests(),
  };
}

function readIfExists(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
}

function assertNoMarkerIn(value, marker, label) {
  assert.strictEqual(String(value || "").includes(marker), false, `${label} leaked marker`);
}

function assertNoSecretFields(value, label) {
  const text = JSON.stringify(value);
  for (const marker of Object.values(MARKERS)) {
    assertNoMarkerIn(text, marker, label);
  }
  assert.strictEqual(/ciphertext/i.test(text), false, `${label} exposed ciphertext`);
}

async function testCredentials() {
  const secure = initializeStore("secure");
  fs.writeFileSync(settingsPath, JSON.stringify({ use_ollama: false, ollama_model: "llama3.2:3b" }, null, 2));
  const saved = credentialStore.setOpenAIKey(MARKERS.openai);
  assert.strictEqual(saved.success, true);
  const credentialFile = readIfExists(secure.credentialPath);
  assert.ok(credentialFile);
  assertNoMarkerIn(credentialFile, MARKERS.openai, "credential file");
  assertNoMarkerIn(readIfExists(settingsPath), MARKERS.openai, "normal settings");
  const publicState = credentialStore.getPublicCredentialState();
  assert.strictEqual(publicState.hasOpenAIKey, true);
  assertNoSecretFields(publicState, "public credential state");
  pass("Test A - Secure save");

  let receivedAuthorization = null;
  const backendKey = credentialStore.getOpenAIKey();
  const response = await queryOpenAI([{ role: "user", content: "hello" }], backendKey.key, {
    requestId: "PHASE4-B",
    fetchImpl: async (_url, options) => {
      receivedAuthorization = options.headers.Authorization;
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "mock response" } }] }),
      };
    },
  });
  assert.strictEqual(response.text, "mock response");
  assert.strictEqual(receivedAuthorization, `Bearer ${MARKERS.openai}`);
  assertNoSecretFields(publicState, "renderer public response");
  pass("Test B - Decrypt for backend only");

  const cleared = credentialStore.deleteOpenAIKey();
  assert.strictEqual(cleared.success, true);
  assert.strictEqual(credentialStore.hasOpenAIKey().hasOpenAIKey, false);
  assert.strictEqual(credentialStore.getOpenAIKey().key, null);
  pass("Test C - Clear credential");

  initializeStore("invalid");
  const invalidBefore = fs.existsSync(credentialStore.getCredentialStorePathForTests())
    ? fs.readFileSync(credentialStore.getCredentialStorePathForTests(), "utf8")
    : "";
  for (const value of ["", "line\nbreak", "bad\u0001key", "YOUR_API_KEY", `sk-${"A".repeat(5000)}`]) {
    const result = credentialStore.setOpenAIKey(value);
    assert.strictEqual(result.code, "INVALID_CREDENTIAL");
  }
  const invalidAfter = fs.existsSync(credentialStore.getCredentialStorePathForTests())
    ? fs.readFileSync(credentialStore.getCredentialStorePathForTests(), "utf8")
    : "";
  assert.strictEqual(invalidAfter, invalidBefore);
  pass("Test D - Invalid key input");

  const unavailable = initializeStore("unavailable", makeSafeStorage({ available: false }));
  const unavailableSave = credentialStore.setOpenAIKey(MARKERS.openai);
  assert.strictEqual(unavailableSave.code, "SECURE_STORAGE_UNAVAILABLE");
  assert.strictEqual(fs.existsSync(unavailable.credentialPath), false);
  assert.strictEqual(credentialStore.getPublicCredentialState().hasOpenAIKey, false);
  pass("Test E - Encryption unavailable");

  const corrupt = initializeStore("corrupt");
  fs.writeFileSync(corrupt.credentialPath, JSON.stringify({
    schema_version: 1,
    credentials: {
      openai: {
        ciphertext: "not-valid-ciphertext",
      },
    },
  }));
  const corruptRead = credentialStore.getOpenAIKey();
  assert.strictEqual(corruptRead.code, "CREDENTIAL_STORE_CORRUPT");
  pass("Test F - Credential-store corruption");

  const atomic = initializeStore("atomic");
  assert.strictEqual(credentialStore.setOpenAIKey(MARKERS.openai).success, true);
  const originalRename = fs.renameSync;
  fs.renameSync = () => {
    throw new Error("simulated rename failure");
  };
  try {
    const failedWrite = credentialStore.setOpenAIKey("sk-PHASE4_SECOND_SECRET_45EF");
    assert.strictEqual(failedWrite.code, "CREDENTIAL_SAVE_FAILED");
  } finally {
    fs.renameSync = originalRename;
  }
  assert.strictEqual(credentialStore.getOpenAIKey().key, MARKERS.openai);
  const tempFiles = fs.readdirSync(path.dirname(credentialStore.getCredentialStorePathForTests()))
    .filter(name => name.endsWith(".tmp"));
  assert.strictEqual(tempFiles.length, 0);
  pass("Test G - Atomic write failure");

  const migration = initializeStore("migration");
  const legacySettingsPath = path.join(migration.root, "settings.json");
  fs.writeFileSync(legacySettingsPath, JSON.stringify({
    use_ollama: false,
    openai_api_key: MARKERS.legacy,
    ollama_model: "llama3.2:3b",
  }, null, 2));
  const legacyRaw = JSON.parse(fs.readFileSync(legacySettingsPath, "utf8"));
  const migrated = credentialStore.migrateLegacyCredentials({
    settings: legacyRaw,
    settingsPath: legacySettingsPath,
  });
  assert.strictEqual(migrated.migrated, true);
  assert.strictEqual(credentialStore.getOpenAIKey().key, MARKERS.legacy);
  assertNoMarkerIn(readIfExists(legacySettingsPath), MARKERS.legacy, "sanitized legacy settings");
  const again = credentialStore.migrateLegacyCredentials({
    settings: JSON.parse(fs.readFileSync(legacySettingsPath, "utf8")),
    settingsPath: legacySettingsPath,
  });
  assert.strictEqual(again.migrated, false);
  pass("Test H - User-data plaintext migration");

  const migrationFail = initializeStore("migration-fail", makeSafeStorage({ failEncrypt: true }));
  const failSettingsPath = path.join(migrationFail.root, "settings.json");
  fs.writeFileSync(failSettingsPath, JSON.stringify({
    openai_api_key: MARKERS.legacy,
  }, null, 2));
  const failedMigration = credentialStore.migrateLegacyCredentials({
    settings: JSON.parse(fs.readFileSync(failSettingsPath, "utf8")),
    settingsPath: failSettingsPath,
  });
  assert.strictEqual(failedMigration.code, "CREDENTIAL_SAVE_FAILED");
  assert.ok(readIfExists(failSettingsPath).includes(MARKERS.legacy));
  pass("Test I - Migration encryption failure");

  const repositorySettings = {
    use_ollama: true,
    openai_api_key: MARKERS.legacy,
  };
  const inspection = credentialStore.inspectRepositorySettings(repositorySettings);
  assert.strictEqual(inspection.hasInsecureCredentialField, true);
  const sanitizedRepository = credentialStore.sanitizeSettings(repositorySettings);
  assert.strictEqual(sanitizedRepository.openai_api_key, undefined);
  pass("Test J - Repository fallback rejection");

  const publicResponses = [
    credentialStore.getPublicCredentialState(),
    credentialStore.sanitizeSettings({ openai_api_key: MARKERS.openai, use_ollama: true }),
    sanitizedRepository,
  ];
  for (const item of publicResponses) {
    assertNoSecretFields(item, "public settings/credential response");
  }
  pass("Test K - Renderer non-disclosure");
}

function testUiAndCsp() {
  const html = fs.readFileSync(path.join(projectRoot, "ui", "index.html"), "utf8");
  const settingsJs = fs.readFileSync(path.join(projectRoot, "ui", "settings.js"), "utf8");

  assert.ok(/id="apiKeyInput"[^>]*type="password"/.test(html));
  assert.ok(/clearOpenAIKeyInput\(\)/.test(settingsJs));
  assert.ok(/getPublicSettings/.test(settingsJs));
  assert.ok(!/openai_api_key\s*\|\|/.test(settingsJs));
  pass("Test L - UI cleanup");

  const csp = CONTENT_SECURITY_POLICY;
  const scriptSrc = csp.split(";").find(part => part.trim().startsWith("script-src")) || "";
  assert.ok(!scriptSrc.includes("'unsafe-inline'"));
  assert.ok(!scriptSrc.includes("'unsafe-eval'"));
  assert.ok(!scriptSrc.includes("*"));
  assert.ok(!/https?:\/\//.test(scriptSrc));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  pass("Test M - No unsafe script directives");

  const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
    .filter(match => match[1].trim());
  assert.strictEqual(inlineScripts.length, 0);
  pass("Test N - No inline scripts");

  assert.strictEqual(/\son[a-z]+\s*=/i.test(html), false);
  assert.strictEqual(/javascript:/i.test(html), false);
  pass("Test O - No inline event handlers");

  const productionJs = [
    "main.js",
    "preload.js",
    "ui/renderer.js",
    "ui/workspace.js",
    "ui/settings.js",
  ].map(file => fs.readFileSync(path.join(projectRoot, file), "utf8")).join("\n");
  assert.strictEqual(/\beval\s*\(/.test(productionJs), false);
  assert.strictEqual(/new\s+Function\b/.test(productionJs), false);
  assert.strictEqual(/setTimeout\s*\(\s*["'`]/.test(productionJs), false);
  assert.strictEqual(/setInterval\s*\(\s*["'`]/.test(productionJs), false);
  pass("Test P - No dynamic evaluation");

  assert.ok(html.includes('<script src="settings.js"></script>'));
  assert.ok(html.includes('<script src="workspace.js"></script>'));
  assert.ok(html.includes('<script src="renderer.js"></script>'));
  pass("Test Q - UI functionality under CSP");
}

function testBrowserSecurity() {
  const mainSource = fs.readFileSync(path.join(projectRoot, "main.js"), "utf8");

  for (const expected of [
    "contextIsolation: true",
    "nodeIntegration: false",
    "sandbox: true",
    "webSecurity: true",
    "allowRunningInsecureContent: false",
    "webviewTag: false",
  ]) {
    assert.ok(mainSource.includes(expected), expected);
  }
  pass("Test R - BrowserWindow options");

  assert.ok(mainSource.includes("will-navigate"));
  assert.strictEqual(browserSecurity.isTrustedAppUrl("https://example.com", path.join(projectRoot, "ui", "index.html")), false);
  assert.strictEqual(browserSecurity.isTrustedAppUrl("javascript:alert(1)", path.join(projectRoot, "ui", "index.html")), false);
  assert.strictEqual(browserSecurity.isTrustedAppUrl("data:text/html,hi", path.join(projectRoot, "ui", "index.html")), false);
  pass("Test S - Navigation blocked");

  assert.ok(mainSource.includes("setWindowOpenHandler"));
  assert.ok(mainSource.includes("action: \"deny\""));
  pass("Test T - Popups denied");

  const validExternal = browserSecurity.validateExternalUrl("https://example.com/path?q=1");
  assert.strictEqual(validExternal.url, "https://example.com/path?q=1");
  pass("Test U - Valid external HTTPS action");

  for (const rawUrl of [
    "http://example.com",
    "https://user:pass@example.com",
    "file:///tmp/test",
    "javascript:alert(1)",
    "data:text/html,hi",
    "not a url",
  ]) {
    assert.strictEqual(browserSecurity.validateExternalUrl(rawUrl).code, "EXTERNAL_URL_BLOCKED");
  }
  pass("Test V - Unsafe external URLs");

  assert.ok(mainSource.includes("setPermissionRequestHandler"));
  assert.ok(mainSource.includes("setPermissionCheckHandler"));
  assert.ok(mainSource.includes('permission === "media"'));
  pass("Test W - Permissions default deny");

  assert.ok(mainSource.includes("webContents === mainWindow.webContents"));
  pass("Test X - Trusted microphone policy");
}

function runLeakScan() {
  const logPayload = JSON.stringify(capturedLogs);
  for (const [name, marker] of Object.entries(MARKERS)) {
    assertNoMarkerIn(logPayload, marker, `logs/${name}`);
    assertNoMarkerIn(readIfExists(settingsPath), marker, `settings/${name}`);
  }

  const scanTemp = (dir) => {
    if (!fs.existsSync(dir)) return "";
    const parts = [];
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        parts.push(scanTemp(full));
      } else if (stat.size < 1024 * 1024) {
        parts.push(fs.readFileSync(full, "utf8"));
      }
    }
    return parts.join("\n");
  };

  const tempPayload = scanTemp(tempRoot);
  for (const [name, marker] of Object.entries(MARKERS)) {
    if (name === "legacy") {
      assert.ok(tempPayload.includes(marker), "legacy marker should remain only in failed migration fixture");
      continue;
    }
    assertNoMarkerIn(tempPayload, marker, `temp artifacts/${name}`);
  }

  pass("Secret leak scan");
}

async function run() {
  await testCredentials();
  testUiAndCsp();
  testBrowserSecurity();
  runLeakScan();

  const productionAfter = productionPaths.map(snapshotPath);
  assert.deepStrictEqual(productionAfter, productionBefore);
  pass("Production-state protection");

  console.log = originalConsole.log;
  console.warn = originalConsole.warn;
  console.error = originalConsole.error;

  for (const message of passMessages) {
    console.log(message);
  }
}

run().catch((err) => {
  console.log = originalConsole.log;
  console.warn = originalConsole.warn;
  console.error = originalConsole.error;
  console.error("FAIL Phase 4 verifier", {
    message: err?.message || String(err),
    lastPass: passMessages[passMessages.length - 1] || null,
  });
  process.exitCode = 1;
}).finally(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {}
});
