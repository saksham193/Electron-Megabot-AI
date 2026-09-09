const fs = require("fs");
const path = require("path");
const { normalizeText } = require("./fileSearch");
const { getDataDir } = require("./runtimePaths");

const DATA_DIR = getDataDir();
let activeUserId = null;

function getUserDataDir() {
  if (!activeUserId) return DATA_DIR;
  return path.join(DATA_DIR, "users", activeUserId);
}

function getTasksPath() {
  return path.join(getUserDataDir(), "tasks.json");
}

function getRemindersPath() {
  return path.join(getUserDataDir(), "reminders.json");
}

function getNotesPath() {
  return path.join(getUserDataDir(), "notes.json");
}

const TASKS_PATH = getTasksPath();
const REMINDERS_PATH = getRemindersPath();
const NOTES_PATH = getNotesPath();

function setActiveUserId(userId) {
  activeUserId = userId || null;
}

function ensureUserStorage(userId) {
  const userDir = path.join(DATA_DIR, "users", userId);
  fs.mkdirSync(userDir, { recursive: true });
  for (const filePath of [path.join(userDir, "tasks.json"), path.join(userDir, "reminders.json"), path.join(userDir, "notes.json")]) {
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, "[]", "utf8");
    }
  }
}

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(filePath, value) {
  ensureDataDir();
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
}

function loadTasks() {
  return readJson(getTasksPath(), []);
}

function saveTasks(tasks) {
  writeJson(getTasksPath(), tasks);
}

function loadReminders() {
  return readJson(getRemindersPath(), []);
}

function saveReminders(reminders) {
  writeJson(getRemindersPath(), reminders);
}

function loadNotes() {
  return readJson(getNotesPath(), []);
}

function saveNotes(notes) {
  writeJson(getNotesPath(), notes);
}

function cleanAfter(message, pattern) {
  return String(message || "").replace(pattern, "").trim();
}

function findByTitle(items, title) {
  const target = normalizeText(title);
  return items.find(item => normalizeText(item.title || item.text || "").includes(target));
}

function addTask(message) {
  const title = cleanAfter(message, /^\s*(add|create|new)\s+task\s*/i);
  if (!title) return { text: "Please include the task name." };

  const tasks = loadTasks();
  tasks.push({
    id: makeId("task"),
    title,
    completed: false,
    createdAt: nowIso(),
    completedAt: null,
  });
  saveTasks(tasks);

  return { text: `Task added: ${title}` };
}

function showTasks() {
  const tasks = loadTasks();
  if (!tasks.length) return { text: "No tasks saved." };

  const lines = tasks.map((task, index) => {
    const status = task.completed ? "completed" : "pending";
    return `${index + 1}. ${task.title} - ${status}`;
  });

  return { text: `Tasks:\n\n${lines.join("\n")}` };
}

function completeTask(message) {
  const title = cleanAfter(message, /^\s*(complete|finish|mark)\s+(task\s+)?/i).replace(/\s+complete$/i, "").trim();
  if (!title) return { text: "Please include the task to complete." };

  const tasks = loadTasks();
  const task = findByTitle(tasks.filter(item => !item.completed), title) || findByTitle(tasks, title);
  if (!task) return { text: `I could not find a task matching "${title}".` };

  task.completed = true;
  task.completedAt = nowIso();
  saveTasks(tasks);

  return { text: `Task completed: ${task.title}` };
}

function removeTask(message) {
  const title = cleanAfter(message, /^\s*(remove|delete)\s+task\s*/i);
  if (!title) return { text: "Please include the task to remove." };

  const tasks = loadTasks();
  const task = findByTitle(tasks, title);
  if (!task) return { text: `I could not find a task matching "${title}".` };

  saveTasks(tasks.filter(item => item.id !== task.id));
  return { text: `Task removed: ${task.title}` };
}

function parseClockTime(raw) {
  const match = String(raw || "").match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (!match) return null;

  let hours = Number(match[1]);
  const minutes = Number(match[2] || 0);
  const meridian = match[3]?.toLowerCase();

  if (meridian === "pm" && hours < 12) hours += 12;
  if (meridian === "am" && hours === 12) hours = 0;
  if (hours > 23 || minutes > 59) return null;

  return { hours, minutes };
}

function parseReminderDueAt(message, baseDate = new Date()) {
  const text = normalizeText(message);
  const relative = text.match(/\bin\s+(\d+)\s+(minute|minutes|min|mins|hour|hours|day|days)\b/);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2];
    const due = new Date(baseDate);
    if (unit.startsWith("min")) due.setMinutes(due.getMinutes() + amount);
    else if (unit.startsWith("hour")) due.setHours(due.getHours() + amount);
    else due.setDate(due.getDate() + amount);
    return due;
  }

  if (text.includes("tomorrow")) {
    const due = new Date(baseDate);
    due.setDate(due.getDate() + 1);
    const clock = parseClockTime(message) || { hours: 9, minutes: 0 };
    due.setHours(clock.hours, clock.minutes, 0, 0);
    return due;
  }

  const todayAt = text.match(/\b(today\s+)?at\b/i);
  if (todayAt) {
    const clock = parseClockTime(message);
    if (!clock) return null;
    const due = new Date(baseDate);
    due.setHours(clock.hours, clock.minutes, 0, 0);
    if (due <= baseDate) due.setDate(due.getDate() + 1);
    return due;
  }

  return null;
}

