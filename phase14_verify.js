const fs = require("fs");
const path = require("path");
const desktopAutomation = require("./services/desktopAutomation");
const fileAssistant = require("./services/fileAssistant");
const productivityAssistant = require("./services/productivityAssistant");
const { searchApplications } = require("./services/appDiscovery");
const { searchUserFiles } = require("./services/fileDiscovery");

const root = path.join(process.cwd(), "phase14_verify_tmp");
const resultPath = path.join(process.cwd(), "data", "phase14_verify_result.json");
const storageFiles = [
  productivityAssistant.TASKS_PATH,
  productivityAssistant.REMINDERS_PATH,
  productivityAssistant.NOTES_PATH,
];
const backups = new Map();

function write(filePath, content = "") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function backupStorage() {
  for (const filePath of storageFiles) {
    backups.set(filePath, fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null);
  }
}

function resetStorage() {
  fs.mkdirSync(productivityAssistant.DATA_DIR, { recursive: true });
  for (const filePath of storageFiles) {
    fs.writeFileSync(filePath, "[]", "utf8");
  }
}

function restoreStorage() {
  for (const [filePath, content] of backups.entries()) {
    if (content === null) {
      fs.rmSync(filePath, { force: true });
    } else {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content, "utf8");
    }
  }
}

async function runProductivity(message, options = {}) {
  return await productivityAssistant.handle(message, {
    askAI: async () => ({ text: "AI-generated plan." }),
    now: "2026-06-12T09:00:00.000Z",
    ...options,
  });
}

async function main() {
  backupStorage();
  resetStorage();
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });

  const appsRoot = path.join(root, "apps");
  const filesRoot = path.join(root, "files");
  write(path.join(appsRoot, "Discord.exe"));
  write(path.join(filesRoot, "phase14_notes.txt"), "Phase 14 file assistant verification.");

  const results = {};

  await runProductivity("Add task Finish AI Project");
  results.tasks =
    (await runProductivity("Show tasks"))?.text.includes("Finish AI Project") &&
    (await runProductivity("Complete task Finish AI Project"))?.text.includes("Task completed") &&
    (await runProductivity("Remove task Finish AI Project"))?.text.includes("Task removed");

  await runProductivity("Remind me in 30 minutes to submit project");
  const reminders = productivityAssistant.loadReminders();
  const due = productivityAssistant.checkDueReminders({
    now: "2026-06-12T09:31:00.000Z",
  });
  results.reminders =
    reminders.length === 1 &&
    reminders[0].text.includes("submit project") &&
    due.length === 1;

  await runProductivity("Take note Revise AI unit 2");
  results.notes =
    (await runProductivity("Show notes"))?.text.includes("Revise AI unit 2") &&
    (await runProductivity("Delete note Revise AI"))?.text.includes("Note deleted");

  await runProductivity("Add task Read DBMS chapter");
  await runProductivity("Take note Check syllabus");
  results.dailyPlanner = (await runProductivity("Plan my day"))?.text.includes("Read DBMS chapter");
  results.studyPlanner = (await runProductivity("Create study plan for AI"))?.text.includes("AI-generated plan");

  await runProductivity("Create meeting note Discussed project timeline and assigned testing");
  results.meetingNotes =
    (await runProductivity("Show meeting notes"))?.text.includes("project timeline") &&
    (await runProductivity("Summarize meeting note"))?.text.includes("AI-generated plan");

  results.dashboard = (await runProductivity("Show productivity summary"))?.text.includes("Pending Tasks");

  const opened = await fileAssistant.handle("Open phase14 notes", {
    openPath: async () => "",
  });
  results.existingFileAssistant = Boolean(opened && opened.text.includes("Opened"));

  const fixtureApps = [
    {
      name: "Discord",
      executable: path.join(appsRoot, "Discord.exe"),
      shortcutPath: null,
      source: "fixture",
    },
  ];
  results.existingDesktopAutomation =
    (await desktopAutomation.handle("Open Discord", {
      dryRun: true,
      discovery: { apps: fixtureApps, roots: [filesRoot] },
    }))?.text.includes("Discord opened");
  results.existingDiscoveryLayer =
    (await searchApplications("discord", { items: fixtureApps })).some(app => app.name === "Discord") &&
    searchUserFiles("phase14 notes", { roots: [filesRoot] }).some(file => file.name === "phase14_notes.txt");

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

  fs.mkdirSync(path.dirname(resultPath), { recursive: true });
  fs.writeFileSync(resultPath, JSON.stringify(results, null, 2), "utf8");
  console.log(JSON.stringify(results, null, 2));

  const failed = Object.entries(results).filter(([, value]) => !value);
  fs.rmSync(root, { recursive: true, force: true });
  restoreStorage();

  if (failed.length) {
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      restoreStorage();
    } catch {}
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
};
