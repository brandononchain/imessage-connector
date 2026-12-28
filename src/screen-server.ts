import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "./config.js";
import { captureScreen, clickScreen, movePointer, pressKey, screenStatus, scrollScreen, typeText } from "./screen.js";

const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });
const ok = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  structuredContent: data as Record<string, unknown>,
});

function guard<A>(fn: (args: A) => unknown | Promise<unknown>) {
  return async (args: A) => {
    try {
      return ok(await fn(args));
    } catch (err) {
      return fail((err as Error).message);
    }
  };
}

/** Add screen, click, and type tools to an MCP server. */
export function registerScreenTools(server: McpServer, config: Config): void {
  server.registerTool(
    "screen_status",
    {
      title: "Screen size",
      description: "Main display size in points. Click and move coordinates use this top-left origin.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    guard(() => screenStatus(config)),
  );

  server.registerTool(
    "screenshot",
    {
      title: "Screenshot",
      description: "Capture the Mac screen. The image is returned so the current windows and controls are visible. Coordinates for click use the point size in the text result.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const shot = await captureScreen(config);
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(shot.status) },
            { type: "image" as const, data: shot.jpeg.toString("base64"), mimeType: "image/jpeg" },
          ],
        };
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  );

  server.registerTool(
    "move",
    {
      title: "Move pointer",
      description: "Move the pointer to a point on the main display.",
      inputSchema: { x: z.number(), y: z.number() },
    },
    guard(({ x, y }: { x: number; y: number }) => movePointer(config, x, y)),
  );

  server.registerTool(
    "click",
    {
      title: "Click",
      description: "Click a point on the main display. Use coordinates from the latest screenshot.",
      inputSchema: {
        x: z.number(),
        y: z.number(),
        button: z.enum(["left", "right"]).default("left"),
        count: z.number().int().min(1).max(3).default(1),
      },
    },
    guard(({ x, y, button, count }: { x: number; y: number; button: "left" | "right"; count: number }) =>
      clickScreen(config, x, y, button, count),
    ),
  );

  server.registerTool(
    "scroll",
    {
      title: "Scroll",
      description: "Scroll at a point. Positive dy scrolls up.",
      inputSchema: { x: z.number(), y: z.number(), dy: z.number(), dx: z.number().default(0) },
    },
    guard(({ x, y, dy, dx }: { x: number; y: number; dy: number; dx: number }) => scrollScreen(config, x, y, dy, dx)),
  );

  server.registerTool(
    "type_text",
    {
      title: "Type text",
      description: "Type text into the focused field. A newline presses Return.",
      inputSchema: { text: z.string().max(2000) },
    },
    guard(({ text }: { text: string }) => typeText(config, text)),
  );

  server.registerTool(
    "press_key",
    {
      title: "Press key",
      description: "Press one key, optionally with modifiers. Keys include return, tab, escape, delete, space, and the arrow keys.",
      inputSchema: {
        key: z.string(),
        modifiers: z.array(z.enum(["command", "shift", "option", "control"])).default([]),
      },
    },
    guard(({ key, modifiers }: { key: string; modifiers: string[] }) => pressKey(config, key, modifiers)),
  );
}

/** Standalone screen server, kept for callers that only need the screen tools. */
export function createScreenServer(config: Config): McpServer {
  const server = new McpServer({ name: "mac-screen", version: "0.4.0" });
  registerScreenTools(server, config);
  return server;
}
