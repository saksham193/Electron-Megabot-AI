# Megabot Third-Party Runtime Notices

## Electron and npm runtime

Megabot bundles Electron 43.1.1 (MIT) and its Chromium and Node.js components.
Runtime npm dependency metadata is retained in `package-lock.json`.

## Python workers

Production workers are generated from Megabot Python sources with PyInstaller
(GPLv2-or-later with the PyInstaller bootloader exception). Runtime components
include pypdf (BSD-3-Clause), Vosk, NumPy, sounddevice, pyttsx3, pywin32, and
comtypes as recorded in `python-requirements-runtime.txt`.

## OCR runtime

The `ocr/` directory contains the Poppler `pdftoppm` runtime and its required
redistributable DLLs. It is packaged unchanged at `resources/bin` for scanned
PDF conversion. Applicable upstream notices remain with the distributed
runtime components.

## Installer tooling

electron-builder 26.15.3 and NSIS are build tooling. Electron-builder is MIT
licensed; NSIS carries its upstream zlib/libpng-style license terms.
