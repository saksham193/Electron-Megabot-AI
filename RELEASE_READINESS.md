# Megabot v1.0.0 Release Readiness

## Release status

**PRODUCTION RELEASE VERIFIED.** The Windows x64 installer was independently
installed and tested successfully.

## Verified scope

- Electron 43.1.1 with embedded Node 24.18.0
- Ollama chat using `llama3.2:3b`
- PDF upload, summary, questions, context, and history
- Packaged Poppler/OCR runtime
- Voice/STT, TTS, and voice-plus-PDF workflow
- Chat history and external application commands
- Clean install, repair, launch, uninstall, shortcut cleanup, profile
  preservation, and process cleanup

## Packaging and security

- `asar: false` is intentional. Packaged Python workers, the Vosk model, and
  Poppler/OCR assets are accessed through `process.resourcesPath`.
- The installer is intentionally unsigned because no code-signing certificate
  is configured. Windows may show an unknown-publisher or SmartScreen warning.
- The package audit found no bundled credentials, user data, virtual
  environments, or development paths.

## Release artifact

- Installer: `Megabot-1.0.0-x64-Setup.exe`
- SHA-256: `BEE982A6BEBEB4F7F957C119BAB171DA005E401E269CC73CA7C11D0F804CD4DC`
- Distribution: GitHub Release asset; never normal Git history.
