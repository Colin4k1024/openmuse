/**
 * Chat Store — replaces useAgent + useCopilotKit hooks from @copilotkit/react-native.
 *
 * Manages conversation messages, SSE agent communication, and agent lifecycle.
 * Four UI states are always surfaced: loading / empty / error / success.
 *
 * Key design decisions (YAGNI):
 * - Single active run at a time (agent lock enforced)
 * - Messages are the source of truth; no separate "thread" state
 * - SSE connection is transient (per-run), not persistent
 */

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { AgUiEvent, Message } from "./ag-ui-types";
import { applyEvent, createMessageAccumulator, type MessageAccumulatorState } from "./ag-ui-parser";
import { connectSSE, type SSEClient, type SSECallbacks } from "./sse-client";

// ── Public Types ─────────────────────────────────────────────────────────

export interface ChatAgent {
  /** Current messages in the conversation. */
  messages: Message[];
  /** Whether the agent is currently processing a run. */
  isRunning: boolean;
  /** Whether the agent store has been initialised and is ready. */
  isReady: boolean;
  /** Replace all messages (used when loading history from a non-SSE source). */
  setMessages: (messages: Message[]) => void;
  /** Append a user message to the conversation. */
  addMessage: (message: Message) => void;
  /** Subscribe to message changes. Returns an unsubscribe function. */
  subscribe: (listener: { onMessagesChanged: (params: { messages: Message[] }) => void }) => ChatSubscription;
  /** Detach from an active run (cleanup). */
  detachActiveRun: () => Promise<void>;
}

export interface CopilotKitHandle {
  /** Open an SSE connection to load thread history and replay events. */
  connectAgent: (params: { agent: ChatAgent }) => Promise<void>;
  /** Send messages to the agent and stream the response. */
  runAgent: (params: { agent: ChatAgent }) => Promise<void>;
  /** Stop the currently running agent. */
  stopAgent: (params: { agent: ChatAgent }) => Promise<void>;
  /** Subscribe to error events from the SSE transport. */
  subscribe: (listener: { onError: (event: CopilotKitErrorEvent) => void }) => CopilotKitSubscription;
}

export interface CopilotKitErrorEvent {
  error: unknown;
  code?: string;
  context?: { agentId?: string };
}

type ChatMessagesListener = (params: { messages: Message[] }) => void;
type ChatSubscription = { unsubscribe: () => void };
type CopilotKitErrorListener = (event: CopilotKitErrorEvent) => void;
type CopilotKitSubscription = { unsubscribe: () => void };

// ── Internal State ───────────────────────────────────────────────────────

interface ChatStoreState {
  agentId: string;
  threadId: string;
  token: string;
  runtimeUrl: string;
  accumulator: MessageAccumulatorState;
  isRunning: boolean;
  sseClient: SSEClient | null;
  listeners: Set<ChatMessagesListener>;
  errorListeners: Set<CopilotKitErrorListener>;
}

// ── Context ──────────────────────────────────────────────────────────────

interface ChatStoreContextValue {
  useAgent: (params: { agentId: string; threadId: string }) => { agent: ChatAgent; isReady: boolean };
  useCopilotKit: () => { copilotkit: CopilotKitHandle };
  /** Configure the store for a specific token/runtimeUrl. Must be called before use. */
  configure: (config: { token: string; runtimeUrl: string }) => void;
}

const ChatStoreContext = createContext<ChatStoreContextValue | null>(null);

// ── Provider ─────────────────────────────────────────────────────────────

