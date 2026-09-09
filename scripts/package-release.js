const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

process.noAsar = true;

const projectRoot = path.resolve(__dirname, "..");
const packageJson = require(path.join(projectRoot, "package.json"));
const appSlug = packageJson.name || "megabot-desktop-assistant";
const version = packageJson.version || "0.0.0";
const platform = process.platform === "win32" ? "win32-x64" : `${process.platform}-${process.arch}`;
const releaseRoot = path.resolve(process.env.MEGABOT_RELEASE_DIR || path.join(projectRoot, "release"));
const buildId = (process.env.MEGABOT_BUILD_ID || "phase6c").replace(/[^a-z0-9._-]+/gi, "-");
const artifactName = `${appSlug}-${version}-${buildId}-${platform}`;
const outputDir = path.join(releaseRoot, artifactName);
const markerPath = path.join(outputDir, ".megabot-rc-package");
const electronDist = path.join(projectRoot, "node_modules", "electron", "dist");
const appDir = path.join(outputDir, "resources", "app");
const releaseInputWorkers = path.join(projectRoot, "release-input", "workers");
const packagedWorkersDir = path.join(outputDir, "resources", "workers");
const ocrSourceDir = path.join(projectRoot, "ocr");
const packagedOcrDir = path.join(outputDir, "resources", "bin");
const manifestPath = path.join(releaseRoot, `${artifactName}.manifest.json`);
const packageLockPath = path.join(projectRoot, "package-lock.json");

const includedRootEntries = new Set([
  ".env.example",
  "CHANGELOG.md",
  "LICENSE",
  "PRIVACY.md",
  "README.md",
  "RELEASE_NOTES.md",
  "THIRD_PARTY_NOTICES.md",
  "UPDATE_POLICY.md",
  "assets",
  "main.js",
  "package-lock.json",
  "package.json",
  "preload.js",
  "python-requirements-runtime.txt",
  "requirements.txt",
  "services",
  "ui",
  "node_modules",
]);

const excludedNames = new Set([
  ".git",
  ".agents",
  ".codex",
  ".venv",
  "__pycache__",
  ".cache",
  "coverage",
  "data",
  "tmp",
  "temp",
  "temp_ocr",
  "logs",
]);

const excludedRootEntries = new Set([
  "build",
  "dist",
  "out",
  "release",
  "release-distribution",
  "release-installer",
  "release-input",
]);

const excludedFiles = new Set([
  "document_store.json",
  "memory_store.json",
  "eng.traineddata",
]);

function loadRuntimeNodeModulePolicy() {
  const result = {
    packages: new Set(),
    scopeDirs: new Set(),
  };

  let lock = null;
  try {
    lock = JSON.parse(fs.readFileSync(packageLockPath, "utf8"));
  } catch {
    return result;
  }

  const packages = lock?.packages || {};
  for (const [packagePath, info] of Object.entries(packages)) {
    if (!packagePath.startsWith("node_modules/")) continue;
    if (info?.dev === true) continue;
    if (packagePath === "node_modules/electron") continue;

    const normalized = packagePath.replace(/\\/g, "/");
    result.packages.add(normalized);
    const parts = normalized.split("/");
    if (parts[1]?.startsWith("@")) {
      result.scopeDirs.add(`node_modules/${parts[1]}`);
    }
  }

  return result;
}

const runtimeNodeModulePolicy = loadRuntimeNodeModulePolicy();

function shouldCopyNodeModulePath(relative) {
  if (relative === "node_modules") return true;
  if (!relative.startsWith("node_modules/")) return true;
  if (relative === "node_modules/.bin" || relative.startsWith("node_modules/.bin/")) return false;

  const parts = relative.split("/");
  let packageRoot = "";
  if (parts[1]?.startsWith("@")) {
    const scopeDir = `node_modules/${parts[1]}`;
    if (parts.length === 2) return runtimeNodeModulePolicy.scopeDirs.has(scopeDir);
    packageRoot = `${scopeDir}/${parts[2]}`;
  } else {
    packageRoot = `node_modules/${parts[1]}`;
  }

  return runtimeNodeModulePolicy.packages.has(packageRoot);
}

function fail(message) {
  console.error(`[Package] ${message}`);
  process.exit(1);
}

function ensureElectronRuntime() {
  if (!fs.existsSync(path.join(electronDist, process.platform === "win32" ? "electron.exe" : "electron"))) {
    fail(`Electron runtime not found at ${electronDist}`);
  }
}

