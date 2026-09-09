const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const projectRoot = __dirname;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "megabot-phase2-docs-"));
const tempCwd = path.join(tempRoot, "cwd");
fs.mkdirSync(tempCwd, { recursive: true });

const productionPaths = [
  path.join(projectRoot, "document_store.json"),
  path.join(projectRoot, "data", "workspace.sqlite"),
  path.join(projectRoot, "data", "users"),
];

function snapshotPath(target) {
  if (!fs.existsSync(target)) return { exists: false };
  const stat = fs.statSync(target);
  if (stat.isDirectory()) {
    let files = 0;
    let bytes = 0;
    let latestMtimeMs = stat.mtimeMs;
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const entryPath = path.join(dir, entry.name);
        const entryStat = fs.statSync(entryPath);
        latestMtimeMs = Math.max(latestMtimeMs, entryStat.mtimeMs);
        if (entry.isDirectory()) {
          walk(entryPath);
        } else {
          files += 1;
          bytes += entryStat.size;
        }
      }
    };
    walk(target);
    return { exists: true, type: "dir", files, bytes, latestMtimeMs };
  }

  const hash = crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex");
  return { exists: true, type: "file", size: stat.size, mtimeMs: stat.mtimeMs, hash };
}

const productionBefore = productionPaths.map(snapshotPath);

process.chdir(tempCwd);
process.env.MEGABOT_DOCUMENT_DETERMINISTIC_EMBEDDINGS = "1";

const documents = require(path.join(projectRoot, "services", "documentBridge"));
const workspaceService = require(path.join(projectRoot, "services", "workspaceService"));
const workspaceDb = require(path.join(projectRoot, "services", "workspaceDb"));

const MARKERS = {
  alpha: "ALPHA_PRIVATE_TOKEN_A71C",
  bravo: "BRAVO_PRIVATE_TOKEN_B92D",
  charlie: "CHARLIE_CHAT_TOKEN_C13F",
  delta: "DELTA_CHAT_TOKEN_D24A",
  legacy: "LEGACY_UNSCOPED_TOKEN_L55E",
  ownerless: "OWNERLESS_BAD_TOKEN_O66F",
};

const originalConsole = {
  log: console.log,
  error: console.error,
  warn: console.warn,
  debug: console.debug,
};
const capturedLogs = [];

function captureConsole() {
  for (const level of Object.keys(originalConsole)) {
    console[level] = (...args) => {
      capturedLogs.push({ level, args });
    };
  }
}

