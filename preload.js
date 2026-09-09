const { contextBridge, ipcRenderer } = require('electron');

const ALLOWED_ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const ALLOWED_SUBMISSION_SOURCES = new Set([
  'manual-click',
  'manual-enter',
  'voice-final',
  'automation-ui',
  'legacy',
]);
const MAX_METADATA_CHARS = 500;
const MAX_SUBMISSION_ID_CHARS = 160;

function limitMetadata(value) {
  return String(value || '').slice(0, MAX_METADATA_CHARS);
}

function normalizeConversation(conversation) {
  if (!Array.isArray(conversation)) return [];

  return conversation
    .map((message) => {
      if (!message || typeof message !== 'object') return null;

      const role = ALLOWED_ROLES.has(message.role) ? message.role : 'user';
      const content = typeof message.content === 'string'
        ? message.content
        : String(message.content || '');

      return { role, content };
    })
    .filter(Boolean);
}

function normalizeAttachment(attachment) {
  if (!attachment || typeof attachment !== 'object') return null;

  const text = typeof attachment.text === 'string'
    ? attachment.text
    : String(attachment.text || '');
  const name = limitMetadata(attachment.name);
  const type = limitMetadata(attachment.type);

  const looksLikePdf = type.toLowerCase() === 'application/pdf' || name.toLowerCase().endsWith('.pdf');
  if (!looksLikePdf) return null;

  return {
    name,
    path: limitMetadata(attachment.path),
    type,
    size: Number.isFinite(Number(attachment.size)) && Number(attachment.size) >= 0
      ? Number(attachment.size)
      : null,
    text,
    textLength: text.length,
  };
}

function normalizeAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];

  return attachments
    .map(normalizeAttachment)
    .filter(Boolean);
}

function normalizeSubmission(submission) {
  if (submission === undefined || submission === null) return null;
  if (!submission || typeof submission !== 'object' || Array.isArray(submission)) return null;

  const id = limitMetadata(submission.id).slice(0, MAX_SUBMISSION_ID_CHARS);
  if (!id) return null;

  const source = ALLOWED_SUBMISSION_SOURCES.has(submission.source)
    ? submission.source
    : 'legacy';

  return {
    id,
    source,
    speechSessionId: limitMetadata(submission.speechSessionId).slice(0, MAX_SUBMISSION_ID_CHARS),
    transcriptId: limitMetadata(submission.transcriptId).slice(0, MAX_SUBMISSION_ID_CHARS),
    createdAt: Number.isFinite(Number(submission.createdAt))
      ? Number(submission.createdAt)
      : Date.now(),
  };
}

function normalizeSpeechPayload(payload) {
  if (payload && typeof payload === 'object') {
    return {
      text: typeof payload.text === 'string' ? payload.text : String(payload.text || ''),
      isFinal: payload.isFinal !== false,
      speechSessionId: limitMetadata(payload.speechSessionId).slice(0, MAX_SUBMISSION_ID_CHARS),
      transcriptId: limitMetadata(payload.transcriptId).slice(0, MAX_SUBMISSION_ID_CHARS),
      createdAt: Number.isFinite(Number(payload.createdAt)) ? Number(payload.createdAt) : Date.now(),
    };
  }

  return {
    text: typeof payload === 'string' ? payload : String(payload || ''),
    isFinal: true,
    speechSessionId: '',
    transcriptId: '',
    createdAt: Date.now(),
  };
}

function normalizeSpeechState(payload) {
  if (payload && typeof payload === 'object') {
    return {
      state: typeof payload.state === 'string' ? payload.state : 'stopped',
      speechSessionId: limitMetadata(payload.speechSessionId).slice(0, MAX_SUBMISSION_ID_CHARS),
      reason: limitMetadata(payload.reason).slice(0, 80),
    };
  }

  return {
    state: typeof payload === 'string' ? payload : 'stopped',
    speechSessionId: '',
    reason: '',
  };
}