function readWorkerManifestFromReleaseInput() {
  const workerManifestPath = path.join(releaseInputWorkers, "workers.manifest.json");
  if (!fs.existsSync(workerManifestPath)) {
    fail(
      "Mandatory worker manifest missing. Run scripts/build-python-workers.js before packaging."
    );
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(workerManifestPath, "utf8"));
  } catch {
    fail("Mandatory worker manifest is not valid JSON.");
  }

  const documentWorker = manifest?.workers?.documents;
  const relativeExecutable = typeof documentWorker?.executable === "string"
    ? documentWorker.executable.replace(/\\/g, "/")
    : "";
  if (
    manifest?.schema_version !== 1 ||
    documentWorker?.required !== true ||
    documentWorker?.protocol_version !== 1 ||
    !relativeExecutable.startsWith("workers/document-service/")
  ) {
    fail("Mandatory document worker manifest is invalid.");
  }

  const workerPath = path.join(projectRoot, "release-input", relativeExecutable);
  if (!fs.existsSync(workerPath) || !fs.statSync(workerPath).isFile()) {
    fail(`Mandatory document worker executable missing from release input: ${relativeExecutable}`);
  }

  const expectedHash = typeof documentWorker.sha256 === "string"
    ? documentWorker.sha256.toLowerCase()
    : "";
  if (/^[a-f0-9]{64}$/.test(expectedHash)) {
    const actualHash = sha256File(workerPath).toLowerCase();
    if (actualHash !== expectedHash) {
      fail("Mandatory document worker hash does not match release input manifest.");
    }
  }

  return manifest;
}

function removePreviousOutput() {
  if (!fs.existsSync(outputDir)) return;
  if (!fs.existsSync(markerPath)) {
    fail(`Refusing to replace unmarked output directory: ${outputDir}`);
  }
  fs.rmSync(outputDir, { recursive: true, force: true });
}

function shouldCopyAppEntry(src, name) {
  const relative = path.relative(projectRoot, src).replace(/\\/g, "/");
  const parts = relative.split("/");

  if (parts.length === 1 && excludedRootEntries.has(parts[0])) return false;
  if (parts.length === 1 && !includedRootEntries.has(parts[0])) return false;
  if (excludedNames.has(name) || excludedFiles.has(name)) return false;
  if (/^phase\d+.*\.(js|json)$/i.test(name)) return false;
  if (/^github_release_verify\.js$/i.test(name)) return false;
  if (/\.log$/i.test(name)) return false;
  if (/\.py[co]$/i.test(name)) return false;
  if (/\.sqlite($|\.)/i.test(name)) return false;
  if (/\.db$/i.test(name)) return false;

  if (!shouldCopyNodeModulePath(relative)) return false;
  if (relative.startsWith("node_modules/electron/")) return false;
  if (relative.startsWith("services/.venv/")) return false;
  if (relative.startsWith("services/__pycache__/")) return false;

  return true;
}

function copyRecursive(src, dest, filter) {
  const stat = fs.statSync(src);
  const name = path.basename(src);
  if (!filter(src, name, stat)) return;

  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      copyRecursive(path.join(src, entry.name), path.join(dest, entry.name), filter);
    }
    return;
  }

  if (stat.isSymbolicLink()) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyElectronRuntime() {
  copyRecursive(electronDist, outputDir, (src, name, stat) => {
    if (src !== electronDist && excludedNames.has(name)) return false;
    if (/\.log$/i.test(name)) return false;
    if (/\.pdb$/i.test(name)) return false;
    return stat.isDirectory() || stat.isFile();
  });

  const electronExe = path.join(outputDir, "electron.exe");
  const megabotExe = path.join(outputDir, "Megabot.exe");
  if (process.platform === "win32" && fs.existsSync(electronExe)) {
    fs.renameSync(electronExe, megabotExe);
  }
}

function copyApplication() {
  fs.mkdirSync(appDir, { recursive: true });
  for (const entry of fs.readdirSync(projectRoot, { withFileTypes: true })) {
    copyRecursive(path.join(projectRoot, entry.name), path.join(appDir, entry.name), shouldCopyAppEntry);
  }
}

function copyWorkerResources() {
  readWorkerManifestFromReleaseInput();
  copyRecursive(releaseInputWorkers, packagedWorkersDir, (src, name, stat) => {
    if (/\.log$/i.test(name)) return false;
    if (/\.py[co]$/i.test(name)) return false;
    if (name === "__pycache__") return false;
    return stat.isDirectory() || stat.isFile();
  });
}

function copyOcrResources() {
  if (!fs.existsSync(ocrSourceDir)) {
    fail(`OCR resources directory missing: ${ocrSourceDir}`);
  }
  copyRecursive(ocrSourceDir, packagedOcrDir, (src, name, stat) => {
    if (/\.log$/i.test(name)) return false;
    return stat.isDirectory() || stat.isFile();
  });
}

