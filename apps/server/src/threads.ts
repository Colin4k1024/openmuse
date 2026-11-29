import type { CopilotRuntimeHooks } from "@copilotkit/runtime/v2";
import type { Store } from "./db.ts";
import { ownerContext } from "./threads-context.ts";

/** Thread rows mirror the parts of the Intelligence ThreadSummary the fork consumes. */
export interface LocalThreadSummary {
  id: string;
  name: string | null;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  agentId: string;
}

/** The journal record for one thread: the compacted AG-UI event stream of every run. */
interface ThreadEventsRecord {
  id: string;
  events: Array<Record<string, unknown>>;
}

export interface LocalThreadMessage {
  id: string;
  role: string;
  content?: string;
  toolCallId?: string;
}

const threadsKind = "threads";
const eventsKind = "thread-events";

/**
 * Owner-scoped thread persistence on the install's own Store (PGlite or
 * Postgres). No CopilotKit Intelligence request is made from this class.
 */
export class ThreadStore {
  constructor(private readonly db: Store) {}

  async list(
    owner: string,
    options: { agentId?: string; includeArchived?: boolean; limit?: number } = {},
  ): Promise<{ threads: LocalThreadSummary[]; nextCursor: null }> {
    const rows = await this.db.list<LocalThreadSummary>(owner, threadsKind);
    const threads = rows
      .filter(
        (thread) =>
          (options.agentId ? thread.agentId === options.agentId : true) &&
          (options.includeArchived || !thread.archived),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      threads: options.limit && options.limit > 0 ? threads.slice(0, options.limit) : threads,
      nextCursor: null,
    };
  }

  async get(owner: string, threadId: string): Promise<LocalThreadSummary | null> {
    return this.db.get<LocalThreadSummary>(owner, threadsKind, threadId);
  }

  /** Creates the row if absent (main thread and client-minted side chats). */
  async getOrCreate(
    owner: string,
    threadId: string,
    agentId: string,
  ): Promise<{ thread: LocalThreadSummary; created: boolean }> {
    const existing = await this.get(owner, threadId);
    if (existing) return { thread: existing, created: false };
    const now = new Date().toISOString();
    const thread: LocalThreadSummary = {
      id: threadId,
      name: null,
      archived: false,
      createdAt: now,
      updatedAt: now,
      agentId,
    };
    await this.db.put(owner, threadsKind, thread);
    return { thread, created: true };
  }

  async upsertSummary(owner: string, threadId: string, agentId: string): Promise<void> {
    await this.getOrCreate(owner, threadId, agentId);
  }

  async update(
    owner: string,
    threadId: string,
    updates: { name?: string; archived?: boolean },
  ): Promise<LocalThreadSummary | null> {
    const existing = await this.get(owner, threadId);
    if (!existing) return null;
    const thread: LocalThreadSummary = {
      ...existing,
      ...(updates.name !== undefined ? { name: updates.name } : {}),
      ...(updates.archived !== undefined ? { archived: updates.archived } : {}),
      updatedAt: new Date().toISOString(),
    };
    await this.db.put(owner, threadsKind, thread);
    return thread;
  }

  async remove(owner: string, threadId: string): Promise<boolean> {
    if (!(await this.get(owner, threadId))) return false;
    await this.db.remove(owner, threadsKind, threadId);
    await this.db.remove(owner, eventsKind, threadId);
    return true;
  }

  async listEvents(owner: string, threadId: string): Promise<Array<Record<string, unknown>>> {
    const record = await this.db.get<ThreadEventsRecord>(owner, eventsKind, threadId);
    return record?.events ?? [];
  }

  /**
   * Appends new events to the durable journal. Append-only by design: the
   * in-process runner snapshot is volatile (and bounded), so overwriting it
   * wholesale would shrink or wipe history after every restart. The caller
   * passes only the suffix it has not persisted yet.
   */
  async appendEvents(
    owner: string,
    threadId: string,
    suffix: Array<Record<string, unknown>>,
  ): Promise<void> {
    if (suffix.length === 0) return;
    const stored = await this.listEvents(owner, threadId);
    await this.db.put(owner, eventsKind, { id: threadId, events: [...stored, ...suffix] });
  }

