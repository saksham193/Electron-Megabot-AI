const fs = require("fs");
const path = require("path");
const desktopAutomation = require("./services/desktopAutomation");
const {
  DEFAULT_APPROVED_SEARCH_ROOTS,
  getApprovedSearchRoots,
} = require("./services/discoveryConfig");
const {
  isBlockedApplication,
  isExecutableCandidate,
  parseRegistryApplications,
  searchApplications,
} = require("./services/appDiscovery");
const {
  isHiddenOrSystemPath,
  safeRoots,
  searchUserFiles,
  searchUserFolders,
} = require("./services/fileDiscovery");
const { parseDesktopAutomationIntent } = require("./services/automationRegistry");

const root = path.join(process.cwd(), "phase13a1_verify_tmp");
const resultPath = path.join(process.cwd(), "data", "phase13a1_verify_result.json");

function write(filePath, content = "") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

async function handle(message, discovery = {}) {
  return await desktopAutomation.handle(message, {
    dryRun: true,
    discovery,
  });
}

async function main() {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });

  const appsRoot = path.join(root, "apps");
  const filesRoot = path.join(root, "files");
  const hiddenRoot = path.join(filesRoot, ".hidden");

  write(path.join(appsRoot, "Discord.exe"));
  write(path.join(appsRoot, "helper.exe"));
  write(path.join(appsRoot, "updater.exe"));
  write(path.join(appsRoot, "crashhandler.exe"));
  write(path.join(appsRoot, "installer.exe"));
  write(path.join(filesRoot, "phase13a1_notes.txt"), "visible notes");
  write(path.join(hiddenRoot, "secret.txt"), "hidden notes");
  fs.mkdirSync(path.join(filesRoot, "Research Folder"), { recursive: true });

  const registryOutput = [
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Discord.exe",
    `    (Default)    REG_SZ    ${path.join(appsRoot, "Discord.exe")}`,
    "",
    "HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\helper.exe",
    `    (Default)    REG_SZ    ${path.join(appsRoot, "helper.exe")}`,
  ].join("\n");

  const registryApps = parseRegistryApplications(registryOutput, "registry-test");
  const fixtureApps = [
    {
      name: "Discord",
      executable: path.join(appsRoot, "Discord.exe"),
      shortcutPath: null,
      source: "fixture",
    },
  ];
  const discovery = {
    apps: fixtureApps,
    roots: [filesRoot],
  };

  const mainSource = fs.readFileSync(path.join(process.cwd(), "main.js"), "utf8");
  const results = {};

  results.registryDiscovery =
    registryApps.some(app => app.name === "Discord") &&
    !registryApps.some(app => app.name.toLowerCase().includes("helper"));
  results.approvedRoots =
    DEFAULT_APPROVED_SEARCH_ROOTS.includes("D:\\Projects") &&
    DEFAULT_APPROVED_SEARCH_ROOTS.includes("D:\\College") &&
    DEFAULT_APPROVED_SEARCH_ROOTS.includes("E:\\Research") &&
    Array.isArray(getApprovedSearchRoots());
  results.hiddenFolderProtection =
    isHiddenOrSystemPath(hiddenRoot) &&
    safeRoots([hiddenRoot]).length === 0 &&
    !searchUserFiles("secret", { roots: [filesRoot] }).some(file => file.path.includes(".hidden"));
  results.executableFiltering =
    isExecutableCandidate(path.join(appsRoot, "Discord.exe")) &&
    !isExecutableCandidate(path.join(appsRoot, "helper.exe")) &&
    !isExecutableCandidate(path.join(appsRoot, "updater.exe")) &&
    !isExecutableCandidate(path.join(appsRoot, "crashhandler.exe")) &&
    !isExecutableCandidate(path.join(appsRoot, "installer.exe")) &&
    isBlockedApplication({ name: "Updater", executable: path.join(appsRoot, "updater.exe") });
  results.existingDiscoveryLayer =
    (await searchApplications("discord", { items: fixtureApps })).some(app => app.name === "Discord") &&
    searchUserFiles("phase13a1 notes", { roots: [filesRoot] }).some(file => file.name === "phase13a1_notes.txt") &&
    searchUserFolders("Research Folder", { roots: [filesRoot] }).some(folder => folder.name === "Research Folder");
  results.desktopAutomation =
    (await handle("Open Discord", discovery))?.text.includes("Discord opened") &&
    (await handle("Open phase13a1_notes.txt", discovery))?.text.includes("Opened phase13a1_notes.txt");
  results.voice =
    mainSource.includes('ipcMain.handle("speech-start"') &&
    mainSource.includes('ipcMain.handle("speech-stop"') &&
    mainSource.includes("startSpeechRecognition") &&
    mainSource.includes("stopSpeechRecognition");
  results.wakeWord =
    mainSource.includes('ipcMain.handle("wake-word-start"') &&
    mainSource.includes('ipcMain.handle("wake-word-stop"') &&
    mainSource.includes("wakeWordService.start") &&
    mainSource.includes("wakeWordService.stop");
  results.rejectArbitraryCommand = parseDesktopAutomationIntent("Open powershell and run dir") === null;

  fs.mkdirSync(path.dirname(resultPath), { recursive: true });
  fs.writeFileSync(resultPath, JSON.stringify(results, null, 2), "utf8");
  console.log(JSON.stringify(results, null, 2));

  const failed = Object.entries(results).filter(([, value]) => !value);
  fs.rmSync(root, { recursive: true, force: true });

  if (failed.length) {
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
};
