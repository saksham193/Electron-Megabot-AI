const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const projectRoot = path.resolve(__dirname, "..");
const releaseInputRoot = path.join(projectRoot, "release-input");
const workersRoot = path.join(releaseInputRoot, "workers");
const markerPath = path.join(releaseInputRoot, ".megabot-release-input");
const documentSource = path.join(projectRoot, "services", "documentService.py");
const speechSource = path.join(projectRoot, "services", "vosk_service.py");
const ttsSource = path.join(projectRoot, "services", "tts_service.py");
const wakeSource = path.join(projectRoot, "services", "wake_word_service.py");
const voskModelSource = path.join(projectRoot, "services", "vosk_models", "vosk-model-small-en-us-0.15");
const pyInstallerVersion = "6.21.0";
const pypdfVersion = "6.8.0";
const protocolVersion = 1;

function fail(message) {
  throw new Error(message);
}

function run(command, args, options = {}) {
  const timeoutMs = options.timeoutMs || 600000;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd || projectRoot,
      env: options.env || process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      reject(new Error(`Command timed out: ${command} ${args.join(" ")}`));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(
          `Command failed (${code}): ${command} ${args.join(" ")}\n${stderr || stdout}`.slice(0, 4000)
        ));
      }
    });
  });
}

async function findPython() {
  const candidates = [];
  if (process.env.PYTHON) {
    candidates.push({ command: process.env.PYTHON, prefix: [] });
  }

  const venvPython = path.join(projectRoot, ".venv", "Scripts", "python.exe");
  if (process.platform === "win32" && fs.existsSync(venvPython)) {
    candidates.push({ command: venvPython, prefix: [] });
  }

  if (process.platform === "win32") {
    candidates.push({ command: "py", prefix: ["-3"] });
  }
  candidates.push({ command: "python", prefix: [] });
  candidates.push({ command: "python3", prefix: [] });

  for (const candidate of candidates) {
    try {
      const version = await run(candidate.command, [...candidate.prefix, "--version"], { timeoutMs: 30000 });
      return {
        ...candidate,
        version: `${version.stdout}${version.stderr}`.trim(),
      };
    } catch {}
  }

  fail("No usable Python interpreter was found for building workers.");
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

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      copyRecursive(path.join(src, entry.name), path.join(dest, entry.name));
    }
    return;
  }
  if (!stat.isFile()) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function removeOwnedReleaseInputTarget(target) {
  if (!fs.existsSync(releaseInputRoot)) {
    fs.mkdirSync(releaseInputRoot, { recursive: true });
    fs.writeFileSync(markerPath, "Megabot generated release-input directory\n", "utf8");
  }

  if (!fs.existsSync(markerPath)) {
    fail(`Refusing to modify unmarked release input directory: ${releaseInputRoot}`);
  }

  const relative = path.relative(releaseInputRoot, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    fail(`Refusing to remove path outside release input: ${target}`);
  }

  fs.rmSync(target, { recursive: true, force: true });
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

async function buildFrozenWorker(venvPython, source, name, distDir, workDir, specDir, extraArgs = []) {
  await run(venvPython, [
    "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir",
    "--name", name,
    "--distpath", distDir,
    "--workpath", path.join(workDir, name),
    "--specpath", path.join(specDir, name),
    ...extraArgs,
    source,
  ], { timeoutMs: 900000 });

  const builtDir = path.join(distDir, name);
  const builtExe = path.join(builtDir, process.platform === "win32" ? `${name}.exe` : name);
  if (!fs.existsSync(builtExe)) fail(`Worker executable was not created: ${builtExe}`);
  return { builtDir, builtExe, files: collectFiles(builtDir) };
}

function waitForLine(child, predicate, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Document worker readiness timed out."));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.removeListener("data", onData);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
    };
    const onData = (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let parsed = null;
        try {
          parsed = JSON.parse(line);
        } catch {}
        if (parsed && predicate(parsed)) {
          cleanup();
          resolve(parsed);
          return;
        }
      }
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`Document worker exited before readiness: ${code}`));
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    child.stdout.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function verifyDocumentWorker(executable, tempRoot) {
  const storePath = path.join(tempRoot, "verify-document-store.json");
  const child = spawn(executable, [], {
    cwd: tempRoot,
    env: {
      ...process.env,
      MEGABOT_DOCUMENT_STORE_PATH: storePath,
      MEGABOT_DOCUMENT_DETERMINISTIC_EMBEDDINGS: "1",
      PYTHONUNBUFFERED: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  try {
    const ready = await waitForLine(
      child,
      (parsed) => parsed.status === "document_service_ready" && parsed.schema_version === 2,
      20000
    );

    child.stdin.write(JSON.stringify({
      id: 1,
      type: "ingest",
      userId: "worker-build-user",
      source: "worker-build-check.pdf",
      extractedText: "worker build verification alpha citrus text",
    }) + "\n");

    const ingested = await waitForLine(child, (parsed) => parsed.id === 1, 20000);
    if (ingested.error || ingested.status !== "ingested") {
      fail(`Document worker ingest verification failed: ${ingested.code || ingested.error || "unknown"}`);
    }

    child.stdin.write(JSON.stringify({
      id: 2,
      type: "search",
      userId: "worker-build-user",
      query: "alpha citrus",
      limit: 3,
    }) + "\n");

    const search = await waitForLine(child, (parsed) => parsed.id === 2, 20000);
    if (search.error || !Array.isArray(search.results) || search.results.length < 1) {
      fail(`Document worker search verification failed: ${search.code || search.error || "no_results"}`);
    }

    child.stdin.write(JSON.stringify({ type: "shutdown" }) + "\n");
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        resolve();
      }, 5000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });

    return {
      ready,
      ingestStatus: ingested.status,
      searchResultCount: search.results.length,
      stderrLength: stderr.length,
    };
  } finally {
    if (!child.killed && child.exitCode == null) {
      try {
        child.kill();
      } catch {}
    }
  }
}

