const fs = require("fs");
const path = require("path");
const desktopAutomation = require("./services/desktopAutomation");
const fileAssistant = require("./services/fileAssistant");
const { parseDesktopAutomationIntent } = require("./services/automationRegistry");

const root = path.join(process.cwd(), "phase13_verify_tmp");
const rootFile = path.join(process.cwd(), "aaa_phase13_resume.txt");

function write(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

async function handled(message) {
  const result = await desktopAutomation.handle(message, { dryRun: true });
  return Boolean(result && result.text);
}

async function main() {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(rootFile, { force: true });
  fs.mkdirSync(root, { recursive: true });
  write(rootFile, "Phase 13 file assistant verification.");

  const results = {};

  results.openChrome = await handled("Open Chrome");
  results.openVSCode = await handled("Open VS Code");
  results.openExplorer = await handled("Open File Explorer");
  results.openDownloads = await handled("Open Downloads");
  results.openWebsite = await handled("Open website example.com");
  results.googleSearch = await handled("Search Google for AI news");
  results.createFolder = await handled("Create folder Research");

  const opened = await fileAssistant.handle("Open aaa phase13 resume", {
    openPath: async () => "",
  });
  results.openFile = Boolean(opened && opened.text.includes("Opened"));

  const normalChatAutomation = await desktopAutomation.handle("Can you explain recursion?", { dryRun: true });
  const normalChatFiles = await fileAssistant.handle("Can you explain recursion?");
  results.existingChat = normalChatAutomation === null && normalChatFiles === null;

  const mainSource = fs.readFileSync(path.join(process.cwd(), "main.js"), "utf8");
  results.existingVoice =
    mainSource.includes('ipcMain.handle("speech-start"') &&
    mainSource.includes('ipcMain.handle("speech-stop"') &&
    mainSource.includes("startSpeechRecognition") &&
    mainSource.includes("stopSpeechRecognition");
  results.wakeWord =
    mainSource.includes('ipcMain.handle("wake-word-start"') &&
    mainSource.includes('ipcMain.handle("wake-word-stop"') &&
    mainSource.includes("wakeWordService.start") &&
    mainSource.includes("wakeWordService.stop");
  results.fileAssistant =
    mainSource.includes("fileAssistant.handle") &&
    mainSource.indexOf("desktopAutomation.handle") < mainSource.indexOf("fileAssistant.handle");

  results.rejectArbitraryCommand = parseDesktopAutomationIntent("Execute powershell script") === null;
  results.rejectDelete = parseDesktopAutomationIntent("Delete system files") === null;

  console.log(JSON.stringify(results, null, 2));

  const failed = Object.entries(results).filter(([, value]) => !value);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(rootFile, { force: true });

  if (failed.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  try {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(rootFile, { force: true });
  } catch {}
  console.error(err);
  process.exitCode = 1;
});
