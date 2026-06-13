# Megabot Desktop Assistant

Megabot is a privacy-conscious, AI-powered desktop assistant built with Electron. It combines voice control, multi-user workspaces, persistent memory, file assistance, desktop automation, and productivity tools in a single local-first application.

Megabot routes every request through a structured pipeline — automation and local tools are tried first, then memory and document context enrich AI responses when needed.

---

## Features

### Voice Assistant

- Voice commands via local speech recognition (Vosk)
- Push-to-talk and continuous listening modes
- Wake word detection (Phase 9C)
- Text-to-speech for spoken responses

### AI

- **Ollama** integration for local models (default)
- **OpenAI** integration as an optional cloud backend
- Multi-backend support with runtime switching in settings
- Document-grounded answers from uploaded PDFs

### File Assistant

Search, open, read, and summarize files across common formats:

- PDF
- DOCX
- TXT
- MD
- XLSX
- PPTX

### Desktop Automation

Safe, allowlist-based automation:

- Open applications (Chrome, VS Code, Notepad, Calculator, and more)
- Open folders (Desktop, Documents, Downloads, Projects)
- Open websites
- Google Search
- Create folders in approved locations

### Discovery Layer

- Application discovery from Start Menu, Desktop, and Program Files
- File discovery across user directories
- Folder resolution from natural language

### Productivity

- Tasks (add, complete, remove, list)
- Notes and meeting notes
- Reminders with due times
- Daily planner and productivity summary
- Study plan generation

### Workspace

- User login and account creation
- Profiles (username, bio, avatar)
- Per-user chat history
- Multi-user support with full data isolation

### Memory

- Persistent, per-user memory across sessions
- **Preferences** — favorite language, music, AI model
- **Personal facts** — college, department, career goals
- **Workflow preferences** — preferred editor, backend, answer style
- Remember / recall / update / forget commands
- Sensitive credential rejection
- Memory context injected into AI conversations

---

## Architecture

Megabot processes user messages in a fixed order. Local handlers short-circuit before AI when they can answer directly.

```text
Desktop Automation
        ↓
File Assistant
        ↓
Productivity
        ↓
Memory Command Handler
        ↓
Memory Retrieval (context injection)
        ↓
Document Search
        ↓
AI Backend (Ollama / OpenAI)
```

**Key design principles:**

- Main process owns services; renderer communicates via IPC (`preload.js`)
- Long-running Python subprocesses handle speech, TTS, documents, and legacy semantic memory
- User data lives in `data/workspace.sqlite` and per-user JSON stores
- No arbitrary shell execution — automation uses an explicit allowlist

---

## Project Roadmap

### Completed

| Phase | Description |
|-------|-------------|
| Foundation | Electron shell, IPC, AI backends |
| Phase 9C | Wake word detection |
| Phase 10A / 10B | Reliability and service health |
| Phase 12 | File Assistant |
| Phase 13 | Desktop Automation |
| Phase 13A / 13A.1 | Discovery Layer |
| Phase 14 | Productivity Layer |
| Phase 15 | User Workspace Layer |
| Phase 11 | Persistent Memory |

### Planned

| Phase | Description |
|-------|-------------|
| Phase 17 | Vision + OCR |
| Phase 18 | Knowledge Base |
| Phase 16 | Agentic Assistant |

---

## Installation

### Requirements

| Dependency | Purpose |
|------------|---------|
| [Node.js](https://nodejs.org/) 18+ | Electron runtime |
| [Python](https://www.python.org/) 3.9+ | Speech, TTS, document, and legacy memory services |
| [Ollama](https://ollama.com/) | Local AI backend (recommended) |

### Setup

1. **Clone the repository**

   ```bash
   git clone https://github.com/<your-username>/Megabot-Desktop-Assistant.git
   cd Megabot-Desktop-Assistant
   ```

2. **Install Node dependencies**

   ```bash
   npm install
   ```

3. **Set up Python environment**

   ```bash
   python -m venv .venv
   # Windows
   .venv\Scripts\activate
   # macOS / Linux
   source .venv/bin/activate

   pip install -r requirements.txt
   ```

4. **Install and pull an Ollama model** (if using local AI)

   ```bash
   ollama pull llama3.2:3b
   ```

5. **Optional: configure OpenAI**

   ```bash
   cp .env.example .env
   # Edit .env and set OPENAI_API_KEY=sk-...
   ```

   You can also enter your API key in the in-app Settings panel.

6. **Vosk speech model** — included at `services/vosk_models/vosk-model-small-en-us-0.15/`. No extra download required for basic speech recognition.

---

## Running Megabot

```bash
npm start
```

On first launch:

1. Create an account or sign in with the default user (`default` / `default123`).
2. Choose your AI backend in Settings (Ollama or OpenAI).
3. Start chatting via text or the microphone button.

### Verification scripts

```bash
node phase11_verify.js   # Memory layer
node phase15_verify.js   # Workspace layer
```

---

## Screenshots

<!-- Add screenshots after first public release -->
| Screen | Description |
|--------|-------------|
| _Coming soon_ | Main chat interface |
| _Coming soon_ | Login and workspace sidebar |
| _Coming soon_ | Settings panel |

---

## Security

Megabot is designed with safety and isolation in mind:

| Control | Implementation |
|---------|----------------|
| No arbitrary command execution | Desktop automation uses an explicit allowlist of apps, folders, and URLs |
| Memory isolation | Memories are scoped per `user_id` in SQLite |
| User isolation | Chats, tasks, notes, and reminders are per-user |
| Credential protection | Memory system rejects passwords, API keys, tokens, and financial data |
| Local-first option | Ollama runs entirely on your machine with no cloud dependency |

**Never commit** `.env`, `memory_store.json`, `document_store.json`, or `data/workspace.sqlite` — these contain secrets or personal data.

---

## Project Structure

```text
Megabot-Desktop-Assistant/
├── main.js                 # Electron main process, IPC handlers, query-ai pipeline
├── preload.js              # Renderer-safe IPC bridge
├── package.json            # Node dependencies and scripts
├── requirements.txt        # Python dependencies for subprocess services
│
├── services/               # Backend logic
│   ├── workspaceDb.js      # SQLite schema and persistence
│   ├── workspaceService.js # Users, login, chat history
│   ├── memoryService.js    # Per-user persistent memory (Phase 11)
│   ├── productivityAssistant.js
│   ├── fileAssistant.js
│   ├── desktopAutomation.js
│   ├── automationRegistry.js / automationExecutor.js
│   ├── appDiscovery.js / fileDiscovery.js
│   ├── ollamaService.js / ollamaManager.js
│   ├── speechBridge.js / vosk_service.py
│   ├── wakeWordService.js / wake_word_service.py
│   ├── documentBridge.js / documentService.py
│   ├── memoryBridge.js / memoryService.py  # Legacy semantic memory (Phase 18)
│   └── vosk_models/        # Bundled Vosk speech model
│
├── ui/                     # Renderer (HTML, CSS, JS)
│   ├── index.html
│   ├── renderer.js         # Chat UI and message flow
│   ├── workspace.js        # Login, profiles, chat history sidebar
│   └── assets/             # Icons, Font Awesome
│
├── data/                   # Runtime data (gitignored)
│   ├── workspace.sqlite    # Users, chats, memories
│   └── users/{userId}/     # Per-user productivity JSON
│
├── phase*_verify.js        # Automated phase verification scripts
├── .env.example            # Environment variable template
├── LICENSE                 # MIT License
├── CONTRIBUTING.md
└── CHANGELOG.md
```

---

## License

This project is licensed under the [MIT License](LICENSE).

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and pull request guidelines.
