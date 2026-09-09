const crypto = require("crypto");
const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const SENTINEL_FILE = ".megabot-test-profile.json";
const STATUS_FILE = "megabot-smoke-status.json";
const TIMEOUT_MS = 90000;

const args = process.argv.slice(2);

function argValue(name, fallback = "") {
  const index = args.indexOf(name);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  return fallback;
}

const exePath = path.resolve(
  argValue("--exe", path.join(
    __dirname,
    "release",
    "megabot-desktop-assistant-1.0.0-phase6c-win32-x64",
    "Megabot.exe"
  ))
);
const modes = (argValue("--modes", "clean,upgrade,failure"))
  .split(",")
  .map((mode) => mode.trim())
  .filter(Boolean);

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function knownProfileSnapshot() {
  const appData = process.env.APPDATA || "";
  const profile = appData ? path.join(appData, "megabot-desktop-assistant") : "";
  const knownEntries = [
    "settings.json",
    "credentials.json",
    "document_store.json",
    "memory_store.json",
    "workspace.sqlite",
    path.join("data", "workspace.sqlite"),
  ];
  const snapshot = {
    profile,
    exists: Boolean(profile && fs.existsSync(profile)),
    entries: {},
  };

  if (!snapshot.exists) return snapshot;

  for (const entry of knownEntries) {
    const target = path.join(profile, entry);
    try {
      const stat = fs.statSync(target);
      snapshot.entries[entry] = {
        exists: true,
        isDirectory: stat.isDirectory(),
        size: stat.size,
        mtimeMs: Math.round(stat.mtimeMs),
        sha256: stat.isFile() && entry === "settings.json" ? sha256File(target) : "",
      };
    } catch {
      snapshot.entries[entry] = { exists: false };
    }
  }

  return snapshot;
}

function snapshotsEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function listProcesses() {
  if (process.platform !== "win32") return [];

  try {
    const output = execFileSync("tasklist.exe", ["/fo", "csv", "/nh"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
    });
    return output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.match(/^"([^"]+)","([^"]+)"/))
      .filter(Boolean)
      .map((match) => ({ image: match[1], pid: Number(match[2]) }))
      .filter((item) => /^(megabot|electron|ollama|python|pythonw)\.exe$/i.test(item.image));
  } catch {
    return [];
  }
}

function createProfile(mode) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `megabot-phase6b-${mode}-`));
  const profile = path.join(tempRoot, "userData");
  const runId = crypto.randomUUID();
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(
    path.join(profile, SENTINEL_FILE),
    JSON.stringify({ createdBy: "megabot-phase6b", runId, mode }, null, 2),
    "utf8"
  );

  if (mode === "upgrade") {
    fs.writeFileSync(path.join(profile, "settings.json"), JSON.stringify({
      use_ollama: false,
      ollama_model: "phase6b-smoke-model",
      auto_read_responses: false,
      wake_word_enabled: false,
      openai_api_key: "sk-phase6bsyntheticupgradefakekey",
    }, null, 2), "utf8");

    fs.writeFileSync(path.join(profile, "document_store.json"), JSON.stringify({
      documents: [{ source: "legacy-unscoped.pdf", text: "synthetic legacy document marker" }],
      chunks: [{ source: "legacy-unscoped.pdf", text: "synthetic legacy chunk marker" }],
    }, null, 2), "utf8");
  }

  if (mode === "failure") {
    fs.writeFileSync(path.join(profile, "credentials.json"), "{ corrupt credential store", "utf8");
  }

  return { tempRoot, profile, runId };
}