function subscribe(channel, callback, normalize) {
  if (typeof callback !== 'function') return () => {};

  const listener = (_, payload) => callback(normalize ? normalize(payload) : payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

function normalizeQueryAIRequest(request, legacyDocumentText = null) {
  if (Array.isArray(request)) {
    const payload = {
      conversation: normalizeConversation(request),
      attachments: [],
    };

    if (typeof legacyDocumentText === 'string' && legacyDocumentText.trim()) {
      payload.attachments.push({
        name: '',
        path: '',
        type: 'application/pdf',
        size: null,
        text: legacyDocumentText,
        textLength: legacyDocumentText.length,
      });
    }

    return payload;
  }

  if (!request || typeof request !== 'object') {
    return {
      conversation: [],
      attachments: [],
    };
  }

  return {
    conversation: normalizeConversation(request.conversation),
    attachments: normalizeAttachments(request.attachments),
    submission: normalizeSubmission(request.submission),
  };
}

// Renderer-facing API surface. Keep these names and IPC channels stable because
// renderer.js and main.js depend on this contract.
contextBridge.exposeInMainWorld('api', {
  queryAI: (request, legacyDocumentText = null) =>
    ipcRenderer.invoke('query-ai', normalizeQueryAIRequest(request, legacyDocumentText)),

  speakText: (text) => ipcRenderer.invoke("speak-text", text),

  onTTSComplete: (callback) =>
    subscribe('tts-complete', callback)

});

contextBridge.exposeInMainWorld('docs', {
  selectDocument: () => ipcRenderer.invoke('select-document'),

  extractSelectedDocument: (payload) => {
    if (!payload || typeof payload !== 'object') {
      return ipcRenderer.invoke('extract-pdf', {
        selectionToken: '',
        expectedType: 'application/pdf',
        chatId: null,
      });
    }

    return ipcRenderer.invoke('extract-pdf', {
      selectionToken: typeof payload.selectionToken === 'string' ? payload.selectionToken : '',
      expectedType: payload.expectedType === 'application/pdf' ? 'application/pdf' : 'application/pdf',
      chatId: typeof payload.chatId === 'string' ? payload.chatId : null,
    });
  },

  extractPdf: (payload) => {
    if (payload && typeof payload === 'object' && typeof payload.selectionToken === 'string') {
      return ipcRenderer.invoke('extract-pdf', {
        selectionToken: payload.selectionToken,
        expectedType: 'application/pdf',
        chatId: typeof payload.chatId === 'string' ? payload.chatId : null,
      });
    }

    return Promise.resolve({
      text: '',
      error: 'FILE_SELECTION_REQUIRED',
      code: 'FILE_SELECTION_REQUIRED',
      message: 'Please select a document first.',
    });
  }
});

contextBridge.exposeInMainWorld('settings', {
  get: () =>
    ipcRenderer.invoke('get-settings'),

  getPublicSettings: () =>
    ipcRenderer.invoke('get-settings'),

  save: (settings) =>
    ipcRenderer.invoke('save-settings', settings),

  updatePreferences: (settings) => {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return Promise.resolve({ error: 'INVALID_SETTINGS_REQUEST', code: 'INVALID_SETTINGS_REQUEST' });
    }
    return ipcRenderer.invoke('settings-update-preferences', {
      use_ollama: Boolean(settings.use_ollama),
      ollama_model: typeof settings.ollama_model === 'string' ? settings.ollama_model : '',
      auto_read_responses: Boolean(settings.auto_read_responses),
      wake_word_enabled: Boolean(settings.wake_word_enabled),
    });
  },

  setOpenAIKey: (payload) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return Promise.resolve({ error: 'INVALID_CREDENTIAL', code: 'INVALID_CREDENTIAL' });
    }
    return ipcRenderer.invoke('settings-set-openai-key', {
      apiKey: typeof payload.apiKey === 'string' ? payload.apiKey : '',
    });
  },

  clearOpenAIKey: () =>
    ipcRenderer.invoke('settings-clear-openai-key')
});

contextBridge.exposeInMainWorld('system', {
  health: () =>
    ipcRenderer.invoke('service-health'),

  openExternal: (url) =>
    ipcRenderer.invoke('open-external-url', typeof url === 'string' ? url : '')
});

contextBridge.exposeInMainWorld('workspace', {
  createAccount: (payload) => ipcRenderer.invoke('workspace-create-account', payload),
  login: (payload) => ipcRenderer.invoke('workspace-login', payload),
  logout: () => ipcRenderer.invoke('workspace-logout'),
  getCurrentUser: () => ipcRenderer.invoke('workspace-get-current-user'),
  getRememberedUsername: () => ipcRenderer.invoke('workspace-get-remembered-username'),
  listUsers: () => ipcRenderer.invoke('workspace-list-users'),
  updateProfile: (payload) => ipcRenderer.invoke('workspace-update-profile', payload),
  changePassword: (payload) => ipcRenderer.invoke('workspace-change-password', payload),
  deleteAccount: (payload) => ipcRenderer.invoke('workspace-delete-account', payload),
  createChat: (title) => ipcRenderer.invoke('workspace-create-chat', title),
  listChats: () => ipcRenderer.invoke('workspace-list-chats'),
  getChat: (chatId) => ipcRenderer.invoke('workspace-get-chat', chatId),
  renameChat: (chatId, title) => ipcRenderer.invoke('workspace-rename-chat', { chatId, title }),
  deleteChat: (chatId) => ipcRenderer.invoke('workspace-delete-chat', chatId),
  searchChats: (query) => ipcRenderer.invoke('workspace-search-chats', query),
  addMessage: (chatId, role, content) =>
    ipcRenderer.invoke('workspace-add-message', { chatId, role, content }),
});

contextBridge.exposeInMainWorld('speech', {
  start: () => ipcRenderer.invoke('speech-start'),

  stop: () => ipcRenderer.invoke('speech-stop'),

  startContinuous: () =>
    ipcRenderer.invoke('continuous-start'),

  stopContinuous: () =>
    ipcRenderer.invoke('continuous-stop'),

  startWakeWord: () =>
    ipcRenderer.invoke('wake-word-start'),

  stopWakeWord: () =>
    ipcRenderer.invoke('wake-word-stop'),

  onText: (callback) =>
    subscribe('speech-text', callback, normalizeSpeechPayload),

  onState: (callback) =>
    subscribe('speech-state', callback, normalizeSpeechState),

  onWakeWordDetected: (callback) =>
    subscribe('wake-word-detected', callback, (payload) => ({
      detected: true,
      speechSessionId: limitMetadata(payload?.speechSessionId).slice(0, MAX_SUBMISSION_ID_CHARS),
    }))
});
