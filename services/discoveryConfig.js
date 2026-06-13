const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(process.cwd(), "data");
const CONFIG_PATH = path.join(DATA_DIR, "discovery.json");
const DEFAULT_APPROVED_SEARCH_ROOTS = Object.freeze([
  "D:\\Projects",
  "D:\\College",
  "E:\\Research",
]);

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function normalizeRoot(rootPath) {
  if (!rootPath) return null;
  const resolved = path.resolve(String(rootPath).trim());
  if (!fs.existsSync(resolved)) return null;
  try {
    if (!fs.statSync(resolved).isDirectory()) return null;
  } catch {
    return null;
  }
  return resolved;
}

function readDiscoveryConfig() {
  try {
    const defaultRoots = DEFAULT_APPROVED_SEARCH_ROOTS.map(normalizeRoot).filter(Boolean);

    if (!fs.existsSync(CONFIG_PATH)) {
      return { approvedSearchRoots: defaultRoots };
    }

    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    const configuredRoots = Array.isArray(parsed.approvedSearchRoots)
      ? parsed.approvedSearchRoots.map(normalizeRoot).filter(Boolean)
      : [];

    return {
      approvedSearchRoots: [...new Set([...defaultRoots, ...configuredRoots])],
    };
  } catch {
    return {
      approvedSearchRoots: DEFAULT_APPROVED_SEARCH_ROOTS.map(normalizeRoot).filter(Boolean),
    };
  }
}

function writeDiscoveryConfig(config) {
  ensureDataDir();
  const roots = Array.isArray(config?.approvedSearchRoots)
    ? config.approvedSearchRoots.map(normalizeRoot).filter(Boolean)
    : [];

  const uniqueRoots = [...new Set(roots.map(root => path.resolve(root)))];
  const nextConfig = { approvedSearchRoots: uniqueRoots };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(nextConfig, null, 2), "utf8");
  return nextConfig;
}

function getApprovedSearchRoots() {
  return readDiscoveryConfig().approvedSearchRoots;
}

function addApprovedSearchRoot(rootPath) {
  const root = normalizeRoot(rootPath);
  if (!root) return readDiscoveryConfig();
  const config = readDiscoveryConfig();
  return writeDiscoveryConfig({
    approvedSearchRoots: [...config.approvedSearchRoots, root],
  });
}

module.exports = {
  CONFIG_PATH,
  DEFAULT_APPROVED_SEARCH_ROOTS,
  addApprovedSearchRoot,
  getApprovedSearchRoots,
  readDiscoveryConfig,
  writeDiscoveryConfig,
};
