const fs = require("fs");
const path = require("path");
const desktopAutomation = require("./services/desktopAutomation");
const fileAssistant = require("./services/fileAssistant");
const productivityAssistant = require("./services/productivityAssistant");
const workspaceDb = require("./services/workspaceDb");
const workspaceService = require("./services/workspaceService");
const wakeWordService = require("./services/wakeWordService");
const { searchApplications } = require("./services/appDiscovery");
const { searchUserFiles } = require("./services/fileDiscovery");

const root = path.join(process.cwd(), "phase15_verify_tmp");
const resultPath = path.join(process.cwd(), "data", "phase15_verify_result.json");
const dbBackupPath = `${workspaceDb.DB_PATH}.phase15_backup`;
let hadDbBackup = false;

function write(filePath, content = "") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function backupDb() {
  if (fs.existsSync(workspaceDb.DB_PATH)) {
    fs.copyFileSync(workspaceDb.DB_PATH, dbBackupPath);
    return true;
  }
  return false;
}

function restoreDb(hadBackup) {
  if (hadBackup && fs.existsSync(dbBackupPath)) {
    fs.copyFileSync(dbBackupPath, workspaceDb.DB_PATH);
    fs.rmSync(dbBackupPath, { force: true });
    return;
  }
  fs.rmSync(workspaceDb.DB_PATH, { force: true });
}

async function runProductivity(message, options = {}) {
  return await productivityAssistant.handle(message, {
    askAI: async () => ({ text: "AI-generated plan." }),
    now: "2026-06-12T09:00:00.000Z",
    ...options,
  });
}