function removeOwnedTemp(profileInfo) {
  if (!profileInfo?.tempRoot || !profileInfo?.profile) return false;
  const sentinel = path.join(profileInfo.profile, SENTINEL_FILE);
  if (!fs.existsSync(sentinel)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(sentinel, "utf8"));
    if (parsed.runId !== profileInfo.runId || parsed.createdBy !== "megabot-phase6b") return false;
    fs.rmSync(profileInfo.tempRoot, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function spawnPackaged(mode, profileInfo, extraArgs = []) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    childEnv.MEGABOT_SMOKE_TEST = "1";
    childEnv.MEGABOT_DISABLE_OLLAMA_AUTOSTART = "1";
    childEnv.MEGABOT_DISABLE_MICROPHONE = "1";

    const child = spawn(exePath, [
      "--megabot-smoke-test",
      `--megabot-smoke-mode=${mode}`,
      `--megabot-test-profile=${profileInfo.profile}`,
      `--megabot-test-run=${profileInfo.runId}`,
      ...extraArgs,
    ], {
      env: childEnv,
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      resolve({ exitCode: 124, stdout, stderr, timedOut: true });
    }, TIMEOUT_MS);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, stdout, stderr, error: err.message });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 0, stdout, stderr });
    });
  });
}

async function runMode(mode) {
  const beforeProfile = knownProfileSnapshot();
  const beforeProcesses = listProcesses();
  const profileInfo = createProfile(mode);
  const launch = await spawnPackaged(mode, profileInfo);
  const afterProfile = knownProfileSnapshot();
  const afterProcesses = listProcesses();
  const statusPath = path.join(profileInfo.profile, STATUS_FILE);
  let status = null;
  try {
    status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
  } catch {}

  const stdout = launch.stdout || "";
  const stderr = launch.stderr || "";
  const logsContainSyntheticMarkers = /synthetic legacy|sk-phase6bsynthetic|Synthetic current attachment text/i.test(stdout + stderr);
  const cleaned = removeOwnedTemp(profileInfo);

  return {
    mode,
    exitCode: launch.exitCode,
    timedOut: Boolean(launch.timedOut),
    profileUnchanged: snapshotsEqual(beforeProfile, afterProfile),
    logsContainSyntheticMarkers,
    baselineProcessCount: beforeProcesses.length,
    afterProcessCount: afterProcesses.length,
    status,
    cleaned,
  };
}

async function runInvalidProfileCase() {
  const beforeProfile = knownProfileSnapshot();
  const profileInfo = createProfile("invalid-token");
  const expectedRunId = profileInfo.runId;
  profileInfo.runId = crypto.randomUUID();
  const launch = await spawnPackaged("invalid-token", profileInfo);
  profileInfo.runId = expectedRunId;
  const afterProfile = knownProfileSnapshot();
  const cleaned = removeOwnedTemp(profileInfo);

  return {
    mode: "invalid-token",
    exitCode: launch.exitCode,
    expectedFailure: launch.exitCode !== 0,
    profileUnchanged: snapshotsEqual(beforeProfile, afterProfile),
    cleaned,
  };
}

async function main() {
  if (!fs.existsSync(exePath)) {
    console.error("[Phase6B] Packaged executable not found", { exe: exePath });
    process.exit(1);
  }

  const results = [];
  for (const mode of modes) {
    results.push(await runMode(mode));
  }
  results.push(await runInvalidProfileCase());

  const allProfilesSafe = results.every((result) => result.profileUnchanged);
  const anyTimedOut = results.some((result) => result.timedOut);
  const allCleaned = results.every((result) => result.cleaned);
  const allExpected =
    results
      .filter((result) => result.mode !== "invalid-token")
      .every((result) => result.status && result.exitCode === result.status.exitCode) &&
    results.find((result) => result.mode === "invalid-token")?.expectedFailure;
  const releaseGatePassed = results
    .filter((result) => result.mode !== "invalid-token")
    .every((result) => result.status?.passed === true && result.exitCode === 0);

  console.log(JSON.stringify({
    exePath,
    results,
    summary: {
      allProfilesSafe,
      anyTimedOut,
      allCleaned,
      allExpected,
      releaseGatePassed,
    },
  }, null, 2));

  process.exit(allProfilesSafe && !anyTimedOut && allCleaned && allExpected && releaseGatePassed ? 0 : 1);
}

main().catch((err) => {
  console.error("[Phase6B] verifier failed", {
    name: err?.name || "Error",
    message: String(err?.message || err).slice(0, 200),
  });
  process.exit(1);
});
