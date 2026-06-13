const fs = require("fs");
const path = require("path");
const desktopAutomation = require("./services/desktopAutomation");
const fileAssistant = require("./services/fileAssistant");
const memoryService = require("./services/memoryService");
const productivityAssistant = require("./services/productivityAssistant");
const workspaceDb = require("./services/workspaceDb");
const workspaceService = require("./services/workspaceService");
const wakeWordService = require("./services/wakeWordService");
const { searchApplications } = require("./services/appDiscovery");
const { searchUserFiles } = require("./services/fileDiscovery");

const root = path.join(process.cwd(), "phase11_verify_tmp");
const resultPath = path.join(process.cwd(), "data", "phase11_verify_result.json");
const dbBackupPath = `${workspaceDb.DB_PATH}.phase11_backup`;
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
    username: "phase11_alice",
    password: "alice123",
    bio: "Alice",
  });
  const accountB = workspaceService.createAccount({
    username: "phase11_bob",
    password: "bob123",
    bio: "Bob",
  });

  workspaceService.setCurrentUser(accountA.user.id);

  const remember = await memoryService.handleCommand(
    "Remember that my favorite language is Python",
    accountA.user.id
  );
  const remembered = memoryService.getMemoryByKey(accountA.user.id, "favorite_language");
  results.rememberMemory =
    remember?.text === "I'll remember that." &&
    remembered?.value === "Python";

  const recall = await memoryService.handleCommand(
    "What is my favorite language?",
    accountA.user.id
  );
  results.recallMemory =
    recall?.text?.includes("Python") &&
    recall?.text?.includes("Favorite Language");

  const update = await memoryService.handleCommand(
    "My favorite language is now Rust",
    accountA.user.id
  );
  const updated = memoryService.getMemoryByKey(accountA.user.id, "favorite_language");
  results.updateMemory =
    update?.text?.includes("Rust") &&
    updated?.value === "Rust";

  const forget = await memoryService.handleCommand(
    "Forget my favorite language",
    accountA.user.id
  );
  results.deleteMemory =
    forget?.text?.toLowerCase().includes("forgotten") &&
    memoryService.getMemoryByKey(accountA.user.id, "favorite_language") === null;

  await memoryService.handleCommand("Remember my college is ABC University", accountA.user.id);
  await memoryService.handleCommand("Remember I use VS Code", accountA.user.id);
  const beforeClear = memoryService.listMemories(accountA.user.id).memories.length;
  const clear = await memoryService.handleCommand("Forget everything about me", accountA.user.id);
  const afterClear = memoryService.listMemories(accountA.user.id).memories.length;
  results.clearMemory =
    clear?.text?.toLowerCase().includes("cleared") &&
    beforeClear > 0 &&
    afterClear === 0;

  workspaceService.setCurrentUser(accountA.user.id);
  memoryService.storeMemory(accountA.user.id, "preferences", "favorite_language", "Python");
  workspaceService.setCurrentUser(accountB.user.id);
  memoryService.storeMemory(accountB.user.id, "preferences", "favorite_language", "Java");

  workspaceService.setCurrentUser(accountA.user.id);
  const aliceRecall = await memoryService.handleCommand("What is my favorite language?", accountA.user.id);
  workspaceService.setCurrentUser(accountB.user.id);
  const bobRecall = await memoryService.handleCommand("What is my favorite language?", accountB.user.id);

  results.userIsolation =
    aliceRecall?.text?.includes("Python") &&
    !aliceRecall?.text?.includes("Java") &&
    bobRecall?.text?.includes("Java") &&
    !bobRecall?.text?.includes("Python");

  const loginRequired = await memoryService.handleCommand(
    "Remember that my favorite language is Go",
    null
  );
  results.loginRequirement = loginRequired?.text === memoryService.LOGIN_REQUIRED;

  const sensitiveRemember = await memoryService.handleCommand(
    "Remember my api key is sk-abcdefghijklmnopqrstuvwxyz",
    accountA.user.id
  );
  const sensitiveDetect = memoryService.detectMemory(
    "My password is secret123",
    accountA.user.id
  );
  results.sensitiveDataRejection =
    sensitiveRemember?.text === memoryService.SENSITIVE_REJECTION &&
    sensitiveDetect?.text === memoryService.SENSITIVE_REJECTION;

  workspaceService.setCurrentUser(accountA.user.id);
  memoryService.storeMemory(accountA.user.id, "workflow", "preferred_editor", "VS Code");
  memoryService.storeMemory(accountA.user.id, "personal_facts", "career_goal", "AI Engineer");
  const contextMemories = memoryService.searchMemory(accountA.user.id, "editor career", 10);
  const injected = memoryService.formatContext(contextMemories);
  results.memoryContextInjection =
    injected.includes("User Memory Context:") &&
    injected.includes("Preferred Editor: VS Code") &&
    injected.includes("Career Goal: AI Engineer") &&
    contextMemories.length <= 10;

  const detect = memoryService.detectMemory("My favorite music genre is jazz", accountA.user.id);
  results.automaticDetection =
    detect?.stored === true &&
    memoryService.getMemoryByKey(accountA.user.id, "favorite_music_genre")?.value === "jazz";

  const chat = workspaceService.createChat("Memory Chat");
  workspaceService.addMessage(chat.chat.id, "user", "Hello");
  workspaceService.addMessage(chat.chat.id, "assistant", "Hi");
  results.workspaceIntegration =
    !chat.error &&
    workspaceService.getChat(chat.chat.id).chat?.messages?.length === 2;

  workspaceService.setCurrentUser(accountA.user.id);
  await runProductivity("Add task Phase 11 verify task");
  results.productivityIntegration = Boolean(await runProductivity("Show productivity summary"));

  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  write(path.join(root, "apps", "Discord.exe"));
  write(path.join(root, "files", "phase11_notes.txt"), "Phase 11 file assistant verification.");

  results.existingFileAssistant = Boolean(
    await fileAssistant.handle("Find files phase11_notes", {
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
    searchUserFiles("phase11 notes", { roots: [filesRoot] }).some((file) => file.name === "phase11_notes.txt");

  results.existingVoice =
    fs.existsSync(path.join(__dirname, "services", "speechBridge.js")) &&
    fs.existsSync(path.join(__dirname, "services", "vosk_service.py"));

  results.wakeWord =
    typeof wakeWordService.start === "function" &&
    fs.existsSync(path.join(__dirname, "services", "wake_word_service.py"));

  workspaceService.setCurrentUser(accountA.user.id);
  memoryService.storeMemory(accountA.user.id, "preferences", "verify_delete_key", "temp");
  workspaceService.deleteAccount({ password: "alice123" });
  const deletedUserMemories = workspaceDb.queryAll(
    "SELECT * FROM user_memories WHERE user_id = ?",
    [accountA.user.id]
  );
  results.accountDeletionCleansMemories = deletedUserMemories.length === 0;

  results.migrationLayer =
    workspaceDb.getMeta("phase11_memory_migrated") === "true" ||
    !fs.existsSync(path.join(process.cwd(), "memory_store.json"));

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
  fs.rmSync(path.join(process.cwd(), "phase11_verify_tmp"), { recursive: true, force: true });
});
