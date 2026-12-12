import type { Store } from "../db.ts";

// ── Thread types originally from threads.ts (now inlined) ────────────────

export interface LocalThreadSummary {
  id: string;
  name: string | null;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  agentId: string;
}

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

// ── Inlined ThreadStore (originally from threads.ts) ────────────────────

class ThreadStore {
  private readonly threadsKind = "threads";
  private readonly eventsKind = "thread-events";

  constructor(private readonly db: Store) {}

  async list(
    owner: string,
    options: { agentId?: string; includeArchived?: boolean; limit?: number } = {},
  ): Promise<{ threads: LocalThreadSummary[]; nextCursor: null }> {
    const rows = await this.db.list<LocalThreadSummary>(owner, this.threadsKind);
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
    return this.db.get<LocalThreadSummary>(owner, this.threadsKind, threadId);
  }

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
    await this.db.put(owner, this.threadsKind, thread);
    return { thread, created: true };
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
    await this.db.put(owner, this.threadsKind, thread);
    return thread;
  }

  async remove(owner: string, threadId: string): Promise<boolean> {
    if (!(await this.get(owner, threadId))) return false;
    await this.db.remove(owner, this.threadsKind, threadId);
    await this.db.remove(owner, this.eventsKind, threadId);
    return true;
  }

  async listEvents(owner: string, threadId: string): Promise<Array<Record<string, unknown>>> {
    const record = await this.db.get<ThreadEventsRecord>(owner, this.eventsKind, threadId);
    return record?.events ?? [];
  }

  async appendEvents(
    owner: string,
    threadId: string,
    suffix: Array<Record<string, unknown>>,
  ): Promise<void> {
    if (suffix.length === 0) return;
    const stored = await this.listEvents(owner, threadId);
    await this.db.put(owner, this.eventsKind, { id: threadId, events: [...stored, ...suffix] });
  }

  async assertNotForeign(owner: string, threadId: string): Promise<void> {
    if (await this.db.existsForOtherOwner(owner, this.threadsKind, threadId))
      throw new Error("Thread belongs to a different owner");
  }

  async touch(owner: string, threadId: string): Promise<void> {
    const existing = await this.get(owner, threadId);
    if (!existing) return;
    const now = new Date().toISOString();
    await this.db.put(owner, this.threadsKind, { ...existing, updatedAt: now, lastRunAt: now });
  }

  async getMessages(owner: string, threadId: string): Promise<LocalThreadMessage[]> {
    const events = await this.listEvents(owner, threadId);
    const messages = new Map<string, LocalThreadMessage>();
    const seed = (list: unknown) => {
      if (!Array.isArray(list)) return;
      for (const message of list) {
        if (!message || typeof message !== "object") continue;
        const { id, role, content } = message as Record<string, unknown>;
        if (typeof id !== "string" || typeof role !== "string") continue;
        messages.set(id, { id, role, ...(typeof content === "string" ? { content } : {}) });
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

// ── Public interface types (arch-design §4.3) ────────────────────────────

export interface ThreadRecord {
  threadId: string;
  agentId: string;
  title?: string;
  status: "active" | "archived";
  createdAt: string;
  updatedAt: string;
}

export interface ThreadSummary {
  threadId: string;
  agentId: string;
  title?: string;
  status: "active" | "archived";
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
}

export interface ThreadMessage {
  id: string;
  role: string;
  content?: string;
  toolCallId?: string;
}

export class ThreadManager {
  readonly #store: ThreadStore;

  constructor(db: Store) {
    this.#store = new ThreadStore(db);
  }

  async getOrCreate(owner: string, threadId: string, agentId: string) {
    const result = await this.#store.getOrCreate(owner, threadId, agentId);
    return { thread: toThreadRecord(result.thread), created: result.created };
  }

  async appendEvent(owner: string, threadId: string, event: Record<string, unknown>) {
    await this.#store.appendEvents(owner, threadId, [event]);
  }

  async appendEvents(owner: string, threadId: string, events: Array<Record<string, unknown>>) {
    await this.#store.appendEvents(owner, threadId, events);
  }

  async getMessages(owner: string, threadId: string): Promise<ThreadMessage[]> {
    return this.#store.getMessages(owner, threadId);
  }

  async getEvents(owner: string, threadId: string) {
    return this.#store.listEvents(owner, threadId);
  }

  async listThreads(
    owner: string,
    options: { agentId?: string; includeArchived?: boolean; limit?: number } = {},
  ) {
    const result = await this.#store.list(owner, options);
    return result.threads.map(toThreadSummary);
  }

  async updateThread(
    owner: string,
    threadId: string,
    patch: { title?: string; status?: "active" | "archived" },
  ) {
    const updates: { name?: string; archived?: boolean } = {};
    if (patch.title !== undefined) updates.name = patch.title;
    if (patch.status !== undefined) updates.archived = patch.status === "archived";
    const result = await this.#store.update(owner, threadId, updates);
    return result ? toThreadRecord(result) : null;
  }

  async remove(owner: string, threadId: string) {
    return this.#store.remove(owner, threadId);
  }
  async touch(owner: string, threadId: string) {
    await this.#store.touch(owner, threadId);
  }
  async assertNotForeign(owner: string, threadId: string) {
    await this.#store.assertNotForeign(owner, threadId);
  }
}

function toThreadRecord(s: LocalThreadSummary): ThreadRecord {
  return {
    threadId: s.id,
    agentId: s.agentId,
    title: s.name ?? undefined,
    status: s.archived ? "archived" : "active",
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

function toThreadSummary(s: LocalThreadSummary): ThreadSummary {
  return {
    threadId: s.id,
    agentId: s.agentId,
    title: s.name ?? undefined,
    status: s.archived ? "archived" : "active",
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    lastRunAt: s.lastRunAt,
  };
}
