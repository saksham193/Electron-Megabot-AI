const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { createCache } = require("./discoveryCache");
const { normalizeText } = require("./fileSearch");

const MAX_SCAN_DEPTH = 4;
const MAX_RESULTS = 8;
const EXECUTABLE_EXTENSIONS = new Set([".exe", ".lnk"]);
const WINDOWS_HIDDEN = 0x2;
const WINDOWS_SYSTEM = 0x4;
const SKIP_DIRS = new Set([
  "$recycle.bin",
  ".git",
  "bin",
  "cmd",
  "common files",
  "devkit",
  "include",
  "internet explorer",
  "lib",
  "mingw64",
  "microsoft",
  "microsoft shared",
  "msys64",
  "node_modules",
  "package cache",
  "scripts",
  "sdk",
  "tools",
  "usr",
  "windows defender",
  "windows mail",
  "windows media player",
  "windows nt",
  "windows photo viewer",
  "windows security",
]);
const SKIP_ROOT_PARTS = new Set([
  "windows",
  "system32",
]);
const BLOCKED_NAME_PATTERNS = [
  /\b(admin|administrator|administrative tools)\b/i,
  /\b(anaconda prompt|bash|cmd|command line|command prompt|developer command prompt|developer powershell|git bash|git cmd|msys\d*|powershell|shell|terminal)\b/i,
  /\b(control panel|computer management|event viewer|registry editor|services|task scheduler)\b/i,
  /\b(disk cleanup|firewall|iscsi|odbc|performance monitor|recoverydrive|resource monitor|run|system configuration|system information|task manager)\b/i,
  /\b(uninstall|unins\d*|installer|setup|update|updater|service|daemon|helper|broker|diagnostic|crash|dump|repair)\b/i,
  /(bitlocker|cache|certservice|clicktorun|diagnostic|elevat|errorreporter|install|protocolhandler|proxy|reporter|reset preferences|service|sysinfo|taskscheduler|updater?|verifier)/i,
  /^(7z|adb|bash|cat|chmod|chown|cmd|cp|curl|date|dd|dotnet|echo|env|find|git|git-lfs|grep|kill|ln|ls|micromamba|mkdir|mv|mysql|mysqldump|node|npm|npx|nvm|ogr2ogr|ogrinfo|perl|pip|python|pythonw|rar|rm|rmdir|scalar|sed|sh|ssh|tar|tig|touch|unrar|vim|vboxmanage|whoami)$/i,
];
const BLOCKED_PATH_PARTS = new Set([
  "git\\usr",
  "git\\mingw64",
  "msys64",
  "windows kits",
]);
const REGISTRY_APP_PATHS = [
  {
    hive: "HKCU",
    key: "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths",
  },
  {
    hive: "HKLM",
    key: "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths",
  },
  {
    hive: "HKLM",
    key: "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths",
  },
];

function uniqueExisting(paths) {
  const seen = new Set();
  const result = [];

  for (const item of paths) {
    if (!item) continue;
    const resolved = path.resolve(item);
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (fs.existsSync(resolved)) result.push(resolved);
  }

  return result;
}

function startMenuRoots() {
  if (process.env.MEGABOT_DISCOVERY_ROOT) {
    return uniqueExisting([path.resolve(process.env.MEGABOT_DISCOVERY_ROOT)]);
  }

  return uniqueExisting([
    path.join(process.env.APPDATA || "", "Microsoft", "Windows", "Start Menu", "Programs"),
    path.join(process.env.ProgramData || "C:\\ProgramData", "Microsoft", "Windows", "Start Menu", "Programs"),
    path.join(os.homedir(), "Desktop"),
    path.join(process.env.Public || "C:\\Users\\Public", "Desktop"),
  ]);
}

function programRoots() {
  if (process.env.MEGABOT_DISCOVERY_ROOT) {
    return [];
  }

  return uniqueExisting([
    path.join(process.env.ProgramFiles || "C:\\Program Files"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)"),
    path.join(process.env.LOCALAPPDATA || "", "Programs"),
  ]);
}

