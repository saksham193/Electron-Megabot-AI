const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const {
  refreshApplications,
  searchApplications,
} = require("./appDiscovery");
const {
  cleanOpenTarget,
  refreshFileIndex,
  searchUserFiles,
  searchUserFolders,
} = require("./fileDiscovery");
const {
  ACTION_TYPES,
  ALLOWED_APPS,
  ALLOWED_FOLDERS,
  ALLOWED_SITES,
  CREATE_FOLDER_LOCATIONS,
} = require("./automationRegistry");

function resolveCandidate(candidate) {
  if (!candidate) return null;
  return path.resolve(candidate);
}

function findExistingCandidate(candidates = []) {
  for (const candidate of candidates) {
    const resolved = resolveCandidate(candidate);
    if (resolved && fs.existsSync(resolved)) return resolved;
  }
  return null;
}

function launchExecutable(executablePath) {
  const child = spawn(executablePath, [], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();
}

function isSafeExecutablePath(targetPath) {
  const ext = path.extname(targetPath).toLowerCase();
  return [".exe", ".lnk"].includes(ext);
}

async function openExternal(url, shellApi) {
  if (!shellApi || typeof shellApi.openExternal !== "function") {
    return "Desktop opening is not available in this runtime.";
  }
  return await shellApi.openExternal(url);
}

async function openPath(targetPath, shellApi) {
  if (!shellApi || typeof shellApi.openPath !== "function") {
    return "Desktop opening is not available in this runtime.";
  }
  return await shellApi.openPath(targetPath);
}

function assertInsideFolder(parent, child) {
  const resolvedParent = path.resolve(parent);
  const resolvedChild = path.resolve(child);
  const relative = path.relative(resolvedParent, resolvedChild);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function executeOpenApp(action, options) {
  const app = ALLOWED_APPS[action.appId];
  if (!app) return { ok: false, text: "That app is not approved for automation." };

  console.log(`[AUTO] Open App: ${app.name}`);

  if (options.dryRun) {
    return { ok: true, text: `${app.name} opened` };
  }

  if (app.openFolder) {
    const target = app.openFolder();
    const error = await openPath(target, options.shell);
    if (error) return { ok: false, text: `Could not open ${app.name}. ${error}` };
    return { ok: true, text: `${app.name} opened` };
  }

  const executable = findExistingCandidate(app.windowsCandidates?.());
  if (executable) {
    launchExecutable(executable);
    return { ok: true, text: `${app.name} opened` };
  }

  if (app.protocol) {
    const error = await openExternal(app.protocol, options.shell);
    if (!error) return { ok: true, text: `${app.name} opened` };
  }

  return { ok: false, text: `Could not find ${app.name} on this computer.` };
}

async function executeOpenFolder(action, options) {
  const folder = ALLOWED_FOLDERS[action.folderId];
  if (!folder) return { ok: false, text: "That folder is not approved for automation." };

  const target = folder.path();
  console.log(`[AUTO] Open Folder: ${folder.name}`);

  if (options.dryRun) {
    return { ok: true, text: `${folder.name} opened` };
  }

  if (!fs.existsSync(target)) {
    return { ok: false, text: `Could not find ${folder.name}.` };
  }

  const error = await openPath(target, options.shell);
  if (error) return { ok: false, text: `Could not open ${folder.name}. ${error}` };

  return { ok: true, text: `${folder.name} opened` };
}

async function executeOpenWebsite(action, options) {
  let name = action.name;
  let url = action.url;

  if (action.siteId) {
    const site = ALLOWED_SITES[action.siteId];
    if (!site) return { ok: false, text: "That website is not approved for automation." };
    name = site.name;
    url = site.url;
  }

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") {
      return { ok: false, text: "Only secure website URLs are allowed." };
    }
  } catch {
    return { ok: false, text: "That website address is not valid." };
  }

  console.log(`[AUTO] Open Website: ${name || url}`);

  if (options.dryRun) {
    return { ok: true, text: `${name || "Website"} opened` };
  }

  const error = await openExternal(url, options.shell);
  if (error) return { ok: false, text: `Could not open ${name || "website"}. ${error}` };

  return { ok: true, text: `${name || "Website"} opened` };
}

async function executeGoogleSearch(action, options) {
  const query = String(action.query || "").trim();
  if (!query) return { ok: false, text: "Search query is empty." };

  const url = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
  console.log(`[AUTO] Search Google: ${query}`);

  if (options.dryRun) {
    return { ok: true, text: `Search started for ${query}` };
  }

  const error = await openExternal(url, options.shell);
  if (error) return { ok: false, text: `Could not start Google search. ${error}` };

  return { ok: true, text: `Search started for ${query}` };
}

async function executeCreateFolder(action, options) {
  const location = CREATE_FOLDER_LOCATIONS[action.locationId];
  if (!location) {
    return { ok: false, text: "Folders can only be created in Desktop, Documents, or Downloads." };
  }

  const basePath = location.path();
  const target = path.join(basePath, action.folderName);

  if (!assertInsideFolder(basePath, target)) {
    return { ok: false, text: "Folder name is not allowed." };
  }

  console.log(`[AUTO] Create Folder: ${action.folderName}`);

  if (options.dryRun) {
    return { ok: true, text: `Folder created: ${action.folderName}` };
  }

  if (!fs.existsSync(basePath)) {
    return { ok: false, text: `Could not find ${location.name}.` };
  }

  fs.mkdirSync(target, { recursive: false });
  return { ok: true, text: `Folder created: ${action.folderName}` };
}

function formatChoices(matches) {
  return matches
    .slice(0, 5)
    .map((item, index) => `${index + 1}. ${item.name}\n${item.path || item.executable || item.shortcutPath}`)
    .join("\n\n");
}

