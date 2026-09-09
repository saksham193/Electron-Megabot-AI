let activeChatId = null;

function getWorkspaceApi() {
  return window.workspace || null;
}

function showLoginError(message) {
  const el = document.getElementById("loginError");
  if (!el) return;
  if (!message) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.textContent = message;
  el.classList.remove("hidden");
}

function showAppShell(show) {
  const app = document.getElementById("app");
  const login = document.getElementById("loginScreen");
  if (show) {
    app?.classList.remove("hidden");
    login?.classList.add("hidden");
  } else {
    app?.classList.add("hidden");
    login?.classList.remove("hidden");
  }
}

function avatarLabel(user) {
  if (user?.profilePicture && user.profilePicture.length <= 3) {
    return user.profilePicture;
  }
  return (user?.username || "U").slice(0, 1).toUpperCase();
}

function updateSidebarProfile(user) {
  const nameEl = document.getElementById("profileName");
  const bioEl = document.getElementById("profileBio");
  const avatarEl = document.getElementById("profileAvatar");
  if (!user) return;

  if (nameEl) nameEl.textContent = user.username;
  if (bioEl) bioEl.textContent = user.bio || "No bio yet";
  if (avatarEl) avatarEl.textContent = avatarLabel(user);
}

function renderChatHistory(chats = []) {
  const list = document.getElementById("chatHistoryList");
  if (!list) return;

  list.innerHTML = "";

  chats.forEach((chat) => {
    const item = document.createElement("div");
    item.className = `chat-history-item${chat.id === activeChatId ? " active" : ""}`;
    item.dataset.chatId = chat.id;

    const title = document.createElement("div");
    title.className = "chat-history-title";
    title.textContent = chat.title;
    title.title = chat.title;

    const actions = document.createElement("div");
    actions.className = "chat-history-actions";

    const renameBtn = document.createElement("button");
    renameBtn.type = "button";
    renameBtn.title = "Rename chat";
    renameBtn.innerHTML = '<i class="fas fa-pen"></i>';
    renameBtn.addEventListener("click", async (event) => {
      event.stopPropagation();
      const nextTitle = window.prompt("Rename chat", chat.title);
      if (!nextTitle || !getWorkspaceApi()) return;
      await getWorkspaceApi().renameChat(chat.id, nextTitle.trim());
      await refreshChatHistory();
    });

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.title = "Delete chat";
    deleteBtn.innerHTML = '<i class="fas fa-trash"></i>';
    deleteBtn.addEventListener("click", async (event) => {
      event.stopPropagation();
      if (!window.confirm(`Delete "${chat.title}"?`)) return;
      await getWorkspaceApi().deleteChat(chat.id);
      if (activeChatId === chat.id) {
        activeChatId = null;
        window.dispatchEvent(new CustomEvent("megabot-chat-cleared"));
      }
      await refreshChatHistory();
    });

    actions.appendChild(renameBtn);
    actions.appendChild(deleteBtn);
    item.appendChild(title);
    item.appendChild(actions);

    item.addEventListener("click", async () => {
      await openChat(chat.id);
    });

    list.appendChild(item);
  });
}

async function refreshChatHistory(query = "") {
  const api = getWorkspaceApi();
  if (!api) return;

  const chats = query
    ? await api.searchChats(query)
    : await api.listChats();

  renderChatHistory(chats);
}

async function openChat(chatId) {
  const api = getWorkspaceApi();
  if (!api) return;

  const result = await api.getChat(chatId);
  if (result?.error) return;

  activeChatId = chatId;
  await refreshChatHistory(document.getElementById("chatSearchInput")?.value || "");
  window.dispatchEvent(new CustomEvent("megabot-chat-opened", {
    detail: result.chat,
  }));
}

async function createNewChat() {
  const api = getWorkspaceApi();
  if (!api) return null;

  const result = await api.createChat("New Chat");
  if (result?.error) return null;

  activeChatId = result.chat.id;
  await refreshChatHistory();
  window.dispatchEvent(new CustomEvent("megabot-chat-cleared"));
  return result.chat;
}

function getActiveChatId() {
  return activeChatId;
}

async function populateSwitchUsers() {
  const api = getWorkspaceApi();
  const select = document.getElementById("switchUserSelect");
  if (!api || !select) return;

  const users = await api.listUsers();
  const remembered = await api.getRememberedUsername();

  select.innerHTML = '<option value="">Select a user</option>';
  users.forEach((user) => {
    const option = document.createElement("option");
    option.value = user.username;
    option.textContent = user.username;
    select.appendChild(option);
  });

  const loginUsername = document.getElementById("loginUsername");
  if (loginUsername && remembered) {
    loginUsername.value = remembered;
  }
}

async function handleLoginSuccess(user) {
  showLoginError("");
  showAppShell(true);
  updateSidebarProfile(user);
  window.dispatchEvent(new CustomEvent("megabot-workspace-login", {
    detail: { userId: user?.id || null },
  }));
  await refreshChatHistory();

  if (!activeChatId) {
    await createNewChat();
  }
}

async function bootstrapWorkspace() {
  const api = getWorkspaceApi();
  if (!api) {
    showAppShell(true);
    return;
  }

  await populateSwitchUsers();

  const currentUser = await api.getCurrentUser();
  if (currentUser) {
    await handleLoginSuccess(currentUser);
    return;
  }

  showAppShell(false);
}

