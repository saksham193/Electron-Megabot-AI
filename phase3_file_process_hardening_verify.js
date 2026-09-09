const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const projectRoot = __dirname;
const tempRoot = fs.mkdtempSync(path.join(projectRoot, ".megabot-phase3-temp-"));
const workerRoot = path.join(tempRoot, "workers");
const pdfRoot = path.join(tempRoot, "pdfs");
const tempStore = path.join(tempRoot, "document_store.json");

fs.mkdirSync(workerRoot, { recursive: true });
fs.mkdirSync(pdfRoot, { recursive: true });

process.env.MEGABOT_DOCUMENT_STORE_PATH = tempStore;
process.env.MEGABOT_DOCUMENT_DETERMINISTIC_EMBEDDINGS = "1";

const fileSelection = require("./services/fileSelection");
const documents = require("./services/documentBridge");
const memory = require("./services/memoryBridge");
const tts = require("./services/ttsBridge");
const {
  MAX_OCR_PAGES,
  MAX_PDF_BYTES,
  OCR_ROOT,
  cleanupStaleOcrDirs,
  extractPdfContent,
  runOfflineOCR,
} = require("./services/documentProcessor");

const MARKERS = {
  pdf: "PHASE3_PRIVATE_PDF_MARKER_1F5A",
  ocr: "PHASE3_PRIVATE_OCR_MARKER_2B8C",
  shell: "PHASE3_SHOULD_NOT_RUN_3C7D",
};

const productionPaths = [
  path.join(projectRoot, "document_store.json"),
  path.join(projectRoot, "data", "workspace.sqlite"),
  path.join(projectRoot, "data", "users"),
  path.join(projectRoot, "temp_ocr"),
];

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
      const itemStat = fs.statSync(full);
      entries.push({
        rel,
        type: itemStat.isDirectory() ? "dir" : "file",
        size: itemStat.size,
        mtimeMs: itemStat.mtimeMs,
      });
      if (itemStat.isDirectory()) walk(full);
    }
  };
  walk(targetPath);
  return { exists: true, type: "dir", entries };
}

const productionBefore = productionPaths.map(snapshotPath);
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

function writePdf(filePath, text) {
  const escaped = String(text)
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
  const body = `%PDF-1.4
1 0 obj
<< /Type /Page >>
stream
BT
(${escaped}) Tj
ET
endstream
endobj
%%EOF
`;
  fs.writeFileSync(filePath, body, "binary");
}

function writeText(filePath, text) {
  fs.writeFileSync(filePath, text, "utf8");
}

function assertCode(result, expected) {
  const codes = Array.isArray(expected) ? expected : [expected];
  assert.ok(codes.includes(result?.code || result?.error), `expected ${codes.join("|")}, got ${JSON.stringify(result)}`);
}

function exists(targetPath) {
  return fs.existsSync(targetPath);
}

async function expectReject(fn, expectedCode) {
  try {
    await fn();
  } catch (err) {
    assert.strictEqual(err.code, expectedCode);
    return;
  }
  assert.fail(`expected ${expectedCode}`);
}

function mockWorkerFactory(text = "ocr text") {
  return async () => ({
    recognize: async () => ({ data: { text } }),
    terminate: async () => {},
  });
}

function writeOneImageConverter() {
  return async (_pdfPath, outputPrefix) => {
    fs.writeFileSync(`${outputPrefix}-1.png`, "png");
  };
}

