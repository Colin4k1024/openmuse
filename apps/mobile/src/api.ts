import { Platform } from "react-native";
import { readApiPayload } from "./api-response";
import type { ContentPart } from "./stores/ag-ui-types";

export const API_URL = (
  process.env.EXPO_PUBLIC_API_URL ||
  (Platform.OS === "android" ? "http://10.0.2.2:8787" : "http://localhost:8787")
).replace(/\/$/, "");

/** Image upload response from POST /api/images/upload. */
export interface ImageUploadResponse {
  id: string;
  url: string;
  dataUrl?: string;
  width?: number;
  height?: number;
  sizeBytes: number;
  mimeType: string;
}

// ── Knowledge Base types (v3 RAG) ──────────────────────────────────────────

export interface KnowledgeBase {
  id: string;
  owner: string;
  name: string;
  description?: string;
  documentCount: number;
  chunkCount: number;
  totalSizeBytes: number;
  embeddingModel: string;
  createdAt: string;
  updatedAt: string;
}

export type DocumentStatus =
  | "uploading"
  | "parsing"
  | "chunking"
  | "embedding"
  | "storing"
  | "indexed"
  | "error";

export interface KbDocument {
  id: string;
  kbId: string;
  owner: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatus;
  chunkCount: number;
  errorMessage?: string;
  filePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface KbSearchResult {
  chunkId: string;
  documentId: string;
  text: string;
  score: number;
  vectorScore: number;
  keywordScore: number;
  metadata: Record<string, unknown>;
}

export class FuseApi {
  constructor(readonly token: string) {}
  async request<T>(path: string, body?: unknown, method?: string): Promise<T> {
    const response = await fetch(`${API_URL}${path}`, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body === undefined || body instanceof FormData
          ? {}
          : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    });
    const payload = await readApiPayload<T>(response);
    return payload;
  }
  url(path: string) {
    return path.startsWith("http") ? path : `${API_URL}${path}`;
  }

  /** Upload an image file to the server. Returns the stored image metadata. */
  async uploadImage(file: { uri: string; name: string; type: string }): Promise<ImageUploadResponse> {
    const formData = new FormData();
    // On web, fetch the blob from the URI; on native, pass the file object directly
    if (Platform.OS === "web") {
      const response = await fetch(file.uri);
      const blob = await response.blob();
      formData.append("file", blob, file.name);
    } else {
      formData.append("file", {
        uri: file.uri,
        name: file.name,
        type: file.type,
      } as unknown as Blob);
    }
    return this.request<ImageUploadResponse>("/api/images/upload", formData);
  }

  // ── Knowledge Base API (v3 RAG) ────────────────────────────────────────────

  /** List all knowledge bases for the current owner. */
  async listKnowledgeBases(): Promise<KnowledgeBase[]> {
    return this.request<KnowledgeBase[]>("/api/kb");
  }

  /** Create a new knowledge base. */
  async createKnowledgeBase(input: { name: string; description?: string }): Promise<KnowledgeBase> {
    return this.request<KnowledgeBase>("/api/kb", input);
  }

  /** Get knowledge base detail with documents. */
  async getKnowledgeBase(kbId: string): Promise<KnowledgeBase & { documents: KbDocument[] }> {
    return this.request(`/api/kb/${kbId}`);
  }

  /** Delete a knowledge base and all its documents. */
  async deleteKnowledgeBase(kbId: string): Promise<{ ok: true }> {
    return this.request(`/api/kb/${kbId}`, undefined, "DELETE");
  }

  /** Search within a knowledge base. */
  async searchKnowledgeBase(kbId: string, query: string, topK = 5): Promise<{ results: KbSearchResult[] }> {
    return this.request(`/api/kb/${kbId}/search`, { query, topK });
  }

  /** Upload a document to a knowledge base. */
  async uploadKbDocument(
    kbId: string,
    file: { uri: string; name: string; type: string },
  ): Promise<KbDocument> {
    const formData = new FormData();
    if (Platform.OS === "web") {
      const response = await fetch(file.uri);
      const blob = await response.blob();
      formData.append("file", blob, file.name);
    } else {
      formData.append("file", {
        uri: file.uri,
        name: file.name,
        type: file.type,
      } as unknown as Blob);
    }
    return this.request<KbDocument>(`/api/kb/${kbId}/documents`, formData);
  }

  /** Delete a document from a knowledge base. */
  async deleteKbDocument(kbId: string, docId: string): Promise<{ ok: true }> {
    return this.request(`/api/kb/${kbId}/documents/${docId}`, undefined, "DELETE");
  }

  /** Rebuild all vector indices for a knowledge base. */
  async reindexKnowledgeBase(kbId: string): Promise<{ indexed: number }> {
    return this.request(`/api/kb/${kbId}/reindex`, {}, "PUT");
  }
}

/**
 * Build a ContentPart[] from text and optional images.
 * At least one part must be present.
 */
export function buildContentParts(
  text: string,
  images?: Array<{ dataUrl: string }>,
): string | ContentPart[] {
  const parts: ContentPart[] = [];
  if (text.trim()) {
    parts.push({ type: "text", text: text.trim() });
  }
  if (images?.length) {
    for (const img of images) {
      parts.push({
        type: "image_url",
        image_url: { url: img.dataUrl },
      });
    }
  }
  // If no images, return plain string for backward compatibility
  if (!images?.length) return text.trim();
  // If there are images but no text, still use ContentPart[] (just images)
  return parts;
}

export async function createSession(
  accessKey?: string,
): Promise<{ token: string; mode: "sample" | "live" }> {
  const response = await fetch(`${API_URL}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessKey }),
  });
  const payload = await readApiPayload<{ token: string; mode: "sample" | "live" }>(
    response,
    "Could not open your workspace.",
  );
  return payload;
}
