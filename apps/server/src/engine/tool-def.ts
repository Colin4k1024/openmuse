import type { z } from "zod";

/**
 * Standalone tool definition — direct replacement for
 * `defineTool` from `@copilotkit/runtime/v2`.
 *
 * CopilotKit's `defineTool` wraps a Zod schema + async execute function
 * into a ToolDefinition consumed by BuiltInAgent. This module provides
 * an equivalent interface for the new agent-loop, with zero CopilotKit
 * dependency.
 */

/** A tool registered with the agent loop. */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: z.ZodType;
  execute: (args: unknown) => Promise<unknown>;
}

/**
 * Define a tool with a typed Zod parameter schema.
 *
 * Usage is identical to CopilotKit's `defineTool`:
 *   defineTool({
 *     name: "search",
 *     description: "Search the web",
 *     parameters: z.object({ query: z.string() }),
 *     execute: async ({ query }) => ({ results: [...] }),
 *   })
 */
export function defineTool<T extends z.ZodType>(options: {
  name: string;
  description: string;
  parameters: T;
  execute: (args: z.output<T>) => Promise<unknown>;
}): ToolDefinition {
  return {
    name: options.name,
    description: options.description,
    parameters: options.parameters,
    execute: options.execute as (args: unknown) => Promise<unknown>,
  };
}

/**
 * Convert a Zod schema to a flat JSON Schema object for provider APIs.
 * Handles the subset relevant to tool parameter schemas.
 */
export function zodToJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const def = (
    schema as {
      _def?: {
        typeName?: string;
        values?: unknown[];
        shape?: () => Record<string, z.ZodType>;
        description?: string;
      };
    }
  )._def;
  if (!def) return {};

  switch (def.typeName) {
    case "ZodString":
      return { type: "string" };
    case "ZodNumber":
      return { type: "number" };
    case "ZodBoolean":
      return { type: "boolean" };
    case "ZodEnum": {
      const values = def.values as string[];
      return { type: "string", enum: values };
    }
    case "ZodArray":
      return { type: "array", items: {} };
    case "ZodObject": {
      const shape = def.shape?.() ?? {};
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [key, field] of Object.entries(shape)) {
        const fieldDef = (field as { _def?: { typeName?: string; description?: string } })._def;
        properties[key] = zodToJsonSchema(field);
        if (fieldDef?.typeName !== "ZodOptional") {
          required.push(key);
        }
      }
      return { type: "object", properties, ...(required.length ? { required } : {}) };
    }
    default:
      return {};
  }
}