async function main() {
  if (!fs.existsSync(documentSource)) {
    fail(`Document service source not found: ${documentSource}`);
  }

  const buildRoot = fs.mkdtempSync(path.join(os.tmpdir(), "megabot-python-workers-"));
  const venvDir = path.join(buildRoot, "venv");
  const distDir = path.join(buildRoot, "dist");
  const workDir = path.join(buildRoot, "work");
  const specDir = path.join(buildRoot, "spec");

  let copied = false;
  try {
    const python = await findPython();
    await run(python.command, [...python.prefix, "-m", "venv", venvDir], { timeoutMs: 180000 });

    const venvPython = process.platform === "win32"
      ? path.join(venvDir, "Scripts", "python.exe")
      : path.join(venvDir, "bin", "python");

    await run(venvPython, [
      "-m",
      "pip",
      "install",
      "--disable-pip-version-check",
      "--no-input",
      "--timeout",
      "30",
      "--retries",
      "2",
      `pyinstaller==${pyInstallerVersion}`,
      `pypdf==${pypdfVersion}`,
      "numpy==2.2.6",
      "sounddevice==0.5.5",
      "vosk==0.3.45",
      "pyttsx3==2.99",
      "pywin32==311",
      "comtypes==1.4.13",
    ], { timeoutMs: 600000 });

    const pyInstallerInfo = await run(venvPython, ["-m", "PyInstaller", "--version"], { timeoutMs: 30000 });
    const builtPythonInfo = await run(venvPython, ["--version"], { timeoutMs: 30000 });

    const documentBuild = await buildFrozenWorker(
      venvPython, documentSource, "document-service", distDir, workDir, specDir
    );
    const builtWorkerDir = documentBuild.builtDir;
    const builtWorkerExe = documentBuild.builtExe;

    const verification = await verifyDocumentWorker(builtWorkerExe, buildRoot);
    const workerFiles = collectFiles(builtWorkerDir);
    const workerSize = workerFiles.reduce((sum, file) => sum + file.size, 0);
    const workerExeHash = sha256File(builtWorkerExe);

    const destination = path.join(workersRoot, "document-service");
    removeOwnedReleaseInputTarget(destination);
    copyRecursive(builtWorkerDir, destination);

    const frozenWorkers = [
      {
        key: "speech",
        source: speechSource,
        name: "speech-service",
        destination: "speech",
        args: ["--collect-all", "vosk", "--hidden-import", "sounddevice"],
      },
      {
        key: "tts",
        source: ttsSource,
        name: "tts-service",
        destination: "tts",
        args: [
          "--hidden-import", "pyttsx3.drivers.sapi5",
          "--hidden-import", "pythoncom",
          "--hidden-import", "win32com.client",
          "--hidden-import", "comtypes.client",
        ],
      },
      {
        key: "wake_word",
        source: wakeSource,
        name: "wake-word-service",
        destination: "wake-word",
        args: ["--collect-all", "vosk", "--hidden-import", "sounddevice"],
      },
    ];
    const builtFrozen = {};
    for (const worker of frozenWorkers) {
      const built = await buildFrozenWorker(
        venvPython, worker.source, worker.name, distDir, workDir, specDir, worker.args
      );
      const target = path.join(workersRoot, worker.destination);
      removeOwnedReleaseInputTarget(target);
      copyRecursive(built.builtDir, target);
      builtFrozen[worker.key] = {
        required: true,
        executable: `workers/${worker.destination}/${worker.name}.exe`,
        sha256: sha256File(path.join(target, `${worker.name}.exe`)),
        protocol_version: protocolVersion,
        file_count: built.files.length,
        total_bytes: built.files.reduce((sum, file) => sum + file.size, 0),
      };
    }

    const modelDestination = path.join(workersRoot, "models", "vosk-model-small-en-us-0.15");
    if (!fs.existsSync(voskModelSource)) fail(`Vosk model missing: ${voskModelSource}`);
    removeOwnedReleaseInputTarget(modelDestination);
    copyRecursive(voskModelSource, modelDestination);
    const modelFiles = collectFiles(modelDestination);
    copied = true;

    const manifest = {
      schema_version: 1,
      generated_at: new Date().toISOString(),
      build: {
        strategy: "pyinstaller-onedir",
        python: builtPythonInfo.stdout.trim() || builtPythonInfo.stderr.trim() || python.version,
        base_python: python.version,
        pyinstaller: pyInstallerInfo.stdout.trim(),
      },
      workers: {
        documents: {
          required: true,
          executable: "workers/document-service/document-service.exe",
          sha256: workerExeHash,
          protocol_version: protocolVersion,
          embedding: {
            strategy: "deterministic-hashing-v1",
            dimension: 128,
            network: false,
            model_assets: [],
          },
          dependencies: [
            {
              name: "pypdf",
              version: pypdfVersion,
              purpose: "text extraction for persisted PDF ingestion when extracted text is not supplied",
              license: "BSD-3-Clause",
              bundled: true,
              network: false,
            },
          ],
          file_count: workerFiles.length,
          total_bytes: workerSize,
        },
        ...builtFrozen,
        models: {
          vosk: {
            required: true,
            path: "workers/models/vosk-model-small-en-us-0.15",
            file_count: modelFiles.length,
            total_bytes: modelFiles.reduce((sum, file) => sum + file.size, 0),
          },
        },
      },
    };

    fs.mkdirSync(workersRoot, { recursive: true });
    fs.writeFileSync(
      path.join(workersRoot, "workers.manifest.json"),
      JSON.stringify(manifest, null, 2),
      "utf8"
    );

    console.log(JSON.stringify({
      status: "built",
      releaseInput: path.relative(projectRoot, workersRoot).replace(/\\/g, "/"),
      workerExecutable: "workers/document-service/document-service.exe",
      workerSha256: workerExeHash,
      workerFileCount: workerFiles.length,
      workerTotalBytes: workerSize,
      python: manifest.build.python,
      pyinstaller: manifest.build.pyinstaller,
      verification,
    }, null, 2));
  } finally {
    if (!copied && fs.existsSync(path.join(workersRoot, "document-service"))) {
      removeOwnedReleaseInputTarget(path.join(workersRoot, "document-service"));
    }
    fs.rmSync(buildRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[WorkerBuild] failed", {
    name: err?.name || "Error",
    message: String(err?.message || err).replace(/[\r\n]+/g, " ").slice(0, 500),
  });
  process.exit(1);
});
