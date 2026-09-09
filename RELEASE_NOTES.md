# Megabot v1.0.0

## Production Release

Megabot v1.0.0 is the production Windows desktop release.

### Included

- Electron desktop application
- Local Ollama AI backend with first-run `llama3.2:3b`
- Document/PDF processing and OCR support
- Speech/STT and text-to-speech
- Conversation and history functionality
- Packaged Python workers
- Production installer verification and security hardening

### Verification

The production installer was verified through clean installation, application
launch smoke testing, packaged-worker presence, repair, post-repair launch,
uninstall, shortcut cleanup, profile preservation, and process cleanup.

### Windows Installer

`Megabot-1.0.0-x64-Setup.exe`

SHA-256: `BEE982A6BEBEB4F7F957C119BAB171DA005E401E269CC73CA7C11D0F804CD4DC`

### Important Windows Notice

This release uses an unsigned Windows installer. Windows may display an
unknown-publisher or SmartScreen warning during installation.
