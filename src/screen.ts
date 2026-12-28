import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Config } from "./config.js";

const run = promisify(execFile);

export interface ScreenStatus {
  width: number;
  height: number;
  origin: "top-left";
}

function helperPath(config: Config): string {
  if (config.screen.helper) return config.screen.helper;
  return join(homedir(), ".imessage-connector", "mac-screen");
}

async function callHelper(config: Config, args: string[]): Promise<Record<string, unknown>> {
  const helper = helperPath(config);
  if (!existsSync(helper)) {
    throw new Error("Screen control helper is not installed. Re-run scripts/install-macos.sh on the Mac.");
  }
  try {
    const { stdout } = await run(helper, args, { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(stdout) as Record<string, unknown>;
  } catch (err) {
    const detail = err as { stderr?: string; message?: string };
    throw new Error((detail.stderr || detail.message || "screen helper failed").trim());
  }
}

export async function screenStatus(config: Config): Promise<ScreenStatus> {
  const result = await callHelper(config, ["status"]);
  return { width: Number(result.width), height: Number(result.height), origin: "top-left" };
}

export async function captureScreen(config: Config): Promise<{ status: ScreenStatus; jpeg: Buffer }> {
  const dir = join(config.stateDir, "screen");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `shot-${Date.now()}.jpg`);
  try {
    const result = await callHelper(config, ["screenshot", path]);
    const jpeg = readFileSync(path);
    return {
      status: { width: Number(result.width), height: Number(result.height), origin: "top-left" },
      jpeg,
    };
  } finally {
    if (existsSync(path)) unlinkSync(path);
  }
}

export async function movePointer(config: Config, x: number, y: number) {
  return callHelper(config, ["move", String(x), String(y)]);
}

export async function clickScreen(config: Config, x: number, y: number, button: "left" | "right", count: number) {
  return callHelper(config, ["click", String(x), String(y), button, String(count)]);
}

export async function scrollScreen(config: Config, x: number, y: number, dy: number, dx: number) {
  return callHelper(config, ["scroll", String(x), String(y), String(dy), String(dx)]);
}

export async function typeText(config: Config, text: string) {
  if (text.length > 2000) throw new Error("type text is limited to 2000 characters");
  return callHelper(config, ["type", text]);
}

export async function pressKey(config: Config, key: string, modifiers: string[]) {
  return callHelper(config, ["key", key, modifiers.join(",")]);
}