function restoreConsole() {
  Object.assign(console, originalConsole);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function stopService() {
  await documents.stopDocumentService();
}

async function startService(storePath, env = {}) {
  await stopService();
  process.env.MEGABOT_DOCUMENT_STORE_PATH = storePath;
  for (const [key, value] of Object.entries(env)) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
  documents.startDocumentService();
  const health = await documents.serviceHealth();
  return health;
}

function readStore(storePath) {
  return JSON.parse(fs.readFileSync(storePath, "utf8"));
}

function assertNoMarkerInResults(results, marker, label) {
  const payload = JSON.stringify(results || []);
  assert.strictEqual(payload.includes(marker), false, `${label} leaked a foreign marker`);
}

function assertHasMarker(results, marker, label) {
  const payload = JSON.stringify(results || []);
  assert.strictEqual(payload.includes(marker), true, `${label} did not return expected marker`);
}

async function ingest(userId, source, text, extra = {}) {
  const result = await documents.ingestDocument({
    userId,
    source,
    extractedText: text,
    mimeType: "application/pdf",
    size: Buffer.byteLength(text),
    ...extra,
  });
  assert(!result.error, `ingest failed: ${result.code || result.error}`);
  return result.document.document_id;
}

async function search(userId, query, extra = {}) {
  const result = await documents.searchDocs({
    userId,
    query,
    limit: 10,
    ...extra,
  });
  assert(!result.error, `search failed: ${result.code || result.error}`);
  return result.results || [];
}

async function run() {
  captureConsole();

  const mainStore = path.join(tempRoot, "document_store.v2.json");
  const health = await startService(mainStore, {
    MEGABOT_DOCUMENT_SIMULATE_MIGRATION_FAILURE: null,
  });
  assert.strictEqual(health.status, "ok");

  const userA = "user_phase2_a";
  const userB = "user_phase2_b";

  const docA = await ingest(userA, "alpha.pdf", `${MARKERS.alpha} marine quotations and tidal navigation.`);
  const docB = await ingest(userB, "bravo.pdf", `${MARKERS.bravo} digital imaging and sensor calibration.`);

  const aResults = await search(userA, "marine tidal quotations");
  assertHasMarker(aResults, MARKERS.alpha, "User A search");
  assertNoMarkerInResults(aResults, MARKERS.bravo, "User A search");

  const bResults = await search(userB, "digital imaging sensors");
  assertHasMarker(bResults, MARKERS.bravo, "User B search");
  assertNoMarkerInResults(bResults, MARKERS.alpha, "User B search");
  console.log("PASS Test A - User A and User B retrieval isolated");

  const keywordIsolation = await search(userA, MARKERS.bravo);
  assertNoMarkerInResults(keywordIsolation, MARKERS.bravo, "keyword isolation");
  console.log("PASS Test B - Keyword isolation");

  const vectorIsolation = await search(userA, "calibration optics image sensor");
  assertNoMarkerInResults(vectorIsolation, MARKERS.bravo, "vector isolation");
  console.log("PASS Test C - Vector isolation");

  const missingScope = await documents.searchDocs({ query: "marine" });
  assert.strictEqual(missingScope.code, "AUTH_SCOPE_REQUIRED");
  console.log("PASS Test D - Missing user scope rejected");

  const foreignDocSearch = await documents.searchDocs({
    userId: userA,
    query: "digital imaging",
    documentId: docB,
    limit: 10,
  });
  assert(!foreignDocSearch.error);
  assert.strictEqual((foreignDocSearch.results || []).length, 0);
  assertNoMarkerInResults(foreignDocSearch.results, MARKERS.bravo, "foreign document ID");
  console.log("PASS Test E - Foreign document ID does not disclose");

  const filterDocOne = await ingest(userA, "filter-one.pdf", "FILTER_ONE_ONLY apples notebooks.");
  const filterDocTwo = await ingest(userA, "filter-two.pdf", "FILTER_TWO_ONLY oranges keyboards.");
  const filtered = await search(userA, "oranges keyboards", { documentId: filterDocTwo });
  assertHasMarker(filtered, "FILTER_TWO_ONLY", "document filter");
  assertNoMarkerInResults(filtered, "FILTER_ONE_ONLY", "document filter");
  const filteredOther = await search(userA, "apples notebooks", { documentId: filterDocOne });
  assertHasMarker(filteredOther, "FILTER_ONE_ONLY", "document filter other");
  console.log("PASS Test F - Current-document filter");

  const chatOne = "chat_phase2_one";
  const chatTwo = "chat_phase2_two";
  await ingest(userA, "chat-one.pdf", `${MARKERS.charlie} planning notes.`, { chatId: chatOne });
  await ingest(userA, "chat-two.pdf", `${MARKERS.delta} research notes.`, { chatId: chatTwo });
  const chatScoped = await search(userA, "notes", { chatId: chatOne });
  assertHasMarker(chatScoped, MARKERS.charlie, "chat scoped search");
  assertNoMarkerInResults(chatScoped, MARKERS.delta, "chat scoped search");
  const userWide = await search(userA, "notes");
  assertHasMarker(userWide, MARKERS.charlie, "user-wide chat search");
  assertHasMarker(userWide, MARKERS.delta, "user-wide chat search");
  console.log("PASS Test G - Optional chat scope");

  const unauth = await documents.ingestDocument({
    source: "ownerless.pdf",
    extractedText: "OWNERLESS_SHOULD_NOT_PERSIST",
  });
  assert.strictEqual(unauth.code, "AUTH_SCOPE_REQUIRED");
  const afterUnauth = readStore(mainStore);
  assert.strictEqual(JSON.stringify(afterUnauth).includes("OWNERLESS_SHOULD_NOT_PERSIST"), false);
  console.log("PASS Test H - Unauthenticated ingestion rejected");

  const beforeDuplicate = readStore(mainStore);
  const duplicateOne = await documents.ingestDocument({
    userId: userA,
    source: "duplicate.pdf",
    extractedText: "DUPLICATE_PHASE2_CONTENT stable content.",
    mimeType: "application/pdf",
    size: 128,
  });
  const afterDuplicateOne = readStore(mainStore);
  const duplicateTwo = await documents.ingestDocument({
    userId: userA,
    source: "duplicate-copy.pdf",
    extractedText: "DUPLICATE_PHASE2_CONTENT stable content.",
    mimeType: "application/pdf",
    size: 128,
  });
  const afterDuplicateTwo = readStore(mainStore);
  assert.strictEqual(duplicateOne.document.document_id, duplicateTwo.document.document_id);
  assert.strictEqual(Boolean(duplicateTwo.existing), true);
  assert.strictEqual(afterDuplicateTwo.documents.length, afterDuplicateOne.documents.length);
  assert.strictEqual(afterDuplicateTwo.chunks.length, afterDuplicateOne.chunks.length);
  assert(afterDuplicateOne.documents.length > beforeDuplicate.documents.length);
  console.log("PASS Test I - Same-user duplicate idempotent");

  const sameContentA = await ingest(userA, "same-content.pdf", "CROSS_USER_SAME_CONTENT isolated duplicate.");
  const sameContentB = await ingest(userB, "same-content.pdf", "CROSS_USER_SAME_CONTENT isolated duplicate.");
  assert.notStrictEqual(sameContentA, sameContentB);
  const deleteSameA = await documents.deleteDocument({ userId: userA, documentId: sameContentA });
  assert.strictEqual(deleteSameA.deleted, true);
  const sameContentBSearch = await search(userB, "CROSS_USER_SAME_CONTENT");
  assertHasMarker(sameContentBSearch, "CROSS_USER_SAME_CONTENT", "cross-user same content");
  console.log("PASS Test J - Cross-user same content isolated");

  const sameNameOne = await ingest(userA, "report.pdf", "SAME_NAME_DIFFERENT_CONTENT_ONE");
  const sameNameTwo = await ingest(userA, "report.pdf", "SAME_NAME_DIFFERENT_CONTENT_TWO");
  assert.notStrictEqual(sameNameOne, sameNameTwo);
  console.log("PASS Test K - Same filename different content distinct");

  await workspaceService.initWorkspace();
  const accountA = workspaceService.createAccount({ username: "phase2alice", password: "alice123" });
  const accountB = workspaceService.createAccount({ username: "phase2bob", password: "bob123" });
  assert(!accountA.error && !accountB.error);
  await ingest(accountA.user.id, "delete-a.pdf", "DELETE_USER_A_DOCUMENT_TOKEN");
  await ingest(accountB.user.id, "delete-b.pdf", "DELETE_USER_B_DOCUMENT_TOKEN");
  workspaceService.login({ username: "phase2alice", password: "alice123" });
  const deleteAccountResult = await workspaceService.deleteAccount(
    { password: "alice123" },
    { beforeDeleteUserData: (userId) => documents.deleteUserDocuments({ userId }) }
  );
  assert.strictEqual(deleteAccountResult.success, true);
  const deletedSearch = await search(accountA.user.id, "DELETE_USER_A_DOCUMENT_TOKEN");
  assertNoMarkerInResults(deletedSearch, "DELETE_USER_A_DOCUMENT_TOKEN", "deleted user search");
  const retainedSearch = await search(accountB.user.id, "DELETE_USER_B_DOCUMENT_TOKEN");
  assertHasMarker(retainedSearch, "DELETE_USER_B_DOCUMENT_TOKEN", "remaining user search");
  await stopService();
  await startService(mainStore, { MEGABOT_DOCUMENT_SIMULATE_MIGRATION_FAILURE: null });
  const deletedAfterRestart = await search(accountA.user.id, "DELETE_USER_A_DOCUMENT_TOKEN");
  assertNoMarkerInResults(deletedAfterRestart, "DELETE_USER_A_DOCUMENT_TOKEN", "deleted user restart search");
  console.log("PASS Test L - Account deletion cleanup");

  const legacyStore = path.join(tempRoot, "legacy_document_store.json");
  fs.writeFileSync(legacyStore, JSON.stringify({
    version: 1,
    documents: [{ name: "legacy.pdf", chunks: 1 }],
    chunks: [{ source: "legacy.pdf", text: `${MARKERS.legacy} should never index` }],
  }, null, 2));
  await startService(legacyStore, { MEGABOT_DOCUMENT_SIMULATE_MIGRATION_FAILURE: null });
  const migrated = readStore(legacyStore);
  assert.strictEqual(migrated.schema_version, 2);
  assert.strictEqual(migrated.documents.length, 0);
  assert.strictEqual(migrated.chunks.length, 0);
  assert(fs.readdirSync(path.dirname(legacyStore)).some((name) => name.includes("legacy-unscoped")));
  const legacySearch = await documents.searchDocs({ userId: userA, query: MARKERS.legacy });
  assert.strictEqual((legacySearch.results || []).length, 0);
  console.log("PASS Test M - Legacy migration quarantine");

  const failStore = path.join(tempRoot, "migration_failure_store.json");
  const failLegacy = {
    version: 1,
    documents: [{ name: "legacy-fail.pdf", chunks: 1 }],
    chunks: [{ source: "legacy-fail.pdf", text: "MIGRATION_FAILURE_ORIGINAL" }],
  };
  fs.writeFileSync(failStore, JSON.stringify(failLegacy, null, 2));
  await startService(failStore, { MEGABOT_DOCUMENT_SIMULATE_MIGRATION_FAILURE: "1" });
  const failedHealth = await documents.serviceHealth();
  assert.strictEqual(failedHealth.code || failedHealth.store_error, "STORE_MIGRATION_FAILED");
  assert.deepStrictEqual(readStore(failStore), failLegacy);
  const failedSearch = await documents.searchDocs({ userId: userA, query: "MIGRATION_FAILURE_ORIGINAL" });
  assert.strictEqual(failedSearch.code, "STORE_MIGRATION_FAILED");
  console.log("PASS Test N - Migration failure fails closed");

  await startService(mainStore, { MEGABOT_DOCUMENT_SIMULATE_MIGRATION_FAILURE: null });
  const restartDoc = await ingest(userA, "restart.pdf", "RESTART_CONSISTENCY_TOKEN active before delete.");
  const restartBeforeDelete = await search(userA, "RESTART_CONSISTENCY_TOKEN");
  assertHasMarker(restartBeforeDelete, "RESTART_CONSISTENCY_TOKEN", "restart consistency before delete");
  await documents.deleteDocument({ userId: userA, documentId: restartDoc });
  await stopService();
  await startService(mainStore, { MEGABOT_DOCUMENT_SIMULATE_MIGRATION_FAILURE: null });
  const restartAfterDelete = await search(userA, "RESTART_CONSISTENCY_TOKEN");
  assertNoMarkerInResults(restartAfterDelete, "RESTART_CONSISTENCY_TOKEN", "restart consistency after delete");
  console.log("PASS Test O - Restart consistency");

  const malformedStore = path.join(tempRoot, "malformed_v2_store.json");
  fs.writeFileSync(malformedStore, JSON.stringify({
    schema_version: 2,
    documents: [],
    chunks: [{ source: "bad.pdf", text: `${MARKERS.ownerless} invalid ownerless chunk` }],
  }, null, 2));
  await startService(malformedStore, { MEGABOT_DOCUMENT_SIMULATE_MIGRATION_FAILURE: null });
  const malformedLoaded = readStore(malformedStore);
  assert.strictEqual(malformedLoaded.schema_version, 2);
  assert.strictEqual(malformedLoaded.chunks.length, 0);
  assert(fs.readdirSync(path.dirname(malformedStore)).some((name) => name.includes("invalid-records")));
  const malformedSearch = await documents.searchDocs({ userId: userA, query: MARKERS.ownerless });
  assert.strictEqual((malformedSearch.results || []).length, 0);
  console.log("PASS Test P - Malformed ownerless records excluded");

  await stopService();
  workspaceDb.closeWorkspaceDb();
  restoreConsole();

  const logPayload = JSON.stringify(capturedLogs);
  for (const marker of Object.values(MARKERS)) {
    assert.strictEqual(logPayload.includes(marker), false, `log leak for synthetic marker`);
  }
  for (const entry of capturedLogs) {
    if (entry.args[0] && String(entry.args[0]).startsWith("PASS Test ")) {
      console.log(entry.args[0]);
    }
  }
  console.log("PASS Test S - No document markers in captured logs");

  const productionAfter = productionPaths.map(snapshotPath);
  assert.deepStrictEqual(productionAfter, productionBefore);
  console.log("PASS Test T - Production stores unchanged");
}

run().catch(async (err) => {
  restoreConsole();
  try {
    await stopService();
    workspaceDb.closeWorkspaceDb();
  } catch {}
  console.error("FAIL phase2_document_isolation_verify.js");
  console.error(err.message || String(err));
  process.exit(1);
});
