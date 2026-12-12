import type {
  ImageGenerationRequest,
  ImageGenerationResult,
  ImageGenerationStatus,
  ModelCapabilities,
  ModelProvider,
} from "./types.ts";

/**
 * DashScope Wanxiang image generation provider.
 *
 * Uses DashScope's native async text2image API (NOT OpenAI-compatible Chat Completions).
 * The flow is: submit → poll → result.
 *
 * Endpoints:
 *   POST /api/v1/services/aigc/text2image/image-synthesis  (submit)
 *   GET  /api/v1/tasks/<taskId>                              (poll)
 *
 * Config:
 *   apiKey: DashScope API key (typically reuse OPENAI_API_KEY)
 *   baseUrl: defaults to https://dashscope.aliyuncs.com
 */
export interface DashScopeImageConfig {
  apiKey: string;
  baseUrl?: string;
  /** Wanxiang model name (e.g., "wanx2.1-t2i-turbo", "wanx-v1"). */
  model?: string;
}

export class DashScopeImageProvider implements ModelProvider {
  readonly modelId: string;
  readonly providerName = "dashscope-image";
  readonly #apiKey: string;
  readonly #baseUrl: string;

  constructor(config: DashScopeImageConfig) {
    this.modelId = config.model ?? "wanx2.1-t2i-turbo";
    this.#apiKey = config.apiKey;
    this.#baseUrl = config.baseUrl ?? "https://dashscope.aliyuncs.com";
  }

  // ── ModelProvider interface (chat is NOT supported — this is image-only) ──

  async *chat(): AsyncIterable<{ type: "error"; message: string }> {
    yield {
      type: "error",
      message: "DashScopeImageProvider does not support chat — use for image generation only",
    };
  }

  capabilities(): ModelCapabilities {
    return {
      maxContextTokens: 0,
      supportsVision: false,
      supportsToolCalling: false,
      supportsStreaming: false,
      supportsImageGeneration: true,
      imageGenerationModels: ["wanx-v1", "wanx2.1-t2i-turbo"],
    };
  }

  // ── Image generation ──────────────────────────────────────────────────

  /**
   * Submit an async image generation task to DashScope Wanxiang.
   * Returns a task ID for polling.
   */
  async submitImageGenerationTask(request: ImageGenerationRequest): Promise<{ taskId: string }> {
    const model = this.modelId;
    const body: Record<string, unknown> = {
      model,
      input: {
        prompt: request.prompt,
        ...(request.negativePrompt ? { negative_prompt: request.negativePrompt } : {}),
      },
      parameters: {
        size: request.size ?? "1024*1024",
        n: request.n ?? 1,
      },
    };

    const response = await fetch(
      `${this.#baseUrl}/api/v1/services/aigc/text2image/image-synthesis`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          "Content-Type": "application/json",
          "X-DashScope-Async": "enable",
        },
        body: JSON.stringify(body),
      },
    );

    if (!response.ok) {
      const err = await response.text().catch(() => "Unknown error");
      throw new Error(`DashScope image generation failed: ${response.status} ${err}`);
    }

    const data = (await response.json()) as {
      output?: { task_id?: string; task_status?: string };
      message?: string;
    };

    if (!data.output?.task_id) {
      throw new Error(
        `DashScope did not return a task ID: ${data.message ?? JSON.stringify(data)}`,
      );
    }

    return { taskId: data.output.task_id };
  }

  /**
   * Poll the status of an async image generation task.
   *
   * Returns:
   *   - { status: "pending", taskId } — still running
   *   - { status: "succeeded", result } — done, images available
   *   - { status: "failed", error } — task failed
   */
  async getImageGenerationTask(taskId: string): Promise<ImageGenerationStatus> {
    const response = await fetch(`${this.#baseUrl}/api/v1/tasks/${taskId}`, {
      headers: { Authorization: `Bearer ${this.#apiKey}` },
    });

    if (!response.ok) {
      const err = await response.text().catch(() => "Unknown error");
      return { status: "failed", error: `Task query failed: ${response.status} ${err}` };
    }

    const data = (await response.json()) as {
      output?: {
        task_status?: string;
        task_id?: string;
        message?: string;
        results?: Array<{ url?: string; code?: string; message?: string }>;
      };
      message?: string;
    };

    const status = data.output?.task_status;

    if (status === "SUCCEEDED") {
      const images = (data.output?.results ?? [])
        .filter((r) => r.url)
        .map((r) => ({ url: r.url! }));
      return {
        status: "succeeded",
        result: {
          id: taskId,
          images,
          created: Date.now(),
        },
      };
    }

    if (status === "FAILED" || status === "ERROR") {
      return {
        status: "failed",
        error: data.output?.message ?? data.message ?? "Unknown error",
      };
    }

    // PENDING or RUNNING — still in progress
    return { status: "pending", taskId };
  }

  /**
   * Convenience: submit + poll until complete (max 60s, 2s interval).
   *
   * Returns the generation result or throws on timeout/failure.
   */
  async generateImage(request: ImageGenerationRequest): Promise<ImageGenerationResult> {
    const { taskId } = await this.submitImageGenerationTask(request);

    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const status = await this.getImageGenerationTask(taskId);
      if (status.status === "succeeded") return status.result;
      if (status.status === "failed") throw new Error(status.error);
    }

    throw new Error("Image generation timed out after 60 seconds");
  }
}