function reminderText(message) {
  return String(message || "")
    .replace(/^\s*remind\s+me\s*/i, "")
    .replace(/\bin\s+\d+\s+(minutes?|mins?|hours?|days?)\b/i, "")
    .replace(/\btomorrow(\s+at\s+\d{1,2}(:\d{2})?\s*(am|pm)?)?\b/i, "")
    .replace(/\bat\s+\d{1,2}(:\d{2})?\s*(am|pm)?\b/i, "")
    .trim() || "Reminder";
}

function addReminder(message, options = {}) {
  const dueAt = parseReminderDueAt(message, options.now ? new Date(options.now) : new Date());
  if (!dueAt) return { text: "Please include a reminder time, such as in 30 minutes or tomorrow at 10 AM." };

  const text = reminderText(message);
  const reminders = loadReminders();
  reminders.push({
    id: makeId("reminder"),
    text,
    dueAt: dueAt.toISOString(),
    completed: false,
    notified: false,
    createdAt: nowIso(),
  });
  saveReminders(reminders);

  return { text: `Reminder saved: ${text}\nDue: ${dueAt.toLocaleString()}` };
}

function showReminders() {
  const upcoming = loadReminders()
    .filter(reminder => !reminder.completed)
    .sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt))
    .slice(0, 10);

  if (!upcoming.length) return { text: "No upcoming reminders." };

  return {
    text: `Upcoming reminders:\n\n${upcoming.map((reminder, index) =>
      `${index + 1}. ${reminder.text} - ${new Date(reminder.dueAt).toLocaleString()}`
    ).join("\n")}`,
  };
}

function saveNote(message, type = "note") {
  const content = String(message || "")
    .replace(/^\s*(take|save|create)\s+(a\s+)?(meeting\s+)?note\s*/i, "")
    .trim();

  if (!content) return { text: `Please include the ${type === "meeting" ? "meeting note" : "note"} content.` };

  const notes = loadNotes();
  const firstLine = content.split(/\r?\n/).find(Boolean) || content;
  notes.push({
    id: makeId(type === "meeting" ? "meeting" : "note"),
    type,
    title: firstLine.slice(0, 80),
    content,
    createdAt: nowIso(),
  });
  saveNotes(notes);

  return { text: `${type === "meeting" ? "Meeting note" : "Note"} saved: ${firstLine.slice(0, 80)}` };
}

function showNotes(type = null) {
  const notes = loadNotes()
    .filter(note => !type || note.type === type)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 10);

  if (!notes.length) return { text: type === "meeting" ? "No meeting notes saved." : "No notes saved." };

  return {
    text: `${type === "meeting" ? "Meeting notes" : "Notes"}:\n\n${notes.map((note, index) =>
      `${index + 1}. ${note.title}\n${note.content}`
    ).join("\n\n")}`,
  };
}

function deleteNote(message) {
  const title = cleanAfter(message, /^\s*(delete|remove)\s+note\s*/i);
  if (!title) return { text: "Please include the note to delete." };

  const notes = loadNotes();
  const note = findByTitle(notes, title);
  if (!note) return { text: `I could not find a note matching "${title}".` };

  saveNotes(notes.filter(item => item.id !== note.id));
  return { text: `Note deleted: ${note.title}` };
}

function dailyPlan() {
  const pending = loadTasks().filter(task => !task.completed).slice(0, 8);
  const today = new Date().toDateString();
  const reminders = loadReminders()
    .filter(reminder => !reminder.completed && new Date(reminder.dueAt).toDateString() === today)
    .sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt));
  const notes = loadNotes().slice(-5).reverse();

  return {
    text: [
      "Today's plan:",
      "",
      "Tasks:",
      pending.length ? pending.map((task, index) => `${index + 1}. ${task.title}`).join("\n") : "No pending tasks.",
      "",
      "Reminders:",
      reminders.length ? reminders.map((reminder, index) => `${index + 1}. ${reminder.text} - ${new Date(reminder.dueAt).toLocaleTimeString()}`).join("\n") : "No reminders due today.",
      "",
      "Notes to review:",
      notes.length ? notes.map((note, index) => `${index + 1}. ${note.title}`).join("\n") : "No recent notes.",
    ].join("\n"),
  };
}

async function studyPlan(message, askAI) {
  const topic = String(message || "")
    .replace(/^\s*(create\s+)?(a\s+)?study\s+plan\s+(for\s+)?/i, "")
    .replace(/^\s*plan\s+semester\s+revision\s*/i, "semester revision")
    .trim() || "study";

  const fallback = [
    `Study plan for ${topic}:`,
    "1. Review core concepts and make a short checklist.",
    "2. Practice problems or past questions.",
    "3. Summarize weak areas in notes.",
    "4. Schedule revision blocks and a final recap.",
  ].join("\n");

  if (typeof askAI !== "function") return { text: fallback };

  const result = await askAI([
    {
      role: "system",
      content: "Create concise local study plans. Do not mention cloud services or account integrations.",
    },
    {
      role: "user",
      content: `Create a practical study plan for: ${topic}`,
    },
  ]);

  return { text: result?.text || fallback };
}

