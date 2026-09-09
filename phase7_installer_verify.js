const crypto = require("crypto");
const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const args = process.argv.slice(2);
const projectRoot = __dirname;
const defaultInstaller = path.join(
  projectRoot,
  "release-installer",
  "1.0.0",
  "Megabot-1.0.0-x64-Setup.exe"
);

function argValue(name, fallback = "") {
  const index = args.indexOf(name);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  return fallback;
}

const installerPath = path.resolve(argValue("--installer", defaultInstaller));
const runId = crypto.randomUUID();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "megabot-phase7-installer-"));
const installDir = path.join(tempRoot, "install", "Megabot");
const sentinelPath = path.join(tempRoot, ".megabot-phase7-installer.json");
fs.writeFileSync(sentinelPath, JSON.stringify({ runId, createdBy: "megabot-phase7" }, null, 2));

const result = {
  installerPath,
  tempRoot,
  installDir,
  checks: {},
  commands: [],
  smoke: {},
  shortcuts: {},
  cleanup: {},
};

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function safeStat(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return {
      exists: true,
      isDirectory: stat.isDirectory(),
      size: stat.size,
      mtimeMs: Math.round(stat.mtimeMs),
      sha256: stat.isFile() ? sha256File(filePath) : "",
    };
  } catch {
    return { exists: false };
  }
}

function knownProfileSnapshot() {
  const appData = process.env.APPDATA || "";
  const profile = appData ? path.join(appData, "megabot-desktop-assistant") : "";
  const entries = [
    "settings.json",
    "credentials.json",
    "document_store.json",
    "memory_store.json",
    path.join("data", "workspace.sqlite"),
  ];
  const snapshot = {
    profileExists: Boolean(profile && fs.existsSync(profile)),
    entries: {},
  };
  if (!snapshot.profileExists) return snapshot;
  for (const entry of entries) {
    snapshot.entries[entry] = safeStat(path.join(profile, entry));
  }
  return snapshot;
}

function snapshotsEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function listOwnedProcesses() {
  if (process.platform !== "win32") return [];
  try {
    const output = execFileSync("tasklist.exe", ["/fo", "csv", "/nh"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
    });
    return output
      .split(/\r?\n/)
      .map((line) => line.match(/^"([^"]+)","([^"]+)"/))
      .filter(Boolean)
      .map((match) => ({ image: match[1], pid: Number(match[2]) }))
      .filter((item) => /^(megabot|document-service)\.exe$/i.test(item.image));
  } catch {
    return [];
  }
}

function walkShortcuts(root, label) {
  const results = [];
  if (!root || !fs.existsSync(root)) return results;
  const maxDepth = 4;
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(target, depth + 1);
      } else if (/megabot.*\.lnk$/i.test(entry.name)) {
        results.push({
          root: label,
          relativePath: path.relative(root, target).replace(/\\/g, "/"),
          exists: true,
        });
      }
    }
  };
  walk(root, 0);
  return results;
}

function listShortcuts() {
  const appData = process.env.APPDATA || "";
  const userProfile = process.env.USERPROFILE || "";
  return [
    ...walkShortcuts(
      appData ? path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs") : "",
      "start-menu"
    ),
    ...walkShortcuts(userProfile ? path.join(userProfile, "Desktop") : "", "desktop"),
  ];
}

function shortcutKey(item) {
  return `${item.root}:${item.relativePath}`;
}

function diffCreated(before, after) {
  const beforeKeys = new Set(before.map(shortcutKey));
  return after.filter((item) => !beforeKeys.has(shortcutKey(item)));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function commandRecord(label, command, args, outcome) {
  result.commands.push({
    label,
    command: path.basename(command),
    args: args.map((arg) => String(arg).replace(tempRoot, "<tempRoot>")),
    exitCode: outcome.exitCode,
    timedOut: Boolean(outcome.timedOut),
    stdoutLength: outcome.stdout.length,
    stderrLength: outcome.stderr.length,
  });
}

function run(command, commandArgs, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, commandArgs, {
      cwd: options.cwd || projectRoot,
      env: options.env || process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeoutMs = options.timeoutMs || 180000;
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      resolve({ exitCode: 124, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, stdout, stderr: `${stderr}${err.message}` });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 0, stdout, stderr });
    });
  });
}

