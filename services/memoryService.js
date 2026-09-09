const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const workspaceDb = require("./workspaceDb");
const { getMemoryStorePath } = require("./runtimePaths");

const LEGACY_STORE_PATH = getMemoryStorePath();
const MIGRATION_FLAG = "phase11_memory_migrated";

const CATEGORIES = {
  PREFERENCES: "preferences",
  PERSONAL_FACTS: "personal_facts",
  WORKFLOW: "workflow",
};

const CATEGORY_LABELS = {
  [CATEGORIES.PREFERENCES]: "Preferences",
  [CATEGORIES.PERSONAL_FACTS]: "Personal Facts",
  [CATEGORIES.WORKFLOW]: "Workflow Preferences",
};

const LOGIN_REQUIRED = "Memory unavailable. Please sign in first.";
const SENSITIVE_REJECTION = "I won't store sensitive credentials.";

const SENSITIVE_PATTERNS = [
  /\bpassword\b/i,
  /\bapi[_\s-]?key\b/i,
  /\btoken\b/i,
  /\bsecret\b/i,
  /\bsk-[a-zA-Z0-9]{10,}\b/,
  /\bssn\b/i,
  /\bsocial security\b/i,
  /\bcredit card\b/i,
  /\bbank account\b/i,
  /\brouting number\b/i,
  /\bpassport\b/i,
  /\bdriver'?s license\b/i,
];

const WORKFLOW_KEYWORDS = [
  "editor",
  "ide",
  "vs code",
  "vscode",
  "neovim",
  "vim",
  "backend",
  "ollama",
  "openai",
  "answer style",
  "concise",
  "detailed",
];

const PREFERENCE_KEYWORDS = [
  "favorite",
  "favourite",
  "prefer",
  "preferred",
  "like",
  "music",
  "language",
  "model",
  "genre",
];

const PERSONAL_KEYWORDS = [
  "college",
  "university",
  "department",
  "career",
  "study",
  "major",
  "school",
  "work at",
  "job",
  "project",
];

function nowIso() {
  return new Date().toISOString();
}

function makeId() {
  return `mem_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
}

function normalizeText(text) {
  return String(text || "").trim().replace(/\s+/g, " ");
}

function normalizeKey(text) {
  return normalizeText(text)
    .toLowerCase()
    .replace(/['"]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function isSensitive(text) {
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(text));
}

function inferCategory(key, value = "") {
  const combined = `${key} ${value}`.toLowerCase();
  if (WORKFLOW_KEYWORDS.some((word) => combined.includes(word))) {
    return CATEGORIES.WORKFLOW;
  }
  if (PERSONAL_KEYWORDS.some((word) => combined.includes(word))) {
    return CATEGORIES.PERSONAL_FACTS;
  }
  if (PREFERENCE_KEYWORDS.some((word) => combined.includes(word))) {
    return CATEGORIES.PREFERENCES;
  }
  return CATEGORIES.PERSONAL_FACTS;
}

function formatKeyLabel(key) {
  return key
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function rowToMemory(row) {
  return {
    memoryId: row.memory_id,
    userId: row.user_id,
    category: row.category,
    key: row.memory_key,
    value: row.memory_value,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function requireUserId(userId) {
  if (!userId) {
    return { error: LOGIN_REQUIRED };
  }
  return null;
}

function storeMemory(userId, category, key, value) {
  const authError = requireUserId(userId);
  if (authError) return authError;

  const normalizedKey = normalizeKey(key);
  const normalizedValue = normalizeText(value);
  if (!normalizedKey || !normalizedValue) {
    return { error: "Memory key and value are required." };
  }
  if (isSensitive(`${key} ${value}`)) {
    return { error: SENSITIVE_REJECTION };
  }

  const existing = workspaceDb.queryOne(
    "SELECT memory_id FROM user_memories WHERE user_id = ? AND memory_key = ?",
    [userId, normalizedKey]
  );

  const timestamp = nowIso();
  const resolvedCategory = category || inferCategory(normalizedKey, normalizedValue);

  if (existing) {
    workspaceDb.run(
      "UPDATE user_memories SET category = ?, memory_value = ?, updated_at = ? WHERE memory_id = ?",
      [resolvedCategory, normalizedValue, timestamp, existing.memory_id]
    );
    return { memory: getMemoryByKey(userId, normalizedKey), updated: true };
  }

  const memoryId = makeId();
  workspaceDb.run(
    `INSERT INTO user_memories
      (memory_id, user_id, category, memory_key, memory_value, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [memoryId, userId, resolvedCategory, normalizedKey, normalizedValue, timestamp, timestamp]
  );

  return { memory: getMemoryByKey(userId, normalizedKey), created: true };
}

