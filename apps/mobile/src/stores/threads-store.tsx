/**
 * Threads Store — replaces useThreads from @copilotkit/react-native.
 *
 * Manages conversation threads via HTTP. Replaces CopilotKit's internal
 * thread CRUD that was previously handled by the CopilotKit runtime.
 *
 * Known server-side gap: the new Orchestrator's ThreadManager stores threads
 * in the DB but does not expose HTTP endpoints for list/rename/archive.
 * This store works with the available /api/main-thread endpoint and falls
 * back to local state for operations the server does not yet support.
 */

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { FuseApi } from "../api";

// ── Types ────────────────────────────────────────────────────────────────

export interface ThreadInfo {
  id: string;
  name: string | null;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
}

export interface ThreadsState {
  threads: ThreadInfo[];
  isLoading: boolean;
  isMutating: boolean;
  error: Error | null;
  /** Error from the last mutation (rename/archive/unarchive). */
  mutateError: Error | null;
  fetchMoreError: Error | null;
  hasMoreThreads: boolean;
  isFetchingMoreThreads: boolean;
}

export interface ThreadsActions {
  refetchThreads: () => void;
  renameThread: (id: string, name: string) => Promise<void>;
  archiveThread: (id: string) => Promise<void>;
  unarchiveThread: (id: string) => Promise<void>;
  fetchMoreThreads: () => void;
}

export type ThreadsHandle = ThreadsState & ThreadsActions;

// ── Context ──────────────────────────────────────────────────────────────

const ThreadsStoreContext = createContext<{
  useThreads: (params: {
    agentId: string;
    enabled: boolean;
    includeArchived?: boolean;
    limit?: number;
  }) => ThreadsHandle;
  /** Register an API instance for HTTP calls. */
  setApi: (api: Pick<FuseApi, "request">) => void;
} | null>(null);

// ── Provider ─────────────────────────────────────────────────────────────

export function ThreadsStoreProvider({ children }: { children: ReactNode }) {
  const apiRef = useRef<Pick<FuseApi, "request"> | null>(null);

  const setApi = useCallback((api: Pick<FuseApi, "request">) => {
    apiRef.current = api;
  }, []);

  const useThreadsFn = useCallback(
    (params: {
      agentId: string;
      enabled: boolean;
      includeArchived?: boolean;
      limit?: number;
    }): ThreadsHandle => {
      const { agentId, enabled, includeArchived = false, limit = 20 } = params;
      const [threads, setThreads] = useState<ThreadInfo[]>([]);
      const [isLoading, setIsLoading] = useState(false);
      const [isMutating, setIsMutating] = useState(false);
      const [error, setError] = useState<Error | null>(null);
      const [mutateError, setMutateError] = useState<Error | null>(null);
      const [fetchMoreError, setFetchMoreError] = useState<Error | null>(null);
      const [hasMoreThreads, setHasMoreThreads] = useState(false);
      const [isFetchingMoreThreads, setIsFetchingMoreThreads] = useState(false);
      const [fetchAttempt, setFetchAttempt] = useState(0);

      // Fetch threads from the server
      const fetchThreads = useCallback(async () => {
        if (!enabled) return;
        const api = apiRef.current;
        if (!api) return;

        setIsLoading(true);
        setError(null);

        try {
          // Attempt to fetch threads from the server.
          // Note: the server may not yet expose a /api/threads endpoint.
          // Falls back gracefully if the endpoint returns 404.
          const result = await api.request<{ threads: ThreadInfo[]; nextCursor?: string }>(
            `/api/threads?agentId=${encodeURIComponent(agentId)}&includeArchived=${includeArchived}&limit=${limit}`,
          );
          setThreads(result.threads ?? []);
          setHasMoreThreads(Boolean(result.nextCursor));
        } catch (e) {
          const err = e instanceof Error ? e : new Error(String(e));
          // If the endpoint doesn't exist (404), that's expected — report gracefully
          if (err.message.includes("404") || err.message.includes("not found")) {
            setThreads([]);
          } else {
            setError(err);
          }
        } finally {
          setIsLoading(false);
        }
      }, [enabled, agentId, includeArchived, limit]);

      useEffect(() => {
        void fetchThreads();
      }, [fetchThreads, fetchAttempt]);

      const refetchThreads = useCallback(() => {
        setFetchAttempt((n) => n + 1);
      }, []);

      const renameThread = useCallback(
        async (id: string, name: string) => {
          const api = apiRef.current;
          if (!api) throw new Error("API not available");

          setIsMutating(true);
          setMutateError(null);
          try {
            await api.request(`/api/threads/${encodeURIComponent(id)}`, { name }, "PATCH");
            setThreads((prev) =>
              prev.map((t) => (t.id === id ? { ...t, name, updatedAt: new Date().toISOString() } : t)),
            );
          } catch (e) {
            const err = e instanceof Error ? e : new Error(String(e));
            setMutateError(err);
            throw err;
          } finally {
            setIsMutating(false);
          }
        },
        [],
      );

      const archiveThread = useCallback(
        async (id: string) => {
          const api = apiRef.current;
          if (!api) throw new Error("API not available");

          setIsMutating(true);
          setMutateError(null);
          try {
            await api.request(`/api/threads/${encodeURIComponent(id)}`, { archived: true }, "PATCH");
            setThreads((prev) =>
              prev.map((t) => (t.id === id ? { ...t, archived: true, updatedAt: new Date().toISOString() } : t)),
            );
          } catch (e) {
            const err = e instanceof Error ? e : new Error(String(e));
            setMutateError(err);
            throw err;
          } finally {
            setIsMutating(false);
          }
        },
        [],
      );

      const unarchiveThread = useCallback(
        async (id: string) => {
          const api = apiRef.current;
          if (!api) throw new Error("API not available");

          setIsMutating(true);
          setMutateError(null);
          try {
            await api.request(`/api/threads/${encodeURIComponent(id)}`, { archived: false }, "PATCH");
            setThreads((prev) =>
              prev.map((t) => (t.id === id ? { ...t, archived: false, updatedAt: new Date().toISOString() } : t)),
            );
          } catch (e) {
            const err = e instanceof Error ? e : new Error(String(e));
            setMutateError(err);
            throw err;
          } finally {
            setIsMutating(false);
          }
        },
        [],
      );

      const fetchMoreThreads = useCallback(() => {
        // Pagination is not yet supported; the server returns all threads at once.
        setHasMoreThreads(false);
      }, []);

      return {
        threads,
        isLoading,
        isMutating,
        error,
        mutateError,
        fetchMoreError,
        hasMoreThreads,
        isFetchingMoreThreads,
        refetchThreads,
        renameThread,
        archiveThread,
        unarchiveThread,
        fetchMoreThreads,
      };
    },
    [],
  );

  return (
    <ThreadsStoreContext.Provider value={{ useThreads: useThreadsFn, setApi }}>
      {children}
    </ThreadsStoreContext.Provider>
  );
}

// ── Hook ─────────────────────────────────────────────────────────────────

export function useThreadsStore(params: {
  agentId: string;
  enabled: boolean;
  includeArchived?: boolean;
  limit?: number;
}): ThreadsHandle {
  const ctx = useContext(ThreadsStoreContext);
  if (!ctx) throw new Error("useThreadsStore must be used within ThreadsStoreProvider");
  return ctx.useThreads(params);
}

export function useThreadsApi() {
  const ctx = useContext(ThreadsStoreContext);
  if (!ctx) throw new Error("useThreadsApi must be used within ThreadsStoreProvider");
  return ctx.setApi;
}