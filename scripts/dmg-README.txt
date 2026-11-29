OpenFuse 0.1.0 (macOS, Apple Silicon)
=====================================

Install: drag OpenFuse into the Applications folder shortcut, then launch
OpenFuse from Applications — a desktop window opens with your assistant.

Configure the bot
Open the app, go to Apps (top right) → settings:
- Reply language: the language your assistant answers in (Auto mirrors you).
- Assistant model: any OpenAI-compatible endpoint works, including a local
  one (leave empty for the guided sample assistant). Saving restarts the
  assistant automatically.

Everything runs on this Mac
- API server at 127.0.0.1:8787 and the app UI in the desktop window; no
  accounts, no cloud: conversation threads persist locally
  (THREADS_BACKEND=local).
- A self-contained Node.js runtime and all dependencies ship inside the
  app. First launch may take a few seconds while the local database is
  created.

Data location
~/Library/Application Support/OpenFuse
Delete that folder to reset all local data.

Optional extras (not included)
- The browser worker and Linux computer run separately via Docker; see the
  repository's docs. The app works without them.
- Cloud thread storage: set CPK_INTELLIGENCE_API_KEY in
  ~/Library/Application Support/OpenFuse/.env and restart.

Telemetry note: the embedded CopilotKit SDK sends runtime telemetry by
default; opt out by adding COPILOTKIT_TELEMETRY_DISABLED=true (or
DO_NOT_TRACK=1) to that .env file.

Uninstall: delete OpenFuse.app and ~/Library/Application Support/OpenFuse.