function parseLastJson(stdout) {
  const text = String(stdout || "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function runSmoke(label, exePath, modes) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  const outcome = await run(process.execPath, [
    path.join(projectRoot, "phase6b_packaged_exe_verify.js"),
    "--exe",
    exePath,
    "--modes",
    modes,
  ], { env, timeoutMs: 420000 });
  commandRecord(label, process.execPath, ["phase6b_packaged_exe_verify.js", "--exe", exePath, "--modes", modes], outcome);
  const parsed = parseLastJson(outcome.stdout);
  result.smoke[label] = {
    exitCode: outcome.exitCode,
    parsed: Boolean(parsed),
    releaseGatePassed: Boolean(parsed?.summary?.releaseGatePassed),
    allProfilesSafe: Boolean(parsed?.summary?.allProfilesSafe),
    allCleaned: Boolean(parsed?.summary?.allCleaned),
    modes: parsed?.results?.map((item) => ({
      mode: item.mode,
      exitCode: item.exitCode,
      passed: item.mode === "invalid-token" ? item.expectedFailure : item.status?.passed,
      timedOut: item.timedOut,
      logsContainSyntheticMarkers: item.logsContainSyntheticMarkers,
    })) || [],
  };
  return result.smoke[label];
}

function findUninstaller() {
  if (!fs.existsSync(installDir)) return "";
  const matches = fs.readdirSync(installDir)
    .filter((name) => /^uninstall.*\.exe$/i.test(name))
    .map((name) => path.join(installDir, name));
  return matches[0] || "";
}

async function runInstaller(label) {
  fs.mkdirSync(path.dirname(installDir), { recursive: true });
  const args = ["/S", `/D=${installDir}`];
  const outcome = await run(installerPath, args, { timeoutMs: 240000 });
  commandRecord(label, installerPath, args, outcome);
  return outcome;
}

async function waitForUninstallCompletion(exePath, workerExe, createdShortcuts, timeoutMs = 30000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const shortcuts = listShortcuts();
    const keys = new Set(shortcuts.map(shortcutKey));
    const filesRemoved = !fs.existsSync(exePath) && !fs.existsSync(workerExe);
    const shortcutsRemoved = createdShortcuts.every((item) => !keys.has(shortcutKey(item)));
    if (filesRemoved && shortcutsRemoved) {
      return {
        filesRemoved,
        shortcutsRemoved,
        waitedMs: Date.now() - startedAt,
        shortcuts,
      };
    }
    await sleep(500);
  }

  const shortcuts = listShortcuts();
  const keys = new Set(shortcuts.map(shortcutKey));
  return {
    filesRemoved: !fs.existsSync(exePath) && !fs.existsSync(workerExe),
    shortcutsRemoved: createdShortcuts.every((item) => !keys.has(shortcutKey(item))),
    waitedMs: Date.now() - startedAt,
    shortcuts,
  };
}

