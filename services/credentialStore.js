const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const SCHEMA_VERSION = 1;
const CREDENTIAL_FILE_NAME = "credentials.json";
const MAX_API_KEY_CHARS = 4096;
const LEGACY_KEY_FIELDS = ["openai_api_key", "openaiApiKey", "apiKey"];

let credentialPath = null;
let activeSafeStorage = null;

function nowIso() {
  return new Date().toISOString();
}

function safeError(code, message = code) {
  return { error: code, code, message };
}

function sanitizeSettings(settings = {}) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return {};
  const sanitized = { ...settings };
  for (const field of LEGACY_KEY_FIELDS) {
    delete sanitized[field];
  }
  return sanitized;
}

function isEncryptionAvailable() {
  try {
    return Boolean(activeSafeStorage?.isEncryptionAvailable?.());
  } catch {
    return false;
  }
}

function initializeCredentialStore(options = {}) {
  const userDataPath = options.userDataPath || process.env.MEGABOT_CREDENTIAL_USER_DATA;
  if (!userDataPath) {
    throw new Error("Credential store requires a userData path.");
  }

  activeSafeStorage = options.safeStorage || activeSafeStorage;
  credentialPath = options.credentialPath || path.join(userDataPath, CREDENTIAL_FILE_NAME);
  return {
    credentialPath,
    secureStorageAvailable: isEncryptionAvailable(),
  };
}

function requireInitialized() {
  if (!credentialPath || !activeSafeStorage) {
    return safeError("CREDENTIAL_STORE_UNINITIALIZED", "Credential store is not initialized.");
  }
  return null;
}

function validateOpenAIKey(input) {
  if (typeof input !== "string") {
    return safeError("INVALID_CREDENTIAL", "A valid OpenAI API key is required.");
  }

  const value = input.trim();
  if (!value) {
    return safeError("INVALID_CREDENTIAL", "A valid OpenAI API key is required.");
  }

  if (value.length > MAX_API_KEY_CHARS) {
    return safeError("INVALID_CREDENTIAL", "The OpenAI API key is too long.");
  }

  if (/[\x00-\x1F\x7F]/.test(value)) {
    return safeError("INVALID_CREDENTIAL", "The OpenAI API key contains unsupported characters.");
  }

  if (/\b(your|paste|placeholder|example)[-_ ]?(api[-_ ]?key|openai|key)\b/i.test(value)) {
    return safeError("INVALID_CREDENTIAL", "A real OpenAI API key is required.");
  }

  if (!/^sk-[A-Za-z0-9_\-]{8,}$/.test(value)) {
    return safeError("INVALID_CREDENTIAL", "A valid OpenAI API key is required.");
  }

  return { value };
}

function readCredentialStore() {
  const initialized = requireInitialized();
  if (initialized) return initialized;

  if (!fs.existsSync(credentialPath)) {
    return {
      schema_version: SCHEMA_VERSION,
      credentials: {},
    };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(credentialPath, "utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schema_version !== SCHEMA_VERSION ||
      !parsed.credentials ||
      typeof parsed.credentials !== "object" ||
      Array.isArray(parsed.credentials)
    ) {
      return safeError("CREDENTIAL_STORE_CORRUPT", "Credential store is corrupt.");
    }

    return parsed;
  } catch {
    return safeError("CREDENTIAL_STORE_CORRUPT", "Credential store is corrupt.");
  }
}

