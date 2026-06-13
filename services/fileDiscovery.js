const fs = require("fs");
const path = require("path");
const { getApprovedSearchRoots } = require("./discoveryConfig");
const {
  commonRoots,
  extensionFromText,
  listFolder,
  normalizeText,
  searchFiles,
} = require("./fileSearch");

const MAX_RESULTS = 8;
const MAX_FOLDER_DEPTH = 3;
const SKIP_ROOT_PARTS = new Set([
  "appdata",
  "programdata",
  "windows",
  "system32",
]);
const WINDOWS_HIDDEN = 0x2;
const WINDOWS_SYSTEM = 0x4;

function cleanOpenTarget(message) {
  return normalizeText(message)
    .replace(/^open\s+/, "")
    .replace(/\b(my|the|this|that|file|folder|directory)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isProtectedPath(targetPath) {
  const parts = path.resolve(targetPath).toLowerCase().split(/[\\/]+/);
  return parts.some(part => SKIP_ROOT_PARTS.has(part));
}

function isHiddenName(name) {
  return String(name || "").startsWith(".");
}

function isHiddenOrSystemPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const parts = resolved.split(/[\\/]+/).filter(Boolean);
  if (parts.some(part => isHiddenName(part))) return true;

  try {
    let current = path.parse(resolved).root;
    for (const part of parts.slice(path.parse(resolved).root ? 1 : 0)) {
      current = path.join(current, part);
      const stats = fs.statSync(current);
      if (typeof stats.mode === "number" && process.platform === "win32") {
        const attrs = stats.mode >>> 16;
        if ((attrs & WINDOWS_HIDDEN) || (attrs & WINDOWS_SYSTEM)) return true;
      }
    }
  } catch {
    return true;
  }

  try {
    const stats = fs.statSync(resolved);
    if (typeof stats.mode === "number" && process.platform === "win32") {
      const attrs = stats.mode >>> 16;
      if ((attrs & WINDOWS_HIDDEN) || (attrs & WINDOWS_SYSTEM)) return true;
    }
  } catch {
    return true;
  }

  return isHiddenName(path.basename(resolved));
}

function safeRoots(roots) {
  const configuredRoots = roots?.length
    ? roots
    : [...commonRoots(), ...getApprovedSearchRoots()];

  const seen = new Set();
  return configuredRoots
    .map(root => path.resolve(root))
    .filter(root => {
      const key = root.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return !isProtectedPath(root) && fs.existsSync(root) && !isHiddenOrSystemPath(root);
    });
}

function searchUserFiles(message, options = {}) {
  const query = cleanOpenTarget(message) || message;
  const matches = searchFiles(query, {
    extension: options.extension || extensionFromText(message),
    maxDepth: options.maxDepth ?? 4,
    maxResults: options.maxResults ?? MAX_RESULTS,
    roots: safeRoots(options.roots),
  }).filter(item =>
    !isProtectedPath(item.path) &&
    !isHiddenOrSystemPath(item.path)
  );

  return matches;
}

function scoreFolder(folder, query) {
  const cleanedQuery = normalizeText(query);
  const name = normalizeText(folder.name);
  const terms = cleanedQuery.split(" ").filter(Boolean);
  let score = 0;

  if (!cleanedQuery || !name) return 0;
  if (name === cleanedQuery) score += 100;
  if (name.startsWith(cleanedQuery)) score += 75;
  if (name.includes(cleanedQuery)) score += 60;

  for (const term of terms) {
    if (name.includes(term)) score += 15;
    if (normalizeText(folder.path).includes(term)) score += 4;
  }

  return Math.min(100, score);
}

function searchUserFolders(message, options = {}) {
  const query = cleanOpenTarget(message) || message;
  const matches = [];

  for (const root of safeRoots(options.roots)) {
    const folders = listFolder(root, {
      recursive: true,
      maxDepth: options.maxDepth ?? MAX_FOLDER_DEPTH,
      maxResults: 100,
    }).filter(item =>
      item.type === "folder" &&
      !isProtectedPath(item.path) &&
      !isHiddenOrSystemPath(item.path)
    );

    for (const folder of folders) {
      const relevance = scoreFolder(folder, query);
      if (relevance > 0) matches.push({ ...folder, relevance });
    }
  }

  const unique = [];
  const seen = new Set();

  matches
    .sort((a, b) => b.relevance - a.relevance || a.name.localeCompare(b.name))
    .forEach(item => {
      const key = item.path.toLowerCase();
      if (seen.has(key) || unique.length >= (options.maxResults ?? MAX_RESULTS)) return;
      seen.add(key);
      unique.push(item);
    });

  return unique;
}

async function refreshFileIndex() {
  const files = searchUserFiles("", { maxResults: 1 });
  return files.length;
}

module.exports = {
  cleanOpenTarget,
  refreshFileIndex,
  safeRoots,
  isHiddenOrSystemPath,
  searchUserFiles,
  searchUserFolders,
};
