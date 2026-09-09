const assert = require("assert");
const fs = require("fs");
const path = require("path");

const {
  createSubmissionReplayCache,
  hasMeaningfulText,
  normalizeSubmissionMetadata,
} = require("./services/submissionReplay");
const { safeErrorMetadata } = require("./services/safeLog");

const MARKERS = {
  transcript: "PHASE5_TRANSCRIPT_SECRET_71AD",
  error: "PHASE5_ERROR_SECRET_82BE",
  message: "PHASE5_MESSAGE_SECRET_93CF",
};

function pass(name) {
  console.log(`PASS ${name}`);
}

function read(file) {
  return fs.readFileSync(path.join(__dirname, file), "utf8");
}

function testReplaySameSubmissionId() {
  const cache = createSubmissionReplayCache();
  const first = cache.accept({ id: "submission-1", source: "voice-final" });
  const second = cache.accept({ id: "submission-1", source: "voice-final" });

  assert.strictEqual(first.accepted, true);
  assert.strictEqual(second.accepted, false);
  assert.strictEqual(second.code, "DUPLICATE_SUBMISSION");
  pass("Test W - Same submission ID twice");
}

function testReplaySameTextNewIds() {
  const cache = createSubmissionReplayCache();
  const first = cache.accept({ id: "submission-a", source: "manual-click" });
  const second = cache.accept({ id: "submission-b", source: "manual-click" });

  assert.strictEqual(first.accepted, true);
  assert.strictEqual(second.accepted, true);
  pass("Test X - Same text with new IDs");
}

function testMissingSubmissionMetadata() {
  const legacy = normalizeSubmissionMetadata(null);
  const malformed = normalizeSubmissionMetadata({ source: "voice-final" });
  const unknownSource = normalizeSubmissionMetadata({ id: "submission-2", source: "unknown-source" });

  assert.deepStrictEqual(legacy, { submission: null });
  assert.strictEqual(malformed.code, "INVALID_SUBMISSION_ID");
  assert.strictEqual(unknownSource.code, "INVALID_SUBMISSION_SOURCE");
  pass("Test Y - Missing submission metadata");
}

function testEmptyMainPayloadSemantics() {
  assert.strictEqual(hasMeaningfulText(""), false);
  assert.strictEqual(hasMeaningfulText("   \n\t "), false);
  assert.strictEqual(hasMeaningfulText("... !!!"), false);
  assert.strictEqual(hasMeaningfulText("hello"), true);
  pass("Test Z - Empty main payload");
}

function testReplayCacheBounds() {
  let now = 1000;
  const cache = createSubmissionReplayCache({
    ttlMs: 100,
    maxEntries: 3,
    now: () => now,
  });

  cache.accept({ id: "id-1", source: "manual-click" });
  cache.accept({ id: "id-2", source: "manual-click" });
  cache.accept({ id: "id-3", source: "manual-click" });
  cache.accept({ id: "id-4", source: "manual-click" });
  cache.accept({ id: "id-5", source: "manual-click" });

  assert.ok(cache.size() <= 3);
  assert.strictEqual(cache.accept({ id: "id-5", source: "manual-click" }).accepted, false);

  now += 200;
  cache.prune();
  assert.strictEqual(cache.size(), 0);
  assert.strictEqual(cache.accept({ id: "id-5", source: "manual-click" }).accepted, true);
  pass("Test AA - Replay cache bounds");
}

function testBoundedIdValidation() {
  const longId = "x".repeat(500);
  const normalized = normalizeSubmissionMetadata({
    id: longId,
    source: "voice-final",
    speechSessionId: "s".repeat(500),
    transcriptId: "t".repeat(500),
  });

  assert.strictEqual(normalized.submission.id.length, 160);
  assert.strictEqual(normalized.submission.speechSessionId.length, 160);
  assert.strictEqual(normalized.submission.transcriptId.length, 160);
  pass("Test Y.1 - Bounded ID validation");
}