function validatePackagedAssets() {
  const manifestPath = path.join(packagedWorkersDir, "workers.manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const requiredWorkers = [
    ["documents", "workers/document-service/document-service.exe"],
    ["speech", "workers/speech/speech-service.exe"],
    ["tts", "workers/tts/tts-service.exe"],
    ["wake_word", "workers/wake-word/wake-word-service.exe"],
  ];
  for (const [key, relative] of requiredWorkers) {
    const entry = manifest?.workers?.[key];
    const target = path.join(outputDir, "resources", relative);
    if (!entry?.required || entry.executable !== relative || !fs.existsSync(target)) {
      fail(`Required packaged worker missing or invalid: ${key}`);
    }
  }

  const modelPath = path.join(
    outputDir, "resources", "workers", "models", "vosk-model-small-en-us-0.15"
  );
  if (!manifest?.workers?.models?.vosk?.required || !fs.existsSync(modelPath)) {
    fail("Required packaged Vosk model is missing.");
  }

  const pdftoppm = path.join(outputDir, "resources", "bin", "pdftoppm.exe");
  const popplerDlls = fs.readdirSync(path.dirname(pdftoppm))
    .filter((name) => /\.dll$/i.test(name));
  if (!fs.existsSync(pdftoppm) || popplerDlls.length === 0) {
    fail("Packaged OCR validation failed: pdftoppm.exe or Poppler DLLs are missing.");
  }

  // CA bundles such as certifi/cacert.pem are runtime dependencies, not
  // secrets. Reject only credential-bearing formats and user data stores.
  const forbiddenNames = /^(\.env|.*\.p12|.*\.pfx|credentials\.json|.*\.sqlite(?:-.*)?|.*\.db)$/i;
  for (const file of collectFiles(outputDir)) {
    if (forbiddenNames.test(path.basename(file.path))) {
      fail(`Forbidden secret or user-data asset copied into release: ${file.path}`);
    }
  }

  const developerPath = /C:\\Users\\SAKSHAM GUPTA/i;
  for (const file of collectFiles(outputDir)) {
    if (file.path.replace(/\\/g, "/").startsWith("resources/app/node_modules/")) continue;
    if (file.size > 8 * 1024 * 1024 || !/\.(js|json|md|txt|py|yml|yaml|ini|cfg)$/i.test(file.path)) continue;
    const content = fs.readFileSync(path.join(outputDir, file.path));
    if (developerPath.test(content.toString("utf8"))) {
      fail(`Developer absolute path found in packaged asset: ${file.path}`);
    }
  }

  return {
    workers: requiredWorkers.length,
    voskModel: true,
    pdftoppm: true,
    popplerDlls: popplerDlls.length,
    secrets: false,
    developerPaths: false,
  };
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const handle = fs.openSync(filePath, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead = 0;
    do {
      bytesRead = fs.readSync(handle, buffer, 0, buffer.length, null);
      if (bytesRead > 0) hash.update(buffer.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    fs.closeSync(handle);
  }
  return hash.digest("hex");
}

function collectFiles(root) {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(target);
      } else if (entry.isFile()) {
        const stat = fs.statSync(target);
        files.push({
          path: path.relative(root, target).replace(/\\/g, "/"),
          size: stat.size,
          sha256: sha256File(target),
        });
      }
    }
  };
  walk(root);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

function writeManifest(assetValidation = {}) {
  const files = collectFiles(outputDir);
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const workerManifest = JSON.parse(fs.readFileSync(
    path.join(packagedWorkersDir, "workers.manifest.json"),
    "utf8"
  ));
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify(files.map((file) => [file.path, file.size, file.sha256])))
    .digest("hex");

  const manifest = {
    artifactName,
    appName: "Megabot",
    version,
    platform,
    signed: false,
    packaging: "unsigned-portable-electron-folder",
    assetValidation,
    outputDirName: artifactName,
    totalBytes,
    fileCount: files.length,
    sha256: digest,
    generatedAt: new Date().toISOString(),
    // Preserve every worker declared by the release manifest. The previous
    // report only exposed the document worker, which hid missing voice/TTS
    // assets from release metadata even though extraResources copies them.
    workers: Object.fromEntries(Object.entries(workerManifest.workers || {}).map(([name, worker]) => [name, {
      required: Boolean(worker.required),
      executable: worker.executable || null,
      sha256: worker.sha256 || null,
      protocolVersion: worker.protocol_version || null,
      embedding: worker.embedding || null,
      totalBytes: worker.total_bytes || null,
      fileCount: worker.file_count || null,
    }])),
    files,
    warnings: [
      "Unsigned local release candidate.",
      "Owned release-candidate icon is bundled; final production branding review remains pending.",
      "OCR image conversion is optional unless a packaged pdftoppm binary is provided under resources/bin.",
    ],
  };

  fs.mkdirSync(releaseRoot, { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  return manifest;
}

function main() {
  ensureElectronRuntime();
  fs.mkdirSync(releaseRoot, { recursive: true });
  removePreviousOutput();
  copyElectronRuntime();
  copyApplication();
  copyWorkerResources();
  copyOcrResources();
  const assetValidation = validatePackagedAssets();
  fs.writeFileSync(markerPath, "Megabot unsigned release candidate output\n", "utf8");
  const manifest = writeManifest(assetValidation);

  console.log("[Package] Release candidate built", {
    artifactName: manifest.artifactName,
    outputDirName: manifest.outputDirName,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    sha256: manifest.sha256,
    signed: manifest.signed,
    assetValidation,
    warnings: manifest.warnings,
  });
}

main();