async function main() {
  if (!fs.existsSync(installerPath)) {
    throw new Error(`Installer not found: ${installerPath}`);
  }

  const beforeProfile = knownProfileSnapshot();
  const beforeProcesses = listOwnedProcesses();
  const beforeShortcuts = listShortcuts();
  result.shortcuts.before = beforeShortcuts;

  const preexistingBlockingShortcut = beforeShortcuts.some((item) =>
    /^megabot\.lnk$/i.test(path.basename(item.relativePath))
  );
  result.checks.noPreexistingMegabotShortcut = !preexistingBlockingShortcut;
  if (preexistingBlockingShortcut) {
    throw new Error("Preexisting Megabot shortcut found; refusing to overwrite it during installer verification.");
  }

  const install = await runInstaller("clean-install");
  const exePath = path.join(installDir, "Megabot.exe");
  const workerManifest = path.join(installDir, "resources", "workers", "workers.manifest.json");
  const workerExe = path.join(installDir, "resources", "workers", "document-service", "document-service.exe");
  const afterInstallShortcuts = listShortcuts();
  const createdShortcuts = diffCreated(beforeShortcuts, afterInstallShortcuts);
  result.shortcuts.created = createdShortcuts;

  result.checks.cleanInstallExit = install.exitCode === 0 && !install.timedOut;
  result.checks.installedExePresent = fs.existsSync(exePath);
  result.checks.installedWorkerManifestPresent = fs.existsSync(workerManifest);
  result.checks.installedWorkerExePresent = fs.existsSync(workerExe);
  result.checks.startMenuShortcutCreated = createdShortcuts.some((item) => item.root === "start-menu");
  result.checks.desktopShortcutOptional = true;

  if (result.checks.installedExePresent) {
    const smoke = await runSmoke("installed-clean-upgrade-failure", exePath, "clean,upgrade,failure");
    result.checks.installedLaunchSmoke = smoke.releaseGatePassed && smoke.allProfilesSafe && smoke.allCleaned;
  }

  const repair = await runInstaller("repair-reinstall");
  result.checks.repairExit = repair.exitCode === 0 && !repair.timedOut;
  result.checks.repairExePresent = fs.existsSync(exePath);

  if (result.checks.repairExePresent) {
    const smoke = await runSmoke("post-repair-clean", exePath, "clean");
    result.checks.postRepairLaunchSmoke = smoke.releaseGatePassed && smoke.allProfilesSafe && smoke.allCleaned;
  }

  const uninstaller = findUninstaller();
  result.checks.uninstallerPresent = Boolean(uninstaller);
  if (uninstaller) {
    const uninstall = await run(uninstaller, ["/S"], { timeoutMs: 240000 });
    commandRecord("normal-uninstall", uninstaller, ["/S"], uninstall);
    result.checks.normalUninstallExit = uninstall.exitCode === 0 && !uninstall.timedOut;
  }

  const uninstallCompletion = await waitForUninstallCompletion(exePath, workerExe, createdShortcuts);

  const afterUninstallShortcuts = uninstallCompletion.shortcuts;
  const afterProfile = knownProfileSnapshot();
  const afterProcesses = listOwnedProcesses();
  const createdKeysAfterUninstall = new Set(afterUninstallShortcuts.map(shortcutKey));
  result.shortcuts.afterUninstall = afterUninstallShortcuts;

  result.checks.installedFilesRemoved = uninstallCompletion.filesRemoved;
  result.checks.createdShortcutsRemoved = uninstallCompletion.shortcutsRemoved;
  result.uninstallCompletion = {
    waitedMs: uninstallCompletion.waitedMs,
  };
  result.checks.realProfileMetadataUnchanged = snapshotsEqual(beforeProfile, afterProfile);
  result.checks.noOwnedProcessIncrease = afterProcesses.length <= beforeProcesses.length;
  result.processCounts = {
    before: beforeProcesses.length,
    after: afterProcesses.length,
  };

  const allPassed = Object.values(result.checks).every(Boolean);
  result.passed = allPassed;

  const canCleanTemp = fs.existsSync(sentinelPath) &&
    JSON.parse(fs.readFileSync(sentinelPath, "utf8")).runId === runId &&
    tempRoot.startsWith(os.tmpdir());
  if (canCleanTemp && result.checks.installedFilesRemoved) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    result.cleanup.tempRootRemoved = true;
  } else {
    result.cleanup.tempRootRemoved = false;
  }

  console.log(JSON.stringify(result, null, 2));
  process.exit(allPassed ? 0 : 1);
}

main().catch(async (err) => {
  result.error = {
    name: err?.name || "Error",
    message: String(err?.message || err).replace(/[\r\n]+/g, " ").slice(0, 500),
  };
  try {
    const uninstaller = findUninstaller();
    if (uninstaller) {
      const uninstall = await run(uninstaller, ["/S"], { timeoutMs: 240000 });
      commandRecord("cleanup-uninstall", uninstaller, ["/S"], uninstall);
    }
  } catch {}
  console.log(JSON.stringify(result, null, 2));
  process.exit(1);
});
