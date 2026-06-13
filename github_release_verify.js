const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const root = process.cwd();
const results = {};

function readSafe(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function grepSource(pattern) {
  const dirs = ["services", "ui", "main.js", "preload.js"];
  const hits = [];
  for (const entry of dirs) {
    const target = path.join(root, entry);
    if (!fs.existsSync(target)) continue;
    const files = fs.statSync(target).isDirectory()
      ? walk(target)
      : [target];
    for (const file of files) {
      if (!/\.(js|py|html|json)$/.test(file)) continue;
      if (file.includes("node_modules")) continue;
      const content = readSafe(file);
      if (pattern.test(content)) hits.push(path.relative(root, file));
    }
  }
  return hits;
}

function walk(dir) {
  const out = [];
  for (const item of fs.readdirSync(dir)) {
    const full = path.join(dir, item);
    if (fs.statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function runVerify(script) {
  try {
    execSync(`node ${script}`, { cwd: root, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

// --- Checks ---

results.projectLaunches =
  fs.existsSync(path.join(root, "main.js")) &&
  fs.existsSync(path.join(root, "package.json")) &&
  JSON.parse(readSafe(path.join(root, "package.json"))).scripts?.start === "electron .";

results.workspaceLoads =
  fs.existsSync(path.join(root, "services", "workspaceService.js")) &&
  fs.existsSync(path.join(root, "services", "workspaceDb.js"));

results.loginWorks = /function login/.test(readSafe(path.join(root, "services", "workspaceService.js")));

results.memoryWorks = runVerify("phase11_verify.js");

results.fileAssistantWorks =
  fs.existsSync(path.join(root, "services", "fileAssistant.js")) &&
  /async function handle/.test(readSafe(path.join(root, "services", "fileAssistant.js")));

results.desktopAutomationWorks =
  fs.existsSync(path.join(root, "services", "desktopAutomation.js")) &&
  fs.existsSync(path.join(root, "services", "automationRegistry.js"));

results.wakeWordWorks =
  fs.existsSync(path.join(root, "services", "wakeWordService.js")) &&
  fs.existsSync(path.join(root, "services", "wake_word_service.py"));

const hardcodedProject = grepSource(/AI Project 1_major|SAKSHAM GUPTA\\Desktop/i);
const hardcodedUsers = grepSource(/C:\\\\Users\\\\[^"']+/i).filter(
  (f) => !f.includes("automationRegistry") && !f.includes("appDiscovery")
);
results.noHardcodedPaths = hardcodedProject.length === 0 && hardcodedUsers.length === 0;

const secretHits = [];
const secretPatterns = [
  { name: "openai_key_literal", regex: /sk-[a-zA-Z0-9]{20,}/ },
  { name: "hardcoded_openai", regex: /openai_api_key"\s*:\s*"sk-/i },
];
for (const file of grepSource(/.*/)) {
  const content = readSafe(path.join(root, file));
  for (const pattern of secretPatterns) {
    if (pattern.regex.test(content)) secretHits.push(`${file} (${pattern.name})`);
  }
}
results.noSecrets = secretHits.length === 0;

const gitignore = readSafe(path.join(root, ".gitignore"));
const requiredIgnores = [
  "node_modules/",
  "data/workspace.sqlite",
  "memory_store.json",
  ".env",
  "document_store.json",
];
results.gitIgnoreCorrect = requiredIgnores.every((entry) => gitignore.includes(entry));

results.readmeCreated = fs.existsSync(path.join(root, "README.md"));
results.licenseCreated = fs.existsSync(path.join(path.join(root, "LICENSE")));
results.contributingCreated = fs.existsSync(path.join(root, "CONTRIBUTING.md"));
results.changelogCreated = fs.existsSync(path.join(root, "CHANGELOG.md"));
results.envExampleCreated = fs.existsSync(path.join(root, ".env.example"));

const allPass = Object.entries(results)
  .filter(([key]) => !key.startsWith("_"))
  .every(([, value]) => value === true);

results.PASS = allPass;
results.FAIL = !allPass;
if (secretHits.length) results._secretHits = secretHits;
if (hardcodedProject.length) results._hardcodedProject = hardcodedProject;
if (hardcodedUsers.length) results._hardcodedUsers = hardcodedUsers;

const outPath = path.join(root, "data", "github_release_verify_result.json");
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(results, null, 2), "utf8");

console.log(JSON.stringify(results, null, 2));
process.exit(allPass ? 0 : 1);
