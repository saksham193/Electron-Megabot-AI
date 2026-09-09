const path = require("path");

function getElectronUserDataPath() {
  if (process.env.ELECTRON_RUN_AS_NODE === "1") return null;

  try {
    const electron = require("electron");
    const electronApp = electron?.app;
    if (electronApp && typeof electronApp.getPath === "function") {
      return electronApp.getPath("userData");
    }
  } catch {}

  return null;
}

function getUserDataRoot() {
  if (process.env.MEGABOT_USER_DATA_DIR) {
    return path.resolve(process.env.MEGABOT_USER_DATA_DIR);
  }

  return getElectronUserDataPath() || process.cwd();
}

function getDataDir() {
  if (process.env.MEGABOT_DATA_DIR) {
    return path.resolve(process.env.MEGABOT_DATA_DIR);
  }

  return path.join(getUserDataRoot(), "data");
}

function getWorkspaceDbPath() {
  if (process.env.MEGABOT_WORKSPACE_DB_PATH) {
    return path.resolve(process.env.MEGABOT_WORKSPACE_DB_PATH);
  }

  return path.join(getDataDir(), "workspace.sqlite");
}

function getDocumentStorePath() {
  if (process.env.MEGABOT_DOCUMENT_STORE_PATH) {
    return path.resolve(process.env.MEGABOT_DOCUMENT_STORE_PATH);
  }

  return path.join(getUserDataRoot(), "document_store.json");
}

function getMemoryStorePath() {
  if (process.env.MEGABOT_MEMORY_STORE_PATH) {
    return path.resolve(process.env.MEGABOT_MEMORY_STORE_PATH);
  }

  return path.join(getUserDataRoot(), "memory_store.json");
}

function getOcrRoot() {
  if (process.env.MEGABOT_OCR_ROOT) {
    return path.resolve(process.env.MEGABOT_OCR_ROOT);
  }

  return path.join(getUserDataRoot(), "ocr");
}

module.exports = {
  getDataDir,
  getDocumentStorePath,
  getMemoryStorePath,
  getOcrRoot,
  getUserDataRoot,
  getWorkspaceDbPath,
};
