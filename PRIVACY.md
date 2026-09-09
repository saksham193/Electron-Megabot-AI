# Megabot Privacy Notice

Megabot is a desktop assistant that stores normal application data locally by
default.

## Local Data

Megabot may create local workspace, chat, memory, productivity, document index,
credential, settings, OCR, cache, and log files under the Electron user-data
directory for the installed application. The release-candidate test harnesses
also support explicit temporary profile paths so production profiles are not
used during validation.

## AI Providers

Ollama mode sends prompts to the configured local Ollama endpoint. OpenAI mode
sends prompts to OpenAI only when the user explicitly configures that provider
and stores a valid API key. Extracted file text, chat history, memory snippets,
and document excerpts may be included in an AI request when required by the
selected task.

## Credentials

OpenAI API keys are stored with Electron secure storage when encryption is
available. The renderer receives only public credential state, not the API key.
Plaintext legacy key migration is fail-closed: plaintext settings are removed
only after encrypted storage is verified.

## Files, Voice, and OCR

File selection and document ingestion require explicit user action or trusted
test harness tokens. Voice features require microphone permission; the packaged
smoke tests disable microphone access. Image-only PDF OCR is optional unless a
packaged converter is intentionally included with the release.

## Deletion and Uninstall

Normal uninstall preserves user data to support reinstall and upgrade recovery.
Complete local-data removal is an explicit in-app account/workspace deletion or
manual profile deletion action, not an automatic side effect of uninstall.

## Updates

Automatic updates are disabled for this release candidate. Updates are manual
until a real update service, signing process, and distribution policy are
configured.
