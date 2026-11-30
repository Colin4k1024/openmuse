OpenFuse 0.1.0 (macOS)
======================

Install: drag OpenFuse into the Applications folder shortcut, then launch
OpenFuse from Applications — a desktop window opens with your assistant.

First launch and Gatekeeper
This build is ad-hoc signed (no Apple Developer certificate), so on first
launch macOS may warn that the app is from an unidentified developer or
refuse to open it. To open it anyway: right-click OpenFuse in Applications
and choose Open, or run once in Terminal:
  xattr -dr com.apple.quarantine /Applications/OpenFuse.app

Configure the bot
Open the app, go to Apps (top right) → settings:
- Reply language: the language your assistant answers in (Auto mirrors you).
- Assistant model: any OpenAI-compatible endpoint works, including a local
  one (leave empty for the guided sample assistant). Saving restarts the
  assistant automatically and the new model applies within seconds.

Everything runs on this Mac
- API server at 127.0.0.1:8787 and the app UI in the desktop window; no
  accounts, no cloud: conversation threads persist locally
  (THREADS_BACKEND=local).
- The server runs on the app's own Electron runtime (in Node mode) with all
  dependencies bundled; nothing else needs to be installed. First launch
  may take a few seconds while the local database is created.

Data location
~/Library/Application Support/openfuse-desktop
Delete that folder to reset all local data.

Optional extras (not included)
- The browser worker and Linux computer run separately via Docker; see the
  repository's docs. The app works without them.
- Cloud thread storage: set CPK_INTELLIGENCE_API_KEY in
  ~/Library/Application Support/openfuse-desktop/.env and restart.

Telemetry note: the desktop build opts out of the embedded CopilotKit SDK
telemetry for you — the server is always started with
COPILOTKIT_TELEMETRY_DISABLED=true and DO_NOT_TRACK=1.

Uninstall: delete OpenFuse.app and ~/Library/Application Support/openfuse-desktop.