function displayNameFromPath(filePath) {
  return path.basename(filePath, path.extname(filePath))
    .replace(/\s*\([^)]+\)\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isExecutableCandidate(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (!EXECUTABLE_EXTENSIONS.has(ext)) return false;

  const name = path.basename(filePath).toLowerCase();
  if (/\b(helper|updater?|crashhandler|crash|installer|setup|uninstall|unins\d*)\b/i.test(name)) return false;
  if (/(helper|updater?|crashhandler|installer|setup|uninstall|unins\d*)\.exe$/i.test(name)) return false;

  return true;
}

function isProtectedPath(targetPath) {
  const parts = path.resolve(targetPath).toLowerCase().split(/[\\/]+/);
  return parts.some(part => SKIP_ROOT_PARTS.has(part));
}

function isHiddenName(name) {
  return String(name || "").startsWith(".");
}

function isHiddenOrSystemPath(targetPath) {
  try {
    const stats = fs.statSync(targetPath);
    if (typeof stats.mode === "number" && process.platform === "win32") {
      const attrs = stats.mode >>> 16;
      if ((attrs & WINDOWS_HIDDEN) || (attrs & WINDOWS_SYSTEM)) return true;
    }
  } catch {
    return true;
  }

  return isHiddenName(path.basename(targetPath));
}

function isBlockedApplication(item) {
  const targetName = item.name || "";
  const targetPath = item.shortcutPath || item.executable || "";
  const loweredPath = targetPath.toLowerCase();

  if (BLOCKED_NAME_PATTERNS.some(pattern => pattern.test(targetName))) return true;
  if ([...BLOCKED_PATH_PARTS].some(part => loweredPath.includes(part))) return true;

  return false;
}

function isLikelyProgramLauncher(filePath) {
  const name = normalizeText(displayNameFromPath(filePath)).replace(/\s+/g, "");
  const parent = normalizeText(path.basename(path.dirname(filePath))).replace(/\s+/g, "");
  const grandParent = normalizeText(path.basename(path.dirname(path.dirname(filePath)))).replace(/\s+/g, "");

  if (name.length < 3) return false;
  if (parent.includes(name) || name.includes(parent)) return true;
  if (grandParent.includes(name) || name.includes(grandParent)) return true;

  return false;
}

function walk(root, options = {}) {
  const maxDepth = options.maxDepth ?? MAX_SCAN_DEPTH;
  const source = options.source || "unknown";
  const results = [];

  function visit(dir, depth) {
    if (depth > maxDepth) return;

    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name.toLowerCase())) continue;
        if (isProtectedPath(fullPath) || isHiddenOrSystemPath(fullPath)) continue;
        visit(fullPath, depth + 1);
        continue;
      }

      if (!entry.isFile() || !isExecutableCandidate(fullPath)) continue;
      if (isProtectedPath(fullPath) || isHiddenOrSystemPath(fullPath)) continue;
      if (source === "program-files" && !isLikelyProgramLauncher(fullPath)) continue;

      const item = {
        name: displayNameFromPath(fullPath),
        executable: path.extname(fullPath).toLowerCase() === ".exe" ? fullPath : null,
        shortcutPath: path.extname(fullPath).toLowerCase() === ".lnk" ? fullPath : null,
        source,
      };

      if (isBlockedApplication(item)) continue;

      console.log(`[DISCOVERY] Found App: ${item.name}`);
      results.push(item);
    }
  }

  visit(root, 0);
  return results;
}

function queryRegistryKey(keyPath) {
  if (process.env.MEGABOT_DISCOVERY_ROOT) return Promise.resolve("");
  if (process.platform !== "win32") return Promise.resolve("");

  return new Promise((resolve) => {
    execFile("reg.exe", ["query", keyPath, "/s"], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      resolve(error ? "" : stdout);
    });
  });
}

function parseRegistryApplications(output, source) {
  const apps = [];
  let currentName = null;

  for (const line of String(output || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const keyMatch = trimmed.match(/\\App Paths\\([^\\]+)$/i);
    if (keyMatch) {
      currentName = displayNameFromPath(keyMatch[1]);
      continue;
    }

    const valueMatch = trimmed.match(/^\(Default\)\s+REG_\w+\s+(.+)$/i);
    if (!valueMatch || !currentName) continue;

    const executable = valueMatch[1].replace(/^"|"$/g, "").trim();
    if (!executable || path.extname(executable).toLowerCase() !== ".exe") continue;
    if (!fs.existsSync(executable)) continue;
    if (!isExecutableCandidate(executable)) continue;
    if (isProtectedPath(executable) || isHiddenOrSystemPath(executable)) continue;

    const item = {
      name: currentName,
      executable,
      shortcutPath: null,
      source,
    };

    if (isBlockedApplication(item)) continue;

    console.log(`[DISCOVERY] Found App: ${item.name}`);
    apps.push(item);
  }

  return apps;
}

async function registryApplications() {
  const apps = [];

  for (const entry of REGISTRY_APP_PATHS) {
    const output = await queryRegistryKey(entry.key);
    apps.push(...parseRegistryApplications(output, `registry-${entry.hive}`));
  }

  return apps;
}

async function loadApplications() {
  const found = [];

  for (const root of startMenuRoots()) {
    found.push(...walk(root, { source: "shortcut", maxDepth: 6 }));
  }

  for (const root of programRoots()) {
    found.push(...walk(root, { source: "program-files", maxDepth: 3 }));
  }

  found.push(...await registryApplications());

  const unique = [];
  const seen = new Set();

  for (const item of found) {
    const key = (item.shortcutPath || item.executable || item.name).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }

  return unique;
}

const appCache = createCache(loadApplications, { ttlMs: 10 * 60 * 1000 });

function scoreApp(app, query) {
  const cleanedQuery = normalizeText(query);
  const name = normalizeText(app.name);
  const terms = cleanedQuery.split(" ").filter(Boolean);
  let score = 0;

  if (!cleanedQuery || !name) return 0;
  if (name === cleanedQuery) score += 100;
  if (name.startsWith(cleanedQuery)) score += 75;
  if (name.includes(cleanedQuery)) score += 60;

  for (const term of terms) {
    if (name.includes(term)) score += 15;
  }

  return Math.min(100, score);
}

async function searchApplications(query, options = {}) {
  const apps = options.items || await appCache.getItems();
  const matches = apps
    .map(app => ({ ...app, relevance: scoreApp(app, query) }))
    .filter(app => app.relevance > 0)
    .sort((a, b) => b.relevance - a.relevance || a.name.localeCompare(b.name))
    .slice(0, options.maxResults ?? MAX_RESULTS);

  return matches;
}

async function refreshApplications() {
  const items = await appCache.refresh();
  return items.length;
}

module.exports = {
  isBlockedApplication,
  isExecutableCandidate,
  isHiddenOrSystemPath,
  parseRegistryApplications,
  registryApplications,
  refreshApplications,
  searchApplications,
};