function updateMemory(userId, key, value) {
  const authError = requireUserId(userId);
  if (authError) return authError;

  const normalizedKey = normalizeKey(key);
  const normalizedValue = normalizeText(value);
  if (!normalizedKey || !normalizedValue) {
    return { error: "Memory key and value are required." };
  }
  if (isSensitive(`${key} ${value}`)) {
    return { error: SENSITIVE_REJECTION };
  }

  const existing = workspaceDb.queryOne(
    "SELECT * FROM user_memories WHERE user_id = ? AND memory_key = ?",
    [userId, normalizedKey]
  );
  if (!existing) {
    return storeMemory(userId, inferCategory(normalizedKey, normalizedValue), normalizedKey, normalizedValue);
  }

  workspaceDb.run(
    "UPDATE user_memories SET memory_value = ?, updated_at = ? WHERE memory_id = ?",
    [normalizedValue, nowIso(), existing.memory_id]
  );

  return { memory: getMemoryByKey(userId, normalizedKey), updated: true };
}

function deleteMemory(userId, key) {
  const authError = requireUserId(userId);
  if (authError) return authError;

  const normalizedKey = normalizeKey(key);
  const existing = workspaceDb.queryOne(
    "SELECT memory_key FROM user_memories WHERE user_id = ? AND memory_key = ?",
    [userId, normalizedKey]
  );
  if (!existing) {
    return { error: `I could not find a memory matching "${key}".` };
  }

  workspaceDb.run(
    "DELETE FROM user_memories WHERE user_id = ? AND memory_key = ?",
    [userId, normalizedKey]
  );

  return { success: true, key: existing.memory_key };
}

function clearMemories(userId) {
  const authError = requireUserId(userId);
  if (authError) return authError;

  workspaceDb.run("DELETE FROM user_memories WHERE user_id = ?", [userId]);
  return { success: true };
}

function getMemoryByKey(userId, key) {
  const row = workspaceDb.queryOne(
    "SELECT * FROM user_memories WHERE user_id = ? AND memory_key = ?",
    [userId, normalizeKey(key)]
  );
  return row ? rowToMemory(row) : null;
}

function listMemories(userId) {
  const authError = requireUserId(userId);
  if (authError) return authError;

  const rows = workspaceDb.queryAll(
    "SELECT * FROM user_memories WHERE user_id = ? ORDER BY category ASC, memory_key ASC",
    [userId]
  );
  return { memories: rows.map(rowToMemory) };
}