function writeWorkerScript(name, mode, service = "document") {
  const scriptPath = path.join(workerRoot, `${name}.py`);
  const readyStatus = service === "tts"
    ? "tts_service_ready"
    : service === "memory"
      ? "memory_service_ready"
      : "document_service_ready";
  const source = `
import json
import os
import sys
import threading
import time

mode = ${JSON.stringify(mode)}
service = ${JSON.stringify(service)}
ready_status = ${JSON.stringify(readyStatus)}

def send(value):
    print(json.dumps(value), flush=True)

if mode == "malformed":
    sys.stdout.write("not-json\\n")
    sys.stdout.write("{\\"status\\": ")
    sys.stdout.flush()
    time.sleep(0.02)
    sys.stdout.write(json.dumps(ready_status) + "}\\n")
    sys.stdout.flush()
elif mode != "neverReady":
    send({"status": ready_status})

if mode == "crashSoon":
    threading.Timer(0.06, lambda: os._exit(7)).start()

for line in sys.stdin:
    try:
        data = json.loads(line)
    except Exception:
        data = {}

    if mode == "exitPending":
        time.sleep(0.02)
        os._exit(9)

    if data.get("type") == "shutdown":
        if mode == "ignoreShutdown":
            continue
        send({"status": service + "_shutdown"})
        sys.exit(0)

    if service == "tts" and data.get("type") == "speak":
        send({"status": "completed", "id": data.get("id")})
    elif service == "memory" and data.get("type") == "add":
        send({"id": data.get("id"), "status": "added"})
    elif service == "memory" and data.get("type") == "search":
        send({"id": data.get("id"), "results": []})
    else:
        send({"id": data.get("id"), "status": "ok", "results": [], "result_count": 0, "candidate_count": 0})

while True:
    time.sleep(1)
`;
  fs.writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

function pythonCommand() {
  const venvPython = path.join(__dirname, ".venv", "Scripts", "python.exe");
  if (process.platform === "win32" && fs.existsSync(venvPython)) return venvPython;
  return process.platform === "win32" ? "python" : "python3";
}

async function configureDocumentWorker(mode) {
  await documents.stopDocumentService({ timeoutMs: 300 });
  process.env.MEGABOT_DOCUMENT_PYTHON_CMD = pythonCommand();
  process.env.MEGABOT_DOCUMENT_SERVICE_SCRIPT = writeWorkerScript(`document-${mode}-${Date.now()}`, mode, "document");
  assert.ok(fs.existsSync(process.env.MEGABOT_DOCUMENT_SERVICE_SCRIPT));
  process.env.MEGABOT_DOCUMENT_READINESS_TIMEOUT_MS = "1000";
}

async function configureTtsWorker(mode) {
  await tts.stopTTS({ timeoutMs: 300 });
  process.env.MEGABOT_TTS_PYTHON_CMD = pythonCommand();
  process.env.MEGABOT_TTS_SERVICE_SCRIPT = writeWorkerScript(`tts-${mode}-${Date.now()}`, mode, "tts");
  assert.ok(fs.existsSync(process.env.MEGABOT_TTS_SERVICE_SCRIPT));
}

async function configureMemoryWorker(mode) {
  await memory.stopMemoryService({ timeoutMs: 300 });
  process.env.MEGABOT_MEMORY_PYTHON_CMD = pythonCommand();
  process.env.MEGABOT_MEMORY_SERVICE_SCRIPT = writeWorkerScript(`memory-${mode}-${Date.now()}`, mode, "memory");
  assert.ok(fs.existsSync(process.env.MEGABOT_MEMORY_SERVICE_SCRIPT));
}

async function runFileBoundaryTests() {
  const valid = path.join(pdfRoot, "valid.pdf");
  writePdf(valid, MARKERS.pdf);

  const selection = await fileSelection.registerSelectedDocument(valid, { ownerWebContentsId: 1 });
  assert.ok(selection.selectionToken);
  assert.strictEqual(selection.type, "application/pdf");
  assert.strictEqual(selection.userId, undefined);
  const consumed = await fileSelection.consumeSelectedDocument({
    selectionToken: selection.selectionToken,
    expectedType: "application/pdf",
  }, { ownerWebContentsId: 1 });
  assert.strictEqual(path.basename(consumed.filePath), path.basename(valid));
  assert.ok(fs.existsSync(consumed.filePath));
  const extracted = await extractPdfContent(consumed.filePath);
  assert.ok(extracted.text.includes(MARKERS.pdf));
  pass("Test A - Valid selected PDF");

  const arbitrary = await fileSelection.consumeSelectedDocument({ filePath: valid });
  assertCode(arbitrary, "FILE_SELECTION_REQUIRED");
  pass("Test B - Arbitrary path rejection");

  const forged = await fileSelection.consumeSelectedDocument({ selectionToken: crypto.randomUUID() });
  assertCode(forged, "FILE_SELECTION_INVALID");
  pass("Test C - Forged token");

  const expired = await fileSelection.registerSelectedDocument(valid, { now: () => 1000 });
  const expiredResult = await fileSelection.consumeSelectedDocument(
    { selectionToken: expired.selectionToken },
    { now: () => 1000 + 10 * 60 * 1000 }
  );
  assertCode(expiredResult, "FILE_SELECTION_EXPIRED");
  pass("Test D - Expired token");

  const reusable = await fileSelection.registerSelectedDocument(valid);
  const firstUse = await fileSelection.consumeSelectedDocument({ selectionToken: reusable.selectionToken });
  assert.ok(firstUse.filePath);
  const secondUse = await fileSelection.consumeSelectedDocument({ selectionToken: reusable.selectionToken });
  assertCode(secondUse, "FILE_SELECTION_INVALID");
  pass("Test E - Token reuse");

  const directoryPdf = path.join(pdfRoot, "folder.pdf");
  fs.mkdirSync(directoryPdf);
  const dirResult = await fileSelection.registerSelectedDocument(directoryPdf);
  assertCode(dirResult, "FILE_NOT_REGULAR");
  pass("Test F - Directory path");

  const missing = path.join(pdfRoot, "missing.pdf");
  writePdf(missing, "temporary");
  const missingSelection = await fileSelection.registerSelectedDocument(missing);
  fs.unlinkSync(missing);
  const missingResult = await fileSelection.consumeSelectedDocument({ selectionToken: missingSelection.selectionToken });
  assertCode(missingResult, ["FILE_NOT_FOUND", "FILE_CHANGED"]);
  pass("Test G - Missing file");

  const swapped = path.join(pdfRoot, "swapped.pdf");
  writePdf(swapped, "before swap");
  const swappedSelection = await fileSelection.registerSelectedDocument(swapped);
  writePdf(swapped, "after swap");
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(swapped, future, future);
  const swappedResult = await fileSelection.consumeSelectedDocument({ selectionToken: swappedSelection.selectionToken });
  assertCode(swappedResult, "FILE_CHANGED");
  pass("Test H - Symlink/file swap revalidation");

  const fake = path.join(pdfRoot, "fake.pdf");
  writeText(fake, "not actually a pdf");
  const fakeResult = await fileSelection.registerSelectedDocument(fake);
  assertCode(fakeResult, "FILE_SIGNATURE_INVALID");
  pass("Test I - Renamed non-PDF");

  const oversized = path.join(pdfRoot, "oversized.pdf");
  const fd = fs.openSync(oversized, "w");
  fs.ftruncateSync(fd, MAX_PDF_BYTES + 1);
  fs.closeSync(fd);
  const oversizedResult = await fileSelection.registerSelectedDocument(oversized);
  assertCode(oversizedResult, "FILE_TOO_LARGE");
  pass("Test J - Oversized file");

  const shellName = path.join(pdfRoot, "report & echo SHOULD_NOT_RUN (final).pdf");
  writePdf(shellName, "shell-safe");
  const shellSelection = await fileSelection.registerSelectedDocument(shellName);
  assert.ok(shellSelection.selectionToken);
  let converterPath = null;
  const ocrResult = await runOfflineOCR(shellName, {
    convertPdfToImages: async (pdfPath, outputPrefix) => {
      converterPath = pdfPath;
      fs.writeFileSync(`${outputPrefix}-1.png`, "png");
    },
    createWorker: mockWorkerFactory("shell filename text"),
  });
  assert.strictEqual(converterPath, shellName);
  assert.ok(ocrResult.text.includes("shell filename text"));
  pass("Test K - Shell metacharacter filename");

  const unicode = path.join(pdfRoot, "résumé 測試.pdf");
  writePdf(unicode, "unicode-safe");
  const unicodeSelection = await fileSelection.registerSelectedDocument(unicode);
  assert.ok(unicodeSelection.selectionToken);
  pass("Test L - Unicode filename");
}

async function runOcrTests() {
  const ocrPdf = path.join(pdfRoot, "ocr.pdf");
  writePdf(ocrPdf, MARKERS.ocr);

  const dirs = [];
  await Promise.all([
    runOfflineOCR(ocrPdf, {
      onOcrDirectory: info => dirs.push(info.requestDir),
      convertPdfToImages: async (_pdfPath, outputPrefix) => {
        await new Promise(resolve => setTimeout(resolve, 30));
        fs.writeFileSync(`${outputPrefix}-1.png`, "png");
      },
      createWorker: mockWorkerFactory("first"),
    }),
    runOfflineOCR(ocrPdf, {
      onOcrDirectory: info => dirs.push(info.requestDir),
      convertPdfToImages: async (_pdfPath, outputPrefix) => {
        fs.writeFileSync(`${outputPrefix}-1.png`, "png");
      },
      createWorker: mockWorkerFactory("second"),
    }),
  ]);
  assert.strictEqual(new Set(dirs).size, 2);
  assert.ok(dirs.every(dir => !exists(dir)));
  pass("Test M - Per-request directory");

  let successDir = null;
  await runOfflineOCR(ocrPdf, {
    onOcrDirectory: info => { successDir = info.requestDir; },
    convertPdfToImages: writeOneImageConverter(),
    createWorker: mockWorkerFactory("success"),
  });
  assert.ok(!exists(successDir));
  pass("Test N - Success cleanup");

  let failureDir = null;
  await expectReject(() => runOfflineOCR(ocrPdf, {
    onOcrDirectory: info => { failureDir = info.requestDir; },
    convertPdfToImages: async () => {
      const err = new Error("conversion failed");
      err.code = "OCR_CONVERSION_FAILED";
      throw err;
    },
    createWorker: mockWorkerFactory("failure"),
  }), "OCR_CONVERSION_FAILED");
  assert.ok(!exists(failureDir));
  pass("Test O - Failure cleanup");

  let timeoutDir = null;
  await expectReject(() => runOfflineOCR(ocrPdf, {
    onOcrDirectory: info => { timeoutDir = info.requestDir; },
    convertPdfToImages: async () => {
      const err = new Error("timeout");
      err.code = "OCR_TIMEOUT";
      throw err;
    },
    createWorker: mockWorkerFactory("timeout"),
  }), "OCR_TIMEOUT");
  assert.ok(!exists(timeoutDir));
  pass("Test P - Timeout cleanup");

  let cancelDir = null;
  const controller = new AbortController();
  controller.abort();
  await expectReject(() => runOfflineOCR(ocrPdf, {
    onOcrDirectory: info => { cancelDir = info.requestDir; },
    signal: controller.signal,
    convertPdfToImages: async (_pdfPath, _outputPrefix, options) => {
      if (options.signal?.aborted) {
        const err = new Error("cancelled");
        err.code = "OCR_CANCELLED";
        throw err;
      }
    },
    createWorker: mockWorkerFactory("cancel"),
  }), "OCR_CANCELLED");
  assert.ok(!exists(cancelDir));
  pass("Test Q - Cancellation cleanup");

  fs.mkdirSync(OCR_ROOT, { recursive: true });
  const baseNow = Date.now();
  const oldDir = path.join(OCR_ROOT, `ocr-${crypto.randomUUID()}`);
  const newDir = path.join(OCR_ROOT, `ocr-${crypto.randomUUID()}`);
  const unrelated = path.join(OCR_ROOT, "not-megabot");
  fs.mkdirSync(oldDir, { recursive: true });
  fs.mkdirSync(newDir, { recursive: true });
  fs.mkdirSync(unrelated, { recursive: true });
  const oldTime = new Date(baseNow - 100000);
  const newTime = new Date(baseNow);
  fs.utimesSync(oldDir, oldTime, oldTime);
  fs.utimesSync(newDir, newTime, newTime);
  fs.utimesSync(unrelated, oldTime, oldTime);
  await cleanupStaleOcrDirs({ now: () => baseNow, maxAgeMs: 1000 });
  assert.ok(!exists(oldDir));
  assert.ok(exists(newDir));
  assert.ok(exists(unrelated));
  fs.rmSync(newDir, { recursive: true, force: true });
  fs.rmSync(unrelated, { recursive: true, force: true });
  pass("Test R - Stale startup cleanup");

  let limitDir = null;
  await expectReject(() => runOfflineOCR(ocrPdf, {
    onOcrDirectory: info => { limitDir = info.requestDir; },
    convertPdfToImages: async (_pdfPath, outputPrefix) => {
      for (let i = 0; i < MAX_OCR_PAGES + 1; i += 1) {
        fs.writeFileSync(`${outputPrefix}-${i + 1}.png`, "png");
      }
    },
    createWorker: mockWorkerFactory("limit"),
  }), "OCR_PAGE_LIMIT_EXCEEDED");
  assert.ok(!exists(limitDir));
  pass("Test S - Page/resource limit");
}

async function runLifecycleTests() {
  await configureDocumentWorker("normal");
  const firstStart = documents.startDocumentService();
  const secondStart = documents.startDocumentService();
  await Promise.all([firstStart, secondStart]);
  const firstPid = documents.health().pid;
  await documents.startDocumentService();
  assert.strictEqual(documents.health().pid, firstPid);
  pass("Test T - Single start");
  assert.strictEqual(documents.health().state, "ready");
  pass("Test U - Readiness success");
  await documents.stopDocumentService({ timeoutMs: 300 });

  await configureDocumentWorker("neverReady");
  const timeoutResult = await documents.startDocumentService();
  assertCode(timeoutResult, "SERVICE_NOT_READY");
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.notStrictEqual(documents.health().state, "ready");
  pass("Test V - Readiness timeout");

  await documents.stopDocumentService({ timeoutMs: 300 });
  process.env.MEGABOT_DOCUMENT_PYTHON_CMD = path.join(tempRoot, "missing-executable");
  process.env.MEGABOT_DOCUMENT_SERVICE_SCRIPT = writeWorkerScript("missing-script", "normal", "document");
  const spawnResult = await documents.startDocumentService();
  assertCode(spawnResult, ["DOCUMENT_SERVICE_UNAVAILABLE", "SERVICE_NOT_READY"]);
  pass("Test W - Spawn error");

  await configureDocumentWorker("exitPending");
  await documents.startDocumentService();
  const pendingResult = await documents.serviceHealth();
  assertCode(pendingResult, "DOCUMENT_SERVICE_UNAVAILABLE");
  assert.strictEqual(documents.health().pending, 0);
  pass("Test X - Unexpected exit");

  await configureDocumentWorker("malformed");
  await documents.startDocumentService();
  const malformedResult = await documents.serviceHealth();
  assert.strictEqual(malformedResult.status, "ok");
  pass("Test Y - Malformed stdout");

  const stopResult = await documents.stopDocumentService({ timeoutMs: 300 });
  assert.strictEqual(stopResult.status, "stopped");
  assert.strictEqual(documents.health().state, "stopped");
  pass("Test Z - Graceful stop");

  await configureDocumentWorker("ignoreShutdown");
  await documents.startDocumentService();
  const forcedStop = await documents.stopDocumentService({ timeoutMs: 150 });
  assert.strictEqual(forcedStop.status, "stopped");
  pass("Test AA - Forced stop fallback");

  await configureDocumentWorker("crashSoon");
  await documents.startDocumentService();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.strictEqual(documents.health().running, false);
  pass("Test AB - No restart during shutdown");

  await documents.stopDocumentService({ timeoutMs: 300 });
  assert.strictEqual(documents.health().running, false);
  await documents.searchDocs({ query: "no scope" });
  assert.strictEqual(documents.health().running, false);

  await configureDocumentWorker("normal");
  await documents.startDocumentService();
  assert.strictEqual(documents.health().state, "ready");
  await documents.stopDocumentService({ timeoutMs: 300 });

  await configureMemoryWorker("normal");
  assert.strictEqual(memory.health().running, false);
  const addMemory = await memory.addMemory("test memory");
  assert.strictEqual(addMemory.status, "added");
  assert.strictEqual(memory.health().state, "ready");
  await memory.stopMemoryService({ timeoutMs: 300 });

  await configureTtsWorker("normal");
  assert.strictEqual(tts.health().running, false);
  const spoken = await tts.speak("hello");
  assert.strictEqual(spoken.status, "completed");
  assert.strictEqual(tts.health().state, "ready");
  await tts.stopTTS({ timeoutMs: 300 });
  pass("Test AC - Lazy startup");
}

async function runLeakAndProtectionChecks() {
  const logPayload = JSON.stringify(capturedLogs);
  for (const [name, marker] of Object.entries(MARKERS)) {
    assert.strictEqual(logPayload.includes(marker), false, `synthetic ${name} marker leaked to logs`);
  }

  const productionAfter = productionPaths.map(snapshotPath);
  assert.deepStrictEqual(productionAfter, productionBefore);
}

async function cleanup() {
  await documents.stopDocumentService({ timeoutMs: 300 });
  await memory.stopMemoryService({ timeoutMs: 300 });
  await tts.stopTTS({ timeoutMs: 300 });
  fileSelection.clearSelections();
  delete process.env.MEGABOT_DOCUMENT_PYTHON_CMD;
  delete process.env.MEGABOT_DOCUMENT_SERVICE_SCRIPT;
  delete process.env.MEGABOT_DOCUMENT_READINESS_TIMEOUT_MS;
  delete process.env.MEGABOT_MEMORY_PYTHON_CMD;
  delete process.env.MEGABOT_MEMORY_SERVICE_SCRIPT;
  delete process.env.MEGABOT_TTS_PYTHON_CMD;
  delete process.env.MEGABOT_TTS_SERVICE_SCRIPT;
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

async function run() {
  try {
    await runFileBoundaryTests();
    await runOcrTests();
    await runLifecycleTests();
    await runLeakAndProtectionChecks();
  } finally {
    await cleanup();
  }

  console.log = originalConsole.log;
  console.warn = originalConsole.warn;
  console.error = originalConsole.error;

  for (const message of passMessages) {
    console.log(message);
  }
  console.log("PASS Leak and artifact scan");
  console.log("PASS Production-state protection");
}

run().catch(async (err) => {
  console.log = originalConsole.log;
  console.warn = originalConsole.warn;
  console.error = originalConsole.error;
  try {
    await cleanup();
  } catch {}
  console.error("FAIL Phase 3 verifier", {
    message: err?.message || String(err),
    lastPass: passMessages[passMessages.length - 1] || null,
  });
  process.exitCode = 1;
});
