/**
 * @openfuse/mobile stores — de-CopilotKit-ized state management.
 *
 * Replaces all @copilotkit/react-native dependencies with self-contained
 * stores that communicate with the server's AG-UI SSE endpoint at
 * /api/copilotkit and HTTP endpoints for thread management.
 */

// AG-UI types and parser
export type {
  AgUiEvent,
  AgUiEventType,
  Message,
  ToolCall,
  ToolMessage,
  ThreadSummary,
  RunAgentInput,
} from "./ag-ui-types";
export { hasToolCalls, isToolMessage } from "./ag-ui-types";

// Chat store — replaces useAgent + useCopilotKit
export {
  ChatStoreProvider,
  useChatAgent,
  useChatCopilotKit,
} from "./chat-store";
export type { ChatAgent, CopilotKitHandle, CopilotKitErrorEvent } from "./chat-store";

// Threads store — replaces useThreads
export {
  ThreadsStoreProvider,
  useThreadsStore,
  useThreadsApi,
} from "./threads-store";
export type { ThreadsHandle, ThreadInfo } from "./threads-store";

// Tool render registry — replaces useRenderTool + useRenderToolCall
export {
  ToolRenderRegistryProvider,
  useRenderTool,
  useRenderToolCall,
} from "./tool-render-registry";
export type { ToolRenderer, ToolRenderProps } from "./tool-render-registry";

// SSE client (for advanced use)
export { connectSSE } from "./sse-client";
export type { SSERequest, SSECallbacks, SSEClient } from "./sse-client";

// AG-UI event parser (for testing)
export {
  parseSSELines,
  parseSSEEvent,
  applyEvent,
  createMessageAccumulator,
} from "./ag-ui-parser";
export type { MessageAccumulatorState } from "./ag-ui-parser";