  /**
   * Rejects a thread that another owner already owns: the in-process runner
   * store is keyed only by thread id, so a foreign thread id would otherwise
   * copy that owner's live journal into this one's store.
   */
  async assertNotForeign(owner: string, threadId: string): Promise<void> {
    if (await this.db.existsForOtherOwner(owner, threadsKind, threadId))
      throw new Error("Thread belongs to a different owner");
  }

  async touch(owner: string, threadId: string): Promise<void> {
    const existing = await this.get(owner, threadId);
    if (!existing) return;
    const now = new Date().toISOString();
    await this.db.put(owner, threadsKind, { ...existing, updatedAt: now, lastRunAt: now });
  }

  /**
   * Folds the event journal into a message list for the REST history
   * endpoint. The mobile app hydrates via the connect replay (the SDK
   * injects run input messages into RUN_STARTED), so this is contract
   * parity, not the app's hydration path.
   */
  async getMessages(owner: string, threadId: string): Promise<LocalThreadMessage[]> {
    const events = await this.listEvents(owner, threadId);
    const messages = new Map<string, LocalThreadMessage>();
    const seed = (list: unknown) => {
      if (!Array.isArray(list)) return;
      for (const message of list) {
        if (!message || typeof message !== "object") continue;
        const { id, role, content } = message as Record<string, unknown>;
        if (typeof id !== "string" || typeof role !== "string") continue;
        messages.set(id, {
          id,
          role,
          ...(typeof content === "string" ? { content } : {}),
        });
      }
    };
    for (const event of events) {
      switch (event.type) {
        case "RUN_STARTED":
          seed((event.input as Record<string, unknown> | undefined)?.messages);
          break;
        case "MESSAGES_SNAPSHOT":
          messages.clear();
          seed(event.messages);
          break;
        case "TEXT_MESSAGE_START":
          if (typeof event.messageId === "string" && typeof event.role === "string")
            messages.set(event.messageId, { id: event.messageId, role: event.role, content: "" });
          break;
        case "TEXT_MESSAGE_CONTENT":
          if (typeof event.messageId === "string" && typeof event.delta === "string") {
            const message = messages.get(event.messageId);
            if (message) message.content = (message.content ?? "") + event.delta;
          }
          break;
        case "TOOL_RESULT":
          if (typeof event.toolCallId === "string")
            messages.set(event.toolCallId, {
              id: event.toolCallId,
              role: "tool",
              ...(typeof event.content === "string" ? { content: event.content } : {}),
              toolCallId: event.toolCallId,
            });
          break;
      }
    }
    return [...messages.values()];
  }
}

// Response construction for hook results must use the RUNTIME global
// constructor, resolved when the hook runs. @hono/node-server swaps
// globalThis.Response for its caching proxy when serve() starts: the
// runtime's hook plumbing then instanceof-checks thrown and returned
// responses against that swapped global, while Response.json() always
// builds an instance of the PRISTINE constructor — which fails the check
// and is silently discarded (threads/* becomes internal_error, /info loses
// its rewrite). `new Response(...)` resolves the current global in both
// worlds: the swapped proxy on a real server, the pristine class in the
// in-process tests. Bodies are strings, so no stream is double-read.
function hookJson(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), init);
}

function unauthorized() {
  return hookJson({ error: "Authentication required" }, { status: 401 });
}

function threadNotFound(threadId: string) {
  return hookJson({ error: `Thread ${threadId} was not found` }, { status: 404 });
}

const validAgentId = (value: unknown) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 128;

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Serves the thread REST surface from the local store when the runtime runs
 * in SSE mode (THREADS_BACKEND=local). Reads and mutations are scoped to the
 * ALS owner captured around `runtime.fetch`; a forged `userId` in the query
 * or body is ignored. Interception happens in `onBeforeHandler`, which
 * short-circuits by throwing a Response.
 */