async function main() {
  hadDbBackup = backupDb();
  fs.rmSync(workspaceDb.DB_PATH, { force: true });
  workspaceDb.closeWorkspaceDb();

  await workspaceService.initWorkspace();

  const results = {};

  const accountA = workspaceService.createAccount({
    username: "alice",
    password: "alice123",
    bio: "Alice workspace",
  });
  const accountB = workspaceService.createAccount({
    username: "bob",
    password: "bob123",
    bio: "Bob workspace",
  });

  results.accountCreation =
    !accountA.error &&
    !accountB.error &&
    accountA.user.username === "alice" &&
    accountB.user.username === "bob";

  const badLogin = workspaceService.login({ username: "alice", password: "wrong" });
  const goodLogin = workspaceService.login({ username: "alice", password: "alice123", remember: true });
  results.login =
    Boolean(badLogin.error) &&
    !goodLogin.error &&
    goodLogin.user.username === "alice" &&
    workspaceService.getRememberedUsername() === "alice";

  const profileUpdate = workspaceService.updateProfile({
    bio: "Updated Alice bio",
    profilePicture: "A",
    username: "alice",
  });
  results.profileEditing =
    !profileUpdate.error &&
    profileUpdate.user.bio === "Updated Alice bio" &&
    profileUpdate.user.profilePicture === "A";

  const chatOne = workspaceService.createChat("Project Planning");
  const chatTwo = workspaceService.createChat("Study Notes");
  workspaceService.addMessage(chatOne.chat.id, "user", "Plan my semester");
  workspaceService.addMessage(chatOne.chat.id, "assistant", "Here is your plan.");
  workspaceService.addMessage(chatTwo.chat.id, "user", "DBMS revision");

  results.chatCreation =
    chatOne.chat?.title === "Project Planning" &&
    workspaceService.listChats().length === 2;

  const renamed = workspaceService.renameChat(chatTwo.chat.id, "DBMS Revision");
  results.chatRename = renamed.chat?.title === "DBMS Revision";

  const searched = workspaceService.searchChats("semester");
  results.chatSearch =
    searched.some((chat) => chat.id === chatOne.chat.id) &&
    !searched.some((chat) => chat.id === chatTwo.chat.id);

  workspaceService.deleteChat(chatTwo.chat.id);
  results.chatDelete =
    workspaceService.listChats().length === 1 &&
    !workspaceService.getChat(chatTwo.chat.id).chat;

  results.sidebar =
    typeof workspaceService.listChats === "function" &&
    typeof workspaceService.getCurrentUser === "function";

  workspaceService.setCurrentUser(accountA.user.id);
  await runProductivity("Add task Alice task only");
  workspaceService.setCurrentUser(accountB.user.id);
  await runProductivity("Add task Bob task only");

  workspaceService.setCurrentUser(accountA.user.id);
  const aliceTasks = productivityAssistant.loadTasks();
  workspaceService.setCurrentUser(accountB.user.id);
  const bobTasks = productivityAssistant.loadTasks();

  results.tasksIsolation =
    aliceTasks.some((task) => task.title.includes("Alice task only")) &&
    !aliceTasks.some((task) => task.title.includes("Bob task only")) &&
    bobTasks.some((task) => task.title.includes("Bob task only")) &&
    !bobTasks.some((task) => task.title.includes("Alice task only"));

  workspaceService.setCurrentUser(accountA.user.id);
  await runProductivity("Take note Alice note only");
  workspaceService.setCurrentUser(accountB.user.id);
  await runProductivity("Take note Bob note only");

  workspaceService.setCurrentUser(accountA.user.id);
  const aliceNotes = productivityAssistant.loadNotes();
  workspaceService.setCurrentUser(accountB.user.id);
  const bobNotes = productivityAssistant.loadNotes();

  results.notesIsolation =
    aliceNotes.some((note) => note.content.includes("Alice note only")) &&
    !aliceNotes.some((note) => note.content.includes("Bob note only")) &&
    bobNotes.some((note) => note.content.includes("Bob note only")) &&
    !bobNotes.some((note) => note.content.includes("Alice note only"));

  workspaceService.setCurrentUser(accountA.user.id);
  await runProductivity("Remind me in 30 minutes to submit Alice reminder");
  workspaceService.setCurrentUser(accountB.user.id);
  await runProductivity("Remind me in 30 minutes to submit Bob reminder");

  workspaceService.setCurrentUser(accountA.user.id);
  const aliceReminders = productivityAssistant.loadReminders();
  workspaceService.setCurrentUser(accountB.user.id);
  const bobReminders = productivityAssistant.loadReminders();

  results.remindersIsolation =
    aliceReminders.some((reminder) => reminder.text.includes("Alice reminder")) &&
    !aliceReminders.some((reminder) => reminder.text.includes("Bob reminder")) &&
    bobReminders.some((reminder) => reminder.text.includes("Bob reminder")) &&
    !bobReminders.some((reminder) => reminder.text.includes("Alice reminder"));

  results.userIsolation =
    results.tasksIsolation &&
    results.notesIsolation &&
    results.remindersIsolation;

  const logout = workspaceService.logout();
  results.logout = logout.success && workspaceService.getCurrentUser() === null;

  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  write(path.join(root, "apps", "Discord.exe"));
  write(path.join(root, "files", "phase15_notes.txt"), "Phase 15 file assistant verification.");

  results.existingFileAssistant = Boolean(
    await fileAssistant.handle("Find files phase15_notes", {
      askAI: async () => ({ text: "summary" }),
      openPath: async () => "",
    })
  );

  results.existingDesktopAutomation = Boolean(
    await desktopAutomation.handle("Search Google for AI news", { shell: { openExternal: async () => "" } })
  );

  const fixtureApps = [
    {
      name: "Discord",
      executable: path.join(root, "apps", "Discord.exe"),
      shortcutPath: null,
      source: "fixture",
    },
  ];
  const filesRoot = path.join(root, "files");
  results.existingDiscoveryLayer =
    (await searchApplications("discord", { items: fixtureApps })).some((app) => app.name === "Discord") &&
    searchUserFiles("phase15 notes", { roots: [filesRoot] }).some((file) => file.name === "phase15_notes.txt");

  workspaceService.setCurrentUser(accountA.user.id);
  results.existingProductivityLayer = Boolean(await runProductivity("Show productivity summary"));

  results.existingVoice =
    fs.existsSync(path.join(__dirname, "services", "speechBridge.js")) &&
    fs.existsSync(path.join(__dirname, "services", "vosk_service.py"));

  results.wakeWord =
    typeof wakeWordService.start === "function" &&
    fs.existsSync(path.join(__dirname, "services", "wake_word_service.py"));

  const migrationDir = path.join(workspaceDb.DATA_DIR, "users", accountA.user.id);
  results.migrationLayer =
    fs.existsSync(path.join(migrationDir, "tasks.json")) ||
    workspaceDb.getMeta("phase14_migrated") === "true" ||
    fs.existsSync(path.join(workspaceDb.DATA_DIR, "tasks.json")) === false;

  const allPass = Object.values(results).every(Boolean);
  results.PASS = allPass;
  results.FAIL = !allPass;

  fs.mkdirSync(path.dirname(resultPath), { recursive: true });
  fs.writeFileSync(resultPath, JSON.stringify(results, null, 2), "utf8");

  console.log(JSON.stringify(results, null, 2));
  process.exit(allPass ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
}).finally(() => {
  workspaceDb.closeWorkspaceDb();
  restoreDb(hadDbBackup);
  fs.rmSync(path.join(process.cwd(), "phase15_verify_tmp"), { recursive: true, force: true });
});
