const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const workspaceDb = require("./workspaceDb");
const productivityAssistant = require("./productivityAssistant");
const memoryService = require("./memoryService");

const DEFAULT_USERNAME = "default";
const MIGRATION_FLAG = "phase14_migrated";
const REMEMBER_USER_KEY = "remembered_username";

let currentUserId = null;

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return { salt, hash };
}

function verifyPassword(password, salt, hash) {
  const check = crypto.scryptSync(String(password), salt, 64).toString("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(check, "hex"), Buffer.from(hash, "hex"));
  } catch {
    return false;
  }
}

function sanitizeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    profilePicture: row.profile_picture || "",
    bio: row.bio || "",
    createdAt: row.created_at,
  };
}

function legacyStorageFiles() {
  return [
    productivityAssistant.TASKS_PATH,
    productivityAssistant.REMINDERS_PATH,
    productivityAssistant.NOTES_PATH,
  ];
}

function hasLegacyProductivityData() {
  return legacyStorageFiles().some((filePath) => {
    if (!fs.existsSync(filePath)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      return Array.isArray(parsed) && parsed.length > 0;
    } catch {
      return false;
    }
  });
}

function copyLegacyFile(sourcePath, destinationPath) {
  if (!fs.existsSync(sourcePath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
    if (!Array.isArray(parsed) || !parsed.length) return false;
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.writeFileSync(destinationPath, JSON.stringify(parsed, null, 2), "utf8");
    return true;
  } catch {
    return false;
  }
}

function migrateLegacyProductivityData(userId) {
  if (workspaceDb.getMeta(MIGRATION_FLAG) === "true") return false;

  const userDir = path.join(workspaceDb.DATA_DIR, "users", userId);
  const copied = [
    copyLegacyFile(productivityAssistant.TASKS_PATH, path.join(userDir, "tasks.json")),
    copyLegacyFile(productivityAssistant.REMINDERS_PATH, path.join(userDir, "reminders.json")),
    copyLegacyFile(productivityAssistant.NOTES_PATH, path.join(userDir, "notes.json")),
  ].some(Boolean);

  workspaceDb.setMeta(MIGRATION_FLAG, "true");
  return copied || hasLegacyProductivityData();
}

function ensureDefaultUser() {
  const existing = workspaceDb.queryOne("SELECT * FROM users WHERE username = ?", [DEFAULT_USERNAME]);
  if (existing) return sanitizeUser(existing);

  const { salt, hash } = hashPassword("default123");
  const user = {
    id: makeId("user"),
    username: DEFAULT_USERNAME,
    password_hash: hash,
    password_salt: salt,
    profile_picture: "",
    bio: "Default workspace account",
    created_at: nowIso(),
  };

  workspaceDb.run(
    "INSERT INTO users (id, username, password_hash, password_salt, profile_picture, bio, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [user.id, user.username, user.password_hash, user.password_salt, user.profile_picture, user.bio, user.created_at]
  );

  migrateLegacyProductivityData(user.id);
  return sanitizeUser(user);
}

async function initWorkspace() {
  await workspaceDb.initWorkspaceDb();

  const userCount = workspaceDb.queryOne("SELECT COUNT(*) AS count FROM users");
  if (!userCount || userCount.count === 0) {
    ensureDefaultUser();
  } else if (workspaceDb.getMeta(MIGRATION_FLAG) !== "true" && hasLegacyProductivityData()) {
    const defaultUser = workspaceDb.queryOne("SELECT * FROM users WHERE username = ?", [DEFAULT_USERNAME])
      || workspaceDb.queryOne("SELECT * FROM users ORDER BY created_at ASC LIMIT 1");
    if (defaultUser) {
      migrateLegacyProductivityData(defaultUser.id);
    }
  }

  const migrationUser = workspaceDb.queryOne("SELECT * FROM users WHERE username = ?", [DEFAULT_USERNAME])
    || workspaceDb.queryOne("SELECT * FROM users ORDER BY created_at ASC LIMIT 1");
  if (migrationUser) {
    memoryService.migrateLegacyMemories(migrationUser.id);
  }

  return { ready: true };
}

function setCurrentUser(userId) {
  currentUserId = userId || null;
  productivityAssistant.setActiveUserId(currentUserId);
}

function getCurrentUser() {
  if (!currentUserId) return null;
  const row = workspaceDb.queryOne("SELECT * FROM users WHERE id = ?", [currentUserId]);
  return sanitizeUser(row);
}

function createAccount({ username, password, bio = "", profilePicture = "" }) {
  const normalized = String(username || "").trim().toLowerCase();
  if (!normalized || normalized.length < 2) {
    return { error: "Username must be at least 2 characters." };
  }
  if (!password || String(password).length < 4) {
    return { error: "Password must be at least 4 characters." };
  }

  const taken = workspaceDb.queryOne("SELECT id FROM users WHERE username = ?", [normalized]);
  if (taken) return { error: "Username already exists." };

  const { salt, hash } = hashPassword(password);
  const user = {
    id: makeId("user"),
    username: normalized,
    password_hash: hash,
    password_salt: salt,
    profile_picture: String(profilePicture || ""),
    bio: String(bio || ""),
    created_at: nowIso(),
  };

  workspaceDb.run(
    "INSERT INTO users (id, username, password_hash, password_salt, profile_picture, bio, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [user.id, user.username, user.password_hash, user.password_salt, user.profile_picture, user.bio, user.created_at]
  );

  productivityAssistant.ensureUserStorage(user.id);
  return { user: sanitizeUser(user) };
}

function login({ username, password, remember = false }) {
  const normalized = String(username || "").trim().toLowerCase();
  const row = workspaceDb.queryOne("SELECT * FROM users WHERE username = ?", [normalized]);
  if (!row) return { error: "Invalid username or password." };
  if (!verifyPassword(password, row.password_salt, row.password_hash)) {
    return { error: "Invalid username or password." };
  }

  setCurrentUser(row.id);
  productivityAssistant.ensureUserStorage(row.id);

  if (remember) {
    workspaceDb.setMeta(REMEMBER_USER_KEY, normalized);
  } else {
    workspaceDb.setMeta(REMEMBER_USER_KEY, "");
  }

  return { user: sanitizeUser(row) };
}

function logout() {
  setCurrentUser(null);
  return { success: true };
}

function getRememberedUsername() {
  return workspaceDb.getMeta(REMEMBER_USER_KEY) || "";
}

function listUsers() {
  return workspaceDb
    .queryAll("SELECT id, username, profile_picture, bio, created_at FROM users ORDER BY username ASC")
    .map(sanitizeUser);
}

function updateProfile({ bio, profilePicture, username }) {
  if (!currentUserId) return { error: "Not logged in." };

  const fields = [];
  const params = [];

  if (username !== undefined) {
    const normalized = String(username || "").trim().toLowerCase();
    if (!normalized || normalized.length < 2) return { error: "Username must be at least 2 characters." };
    const taken = workspaceDb.queryOne(
      "SELECT id FROM users WHERE username = ? AND id != ?",
      [normalized, currentUserId]
    );
    if (taken) return { error: "Username already exists." };
    fields.push("username = ?");
    params.push(normalized);
  }

  if (bio !== undefined) {
    fields.push("bio = ?");
    params.push(String(bio || ""));
  }

  if (profilePicture !== undefined) {
    fields.push("profile_picture = ?");
    params.push(String(profilePicture || ""));
  }

  if (!fields.length) return { user: getCurrentUser() };

  params.push(currentUserId);
  workspaceDb.run(`UPDATE users SET ${fields.join(", ")} WHERE id = ?`, params);
  return { user: getCurrentUser() };
}

function changePassword({ currentPassword, newPassword }) {
  if (!currentUserId) return { error: "Not logged in." };
  if (!newPassword || String(newPassword).length < 4) {
    return { error: "New password must be at least 4 characters." };
  }

  const row = workspaceDb.queryOne("SELECT * FROM users WHERE id = ?", [currentUserId]);
  if (!row) return { error: "User not found." };
  if (!verifyPassword(currentPassword, row.password_salt, row.password_hash)) {
    return { error: "Current password is incorrect." };
  }

  const { salt, hash } = hashPassword(newPassword);
  workspaceDb.run(
    "UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?",
    [hash, salt, currentUserId]
  );

  return { success: true };
}

function finishDeleteAccount(userId) {
  const chats = workspaceDb.queryAll("SELECT id FROM chat_sessions WHERE user_id = ?", [userId]);
  for (const chat of chats) {
    workspaceDb.run("DELETE FROM messages WHERE chat_id = ?", [chat.id]);
  }
  workspaceDb.run("DELETE FROM chat_sessions WHERE user_id = ?", [userId]);
  workspaceDb.run("DELETE FROM user_memories WHERE user_id = ?", [userId]);
  workspaceDb.run("DELETE FROM users WHERE id = ?", [userId]);

  const userDir = path.join(workspaceDb.DATA_DIR, "users", userId);
  fs.rmSync(userDir, { recursive: true, force: true });

  setCurrentUser(null);
  return { success: true };
}

function deleteAccount({ password }, options = {}) {
  if (!currentUserId) return { error: "Not logged in." };

  const row = workspaceDb.queryOne("SELECT * FROM users WHERE id = ?", [currentUserId]);
  if (!row) return { error: "User not found." };
  if (!verifyPassword(password, row.password_salt, row.password_hash)) {
    return { error: "Password is incorrect." };
  }

  if (typeof options.beforeDeleteUserData === "function") {
    const userId = currentUserId;
    return Promise.resolve()
      .then(() => options.beforeDeleteUserData(userId))
      .then((cleanup) => {
        if (cleanup?.error) {
          return {
            error: "Account deletion could not complete because document cleanup failed.",
            code: cleanup.code || cleanup.error,
          };
        }
        return finishDeleteAccount(userId);
      })
      .catch((error) => ({
        error: "Account deletion could not complete because document cleanup failed.",
        code: error?.code || error?.message || "DOCUMENT_CLEANUP_FAILED",
      }));
  }

  return finishDeleteAccount(currentUserId);
}

function chatBelongsToCurrentUser(chatId) {
  if (!currentUserId) return false;
  if (!chatId) return false;

  const chat = workspaceDb.queryOne(
    "SELECT id FROM chat_sessions WHERE id = ? AND user_id = ?",
    [chatId, currentUserId]
  );

  return Boolean(chat);
}

function createChat(title = "New Chat") {
  if (!currentUserId) return { error: "Not logged in." };

  const chat = {
    id: makeId("chat"),
    user_id: currentUserId,
    title: String(title || "New Chat").trim() || "New Chat",
    created_at: nowIso(),
    updated_at: nowIso(),
  };

  workspaceDb.run(
    "INSERT INTO chat_sessions (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    [chat.id, chat.user_id, chat.title, chat.created_at, chat.updated_at]
  );

  return {
    chat: {
      id: chat.id,
      title: chat.title,
      createdAt: chat.created_at,
      updatedAt: chat.updated_at,
    },
  };
}

function listChats() {
  if (!currentUserId) return [];

  return workspaceDb
    .queryAll(
      "SELECT id, title, created_at, updated_at FROM chat_sessions WHERE user_id = ? ORDER BY updated_at DESC",
      [currentUserId]
    )
    .map((row) => ({
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
}

function getChat(chatId) {
  if (!currentUserId) return { error: "Not logged in." };

  const chat = workspaceDb.queryOne(
    "SELECT id, title, created_at, updated_at FROM chat_sessions WHERE id = ? AND user_id = ?",
    [chatId, currentUserId]
  );
  if (!chat) return { error: "Chat not found." };

  const messages = workspaceDb
    .queryAll(
      "SELECT id, role, content, created_at FROM messages WHERE chat_id = ? ORDER BY created_at ASC",
      [chatId]
    )
    .map((row) => ({
      id: row.id,
      role: row.role,
      content: row.content,
      createdAt: row.created_at,
    }));

  return {
    chat: {
      id: chat.id,
      title: chat.title,
      createdAt: chat.created_at,
      updatedAt: chat.updated_at,
      messages,
    },
  };
}

function renameChat(chatId, title) {
  if (!currentUserId) return { error: "Not logged in." };

  const nextTitle = String(title || "").trim();
  if (!nextTitle) return { error: "Title is required." };

  const chat = workspaceDb.queryOne(
    "SELECT id FROM chat_sessions WHERE id = ? AND user_id = ?",
    [chatId, currentUserId]
  );
  if (!chat) return { error: "Chat not found." };

  const updatedAt = nowIso();
  workspaceDb.run(
    "UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?",
    [nextTitle, updatedAt, chatId]
  );

  return { chat: { id: chatId, title: nextTitle, updatedAt } };
}

function deleteChat(chatId) {
  if (!currentUserId) return { error: "Not logged in." };

  const chat = workspaceDb.queryOne(
    "SELECT id FROM chat_sessions WHERE id = ? AND user_id = ?",
    [chatId, currentUserId]
  );
  if (!chat) return { error: "Chat not found." };

  workspaceDb.run("DELETE FROM messages WHERE chat_id = ?", [chatId]);
  workspaceDb.run("DELETE FROM chat_sessions WHERE id = ?", [chatId]);
  return { success: true };
}

function searchChats(query) {
  if (!currentUserId) return [];

  const term = `%${String(query || "").trim().toLowerCase()}%`;
  if (term === "%%") return listChats();

  return workspaceDb
    .queryAll(
      `SELECT DISTINCT cs.id, cs.title, cs.created_at, cs.updated_at
       FROM chat_sessions cs
       LEFT JOIN messages m ON m.chat_id = cs.id
       WHERE cs.user_id = ?
         AND (LOWER(cs.title) LIKE ? OR LOWER(m.content) LIKE ?)
       ORDER BY cs.updated_at DESC`,
      [currentUserId, term, term]
    )
    .map((row) => ({
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
}

function addMessage(chatId, role, content) {
  if (!currentUserId) return { error: "Not logged in." };

  const chat = workspaceDb.queryOne(
    "SELECT id, title FROM chat_sessions WHERE id = ? AND user_id = ?",
    [chatId, currentUserId]
  );
  if (!chat) return { error: "Chat not found." };

  const message = {
    id: makeId("msg"),
    chat_id: chatId,
    role: String(role || "user"),
    content: String(content || ""),
    created_at: nowIso(),
  };

  workspaceDb.run(
    "INSERT INTO messages (id, chat_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)",
    [message.id, message.chat_id, message.role, message.content, message.created_at]
  );

  const updatedAt = nowIso();
  let title = chat.title;
  if (chat.title === "New Chat" && role === "user") {
    title = message.content.slice(0, 48) || "New Chat";
    workspaceDb.run(
      "UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?",
      [title, updatedAt, chatId]
    );
  } else {
    workspaceDb.run("UPDATE chat_sessions SET updated_at = ? WHERE id = ?", [updatedAt, chatId]);
  }

  return {
    message: {
      id: message.id,
      role: message.role,
      content: message.content,
      createdAt: message.created_at,
    },
    chat: { id: chatId, title, updatedAt },
  };
}

module.exports = {
  DEFAULT_USERNAME,
  addMessage,
  changePassword,
  chatBelongsToCurrentUser,
  createAccount,
  createChat,
  deleteAccount,
  deleteChat,
  ensureDefaultUser,
  getChat,
  getCurrentUser,
  getRememberedUsername,
  initWorkspace,
  listChats,
  listUsers,
  login,
  logout,
  migrateLegacyProductivityData,
  renameChat,
  searchChats,
  setCurrentUser,
  updateProfile,
};
