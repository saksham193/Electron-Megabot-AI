const fs = require("fs");
const os = require("os");
const path = require("path");

const SENTINEL_FILE = ".megabot-test-profile.json";
const STATUS_FILE = "megabot-smoke-status.json";

let configured = false;
let runtimeConfig = {
  smokeTest: false,
  smokeMode: "",
  testProfile: "",
  testRunId: "",
  statusPath: "",
};

function getArgValue(argv, name) {
  const prefix = `${name}=`;
  const inline = argv.find((arg) => typeof arg === "string" && arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length).replace(/^"|"$/g, "");

  const index = argv.indexOf(name);
  if (index >= 0 && index + 1 < argv.length) {
    return String(argv[index + 1] || "").replace(/^"|"$/g, "");
  }

  return "";
}

function hasArg(argv, name) {
  return argv.includes(name) || argv.some((arg) => typeof arg === "string" && arg.startsWith(`${name}=`));
}

function normalizeForCompare(value) {
  return path.resolve(value).toLowerCase();
}

function isPathWithin(parent, child) {
  const parentResolved = path.resolve(parent);
  const childResolved = path.resolve(child);
  const relative = path.relative(parentResolved, childResolved);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function readSentinel(profilePath) {
  const sentinelPath = path.join(profilePath, SENTINEL_FILE);
  const raw = fs.readFileSync(sentinelPath, "utf8");
  const parsed = JSON.parse(raw);
  return {
    sentinelPath,
    runId: typeof parsed.runId === "string" ? parsed.runId : "",
    createdBy: typeof parsed.createdBy === "string" ? parsed.createdBy : "",
  };
}

function validateTestProfile(profilePath, runId, env = process.env) {
  if (!profilePath || !runId) {
    throw new Error("Smoke-test profile and run token are required.");
  }

  if (!path.isAbsolute(profilePath)) {
    throw new Error("Smoke-test profile must be an absolute path.");
  }

  const normalized = path.resolve(profilePath);
  const parsed = path.parse(normalized);
  if (normalizeForCompare(normalized) === normalizeForCompare(parsed.root)) {
    throw new Error("Smoke-test profile cannot be a filesystem root.");
  }

  const originalParts = String(profilePath).split(/[\\/]+/);
  if (originalParts.includes("..")) {
    throw new Error("Smoke-test profile cannot contain parent traversal.");
  }

  if (!fs.existsSync(normalized)) {
    throw new Error("Smoke-test profile must already exist.");
  }

  const realProfile = fs.realpathSync.native
    ? fs.realpathSync.native(normalized)
    : fs.realpathSync(normalized);
  const realTemp = fs.realpathSync.native
    ? fs.realpathSync.native(os.tmpdir())
    : fs.realpathSync(os.tmpdir());

  if (!isPathWithin(realTemp, realProfile)) {
    throw new Error("Smoke-test profile must be under the OS temporary directory.");
  }

  if (normalizeForCompare(realProfile) === normalizeForCompare(realTemp)) {
    throw new Error("Smoke-test profile cannot be the OS temporary root.");
  }

  const appData = env.APPDATA ? path.resolve(env.APPDATA) : "";
  if (appData && normalizeForCompare(realProfile) === normalizeForCompare(appData)) {
    throw new Error("Smoke-test profile cannot be APPDATA.");
  }

  const productionProfile = appData
    ? path.join(appData, "megabot-desktop-assistant")
    : "";
  if (productionProfile && normalizeForCompare(realProfile) === normalizeForCompare(productionProfile)) {
    throw new Error("Smoke-test profile cannot be the production Megabot profile.");
  }

  const repoRoot = path.resolve(__dirname, "..");
  if (isPathWithin(repoRoot, realProfile) || normalizeForCompare(realProfile) === normalizeForCompare(repoRoot)) {
    throw new Error("Smoke-test profile cannot be inside the repository.");
  }

  const sentinel = readSentinel(realProfile);
  if (sentinel.runId !== runId || sentinel.createdBy !== "megabot-phase6b") {
    throw new Error("Smoke-test profile sentinel did not match this run.");
  }

  return {
    profilePath: realProfile,
    sentinelPath: sentinel.sentinelPath,
  };
}

function configureBeforeReady(app, argv = process.argv, env = process.env) {
  if (configured) return runtimeConfig;

  const smokeTest = hasArg(argv, "--megabot-smoke-test") || env.MEGABOT_SMOKE_TEST === "1";
  if (!smokeTest) {
    configured = true;
    return runtimeConfig;
  }

  const smokeMode = getArgValue(argv, "--megabot-smoke-mode") || env.MEGABOT_SMOKE_MODE || "clean";
  const testProfile = getArgValue(argv, "--megabot-test-profile") || env.MEGABOT_TEST_PROFILE || "";
  const testRunId = getArgValue(argv, "--megabot-test-run") || env.MEGABOT_TEST_RUN_ID || "";
  const validation = validateTestProfile(testProfile, testRunId, env);
  const profile = validation.profilePath;
  const dataDir = path.join(profile, "data");
  const ocrRoot = path.join(profile, "ocr");

  app.setPath("userData", profile);
  try {
    app.setPath("crashDumps", path.join(profile, "crashDumps"));
  } catch {}

  env.MEGABOT_SMOKE_TEST = "1";
  env.MEGABOT_SMOKE_MODE = smokeMode;
  env.MEGABOT_TEST_RUN_ID = testRunId;
  env.MEGABOT_USER_DATA_DIR = profile;
  env.MEGABOT_DATA_DIR = dataDir;
  env.MEGABOT_WORKSPACE_DB_PATH = path.join(dataDir, "workspace.sqlite");
  env.MEGABOT_DOCUMENT_STORE_PATH = path.join(profile, "document_store.json");
  env.MEGABOT_MEMORY_STORE_PATH = path.join(profile, "memory_store.json");
  env.MEGABOT_OCR_ROOT = ocrRoot;
  env.MEGABOT_DISABLE_OLLAMA_AUTOSTART = "1";
  env.MEGABOT_DISABLE_MICROPHONE = "1";
  env.MEGABOT_SUPPRESS_NOTIFICATIONS = "1";
  env.MEGABOT_DISCOVERY_ROOT = path.join(profile, "fixtures");

  runtimeConfig = {
    smokeTest: true,
    smokeMode,
    testProfile: profile,
    testRunId,
    statusPath: path.join(profile, STATUS_FILE),
  };
  configured = true;
  return runtimeConfig;
}

function isSmokeTest() {
  return runtimeConfig.smokeTest || process.env.MEGABOT_SMOKE_TEST === "1";
}

function getRuntimeConfig() {
  return { ...runtimeConfig };
}

function writeSmokeStatus(payload = {}) {
  if (!runtimeConfig.statusPath) return false;
  fs.mkdirSync(path.dirname(runtimeConfig.statusPath), { recursive: true });
  fs.writeFileSync(
    runtimeConfig.statusPath,
    JSON.stringify({
      schema_version: 1,
      runId: runtimeConfig.testRunId,
      mode: runtimeConfig.smokeMode,
      ...payload,
    }, null, 2),
    "utf8"
  );
  return true;
}

module.exports = {
  SENTINEL_FILE,
  STATUS_FILE,
  configureBeforeReady,
  getRuntimeConfig,
  isSmokeTest,
  validateTestProfile,
  writeSmokeStatus,
};