async function summarizeMeetingNote(askAI) {
  const meetingNotes = loadNotes()
    .filter(note => note.type === "meeting")
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  if (!meetingNotes.length) return { text: "No meeting notes saved." };

  const latest = meetingNotes[0];
  const fallback = latest.content.slice(0, 1000);
  if (typeof askAI !== "function") {
    return { text: `Meeting note summary:\n\n${fallback}` };
  }

  const result = await askAI([
    {
      role: "system",
      content: "Summarize the provided meeting note concisely with decisions and action items.",
    },
    {
      role: "user",
      content: latest.content,
    },
  ]);

  return { text: `Meeting note summary:\n\n${result?.text || fallback}` };
}

function productivitySummary() {
  const tasks = loadTasks();
  const reminders = loadReminders()
    .filter(reminder => !reminder.completed)
    .sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt))
    .slice(0, 5);
  const notes = loadNotes()
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 5);

  return {
    text: [
      "Productivity summary:",
      "",
      `Pending Tasks: ${tasks.filter(task => !task.completed).length}`,
      `Completed Tasks: ${tasks.filter(task => task.completed).length}`,
      "",
      "Upcoming Reminders:",
      reminders.length ? reminders.map(reminder => `- ${reminder.text} - ${new Date(reminder.dueAt).toLocaleString()}`).join("\n") : "None",
      "",
      "Recent Notes:",
      notes.length ? notes.map(note => `- ${note.title}`).join("\n") : "None",
    ].join("\n"),
  };
}

function isProductivityCommand(message) {
  const text = normalizeText(message);
  return /\b(task|tasks|remind|reminder|reminders|note|notes|meeting note|plan my day|today s plan|study plan|semester revision|productivity summary)\b/.test(text);
}

async function handle(message, options = {}) {
  if (!isProductivityCommand(message)) return null;

  const text = normalizeText(message);

  if (/^(add|create|new)\s+task\b/.test(text)) return addTask(message);
  if (/^(show|list)\s+tasks\b/.test(text)) return showTasks();
  if (/^(complete|finish|mark)\s+(task\s+)?/.test(text)) return completeTask(message);
  if (/^(remove|delete)\s+task\b/.test(text)) return removeTask(message);

  if (/^remind\s+me\b/.test(text)) return addReminder(message, options);
  if (/^(show|list)\s+reminders\b/.test(text)) return showReminders();

  if (/^(take|save|create)\s+(a\s+)?meeting\s+note\b/.test(text)) return saveNote(message, "meeting");
  if (/^summarize\s+meeting\s+note\b/.test(text)) return await summarizeMeetingNote(options.askAI);
  if (/^(show|list)\s+meeting\s+notes\b/.test(text)) return showNotes("meeting");

  if (/^(take|save|create)\s+(a\s+)?note\b/.test(text)) return saveNote(message);
  if (/^(show|list)\s+notes\b/.test(text)) return showNotes();
  if (/^(delete|remove)\s+note\b/.test(text)) return deleteNote(message);

  if (/^(plan\s+my\s+day|show\s+today s\s+plan)\b/.test(text)) return dailyPlan();
  if (/^(create\s+)?(a\s+)?study\s+plan\b/.test(text) || /^plan\s+semester\s+revision\b/.test(text)) {
    return await studyPlan(message, options.askAI);
  }

  if (/^show\s+productivity\s+summary\b/.test(text)) return productivitySummary();

  return null;
}

function checkDueReminders(options = {}) {
  const reminders = loadReminders();
  const now = options.now ? new Date(options.now) : new Date();
  const due = [];
  let changed = false;

  for (const reminder of reminders) {
    if (reminder.completed || reminder.notified) continue;
    if (new Date(reminder.dueAt) > now) continue;

    reminder.notified = true;
    reminder.completed = true;
    reminder.notifiedAt = now.toISOString();
    due.push(reminder);
    changed = true;
  }

  if (changed) saveReminders(reminders);

  for (const reminder of due) {
    options.notify?.(reminder);
    options.speak?.(`Reminder: ${reminder.text}`);
  }

  return due;
}

function startReminderWatcher(options = {}) {
  checkDueReminders(options);
  const interval = setInterval(() => checkDueReminders(options), options.intervalMs || 30000);
  return interval;
}

module.exports = {
  DATA_DIR,
  NOTES_PATH,
  REMINDERS_PATH,
  TASKS_PATH,
  checkDueReminders,
  ensureUserStorage,
  getNotesPath,
  getRemindersPath,
  getTasksPath,
  getUserDataDir,
  handle,
  loadNotes,
  loadReminders,
  loadTasks,
  parseReminderDueAt,
  setActiveUserId,
  startReminderWatcher,
};
