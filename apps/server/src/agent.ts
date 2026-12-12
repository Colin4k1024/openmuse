import "./config.ts";
import { HttpAgent } from "@ag-ui/client";
import type { Auth } from "./auth.ts";
import type { Config } from "./config.ts";
import { ConversationAgent } from "./engine/conversation.ts";
import type { AgentService } from "./engine/service.ts";
import { createJevAdapter, type JevAdapter } from "./jev/adapter.ts";
import { createOrchestrator } from "./orchestrator/index.ts";

export function agentConfigured(config: Config) {
  return (
    config.agentBackend === "sample" ||
    (config.agentBackend === "agui"
      ? Boolean(config.agentUrl)
      : Boolean(
          config.model &&
            (process.env.OPENAI_API_KEY ||
              process.env.ANTHROPIC_API_KEY ||
              process.env.GOOGLE_API_KEY),
        ))
  );
}

export function makeRuntime(config: Config, service: AgentService, auth: Auth) {
  let orchestrator: ReturnType<typeof createOrchestrator> | undefined;
  const getOrchestrator = () => (orchestrator ??= createOrchestrator({ db: service.db }));
  let jevAdapter: JevAdapter | undefined;
  const sharedJevAdapter = () => (jevAdapter ??= createJevAdapter(config));

  const registerAgent = (owner: string) => {
    const o = getOrchestrator();
    const agentInstance = new ConversationAgent(config, service, owner, sharedJevAdapter());
    o.registry.register(agentInstance as any);
    return agentInstance;
  };

  const handler = async (c: any) => {
    const o = getOrchestrator();
    return o.handler(c);
  };

  return {
    handler,
    registerAgent,
    get registry() {
      return getOrchestrator().registry;
    },
    get threadManager() {
      return getOrchestrator().threadManager;
    },
  };
}
