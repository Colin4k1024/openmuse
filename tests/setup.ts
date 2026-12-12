// Unit/API fixtures must never emit production SDK telemetry.
// Telemetry tests exercise enabled behavior in isolated child processes.
process.env.DO_NOT_TRACK = "1";
process.env.COPILOTKIT_TELEMETRY_DISABLED = "true";

// Prevent the repo root .env from leaking real model credentials into tests.
// Set BEFORE any module imports config.ts, whose module-level loadEnvFile
// never overrides existing variables. Child processes inherit this flag so
// they also skip .env and read from the settings file alone (onboarding test).
process.env.OPENFUSE_TEST = "1";
