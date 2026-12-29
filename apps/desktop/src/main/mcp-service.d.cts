import type { McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod/v4";

export const toolSchemas: Record<string, z.ZodObject>;
export const descriptions: Record<string, string>;
export function toToolResult(response: {
  result?: unknown;
  error?: { code: string; message: string };
}): Record<string, unknown>;
export function createCanvasServer(
  execute: (command: string, args: unknown) => Promise<unknown>,
  options?: {
    schemas?: Record<string, z.ZodObject>;
    descriptions?: Record<string, string>;
  },
): McpServer;
