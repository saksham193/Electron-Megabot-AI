const { contextBridge, ipcRenderer } = require('electron');

// Renderer-facing API surface. Keep these names and IPC channels stable because
// renderer.js and main.js depend on this contract.
contextBridge.exposeInMainWorld('api', {
  queryAI: (conversation, documentText = null) => {
    let finalConversation = [...conversation];

    if (documentText) {
      finalConversation.unshift({
        role: 'system',
        content: `
You are a document-grounded assistant.
Answer ONLY using the provided document text.
If the answer is not explicitly present, reply exactly:
"Not mentioned in the document."

DOCUMENT CONTENT:
${documentText}
        `
      });
    }

    // Preserve the existing prompt layering: renderer prompt, optional
    // document-grounded prompt, then main-process memory/document context.
    return ipcRenderer.invoke('query-ai', finalConversation);
  },

  speakText: (text) => ipcRenderer.invoke("speak-text", text),

  onTTSComplete: (callback) =>
    ipcRenderer.on('tts-complete', (_, result) => callback(result))

});

contextBridge.exposeInMainWorld('docs', {
  extractPdf: (filePath) =>
    ipcRenderer.invoke('extract-pdf', filePath)
});

contextBridge.exposeInMainWorld('settings', {
  get: () =>
    ipcRenderer.invoke('get-settings'),

  save: (settings) =>
    ipcRenderer.invoke('save-settings', settings)
});

contextBridge.exposeInMainWorld('system', {
  health: () =>
    ipcRenderer.invoke('service-health')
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
  start: () => {
    console.log("renderer -> speech.start()");
    return ipcRenderer.invoke('speech-start');
  },

  stop: () => {
    console.log("renderer -> speech.stop()");
    return ipcRenderer.invoke('speech-stop');
  },

  startContinuous: () =>
    ipcRenderer.invoke('continuous-start'),

  stopContinuous: () =>
    ipcRenderer.invoke('continuous-stop'),

  startWakeWord: () =>
    ipcRenderer.invoke('wake-word-start'),

  stopWakeWord: () =>
    ipcRenderer.invoke('wake-word-stop'),

  onText: (callback) =>
    ipcRenderer.on('speech-text', (_, text) => callback(text)),

  onState: (callback) =>
    ipcRenderer.on('speech-state', (_, state) => callback(state)),

  onWakeWordDetected: (callback) =>
    ipcRenderer.on('wake-word-detected', (_, wakeWord) => callback(wakeWord))
});