export function buildThreadHooks(store: ThreadStore): CopilotRuntimeHooks {
  return {
    async onBeforeHandler({ route, request }) {
      const owner = ownerContext.getStore();
      if (!owner) throw unauthorized();
      switch (route.method) {
        case "threads/list": {
          const url = new URL(request.url);
          const agentId = url.searchParams.get("agentId") ?? "";
          if (!validAgentId(agentId))
            throw hookJson({ error: "Valid agentId query param is required" }, { status: 400 });
          const result = await store.list(owner, {
            agentId,
            includeArchived: url.searchParams.get("includeArchived") === "true",
            limit: Number(url.searchParams.get("limit") ?? "") || undefined,
          });
          throw hookJson(result);
        }
        case "threads/update": {
          const threadId = route.threadId;
          if (request.method.toUpperCase() === "DELETE") {
            const removed = await store.remove(owner, threadId);
            if (!removed) throw threadNotFound(threadId);
            throw hookJson({ threadId, deleted: true });
          }
          const body = await readJsonBody(request);
          if (!validAgentId(body.agentId))
            throw hookJson({ error: "Valid agentId is required" }, { status: 400 });
          const updates: { name?: string; archived?: boolean } = {};
          if (typeof body.name === "string") updates.name = body.name;
          if (body.archived === false) updates.archived = false;
          const thread = await store.update(owner, threadId, updates);
          if (!thread) throw threadNotFound(threadId);
          throw hookJson(thread);
        }
        case "threads/archive": {
          const threadId = route.threadId;
          const body = await readJsonBody(request);
          if (!validAgentId(body.agentId))
            throw hookJson({ error: "Valid agentId is required" }, { status: 400 });
          const thread = await store.update(owner, threadId, { archived: true });
          if (!thread) throw threadNotFound(threadId);
          throw hookJson({ threadId, archived: true });
        }
        case "threads/messages": {
          const messages = await store.getMessages(owner, route.threadId);
          throw hookJson({ messages });
        }
        case "threads/events": {
          const events = await store.listEvents(owner, route.threadId);
          throw hookJson({ events });
        }
        case "threads/state": {
          throw hookJson({ state: null });
        }
        case "threads/subscribe":
        case "threads/clear": {
          // clear: the runtime's clear wipes a process-global store across all
          // owners; local mode deliberately denies it. subscribe: local mode
          // exposes no realtime metadata plane (/info advertises none), so the
          // honest answer is a denial rather than a half-real subscription.
          throw hookJson(
            {
              error: `${route.method} is not available with THREADS_BACKEND=local`,
            },
            { status: 405 },
          );
        }
        default:
          return;
      }
    },
    async onResponse({ route, response }) {
      if (route.method !== "info") return;
      // SSE mode reports mutations:false, which makes the client reject
      // rename/archive/unarchive calls before they reach the server. Local
      // mode serves those mutations, so advertise them. Read through a
      // clone: consuming the original body disturbs the stream, and the
      // HTTP adaptor (@hono/node-server) re-materializes the response it
      // handed down — a disturbed body throws "Response body object
      // should not be disturbed or locked" outside the in-process tests.
      const text = await response.clone().text();
      // The rebuilt body differs in length from the original: carry the
      // original headers but drop framing fields that would describe the
      // OLD body (an explicit content-length truncates the longer rewrite
      // on a real server; content-encoding no longer applies either).
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // A non-JSON info body (unexpected) is rebuilt unchanged.
        return new Response(text, { status: response.status, headers });
      }
      const threadEndpoints = {
        ...((body.threadEndpoints as Record<string, unknown> | undefined) ?? {}),
        list: true,
        inspect: true,
        mutations: true,
        realtimeMetadata: false,
      };
      return hookJson({ ...body, threadEndpoints }, { status: response.status, headers });
    },
  };
}
