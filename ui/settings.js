function getSettingsElements() {
  return {
    settingsBtn: document.getElementById("settingsBtn"),
    settingsModal: document.getElementById("settingsModal"),
    closeSettings: document.getElementById("closeSettings"),
    saveSettings: document.getElementById("saveSettings"),
    useOllama: document.getElementById("useOllama"),
    autoReadResponses: document.getElementById("autoReadResponses"),
    wakeWordEnabled: document.getElementById("wakeWordEnabled"),
    ollamaModel: document.getElementById("ollamaModel"),
    apiKeyInput: document.getElementById("apiKeyInput"),
    apiKeyStatus: document.getElementById("apiKeyStatus"),
    clearApiKeyBtn: document.getElementById("clearApiKeyBtn"),
    logoIcon: document.getElementById("logoIcon"),
  };
}

function clearOpenAIKeyInput() {
  const input = document.getElementById("apiKeyInput");
  if (input) input.value = "";
}

function updateOpenAIKeyStatus(settings) {
  const status = document.getElementById("apiKeyStatus");
  if (!status) return;

  if (!settings?.secureStorageAvailable) {
    status.textContent = "Secure credential storage unavailable.";
    return;
  }

  status.textContent = settings?.hasOpenAIKey
    ? "API key configured."
    : "API key not configured.";
}

async function loadSettings() {
  if (!window.settings) return null;

  const elements = getSettingsElements();
  const settings = await window.settings.getPublicSettings();

  if (elements.useOllama) elements.useOllama.checked = Boolean(settings.use_ollama);
  if (elements.autoReadResponses) elements.autoReadResponses.checked = Boolean(settings.auto_read_responses);
  if (elements.wakeWordEnabled) elements.wakeWordEnabled.checked = Boolean(settings.wake_word_enabled);
  if (elements.ollamaModel) elements.ollamaModel.value = settings.ollama_model || "llama3.2:3b";
  clearOpenAIKeyInput();
  updateOpenAIKeyStatus(settings);

  return settings;
}

function closeSettingsModal() {
  const modal = document.getElementById("settingsModal");
  clearOpenAIKeyInput();
  modal?.classList.add("hidden");
}

async function saveSettings() {
  if (!window.settings) return;

  const elements = getSettingsElements();
  const preferenceResult = await window.settings.updatePreferences({
    use_ollama: Boolean(elements.useOllama?.checked),
    ollama_model: elements.ollamaModel?.value?.trim() || "llama3.2:3b",
    auto_read_responses: Boolean(elements.autoReadResponses?.checked),
    wake_word_enabled: Boolean(elements.wakeWordEnabled?.checked),
  });

  if (preferenceResult?.error) {
    alert("Settings could not be saved.");
    return;
  }

  let finalSettings = preferenceResult.settings;
  const enteredKey = elements.apiKeyInput?.value?.trim() || "";
  if (enteredKey) {
    const keyResult = await window.settings.setOpenAIKey({ apiKey: enteredKey });
    clearOpenAIKeyInput();

    if (keyResult?.error) {
      updateOpenAIKeyStatus(finalSettings);
      alert("OpenAI API key could not be saved.");
      return;
    }

    finalSettings = keyResult.settings || finalSettings;
  }

  clearOpenAIKeyInput();
  updateOpenAIKeyStatus(finalSettings);
  window.dispatchEvent(new CustomEvent("megabot-settings-saved", {
    detail: finalSettings,
  }));

  closeSettingsModal();
  alert("Settings saved!");
}

function bindSettingsUi() {
  const elements = getSettingsElements();

  elements.settingsBtn?.addEventListener("click", async () => {
    await loadSettings();
    elements.settingsModal?.classList.remove("hidden");
  });

  elements.closeSettings?.addEventListener("click", () => {
    closeSettingsModal();
  });

  elements.saveSettings?.addEventListener("click", () => {
    saveSettings();
  });

  elements.clearApiKeyBtn?.addEventListener("click", async () => {
    if (!window.settings) return;
    const result = await window.settings.clearOpenAIKey();
    clearOpenAIKeyInput();
    if (result?.error) {
      alert("OpenAI API key could not be cleared.");
      return;
    }
    updateOpenAIKeyStatus(result.settings || { hasOpenAIKey: false, secureStorageAvailable: true });
  });

  elements.useOllama?.addEventListener("change", () => {
    clearOpenAIKeyInput();
  });

  window.addEventListener("click", (event) => {
    if (event.target === elements.settingsModal) {
      closeSettingsModal();
    }
  });

  elements.logoIcon?.addEventListener("click", () => {
    const svg = elements.logoIcon.querySelector("svg");
    if (!svg) return;

    svg.style.transition = "transform 0.6s cubic-bezier(0.68, -0.55, 0.27, 1.55)";
    svg.style.transform = "rotate(360deg) scale(1.2)";

    const eyes = elements.logoIcon.querySelectorAll(".eye-left, .eye-right");
    eyes.forEach((eye) => {
      eye.style.fill = "#ff5252";
    });

    setTimeout(() => {
      svg.style.transform = "rotate(0deg) scale(1)";
      eyes.forEach((eye) => {
        eye.style.fill = "#00e5ff";
      });
    }, 600);
  });
}

bindSettingsUi();