function testMainReplayOrdering() {
  const mainSource = read("main.js");
  const queryHandlers = [...mainSource.matchAll(/ipcMain\.handle\("query-ai"/g)];
  assert.strictEqual(queryHandlers.length, 1);
  const handlerStart = queryHandlers[0].index;
  const handlerEnd = mainSource.indexOf("// ===================== PDF IPC", handlerStart);
  assert.ok(handlerEnd > handlerStart, "query-ai handler boundary not found");
  const queryHandlerSource = mainSource.slice(handlerStart, handlerEnd);

  const replayIndex = queryHandlerSource.indexOf("submissionReplayCache.accept(submission)");
  assert.ok(replayIndex > 0, "main query handler does not call replay cache");

  const routingMarkers = [
    "desktopAutomation.handle",
    "fileAssistant.handle",
    "productivityAssistant.handle",
    "memoryService.handleCommand",
    "documents.searchDocs",
    "queryAIBackend(enhancedConversation",
  ];

  for (const marker of routingMarkers) {
    const index = queryHandlerSource.indexOf(marker);
    assert.ok(index > replayIndex, `${marker} appears before replay protection`);
  }

  assert.strictEqual(mainSource.includes("lastRecognized"), false);
  pass("Test W.1 - Main replay protection precedes routing");
}

function testSafeErrorMetadata() {
  const err = new Error(`outer ${MARKERS.error}`);
  err.stack = `stack ${MARKERS.error}`;
  err.response = {
    data: `nested ${MARKERS.error}`,
    config: {
      headers: {
        Authorization: `Bearer ${MARKERS.error}`,
      },
    },
  };
  err.request = {
    body: MARKERS.message,
  };

  const safe = safeErrorMetadata(err, {
    component: "phase5",
    operation: "error-test",
  });
  const serialized = JSON.stringify(safe);

  assert.ok(!serialized.includes(MARKERS.error));
  assert.ok(!serialized.includes(MARKERS.message));
  assert.ok(serialized.includes("phase5"));
  assert.ok(serialized.length < 800);
  pass("Test AC - Raw error confidentiality");
}

function testStaticRawLogScan() {
  const files = [
    "ui/renderer.js",
    "preload.js",
    "main.js",
    "services/speechBridge.js",
    "services/wakeWordService.js",
    "services/whisper_service.js",
  ];
  const forbidden = [
    /Vosk Final:/,
    /Partial:/,
    /Renderer received/,
    /Sending message:/,
    /lastRecognized/,
    /_speechHandlersBound/,
    /console\.error\(\s*(err|error|e)\s*\)/,
    /console\.log\(\s*(text|message|transcript|spokenText|speechBuffer)\s*\)/,
    /JSON\.stringify\(conversation\)/,
    /prompt preview/i,
  ];

  for (const file of files) {
    const source = read(file);
    for (const pattern of forbidden) {
      assert.ok(!pattern.test(source), `${file} matched ${pattern}`);
    }
  }

  pass("Test AF - Static raw-log scan");
}

function testNoSecretMarkersInProductionSources() {
  const productionFiles = [
    "ui/renderer.js",
    "preload.js",
    "main.js",
    "services/speechBridge.js",
    "services/wakeWordService.js",
    "services/whisper_service.js",
    "services/safeLog.js",
    "services/submissionReplay.js",
  ];

  for (const file of productionFiles) {
    const source = read(file);
    for (const marker of Object.values(MARKERS)) {
      assert.ok(!source.includes(marker), `${file} leaked test marker ${marker}`);
    }
  }

  pass("Test AF.1 - No verification markers in production sources");
}

function run() {
  testReplaySameSubmissionId();
  testReplaySameTextNewIds();
  testMissingSubmissionMetadata();
  testEmptyMainPayloadSemantics();
  testReplayCacheBounds();
  testBoundedIdValidation();
  testMainReplayOrdering();
  testSafeErrorMetadata();
  testStaticRawLogScan();
  testNoSecretMarkersInProductionSources();
}

run();
