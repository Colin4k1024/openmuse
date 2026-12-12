/**
 * Tool Render Registry — replaces useRenderTool + useRenderToolCall from CopilotKit.
 *
 * A simple React context that maps tool names to render functions.
 * Tool calls are rendered by matching the tool name to a registered renderer.
 */

import { createContext, useCallback, useContext, useRef } from "react";
import type { ReactNode } from "react";
import type { Message, ToolCall } from "./ag-ui-types";

// ── Types ────────────────────────────────────────────────────────────────

export interface ToolRenderProps {
  toolCallId: string;
  toolCallName?: string;
  args: Record<string, unknown>;
  result: unknown;
  status: "executing" | "complete" | "error";
  toolMessage?: Message;
}

export interface ToolRenderer {
  name: string;
  description?: string;
  /** Tool parameter schema. Accepts Zod schemas or plain objects. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  parameters?: any;
  render: (props: ToolRenderProps) => ReactNode;
}

export interface ToolRenderRegistryContextValue {
  /** Register a tool renderer. Called during component render (replaces useRenderTool). */
  registerTool: (renderer: ToolRenderer) => void;
  /** Render a tool call. Returns the rendered output (replaces useRenderToolCall). */
  renderToolCall: (params: { toolCall: ToolCall; toolMessage?: Message }) => ReactNode;
}

const ToolRenderRegistryContext = createContext<ToolRenderRegistryContextValue | null>(null);

// ── Provider ─────────────────────────────────────────────────────────────

export function ToolRenderRegistryProvider({ children }: { children: ReactNode }) {
  const registryRef = useRef(new Map<string, ToolRenderer>());

  const registerTool = useCallback((renderer: ToolRenderer) => {
    registryRef.current.set(renderer.name, renderer);
  }, []);

  const renderToolCall = useCallback(
    ({ toolCall, toolMessage }: { toolCall: ToolCall; toolMessage?: Message }) => {
      const renderer = registryRef.current.get(toolCall.function.name);
      if (!renderer) return null;

      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(toolCall.function.arguments) as Record<string, unknown>;
      } catch {
        args = {};
      }

      const status: ToolRenderProps["status"] = toolMessage
        ? "complete"
        : "executing";

      return renderer.render({
        toolCallId: toolCall.id,
        toolCallName: toolCall.function.name,
        args,
        result: toolMessage?.content,
        status,
        toolMessage,
      });
    },
    [],
  );

  return (
    <ToolRenderRegistryContext.Provider value={{ registerTool, renderToolCall }}>
      {children}
    </ToolRenderRegistryContext.Provider>
  );
}

// ── Hooks ────────────────────────────────────────────────────────────────

/** Register a tool renderer. Replaces useRenderTool from CopilotKit. */
export function useRenderTool(renderer: ToolRenderer): void {
  const ctx = useContext(ToolRenderRegistryContext);
  if (!ctx) throw new Error("useRenderTool must be used within ToolRenderRegistryProvider");
  // Register immediately (during render) to match CopilotKit's behaviour
  ctx.registerTool(renderer);
}

/** Get the render function for tool calls. Replaces useRenderToolCall from CopilotKit. */
export function useRenderToolCall() {
  const ctx = useContext(ToolRenderRegistryContext);
  if (!ctx) throw new Error("useRenderToolCall must be used within ToolRenderRegistryProvider");
  return ctx.renderToolCall;
}