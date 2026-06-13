# Changelog

All notable changes to Megabot Desktop Assistant are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-06-13

### Added

- **Foundation** — Electron desktop shell with IPC-based service architecture.
- **Phase 9C** — Wake word detection (Vosk-based).
- **Phase 10A / 10B** — Reliability improvements: request IDs, timeouts, service health.
- **Phase 12** — File Assistant for PDF, DOCX, TXT, MD, XLSX, and PPTX.
- **Phase 13** — Desktop Automation with allowlist-based safe actions.
- **Phase 13A / 13A.1** — Discovery Layer for applications, files, and folders.
- **Phase 14** — Productivity Layer: tasks, notes, reminders, and daily planner.
- **Phase 15** — User Workspace: login, profiles, multi-user support, chat history.
- **Phase 11** — Persistent user memory: preferences, personal facts, workflow settings.
- Voice commands, speech recognition, and text-to-speech.
- Ollama and OpenAI multi-backend AI support.
- Document search and PDF ingestion pipeline.

### Security

- User-scoped memory and workspace isolation.
- Sensitive credential rejection in memory storage.
- Allowlist-based desktop automation (no arbitrary shell execution).

[1.0.0]: https://github.com/<your-username>/Megabot-Desktop-Assistant/releases/tag/v1.0.0
