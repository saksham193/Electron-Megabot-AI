# Megabot v1.0.0 Production Packaging Audit

## Packaging design

- Windows target: NSIS x64, per-user installation.
- Application archive: `asar: false` by design. Python worker executables,
  the shared Vosk model, and Poppler/OCR binaries are accessed as external
  packaged resources through `process.resourcesPath`.
- OCR: the complete `ocr/` runtime directory is packaged at `resources/bin`.
- Python workers and the shared Vosk model are generated into `release-input/`
  and packaged at `resources/workers`; generated output is not source control.

## Production artifact

- Installer: `Megabot-1.0.0-x64-Setup.exe`
- SHA-256: `BEE982A6BEBEB4F7F957C119BAB171DA005E401E269CC73CA7C11D0F804CD4DC`
- Signing: intentionally unsigned; no signing certificate is configured.
- Git distribution: installer is a GitHub Release asset and is excluded from
  normal Git history.

## Security checks

- Packaging filters exclude virtual environments, user data, credentials,
  certificates, logs, temporary files, and generated release output.
- The installer was independently installed and verified, including workers,
  OCR, voice, TTS, documents, repair, and uninstall behavior.
