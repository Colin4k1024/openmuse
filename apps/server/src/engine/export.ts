import type { AgentModelSettings } from "../config.ts";
import type { Store } from "../db.ts";

/**
 * Personal data export (issue #36): one JSON archive holding everything the
 * local install knows about the owner — threads and their events, memories,
 * goals, tasks, actions, notifications, monitors, digests, ideas, the agent
 * identity, and the model settings file. Credentials (OAuth tokens) and the
 * model API key are NEVER exported; the manifest says what was withheld so
 * the archive is self-describing.
 */
export interface ExportManifestEntry {
  category: string;
  reason: string;
}

export interface PersonalDataExport {
  format: "openfuse-export";
  version: 1;
  exportedAt: string;
  owner: string;
  manifest: {
    included: string[];
    excluded: ExportManifestEntry[];
  };
  data: {
    threads: unknown[];
    threadEvents: unknown[];
    memories: unknown[];
    goals: unknown[];
    tasks: unknown[];
    actions: unknown[];
    notifications: unknown[];
    monitors: unknown[];
    digests: unknown[];
    ideas: unknown[];
    agentSettings: unknown[];
    modelSettings: Omit<AgentModelSettings, "openaiApiKey">;
  };
}

export async function buildExport(
  db: Store,
  owner: string,
  settings: AgentModelSettings,
): Promise<PersonalDataExport> {
  const [
    threads,
    threadEvents,
    memories,
    goals,
    tasks,
    actions,
    notifications,
    monitors,
    digests,
    ideas,
    agentSettings,
  ] = await Promise.all([
    db.list(owner, "threads"),
    db.list(owner, "thread-events"),
    db.list(owner, "memories"),
    db.list(owner, "goals"),
    db.list(owner, "tasks"),
    db.list(owner, "actions"),
    db.list(owner, "notifications"),
    db.list(owner, "monitors"),
    db.list(owner, "digests"),
    db.list(owner, "ideas"),
    db.list(owner, "agent-settings"),
  ]);
  // The API key is stripped, never masked: an export is meant to leave the
  // machine, so even a partial credential must not travel with it.
  const { openaiApiKey: _withheld, ...safeSettings } = settings;
  const included = [
    "threads",
    "threadEvents",
    "memories",
    "goals",
    "tasks",
    "actions",
    "notifications",
    "monitors",
    "digests",
    "ideas",
    "agentSettings",
    "modelSettings",
  ];
  const excluded: ExportManifestEntry[] = [
    {
      category: "credentials",
      reason: "OAuth tokens and connection secrets are never exported; reconnect after a restore.",
    },
    ...(settings.openaiApiKey
      ? [
          {
            category: "modelSettings.openaiApiKey",
            reason: "The model API key is withheld; enter it again in Settings after restoring.",
          },
        ]
      : []),
    {
      category: "files",
      reason: "Binary file content is not part of this archive; only metadata records travel.",
    },
  ];
  return {
    format: "openfuse-export",
    version: 1,
    exportedAt: new Date().toISOString(),
    owner,
    manifest: { included, excluded },
    data: {
      threads,
      threadEvents,
      memories,
      goals,
      tasks,
      actions,
      notifications,
      monitors,
      digests,
      ideas,
      agentSettings,
      modelSettings: safeSettings,
    },
  };
}
