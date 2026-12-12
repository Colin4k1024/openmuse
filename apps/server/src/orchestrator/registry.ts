import type { BaseEvent, RunAgentInput } from "@ag-ui/core";
import type { Observable } from "rxjs";

/**
 * An agent instance that can be registered in the orchestrator.
 *
 * Matches the contract from arch-design §4.2:
 * - `agentId`: unique identifier for routing
 * - `run(input)`: execute the agent and emit AG-UI events
 * - `clone()`: optional factory for fresh instances (stateful agents)
 */
export interface AgentInstance {
  readonly agentId: string;
  run(input: RunAgentInput): Observable<BaseEvent>;
  clone?(): AgentInstance;
}

/**
 * Registry of agent instances keyed by agent ID.
 *
 * The orchestrator resolves incoming requests to the right agent via
 * `resolve(agentId)`. A `"default"` agent is always expected.
 */
export class AgentRegistry {
  readonly #agents = new Map<string, AgentInstance>();

  /** Register an agent. Overwrites any existing entry with the same id. */
  register(agent: AgentInstance): void {
    this.#agents.set(agent.agentId, agent);
  }

  /** Look up an agent by id. Returns undefined if not found. */
  resolve(agentId: string): AgentInstance | undefined {
    return this.#agents.get(agentId);
  }

  /** List all registered agent ids. */
  list(): string[] {
    return [...this.#agents.keys()];
  }
}
