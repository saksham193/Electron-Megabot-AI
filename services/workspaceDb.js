const fs = require("fs");
const path = require("path");
const initSqlJs = require("sql.js");
const { getDataDir, getWorkspaceDbPath } = require("./runtimePaths");

const DATA_DIR = getDataDir();
const DB_PATH = getWorkspaceDbPath();

let db = null;
let SQL = null;

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function persist() {
  if (!db) return;
  ensureDataDir();
  const data = db.export();
  fs.writeFileSync(DB_PATH, Buffer.from(data));
}

function runSchema() {
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      profile_picture TEXT,
      bio TEXT,
      created_at TEXT NOT NULL
    );
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS chat_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (chat_id) REFERENCES chat_sessions(id)
    );
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS workspace_meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS user_memories (
      memory_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      category TEXT NOT NULL,
      memory_key TEXT NOT NULL,
      memory_value TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, memory_key),
      FOREIGN KEY(user_id) REFERENCES users(id)
    );
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_user_memories_user
    ON user_memories(user_id);
  `);
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_user_memories_category
    ON user_memories(user_id, category);
  `);
  persist();
}

async function initWorkspaceDb() {
  if (db) return db;

  SQL = await initSqlJs({
    locateFile: (file) => path.join(__dirname, "..", "node_modules", "sql.js", "dist", file),
  });

  ensureDataDir();

  if (fs.existsSync(DB_PATH)) {
    const buffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(buffer);
  } else {
    db = new SQL.Database();
  }

  runSchema();
  return db;
}

function getDb() {
  if (!db) {
    throw new Error("Workspace database not initialized");
  }
  return db;
}

function getMeta(key) {
  const row = queryOne("SELECT value FROM workspace_meta WHERE key = ?", [key]);
  return row ? row.value : null;
}

function setMeta(key, value) {
  getDb().run(
    "INSERT INTO workspace_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, value]
  );
  persist();
}

function queryAll(sql, params = []) {
  const stmt = getDb().prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function queryOne(sql, params = []) {
  const rows = queryAll(sql, params);
  return rows[0] || null;
}

function run(sql, params = []) {
  getDb().run(sql, params);
  persist();
}

function closeWorkspaceDb() {
  if (db) {
    persist();
    db.close();
    db = null;
  }
}

module.exports = {
  DB_PATH,
  DATA_DIR,
  closeWorkspaceDb,
  getDb,
  getMeta,
  initWorkspaceDb,
  persist,
  queryAll,
  queryOne,
  run,
  setMeta,
};