function bindWorkspaceUi() {
  const api = getWorkspaceApi();
  if (!api) return;

  const loginTabBtn = document.getElementById("loginTabBtn");
  const createTabBtn = document.getElementById("createTabBtn");
  const loginForm = document.getElementById("loginForm");
  const createForm = document.getElementById("createForm");

  loginTabBtn?.addEventListener("click", () => {
    loginTabBtn.classList.add("active");
    createTabBtn?.classList.remove("active");
    loginForm?.classList.remove("hidden");
    createForm?.classList.add("hidden");
    showLoginError("");
  });

  createTabBtn?.addEventListener("click", () => {
    createTabBtn.classList.add("active");
    loginTabBtn?.classList.remove("active");
    createForm?.classList.remove("hidden");
    loginForm?.classList.add("hidden");
    showLoginError("");
  });

  loginForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const username = document.getElementById("loginUsername")?.value || "";
    const password = document.getElementById("loginPassword")?.value || "";
    const remember = Boolean(document.getElementById("rememberUser")?.checked);

    const result = await api.login({ username, password, remember });
    if (result?.error) {
      showLoginError(result.error);
      return;
    }

    await handleLoginSuccess(result.user);
  });

  createForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const username = document.getElementById("createUsername")?.value || "";
    const password = document.getElementById("createPassword")?.value || "";
    const bio = document.getElementById("createBio")?.value || "";

    const created = await api.createAccount({ username, password, bio });
    if (created?.error) {
      showLoginError(created.error);
      return;
    }

    const loginResult = await api.login({ username, password, remember: true });
    if (loginResult?.error) {
      showLoginError(loginResult.error);
      return;
    }

    await populateSwitchUsers();
    await handleLoginSuccess(loginResult.user);
  });

  document.getElementById("switchUserSelect")?.addEventListener("change", (event) => {
    const username = event.target.value;
    const loginUsername = document.getElementById("loginUsername");
    if (loginUsername && username) {
      loginUsername.value = username;
    }
  });

  document.getElementById("newChatBtn")?.addEventListener("click", () => {
    createNewChat();
  });

  document.getElementById("sidebarSettingsBtn")?.addEventListener("click", () => {
    document.getElementById("settingsBtn")?.click();
  });

  document.getElementById("logoutBtn")?.addEventListener("click", async () => {
    window.dispatchEvent(new CustomEvent("megabot-workspace-logout", {
      detail: { reason: "logout" },
    }));
    await api.logout();
    activeChatId = null;
    showAppShell(false);
    await populateSwitchUsers();
  });

  document.getElementById("sidebarToggle")?.addEventListener("click", () => {
    document.getElementById("sidebar")?.classList.toggle("collapsed");
  });

  let searchTimer = null;
  document.getElementById("chatSearchInput")?.addEventListener("input", (event) => {
    clearTimeout(searchTimer);
    const query = event.target.value;
    searchTimer = setTimeout(() => refreshChatHistory(query), 200);
  });

  document.getElementById("saveAccountProfile")?.addEventListener("click", async () => {
    const result = await api.updateProfile({
      username: document.getElementById("accountUsername")?.value,
      bio: document.getElementById("accountBio")?.value,
      profilePicture: document.getElementById("accountAvatar")?.value,
    });

    if (result?.error) {
      alert(result.error);
      return;
    }

    updateSidebarProfile(result.user);
    alert("Profile updated.");
  });

  document.getElementById("changePasswordBtn")?.addEventListener("click", async () => {
    const result = await api.changePassword({
      currentPassword: document.getElementById("currentPassword")?.value,
      newPassword: document.getElementById("newPassword")?.value,
    });

    if (result?.error) {
      alert(result.error);
      return;
    }

    alert("Password changed.");
  });

  document.getElementById("deleteAccountBtn")?.addEventListener("click", async () => {
    if (!window.confirm("Delete this account and all workspace data?")) return;

    const result = await api.deleteAccount({
      password: document.getElementById("deleteAccountPassword")?.value,
    });

    if (result?.error) {
      alert(result.error);
      return;
    }

    window.dispatchEvent(new CustomEvent("megabot-workspace-logout", {
      detail: { reason: "delete-account" },
    }));
    activeChatId = null;
    showAppShell(false);
    await populateSwitchUsers();
  });

  document.getElementById("switchUserBtn")?.addEventListener("click", async () => {
    window.dispatchEvent(new CustomEvent("megabot-workspace-logout", {
      detail: { reason: "switch-user" },
    }));
    await api.logout();
    activeChatId = null;
    document.getElementById("settingsModal")?.classList.add("hidden");
    showAppShell(false);
    await populateSwitchUsers();
  });

  const settingsBtn = document.getElementById("settingsBtn");
  if (settingsBtn) {
    const originalClick = settingsBtn.onclick;
    settingsBtn.addEventListener("click", async () => {
      const user = await api.getCurrentUser();
      if (!user) return;
      document.getElementById("accountUsername").value = user.username || "";
      document.getElementById("accountBio").value = user.bio || "";
      document.getElementById("accountAvatar").value = user.profilePicture || "";
    });
  }
}

window.megabotWorkspace = {
  getActiveChatId,
  refreshChatHistory,
  createNewChat,
};

bindWorkspaceUi();
bootstrapWorkspace();
