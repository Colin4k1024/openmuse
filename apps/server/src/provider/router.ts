import type { ModelProvider } from "./types.ts";

/**
 * Factory function that creates a ModelProvider for a given model ID.
 * The router calls the factory with the model portion of "provider/model".
 */
export type ProviderFactory = (modelId: string) => ModelProvider;

/**
 * Route "provider/model" strings to ModelProvider instances.
 *
 * Usage:
 *   const router = new ModelRouter({
 *     openai: (id) => new OpenAIProvider(id, { apiKey }),
 *     anthropic: (id) => new AnthropicProvider(id, { apiKey }),
 *     google: (id) => new GoogleProvider(id, { apiKey }),
 *     grok: (id) => new GrokProvider(id, { apiKey }),
 *     xai: (id) => new GrokProvider(id, { apiKey }), // alias
 *   });
 *   const provider = router.resolve("openai/gpt-5");
 */
export class ModelRouter {
  readonly #factories: Map<string, ProviderFactory>;

  constructor(factories: Record<string, ProviderFactory>) {
    this.#factories = new Map(Object.entries(factories));
  }

  /**
   * Parse "provider/model" and return the corresponding ModelProvider.
   * Provider names are case-insensitive.
   *
   * @throws {Error} if the provider prefix is unknown
   * @throws {Error} if the model string is malformed
   */
  resolve(spec: string): ModelProvider {
    const [, provider = "", model = ""] = spec.trim().match(/^([^/:]*)[/:](.*)$/) ?? [];
    if (!provider || !model.trim()) throw invalidModelString(spec);

    const factory = this.#factories.get(provider.toLowerCase());
    if (!factory) throw unknownProvider(provider, spec);

    return factory(model.trim());
  }

  /** List all registered provider prefixes. */
  availableProviders(): string[] {
    return [...this.#factories.keys()];
  }
}

/** Error: model string does not match the "provider/model" format. */
export function invalidModelString(spec: string): Error {
  return new Error(
    `Invalid model string "${spec}". Use the provider/model form: "openai/gpt-5", ` +
      `"anthropic/claude-sonnet-4.5", "google/gemini-2.5-pro", or "grok/grok-3".`,
  );
}

/** Error: provider prefix is not registered in the router. */
export function unknownProvider(provider: string, spec: string): Error {
  return new Error(
    `Unknown provider "${provider}" in "${spec}". ` +
      `Supported: openai, anthropic, google (gemini), grok (xai).`,
  );
}
