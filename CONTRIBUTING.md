# Contributing to Megabot Desktop Assistant

Thank you for your interest in contributing to Megabot.

## Getting Started

1. Fork the repository and clone it locally.
2. Install dependencies:
   ```bash
   npm install
   python -m pip install -r requirements.txt
   ```
3. Run the app:
   ```bash
   npm start
   ```

## Development Guidelines

- Do not commit secrets, API keys, or personal data files.
- Keep changes focused and scoped to a single concern.
- Preserve existing IPC contracts between `preload.js`, `main.js`, and the renderer.
- Run verification scripts before opening a pull request:
  ```bash
  node phase11_verify.js
  node phase15_verify.js
  ```

## Pull Requests

1. Create a feature branch from `main`.
2. Describe what changed and why.
3. Note any manual testing performed.
4. Ensure generated files (`data/`, `memory_store.json`, `document_store.json`) are not included.

## Reporting Issues

Include:

- Operating system and version
- Node.js and Python versions
- Steps to reproduce
- Expected vs actual behavior
- Relevant logs (redact secrets)

## Code of Conduct

Be respectful, constructive, and collaborative. Harassment and discrimination are not tolerated.