function writeFileAtomic(filePath, text) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const tempPath = path.join(directory, `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
  let handle = null;

  try {
    handle = fs.openSync(tempPath, "w", 0o600);
    fs.writeFileSync(handle, text, "utf8");
    fs.fsyncSync(handle);
    fs.closeSync(handle);
    handle = null;
    try {
      fs.chmodSync(tempPath, 0o600);
    } catch {}
    fs.renameSync(tempPath, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {}
    return { success: true };
  } catch (err) {
    if (handle !== null) {
      try {
        fs.closeSync(handle);
      } catch {}
    }
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {}
    return safeError("CREDENTIAL_SAVE_FAILED", "Credential could not be saved.");
  }
}

function writeCredentialStore(store) {
  return writeFileAtomic(credentialPath, JSON.stringify(store, null, 2));
}

function encryptApiKey(apiKey) {
  if (!isEncryptionAvailable()) {
    return safeError("SECURE_STORAGE_UNAVAILABLE", "Secure credential storage is unavailable.");
  }

  try {
    const encrypted = activeSafeStorage.encryptString(apiKey);
    if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
      return safeError("CREDENTIAL_SAVE_FAILED", "Credential could not be encrypted.");
    }
    return { ciphertext: encrypted.toString("base64") };
  } catch {
    return safeError("CREDENTIAL_SAVE_FAILED", "Credential could not be encrypted.");
  }
}

function decryptCiphertext(ciphertext) {
  if (!isEncryptionAvailable()) {
    return safeError("SECURE_STORAGE_UNAVAILABLE", "Secure credential storage is unavailable.");
  }

  if (typeof ciphertext !== "string" || !ciphertext.trim()) {
    return safeError("CREDENTIAL_STORE_CORRUPT", "Credential store is corrupt.");
  }

  try {
    const plaintext = activeSafeStorage.decryptString(Buffer.from(ciphertext, "base64"));
    if (typeof plaintext !== "string" || !plaintext) {
      return safeError("CREDENTIAL_STORE_CORRUPT", "Credential store is corrupt.");
    }
    return { value: plaintext };
  } catch {
    return safeError("CREDENTIAL_STORE_CORRUPT", "Credential store is corrupt.");
  }
}

function setOpenAIKey(apiKey) {
  const initialized = requireInitialized();
  if (initialized) return initialized;

  const validation = validateOpenAIKey(apiKey);
  if (validation.error) return validation;

  const encrypted = encryptApiKey(validation.value);
  if (encrypted.error) return encrypted;

  const store = readCredentialStore();
  if (store.error && store.code !== "CREDENTIAL_STORE_CORRUPT") return store;
  const nextStore = store.error
    ? { schema_version: SCHEMA_VERSION, credentials: {} }
    : store;

  nextStore.credentials.openai = {
    ciphertext: encrypted.ciphertext,
    updated_at: nowIso(),
  };

  const write = writeCredentialStore(nextStore);
  if (write.error) return write;

  const verify = getOpenAIKey();
  if (verify.error) return verify;
  if (verify.key !== validation.value) {
    return safeError("CREDENTIAL_SAVE_FAILED", "Credential verification failed.");
  }

  return { success: true, hasOpenAIKey: true };
}

function getOpenAIKey() {
  const store = readCredentialStore();
  if (store.error) return { key: null, ...store };

  const record = store.credentials?.openai;
  if (!record) return { key: null };

  const decrypted = decryptCiphertext(record.ciphertext);
  if (decrypted.error) return { key: null, ...decrypted };

  return { key: decrypted.value };
}

function hasOpenAIKey() {
  const store = readCredentialStore();
  if (store.error) {
    return { hasOpenAIKey: false, error: store.error, code: store.code };
  }

  return { hasOpenAIKey: Boolean(store.credentials?.openai?.ciphertext) };
}

function deleteOpenAIKey() {
  const store = readCredentialStore();
  if (store.error && store.code !== "CREDENTIAL_STORE_CORRUPT") return store;

  const nextStore = store.error
    ? { schema_version: SCHEMA_VERSION, credentials: {} }
    : store;

  delete nextStore.credentials.openai;
  const write = writeCredentialStore(nextStore);
  if (write.error) return { ...write, code: "CREDENTIAL_DELETE_FAILED", error: "CREDENTIAL_DELETE_FAILED" };

  return { success: true, hasOpenAIKey: false };
}

function findLegacyKey(settings = {}) {
  if (!settings || typeof settings !== "object") return null;
  for (const field of LEGACY_KEY_FIELDS) {
    if (typeof settings[field] === "string" && settings[field].trim()) {
      return { field, value: settings[field].trim() };
    }
  }
  return null;
}

function migrateLegacyCredentials(options = {}) {
  const settings = options.settings || {};
  const settingsPath = options.settingsPath;
  const legacy = findLegacyKey(settings);
  const sanitizedSettings = sanitizeSettings(settings);

  if (!legacy) {
    return { migrated: false, settings: sanitizedSettings };
  }

  const saved = setOpenAIKey(legacy.value);
  if (saved.error) {
    return {
      migrated: false,
      settings,
      error: saved.error,
      code: saved.code,
    };
  }

  const verified = getOpenAIKey();
  if (verified.error || verified.key !== legacy.value) {
    return {
      migrated: false,
      settings,
      error: "CREDENTIAL_SAVE_FAILED",
      code: "CREDENTIAL_SAVE_FAILED",
    };
  }

  if (settingsPath) {
    const write = writeFileAtomic(settingsPath, JSON.stringify(sanitizedSettings, null, 2));
    if (write.error) {
      return {
        migrated: false,
        settings,
        error: write.error,
        code: write.code,
      };
    }
  }

  return {
    migrated: true,
    settings: sanitizedSettings,
  };
}

function inspectRepositorySettings(settings = {}) {
  return {
    hasInsecureCredentialField: Boolean(findLegacyKey(settings)),
  };
}

function getPublicCredentialState() {
  const state = hasOpenAIKey();
  return {
    hasOpenAIKey: Boolean(state.hasOpenAIKey),
    secureStorageAvailable: isEncryptionAvailable(),
    credentialStoreError: state.error || null,
  };
}

function getCredentialStorePathForTests() {
  return credentialPath;
}

module.exports = {
  CREDENTIAL_FILE_NAME,
  LEGACY_KEY_FIELDS,
  MAX_API_KEY_CHARS,
  deleteOpenAIKey,
  getCredentialStorePathForTests,
  getOpenAIKey,
  getPublicCredentialState,
  hasOpenAIKey,
  initializeCredentialStore,
  inspectRepositorySettings,
  isEncryptionAvailable,
  migrateLegacyCredentials,
  sanitizeSettings,
  setOpenAIKey,
  validateOpenAIKey,
};
