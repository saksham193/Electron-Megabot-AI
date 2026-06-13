const os = require("os");
const path = require("path");
const { normalizeText } = require("./fileSearch");

const ACTION_TYPES = Object.freeze({
  OPEN_APP: "OPEN_APP",
  OPEN_FOLDER: "OPEN_FOLDER",
  OPEN_WEBSITE: "OPEN_WEBSITE",
  GOOGLE_SEARCH: "GOOGLE_SEARCH",
  CREATE_FOLDER: "CREATE_FOLDER",
  OPEN_DISCOVERED_TARGET: "OPEN_DISCOVERED_TARGET",
  REFRESH_DISCOVERY: "REFRESH_DISCOVERY",
});

const ALLOWED_APPS = Object.freeze({
  chrome: {
    name: "Chrome",
    aliases: ["chrome", "google chrome"],
    windowsCandidates: () => [
      path.join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    ],
  },
  vscode: {
    name: "VS Code",
    aliases: ["vs code", "vscode", "visual studio code", "code"],
    windowsCandidates: () => [
      path.join(process.env.LOCALAPPDATA || "", "Programs", "Microsoft VS Code", "Code.exe"),
      path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft VS Code", "Code.exe"),
      path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft VS Code", "Code.exe"),
    ],
  },
  spotify: {
    name: "Spotify",
    aliases: ["spotify"],
    protocol: "spotify:",
    windowsCandidates: () => [
      path.join(process.env.APPDATA || "", "Spotify", "Spotify.exe"),
      path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WindowsApps", "Spotify.exe"),
    ],
  },
  calculator: {
    name: "Calculator",
    aliases: ["calculator", "calc"],
    protocol: "calculator:",
    windowsCandidates: () => [
      path.join(process.env.SystemRoot || "C:\\Windows", "System32", "calc.exe"),
    ],
  },
  notepad: {
    name: "Notepad",
    aliases: ["notepad"],
    windowsCandidates: () => [
      path.join(process.env.SystemRoot || "C:\\Windows", "System32", "notepad.exe"),
    ],
  },
  explorer: {
    name: "File Explorer",
    aliases: ["file explorer", "explorer", "windows explorer"],
    openFolder: () => os.homedir(),
  },
});

const ALLOWED_FOLDERS = Object.freeze({
  downloads: {
    name: "Downloads",
    aliases: ["downloads", "download folder"],
    path: () => path.join(os.homedir(), "Downloads"),
  },
  documents: {
    name: "Documents",
    aliases: ["documents", "document folder", "my documents"],
    path: () => path.join(os.homedir(), "Documents"),
  },
  desktop: {
    name: "Desktop",
    aliases: ["desktop"],
    path: () => path.join(os.homedir(), "Desktop"),
  },
  pictures: {
    name: "Pictures",
    aliases: ["pictures", "photos", "images"],
    path: () => path.join(os.homedir(), "Pictures"),
  },
  music: {
    name: "Music",
    aliases: ["music"],
    path: () => path.join(os.homedir(), "Music"),
  },
  videos: {
    name: "Videos",
    aliases: ["videos"],
    path: () => path.join(os.homedir(), "Videos"),
  },
});

const CREATE_FOLDER_LOCATIONS = Object.freeze({
  desktop: ALLOWED_FOLDERS.desktop,
  documents: ALLOWED_FOLDERS.documents,
  downloads: ALLOWED_FOLDERS.downloads,
});

const ALLOWED_SITES = Object.freeze({
  youtube: {
    name: "YouTube",
    aliases: ["youtube", "you tube"],
    url: "https://www.youtube.com/",
  },
  gmail: {
    name: "Gmail",
    aliases: ["gmail", "google mail"],
    url: "https://mail.google.com/",
  },
  chatgpt: {
    name: "ChatGPT",
    aliases: ["chatgpt", "chat gpt"],
    url: "https://chatgpt.com/",
  },
  github: {
    name: "GitHub",
    aliases: ["github", "git hub"],
    url: "https://github.com/",
  },
});

const RESERVED_FOLDER_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "lpt1",
  "lpt2",
  "lpt3",
]);

function hasAnyAlias(text, aliases) {
  return aliases.some(alias => new RegExp(`\\b${alias.replace(/\s+/g, "\\s+")}\\b`).test(text));
}

function findByAlias(text, registry) {
  return Object.entries(registry).find(([, item]) => hasAnyAlias(text, item.aliases));
}

