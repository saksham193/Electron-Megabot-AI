const fs = require("fs");
const os = require("os");
const path = require("path");

const SUPPORTED_EXTENSIONS = new Set(["pdf", "docx", "txt", "md", "xlsx", "pptx"]);
const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_RESULTS = 25;
const SKIP_DIRS = new Set([
  ".git",
  ".venv",
  "node_modules",
  "__pycache__",
  "temp_ocr",
]);

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9. ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function uniqueExisting(paths) {
  const seen = new Set();
  const result = [];

  for (const item of paths) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    if (fs.existsSync(item)) result.push(item);
  }

  return result;
}

function commonRoots() {
  if (process.env.MEGABOT_DISCOVERY_ROOT) {
    return uniqueExisting([path.resolve(process.env.MEGABOT_DISCOVERY_ROOT)]);
  }

  const home = os.homedir();
  return uniqueExisting([
    process.cwd(),
    path.join(home, "Desktop"),
    path.join(home, "Documents"),
    path.join(home, "Downloads"),
  ]);
}

function resolveKnownFolder(name) {
  const cleaned = normalizeText(name);
  if (process.env.MEGABOT_DISCOVERY_ROOT) {
    return path.resolve(process.env.MEGABOT_DISCOVERY_ROOT);
  }

  const home = os.homedir();

  if (cleaned.includes("download")) return path.join(home, "Downloads");
  if (cleaned.includes("desktop")) return path.join(home, "Desktop");
  if (cleaned.includes("document")) return path.join(home, "Documents");
  if (cleaned.includes("project")) return process.cwd();
  if (cleaned.includes("this folder") || cleaned.includes("current folder")) return process.cwd();

  return null;
}

function extensionFromText(text) {
  const cleaned = normalizeText(text);
  const aliases = {
    pdf: "pdf",
    pdfs: "pdf",
    docx: "docx",
    word: "docx",
    "word document": "docx",
    txt: "txt",
    text: "txt",
    md: "md",
    markdown: "md",
    xlsx: "xlsx",
    excel: "xlsx",
    spreadsheet: "xlsx",
    pptx: "pptx",
    powerpoint: "pptx",
    presentation: "pptx",
  };

  for (const [word, ext] of Object.entries(aliases)) {
    if (new RegExp(`\\b${word}\\b`).test(cleaned)) return ext;
  }

  const direct = cleaned.match(/\b(pdf|docx|txt|md|xlsx|pptx)\b/);
  return direct ? direct[1] : null;
}

function walk(root, options = {}) {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
  const extension = options.extension ? String(options.extension).toLowerCase() : null;
  const includeFolders = Boolean(options.includeFolders);
  const results = [];

  function visit(dir, depth) {
    if (results.length >= maxResults || depth > maxDepth) return;

    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= maxResults) break;
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (includeFolders) {
          results.push({
            name: entry.name,
            path: fullPath,
            type: "folder",
            extension: "",
          });
        }
        visit(fullPath, depth + 1);
        continue;
      }

      if (!entry.isFile()) continue;

      const ext = path.extname(entry.name).slice(1).toLowerCase();
      if (extension && ext !== extension) continue;
      if (!SUPPORTED_EXTENSIONS.has(ext)) continue;

      results.push({
        name: entry.name,
        path: fullPath,
        type: "file",
        extension: ext,
      });
    }
  }

  visit(root, 0);
  return results;
}

function scoreFile(file, query) {
  const cleanedQuery = normalizeText(query);
  const name = normalizeText(path.basename(file.name, path.extname(file.name)));
  const fullName = normalizeText(file.name);
  const queryTerms = cleanedQuery
    .split(" ")
    .filter(term => term && !["find", "my", "open", "file", "document", "report"].includes(term));

  let score = 0;

  if (fullName === cleanedQuery) score += 100;
  if (name.includes(cleanedQuery)) score += 60;

  for (const term of queryTerms) {
    if (fullName.includes(term)) score += 18;
    if (file.path.toLowerCase().includes(term)) score += 6;
  }

  if (file.extension && cleanedQuery.includes(file.extension)) score += 10;

  return Math.min(100, score);
}

function searchFiles(query, options = {}) {
  console.log("[FILES] Searching");

  const extension = options.extension || extensionFromText(query);
  const roots = options.roots?.length ? options.roots : commonRoots();
  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
  const matches = [];

  for (const root of roots) {
    const files = walk(root, {
      extension,
      maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
      maxResults: Math.max(maxResults * 10, 100),
    });

    for (const file of files) {
      const relevance = scoreFile(file, query);
      if (relevance > 0 || extension) {
        matches.push({ ...file, relevance });
      }
    }
  }

  matches.sort((a, b) => b.relevance - a.relevance || a.name.localeCompare(b.name));
  const unique = [];
  const seen = new Set();

  for (const item of matches) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    unique.push(item);
    if (unique.length >= maxResults) break;
  }

  console.log("[FILES] Found", unique.length);
  return unique;
}

function listFolder(folderPath, options = {}) {
  const root = folderPath || process.cwd();
  const extension = options.extension || null;

  console.log("[FILES] Searching");

  const entries = walk(root, {
    extension,
    maxDepth: options.maxDepth ?? (options.recursive ? 2 : 0),
    maxResults: options.maxResults ?? DEFAULT_MAX_RESULTS,
    includeFolders: !extension,
  });

  console.log("[FILES] Found", entries.length);
  return entries;
}

module.exports = {
  SUPPORTED_EXTENSIONS,
  commonRoots,
  extensionFromText,
  listFolder,
  normalizeText,
  resolveKnownFolder,
  searchFiles,
};