function bestMatchOrChoices(matches) {
  if (!matches.length) return { missing: true };

  const [first, second] = matches;
  if (second && first.relevance < 95 && first.relevance - second.relevance <= 10) {
    return { choices: matches };
  }

  return { match: first };
}

async function openDiscoveredApp(match, options) {
  const target = match.shortcutPath || match.executable;
  if (!target || !fs.existsSync(target) || !isSafeExecutablePath(target)) {
    return { ok: false, text: "That discovered app cannot be opened safely." };
  }

  console.log(`[AUTO] Open App: ${match.name}`);

  if (options.dryRun) {
    return { ok: true, text: `${match.name} opened` };
  }

  if (match.shortcutPath) {
    const error = await openPath(match.shortcutPath, options.shell);
    if (error) return { ok: false, text: `Could not open ${match.name}. ${error}` };
    return { ok: true, text: `${match.name} opened` };
  }

  launchExecutable(match.executable);
  return { ok: true, text: `${match.name} opened` };
}

async function openDiscoveredFile(match, options) {
  const target = path.resolve(match.path);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    return { ok: false, text: "That discovered file is not available." };
  }

  console.log(`[AUTO] Open File: ${match.name}`);

  if (options.dryRun) {
    return { ok: true, text: `Opened ${match.name}\n${target}` };
  }

  const error = await openPath(target, options.shell);
  if (error) return { ok: false, text: `Could not open ${match.name}. ${error}` };

  return { ok: true, text: `Opened ${match.name}\n${target}` };
}

async function openDiscoveredFolder(match, options) {
  const target = path.resolve(match.path);
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    return { ok: false, text: "That discovered folder is not available." };
  }

  console.log(`[AUTO] Open Folder: ${match.name}`);

  if (options.dryRun) {
    return { ok: true, text: `Opened ${match.name}\n${target}` };
  }

  const error = await openPath(target, options.shell);
  if (error) return { ok: false, text: `Could not open ${match.name}. ${error}` };

  return { ok: true, text: `Opened ${match.name}\n${target}` };
}

async function executeOpenDiscoveredTarget(action, options) {
  const query = cleanOpenTarget(action.query);
  if (!query) return { ok: false, text: "I need a name to open." };

  const discoveryOptions = options.discovery || {};
  const wantsFolder = /\bfolder|directory\b/i.test(action.query);
  const wantsFile = /\bfile|pdf|docx|txt|md|xlsx|pptx\b/i.test(action.query) || /\.[a-z0-9]{2,5}\b/i.test(action.query);
  const searches = [];

  if (!wantsFile && !wantsFolder) {
    searches.push(...(await searchApplications(query, {
      items: discoveryOptions.apps,
      maxResults: 5,
    })));
  }

  if (!wantsFolder) {
    searches.push(...searchUserFiles(action.query, {
      maxResults: 5,
      roots: discoveryOptions.roots,
    }));
  }

  if (!wantsFile) {
    searches.push(...searchUserFolders(action.query, {
      maxResults: 5,
      roots: discoveryOptions.roots,
    }));
  }

  const matches = searches
    .map(item => ({
      ...item,
      kind: item.executable || item.shortcutPath ? "app" : item.type,
    }))
    .filter(item => item.relevance > 0)
    .sort((a, b) => b.relevance - a.relevance || a.name.localeCompare(b.name));

  const decision = bestMatchOrChoices(matches);
  if (decision.missing) {
    return { ok: false, text: `I couldn't find a matching app, file, or folder for "${action.query}".` };
  }

  if (decision.choices) {
    return {
      ok: false,
      text: `I found multiple matches. Please choose one:\n\n${formatChoices(decision.choices)}`,
    };
  }

  if (decision.match.kind === "app") return await openDiscoveredApp(decision.match, options);
  if (decision.match.kind === "file") return await openDiscoveredFile(decision.match, options);
  if (decision.match.kind === "folder") return await openDiscoveredFolder(decision.match, options);

  return { ok: false, text: "That discovered item cannot be opened safely." };
}

async function executeRefreshDiscovery(action) {
  if (action.target === "applications") {
    const count = await refreshApplications();
    return { ok: true, text: `Application discovery refreshed. ${count} apps indexed.` };
  }

  if (action.target === "files") {
    await refreshFileIndex();
    return { ok: true, text: "File discovery refreshed." };
  }

  return { ok: false, text: "That discovery index is not available." };
}

async function executeAutomationAction(action, options = {}) {
  if (!action || !Object.values(ACTION_TYPES).includes(action.type)) {
    return { ok: false, text: "That desktop action is not approved." };
  }

  if (action.error) {
    return { ok: false, text: action.error };
  }

  try {
    if (action.type === ACTION_TYPES.OPEN_APP) return await executeOpenApp(action, options);
    if (action.type === ACTION_TYPES.OPEN_FOLDER) return await executeOpenFolder(action, options);
    if (action.type === ACTION_TYPES.OPEN_WEBSITE) return await executeOpenWebsite(action, options);
    if (action.type === ACTION_TYPES.GOOGLE_SEARCH) return await executeGoogleSearch(action, options);
    if (action.type === ACTION_TYPES.CREATE_FOLDER) return await executeCreateFolder(action, options);
    if (action.type === ACTION_TYPES.OPEN_DISCOVERED_TARGET) return await executeOpenDiscoveredTarget(action, options);
    if (action.type === ACTION_TYPES.REFRESH_DISCOVERY) return await executeRefreshDiscovery(action, options);
  } catch (err) {
    return { ok: false, text: `Desktop automation failed. ${err.message}` };
  }

  return { ok: false, text: "That desktop action is not approved." };
}

module.exports = {
  executeAutomationAction,
};