function normalizeDomain(value) {
  return String(value || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
}

function buildWebsiteUrl(input) {
  const domain = normalizeDomain(input);
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return null;
  if (domain.length > 253) return null;
  return `https://${domain}/`;
}

function cleanSearchQuery(message) {
  return String(message || "")
    .replace(/^\s*(search\s+google\s+for|google\s+search\s+for|search\s+for|look\s+up)\s+/i, "")
    .trim();
}

function sanitizeFolderName(rawName) {
  const name = String(rawName || "")
    .trim()
    .replace(/\s+/g, " ");

  if (!name || name.length > 80) return null;
  if (/[<>:"/\\|?*\x00-\x1F]/.test(name)) return null;
  if (name === "." || name === "..") return null;
  if (RESERVED_FOLDER_NAMES.has(name.toLowerCase())) return null;

  return name;
}

function parseCreateFolder(message, text) {
  if (!/^create\s+folder\b/.test(text)) return null;

  let rawName = String(message || "").replace(/^\s*create\s+folder\s+/i, "").trim();
  let locationId = "desktop";

  for (const [id, folder] of Object.entries(CREATE_FOLDER_LOCATIONS)) {
    const locationPattern = new RegExp(`\\s+in\\s+(?:my\\s+)?(${folder.aliases.join("|")})\\s*$`, "i");
    if (locationPattern.test(rawName)) {
      rawName = rawName.replace(locationPattern, "").trim();
      locationId = id;
      break;
    }
  }

  const folderName = sanitizeFolderName(rawName);
  if (!folderName) {
    return {
      type: ACTION_TYPES.CREATE_FOLDER,
      error: "Folder name is not allowed.",
    };
  }

  return {
    type: ACTION_TYPES.CREATE_FOLDER,
    folderName,
    locationId,
  };
}

function parseDesktopAutomationIntent(message) {
  const text = normalizeText(message);
  if (!text) return null;

  if (/^refresh\s+(applications|apps|app\s+discovery|discovery)\b/.test(text)) {
    return {
      type: ACTION_TYPES.REFRESH_DISCOVERY,
      target: "applications",
    };
  }

  if (/^refresh\s+(file\s+index|files|file\s+discovery|folders|folder\s+discovery)\b/.test(text)) {
    return {
      type: ACTION_TYPES.REFRESH_DISCOVERY,
      target: "files",
    };
  }

  const createFolder = parseCreateFolder(message, text);
  if (createFolder) return createFolder;

  if (/^(search\s+google\s+for|google\s+search\s+for|search\s+for|look\s+up)\b/.test(text)) {
    const query = cleanSearchQuery(message);
    if (!query) return null;
    return {
      type: ACTION_TYPES.GOOGLE_SEARCH,
      query,
    };
  }

  if (/^open\s+website\b/.test(text)) {
    const rawTarget = String(message || "").replace(/^\s*open\s+website\s+/i, "").trim();
    const url = buildWebsiteUrl(rawTarget);
    if (!url) {
      return {
        type: ACTION_TYPES.OPEN_WEBSITE,
        error: "That website address is not valid.",
      };
    }
    return {
      type: ACTION_TYPES.OPEN_WEBSITE,
      name: rawTarget,
      url,
    };
  }

  if (/^open\b/.test(text)) {
    if (/\b(and\s+run|with\s+(this\s+)?(custom\s+)?command|with\s+arguments?|as\s+admin|administrator)\b/.test(text)) {
      return null;
    }

    if (/\b(admin|administrator|bash|cmd|command prompt|powershell|shell|terminal)\b/.test(text)) {
      return null;
    }

    const appMatch = findByAlias(text, ALLOWED_APPS);
    if (appMatch) {
      return {
        type: ACTION_TYPES.OPEN_APP,
        appId: appMatch[0],
      };
    }

    const folderMatch = findByAlias(text, ALLOWED_FOLDERS);
    if (folderMatch) {
      return {
        type: ACTION_TYPES.OPEN_FOLDER,
        folderId: folderMatch[0],
      };
    }

    const siteMatch = findByAlias(text, ALLOWED_SITES);
    if (siteMatch) {
      return {
        type: ACTION_TYPES.OPEN_WEBSITE,
        siteId: siteMatch[0],
      };
    }

    const target = String(message || "").replace(/^\s*open\s+/i, "").trim();
    if (target) {
      return {
        type: ACTION_TYPES.OPEN_DISCOVERED_TARGET,
        query: target,
      };
    }
  }

  return null;
}

module.exports = {
  ACTION_TYPES,
  ALLOWED_APPS,
  ALLOWED_FOLDERS,
  ALLOWED_SITES,
  CREATE_FOLDER_LOCATIONS,
  buildWebsiteUrl,
  parseDesktopAutomationIntent,
  sanitizeFolderName,
};