export function ChatStoreProvider({
  token,
  runtimeUrl,
  children,
}: {
  token: string;
  runtimeUrl: string;
  children: ReactNode;
}) {
  // Each agent instance gets its own state slot keyed by agentId
  const storesRef = useRef(new Map<string, ChatStoreState>());
  const globalErrorListenersRef = useRef(new Set<CopilotKitErrorListener>());
  const configRef = useRef({ token, runtimeUrl });

  // Keep config up to date
  configRef.current = { token, runtimeUrl };

  const configure = useCallback((config: { token: string; runtimeUrl: string }) => {
    configRef.current = config;
  }, []);

  function getOrCreateStore(agentId: string, threadId: string): ChatStoreState {
    const key = `${agentId}:${threadId}`;
    const existing = storesRef.current.get(key);
    if (existing) return existing;

    const store: ChatStoreState = {
      agentId,
      threadId,
      token: configRef.current.token,
      runtimeUrl: configRef.current.runtimeUrl,
      accumulator: createMessageAccumulator(),
      isRunning: false,
      sseClient: null,
      listeners: new Set(),
      errorListeners: new Set(),
    };
    storesRef.current.set(key, store);
    return store;
  }

  function notifyListeners(store: ChatStoreState) {
    const snapshot = store.accumulator.messages;
    for (const listener of store.listeners) {
      try { listener({ messages: snapshot }); } catch { /* isolate listener errors */ }
    }
  }

  function notifyError(store: ChatStoreState, event: CopilotKitErrorEvent) {
    for (const listener of store.errorListeners) {
      try { listener(event); } catch { /* isolate */ }
    }
    for (const listener of globalErrorListenersRef.current) {
      try { listener(event); } catch { /* isolate */ }
    }
  }

  const useAgentFn = useCallback(
    (params: { agentId: string; threadId: string }) => {
      const agentId = params.agentId;
      const threadId = params.threadId;
      const storeRef = useRef<ChatStoreState | null>(null);
      if (!storeRef.current) {
        storeRef.current = getOrCreateStore(agentId, threadId);
      }
      const store = storeRef.current;
      const [, forceRender] = useState(0);
      const listenerRef = useRef<ChatMessagesListener | null>(null);

      // Subscribe to message changes for reactivity
      useEffect(() => {
        const listener: ChatMessagesListener = () => forceRender((n) => n + 1);
        listenerRef.current = listener;
        store.listeners.add(listener);
        return () => {
          store.listeners.delete(listener);
        };
      }, [store]);

      const agent: ChatAgent = {
        get messages() {
          return store.accumulator.messages;
        },
        get isRunning() {
          return store.isRunning;
        },
        isReady: true,

        setMessages: useCallback(
          (messages: Message[]) => {
            store.accumulator.messages = messages;
            notifyListeners(store);
          },
          [store],
        ),

        addMessage: useCallback(
          (message: Message) => {
            store.accumulator.messages = [...store.accumulator.messages, message];
            notifyListeners(store);
          },
          [store],
        ),

        subscribe: useCallback(
          (listener: { onMessagesChanged: (params: { messages: Message[] }) => void }) => {
            const fn = listener.onMessagesChanged;
            store.listeners.add(fn);
            return {
              unsubscribe: () => {
                store.listeners.delete(fn);
              },
            };
          },
          [store],
        ),

        detachActiveRun: useCallback(async () => {
          if (store.sseClient) {
            store.sseClient.abort();
            store.sseClient = null;
          }
          store.isRunning = false;
          notifyListeners(store);
        }, [store]),
      };

      return { agent, isReady: true };
    },
    [], // stable — stores are created lazily and cached
  );

  const useCopilotKitFn = useCallback(() => {
    const handlersRef = useRef(new Map<string, { agent: ChatAgent; store: ChatStoreState }>());

    // Extract agentId from the agent's identity (derived from the agentId pattern)
    function resolveAgent(agent: ChatAgent): { store: ChatStoreState } | null {
      // Walk all stores to find the one that owns this agent
      for (const [, s] of storesRef.current) {
        // Compare by message array identity (same store)
        if (s.accumulator.messages === agent.messages) {
          return { store: s };
        }
      }
      return null;
    }

    const copilotkit: CopilotKitHandle = {
      connectAgent: useCallback(async ({ agent }: { agent: ChatAgent }) => {
        const resolved = resolveAgent(agent);
        if (!resolved) throw new Error("Agent not found in store");
        const store = resolved.store;

        // Send current messages to replay history
        // The server's orchestrator will process the existing messages
        // and stream back the conversation state via AG-UI events.
        await new Promise<void>((resolve, reject) => {
          const callbacks: SSECallbacks = {
            onEvent: (event: AgUiEvent) => {
              store.accumulator = applyEvent(store.accumulator, event);
              notifyListeners(store);
            },
            onError: (error) => {
              notifyError(store, {
                error,
                code: "agent_run_error_event",
                context: { agentId: store.agentId },
              });
              reject(error);
            },
            onComplete: () => {
              store.isRunning = false;
              store.sseClient = null;
              notifyListeners(store);
              resolve();
            },
          };

          const client = connectSSE(
            configRef.current.runtimeUrl,
            {
              threadId: store.threadId,
              messages: store.accumulator.messages,
              agentId: store.agentId.replace(/^openfuse-/, ""),
            },
            { Authorization: `Bearer ${configRef.current.token}` },
            callbacks,
          );
          store.sseClient = client;
        });
      }, []),

      runAgent: useCallback(async ({ agent }: { agent: ChatAgent }) => {
        const resolved = resolveAgent(agent);
        if (!resolved) throw new Error("Agent not found in store");
        const store = resolved.store;

        store.isRunning = true;
        notifyListeners(store);

        // Reset accumulator for the new run but keep existing messages
        const existingMessages = [...store.accumulator.messages];
        store.accumulator = createMessageAccumulator();
        store.accumulator.messages = existingMessages;

        await new Promise<void>((resolve, reject) => {
          const callbacks: SSECallbacks = {
            onEvent: (event: AgUiEvent) => {
              store.accumulator = applyEvent(store.accumulator, event);
              notifyListeners(store);
            },
            onError: (error) => {
              store.isRunning = false;
              store.sseClient = null;
              notifyError(store, {
                error,
                code: "agent_run_failed",
                context: { agentId: store.agentId },
              });
              notifyListeners(store);
              reject(error);
            },
            onComplete: () => {
              store.isRunning = false;
              store.sseClient = null;
              notifyListeners(store);
              resolve();
            },
          };

          const client = connectSSE(
            configRef.current.runtimeUrl,
            {
              threadId: store.threadId,
              messages: store.accumulator.messages,
              agentId: store.agentId.replace(/^openfuse-/, ""),
            },
            { Authorization: `Bearer ${configRef.current.token}` },
            callbacks,
          );
          store.sseClient = client;
        });
      }, []),

      stopAgent: useCallback(async ({ agent }: { agent: ChatAgent }) => {
        const resolved = resolveAgent(agent);
        if (!resolved) return;
        const store = resolved.store;
        if (store.sseClient) {
          store.sseClient.abort();
          store.sseClient = null;
        }
        store.isRunning = false;
        notifyListeners(store);
      }, []),

      subscribe: useCallback(
        (listener: { onError: (event: CopilotKitErrorEvent) => void }) => {
          const fn = listener.onError;
          // Add to all stores' error listeners (agentId filtering is done at call site)
          globalErrorListenersRef.current.add(fn);
          return {
            unsubscribe: () => {
              globalErrorListenersRef.current.delete(fn);
            },
          };
        },
        [],
      ),
    };

    return { copilotkit };
  }, []);

  return (
    <ChatStoreContext.Provider value={{ useAgent: useAgentFn, useCopilotKit: useCopilotKitFn, configure }}>
      {children}
    </ChatStoreContext.Provider>
  );
}

// ── Hooks ────────────────────────────────────────────────────────────────

export function useChatAgent(params: { agentId: string; threadId: string }) {
  const ctx = useContext(ChatStoreContext);
  if (!ctx) throw new Error("useChatAgent must be used within ChatStoreProvider");
  return ctx.useAgent(params);
}

export function useChatCopilotKit() {
  const ctx = useContext(ChatStoreContext);
  if (!ctx) throw new Error("useChatCopilotKit must be used within ChatStoreProvider");
  return ctx.useCopilotKit();
}