function searchMemory(userId, query, limit = 10) {
  if (!userId) return [];

  const term = normalizeText(query).toLowerCase();
  if (!term) {
    return listMemories(userId).memories?.slice(0, limit) || [];
  }

  const words = term.split(/\s+/).filter((word) => word.length > 2);
  const rows = workspaceDb.queryAll(
    "SELECT * FROM user_memories WHERE user_id = ? ORDER BY updated_at DESC",
    [userId]
  );

  const scored = rows
    .map((row) => {
      const haystack = `${row.memory_key} ${row.memory_value} ${row.category}`.toLowerCase();
      let score = 0;
      for (const word of words) {
        if (haystack.includes(word)) score += 2;
      }
      if (haystack.includes(term)) score += 5;
      return { row, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((item) => rowToMemory(item.row));

  if (scored.length) return scored;
  return rows.slice(0, limit).map(rowToMemory);
}

function formatGroupedProfile(memories) {
  if (!memories.length) {
    return "I don't have any memories saved for you yet.";
  }

  const grouped = {
    [CATEGORIES.PREFERENCES]: [],
    [CATEGORIES.PERSONAL_FACTS]: [],
    [CATEGORIES.WORKFLOW]: [],
  };

  for (const memory of memories) {
    grouped[memory.category]?.push(memory);
  }

  const sections = [];
  for (const category of [CATEGORIES.PREFERENCES, CATEGORIES.PERSONAL_FACTS, CATEGORIES.WORKFLOW]) {
    const items = grouped[category];
    if (!items?.length) continue;
    const lines = items.map((item) => `- ${formatKeyLabel(item.key)}: ${item.value}`);
    sections.push(`${CATEGORY_LABELS[category]}:\n${lines.join("\n")}`);
  }

  return sections.join("\n\n");
}

function formatContext(memories) {
  if (!memories?.length) return "";
  const lines = memories.slice(0, 10).map((memory) => `- ${formatKeyLabel(memory.key)}: ${memory.value}`);
  return `User Memory Context:\n${lines.join("\n")}`;
}

function parseRememberContent(text) {
  const cleaned = normalizeText(text)
    .replace(/^remember\s+(that\s+)?/i, "")
    .trim();

  const patterns = [
    { regex: /^my\s+(.+?)\s+is\s+(.+)$/i, keyIndex: 1, valueIndex: 2 },
    { regex: /^i\s+(?:use|prefer)\s+(.+)$/i, keyFromUse: true, valueIndex: 1 },
    { regex: /^i\s+study\s+(.+)$/i, key: "field_of_study", valueIndex: 1 },
    { regex: /^(.+)$/i, fallback: true },
  ];

  for (const pattern of patterns) {
    const match = cleaned.match(pattern.regex);
    if (!match) continue;

    if (pattern.fallback) {
      const parts = cleaned.split(/\s+is\s+/i);
      if (parts.length >= 2) {
        return { key: parts[0], value: parts.slice(1).join(" is ") };
      }
      continue;
    }

    if (pattern.keyFromUse) {
      const value = match[pattern.valueIndex];
      return { key: "preferred_editor", value };
    }

    if (pattern.key) {
      return { key: pattern.key, value: match[pattern.valueIndex] };
    }

    return { key: match[pattern.keyIndex], value: match[pattern.valueIndex] };
  }

  return null;
}

function parseDetection(text) {
  const message = normalizeText(text);
  if (!message || message.length < 8) return null;
  if (message.includes("?")) return null;
  if (isSensitive(message)) return { sensitive: true };

  const patterns = [
    { regex: /^my\s+favorite\s+(.+?)\s+is\s+(.+)$/i, key: (m) => `favorite_${normalizeKey(m[1])}`, value: (m) => m[2] },
    { regex: /^my\s+favourite\s+(.+?)\s+is\s+(.+)$/i, key: (m) => `favorite_${normalizeKey(m[1])}`, value: (m) => m[2] },
    { regex: /^my\s+(.+?)\s+is\s+(.+)$/i, key: (m) => normalizeKey(m[1]), value: (m) => m[2] },
    { regex: /^i\s+use\s+(.+)$/i, key: () => "preferred_editor", value: (m) => m[1] },
    { regex: /^i\s+prefer\s+(.+)$/i, key: () => "preference", value: (m) => m[1] },
    { regex: /^i\s+study\s+(.+)$/i, key: () => "field_of_study", value: (m) => m[1] },
    { regex: /^i\s+now\s+use\s+(.+)$/i, key: () => "preferred_editor", value: (m) => m[1] },
  ];

  for (const pattern of patterns) {
    const match = message.match(pattern.regex);
    if (!match) continue;
    return {
      key: typeof pattern.key === "function" ? pattern.key(match) : pattern.key,
      value: pattern.value(match),
    };
  }

  return null;
}

function isMemoryCommand(message) {
  const text = normalizeText(message).toLowerCase();
  return (
    /^remember\b/.test(text) ||
    /^forget\b/.test(text) ||
    /^clear all my memories\b/.test(text) ||
    /^show memories\b/.test(text) ||
    /^what do you remember about me\b/.test(text) ||
    /^what is my\b/.test(text) ||
    /^what's my\b/.test(text) ||
    /^what editor do i use\b/.test(text) ||
    /^what ide do i use\b/.test(text) ||
    /^my .+ is now\b/.test(text) ||
    /^i now use\b/.test(text)
  );
}

function isExcludedFromAutoStore(message) {
  const text = normalizeText(message).toLowerCase();
  if (!text || text.length < 8) return true;
  if (text.includes("?")) return true;
  if (/^(ok|yes|no|nice|thanks|thank you|hello|hi)\b/.test(text)) return true;
  if (/^(open|search|find|list|show|read|summarize|remind|add|create|delete|remove|complete|finish)\b/.test(text)) {
    return true;
  }
  return false;
}

function recallByQuery(userId, query) {
  const direct = searchMemory(userId, query, 5);
  if (direct.length === 1) {
    return `${formatKeyLabel(direct[0].key)}: ${direct[0].value}`;
  }
  if (direct.length > 1) {
    return direct.map((item) => `${formatKeyLabel(item.key)}: ${item.value}`).join("\n");
  }
  return null;
}

function extractRecallTarget(message) {
  const text = normalizeText(message);

  const whatIsMy = text.match(/^what(?:'s| is) my (.+?)\??$/i);
  if (whatIsMy) return whatIsMy[1];

  const whatEditor = text.match(/^what (?:editor|ide) do i use\??$/i);
  if (whatEditor) return "preferred editor";

  return text
    .replace(/^what do you remember about me\??$/i, "")
    .replace(/^show memories\??$/i, "")
    .trim();
}

async function handleCommand(message, userOrId) {
  const userId = typeof userOrId === "string" ? userOrId : userOrId?.id;
  const text = normalizeText(message);
  const lower = text.toLowerCase();

  if (!isMemoryCommand(text) && !/^forget everything about me\b/i.test(lower) && !/^clear all my memories\b/i.test(lower)) {
    const recallPatterns = [
      /^what(?:'s| is) my\b/i,
      /^what (?:editor|ide) do i use\b/i,
      /^what do you remember about me\b/i,
      /^show memories\b/i,
    ];
    if (!recallPatterns.some((pattern) => pattern.test(lower))) {
      return null;
    }
  }

  if (!userId) {
    return { text: LOGIN_REQUIRED };
  }

  if (isSensitive(text)) {
    return { text: SENSITIVE_REJECTION };
  }

  if (/^remember\b/i.test(lower)) {
    const parsed = parseRememberContent(text);
    if (!parsed?.key || !parsed?.value) {
      return { text: "Please tell me what to remember, for example: Remember that my favorite language is Python." };
    }
    const result = storeMemory(userId, null, parsed.key, parsed.value);
    if (result.error) return { text: result.error };
    return { text: "I'll remember that." };
  }

  if (/^forget everything about me\b/i.test(lower) || /^clear all my memories\b/i.test(lower)) {
    clearMemories(userId);
    return { text: "I've cleared all of your saved memories." };
  }

  if (/^forget\b/i.test(lower)) {
    const target = text.replace(/^forget\s+(my\s+)?/i, "").trim();
    const matches = searchMemory(userId, target, 5);
    if (!matches.length) {
      return { text: `I could not find a memory matching "${target}".` };
    }
    if (matches.length === 1) {
      deleteMemory(userId, matches[0].key);
      return { text: `I've forgotten ${formatKeyLabel(matches[0].key)}.` };
    }
    deleteMemory(userId, matches[0].key);
    return { text: `I've forgotten ${formatKeyLabel(matches[0].key)}.` };
  }

  if (/^my\s+(.+?)\s+is\s+now\s+(.+)$/i.test(text) || /^i\s+now\s+use\s+(.+)$/i.test(text)) {
    const nowUse = text.match(/^i\s+now\s+use\s+(.+)$/i);
    if (nowUse) {
      const result = updateMemory(userId, "preferred_editor", nowUse[1]);
      if (result.error) return { text: result.error };
      return { text: `Updated. I'll remember you use ${nowUse[1]}.` };
    }

    const updateMatch = text.match(/^my\s+(.+?)\s+is\s+now\s+(.+)$/i);
    const result = updateMemory(userId, updateMatch[1], updateMatch[2]);
    if (result.error) return { text: result.error };
    return { text: `Updated. ${formatKeyLabel(result.memory.key)} is now ${result.memory.value}.` };
  }

  if (/^what do you remember about me\b/i.test(lower) || /^show memories\b/i.test(lower)) {
    const listed = listMemories(userId);
    return { text: formatGroupedProfile(listed.memories || []) };
  }

  const recallTarget = extractRecallTarget(text);
  if (recallTarget) {
    const recalled = recallByQuery(userId, recallTarget);
    if (recalled) return { text: recalled };
    return { text: `I don't have anything saved about "${recallTarget}".` };
  }

  return null;
}

function detectMemory(message, userId) {
  if (!userId || isExcludedFromAutoStore(message)) return null;

  const parsed = parseDetection(message);
  if (!parsed) return null;
  if (parsed.sensitive) return { rejected: true, text: SENSITIVE_REJECTION };

  const result = storeMemory(userId, null, parsed.key, parsed.value);
  if (result.error) return { error: result.error };
  return { stored: true, memory: result.memory };
}

function deleteMemoriesForUser(userId) {
  if (!userId) return;
  workspaceDb.run("DELETE FROM user_memories WHERE user_id = ?", [userId]);
}

function migrateLegacyMemories(defaultUserId) {
  if (!defaultUserId) return { migrated: 0 };
  if (workspaceDb.getMeta(MIGRATION_FLAG) === "true") {
    return { migrated: 0, skipped: true };
  }

  if (!fs.existsSync(LEGACY_STORE_PATH)) {
    workspaceDb.setMeta(MIGRATION_FLAG, "true");
    return { migrated: 0 };
  }

  let imported = 0;
  try {
    const raw = JSON.parse(fs.readFileSync(LEGACY_STORE_PATH, "utf8"));
    if (Array.isArray(raw)) {
      raw.forEach((entry, index) => {
        const text = normalizeText(entry);
        if (!text || text.length < 8 || text.includes("?")) return;
        if (isSensitive(text)) return;

        const parsed = parseDetection(text);
        if (parsed && !parsed.sensitive) {
          const existing = getMemoryByKey(defaultUserId, parsed.key);
          if (!existing) {
            storeMemory(defaultUserId, null, parsed.key, parsed.value);
            imported += 1;
          }
          return;
        }

        const fallbackKey = `legacy_memory_${index + 1}`;
        const existing = getMemoryByKey(defaultUserId, fallbackKey);
        if (!existing) {
          storeMemory(defaultUserId, CATEGORIES.PERSONAL_FACTS, fallbackKey, text);
          imported += 1;
        }
      });
    }
  } catch {
    // Keep migration flag unset only when file unreadable? Mark migrated to avoid retry loops.
  }

  workspaceDb.setMeta(MIGRATION_FLAG, "true");
  return { migrated: imported };
}

module.exports = {
  CATEGORIES,
  CATEGORY_LABELS,
  LOGIN_REQUIRED,
  SENSITIVE_REJECTION,
  clearMemories,
  deleteMemoriesForUser,
  deleteMemory,
  detectMemory,
  formatContext,
  formatGroupedProfile,
  getMemoryByKey,
  handleCommand,
  isMemoryCommand,
  isSensitive,
  listMemories,
  migrateLegacyMemories,
  searchMemory,
  storeMemory,
  updateMemory,
};
