import type { Store } from "../db.ts";
import { createSSEHandler, type SSEHandlerConfig } from "./handler.ts";
import { AgentRegistry } from "./registry.ts";
import { ThreadManager } from "./thread-manager.ts";

/**
 * Fully assembled orchestrator.
 *
 * Bundles the agent registry, SSE handler factory, and thread manager
 * into one object that replaces the CopilotKit runtime setup in agent.ts.
 *
 * Usage (slice 3):
 *   const orchestrator = createOrchestrator({ db: store });
 *   app.post("/api/copilotkit", orchestrator.handler);
 */
export interface Orchestrator {
  registry: AgentRegistry;
  threadManager: ThreadManager;
  /** Ready-to-use Hono handler for the SSE endpoint. */
  handler: ReturnType<typeof createSSEHandler>;
}

export interface OrchestratorConfig {
  db: Store;
  /** Default agent id when none is specified in the request. */
  defaultAgentId?: string;
}

export function createOrchestrator(config: OrchestratorConfig): Orchestrator {
  const registry = new AgentRegistry();
  const threadManager = new ThreadManager(config.db);

  const handlerConfig: SSEHandlerConfig = {
    registry,
    threadManager,
    defaultAgentId: config.defaultAgentId,
  };
  const handler = createSSEHandler(handlerConfig);

  return { registry, threadManager, handler };
}

export * from "./events.ts";
export type { SSEHandlerConfig } from "./handler.ts";
export { createSSEHandler } from "./handler.ts";
export type { AgentInstance } from "./registry.ts";
// Re-export public types for consumers
export { AgentRegistry } from "./registry.ts";
export type { ThreadMessage, ThreadRecord, ThreadSummary } from "./thread-manager.ts";
export { ThreadManager } from "./thread-manager.ts";
