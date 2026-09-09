const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const projectRoot = path.resolve(__dirname, "..");
const packageJson = require(path.join(projectRoot, "package.json"));
const version = packageJson.version;
const distributionRoot = path.join(projectRoot, "release-distribution", version);
const installerRoot = path.join(projectRoot, "release-installer", version);
const portableRoot = path.join(projectRoot, "release");
const workerManifestPath = path.join(projectRoot, "release-input", "workers", "workers.manifest.json");
const portableArtifactName = `${packageJson.name}-${version}-phase7-win32-x64`;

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

function collectArtifacts(root) {
  if (!fs.existsSync(root)) return [];
  const results = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(target);
      } else if (entry.isFile()) {
        if (!/\.(exe|zip|yml|yaml|json|txt|blockmap)$/i.test(entry.name)) continue;
        const stat = fs.statSync(target);
        results.push({
          path: path.relative(projectRoot, target).replace(/\\/g, "/"),
          size: stat.size,
          sha256: sha256File(target),
        });
      }
    }
  };
  walk(root);
  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}

function collectTopLevelArtifacts(root, predicate) {
  if (!fs.existsSync(root)) return [];
  const results = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const target = path.join(root, entry.name);
    if (predicate && !predicate(entry.name, target)) continue;
    const stat = fs.statSync(target);
    results.push({
      path: path.relative(projectRoot, target).replace(/\\/g, "/"),
      size: stat.size,
      sha256: sha256File(target),
    });
  }
  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}

function gitValue(args) {
  try {
    return execFileSync("git", args, {
      cwd: projectRoot,
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
    }).trim();
  } catch {
    return "";
  }
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function npmComponents() {
  const lock = readJsonIfExists(path.join(projectRoot, "package-lock.json"));
  const packages = lock?.packages || {};
  const components = [];
  for (const [packagePath, info] of Object.entries(packages)) {
    if (!packagePath.startsWith("node_modules/")) continue;
    if (info.dev === true) continue;
    const name = packagePath.slice("node_modules/".length);
    if (!name || name.includes("/node_modules/")) continue;
    components.push({
      type: "library",
      name,
      version: info.version || "unknown",
      scope: "required",
      licenses: info.license ? [{ license: { id: String(info.license) } }] : [],
      purl: info.version ? `pkg:npm/${encodeURIComponent(name)}@${info.version}` : undefined,
    });
  }
  components.sort((a, b) => a.name.localeCompare(b.name));
  return components;
}

function buildSbom(artifacts, workerManifest) {
  const components = [
    ...npmComponents(),
    {
      type: "framework",
      name: "electron-builder",
      version: packageJson.devDependencies?.["electron-builder"] || "26.15.3",
      scope: "excluded",
      licenses: [{ license: { id: "MIT" } }],
      description: "Installer build tool; not a runtime application dependency.",
    },
    {
      type: "framework",
      name: "NSIS",
      version: "provided by electron-builder",
      scope: "excluded",
      description: "Windows installer technology used to create the unsigned NSIS installer.",
    },
  ];

  const documentWorker = workerManifest?.workers?.documents;
  if (documentWorker) {
    components.push({
      type: "application",
      name: "megabot-document-worker",
      version,
      scope: "required",
      hashes: [{ alg: "SHA-256", content: documentWorker.sha256 }],
      description: "Packaged deterministic document worker.",
    });

    for (const dep of documentWorker.dependencies || []) {
      components.push({
        type: "library",
        name: dep.name,
        version: dep.version,
        scope: "required",
        licenses: dep.license ? [{ license: { id: dep.license } }] : [],
        description: dep.purpose || "",
      });
    }
  }

  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber: `urn:uuid:${crypto.randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      component: {
        type: "application",
        name: packageJson.name,
        version,
        description: packageJson.description,
      },
    },
    components,
    externalReferences: artifacts.map((artifact) => ({
      type: "distribution",
      url: artifact.path,
      hashes: [{ alg: "SHA-256", content: artifact.sha256 }],
    })),
  };
}

function writeChecksums(artifacts) {
  const checksumPath = path.join(distributionRoot, "SHA256SUMS.txt");
  const lines = artifacts
    .filter((artifact) => /\.(exe|zip)$/i.test(artifact.path))
    .map((artifact) => `${artifact.sha256}  ${artifact.path}`);
  fs.writeFileSync(checksumPath, `${lines.join("\n")}\n`, "utf8");
  return checksumPath;
}

function main() {
  fs.mkdirSync(distributionRoot, { recursive: true });

  const workerManifest = readJsonIfExists(workerManifestPath);
  const portableManifest = path.join(portableRoot, `${portableArtifactName}.manifest.json`);
  const artifacts = [
    ...collectTopLevelArtifacts(installerRoot, (name) =>
      /\.(exe|blockmap|yml|yaml)$/i.test(name)
    ),
    ...collectTopLevelArtifacts(distributionRoot, (name) => /\.zip$/i.test(name)),
    ...(fs.existsSync(portableManifest)
      ? [{
          path: path.relative(projectRoot, portableManifest).replace(/\\/g, "/"),
          size: fs.statSync(portableManifest).size,
          sha256: sha256File(portableManifest),
        }]
      : []),
  ];

  const sbom = buildSbom(artifacts, workerManifest);
  const sbomPath = path.join(distributionRoot, `Megabot-${version}-sbom.cdx.json`);
  fs.writeFileSync(sbomPath, JSON.stringify(sbom, null, 2), "utf8");

  const checksumsPath = writeChecksums(artifacts);
  const manifestPath = path.join(distributionRoot, `Megabot-${version}-release-manifest.json`);
  const manifest = {
    schema_version: 1,
    product: "Megabot",
    packageName: packageJson.name,
    version,
    appId: "com.megabot.desktopassistant",
    channel: "production",
    signed: false,
    signatureStatus: "unsigned",
    updatePolicy: "automatic-updates-disabled",
    installer: {
      type: "NSIS",
      perMachine: false,
      oneClick: false,
      normalUninstallDeletesUserData: false,
      completeLocalDataRemoval: "explicit user action only",
    },
    build: {
      gitCommit: gitValue(["rev-parse", "HEAD"]),
      dirtyWorktree: Boolean(gitValue(["status", "--short"])),
      generatedAt: new Date().toISOString(),
    },
    workers: workerManifest?.workers || {},
    artifacts,
    sbom: path.relative(projectRoot, sbomPath).replace(/\\/g, "/"),
    checksums: path.relative(projectRoot, checksumsPath).replace(/\\/g, "/"),
    limitations: [
      "The production installer is unsigned because no code-signing certificate is configured.",
      "Windows may display an unsigned-publisher warning.",
      "Automatic updates are intentionally disabled until a real update service is configured.",
    ],
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  console.log("[ReleaseMetadata] Generated", {
    version,
    artifactCount: artifacts.length,
    manifest: path.relative(projectRoot, manifestPath).replace(/\\/g, "/"),
    sbom: path.relative(projectRoot, sbomPath).replace(/\\/g, "/"),
    checksums: path.relative(projectRoot, checksumsPath).replace(/\\/g, "/"),
  });
}

main();
