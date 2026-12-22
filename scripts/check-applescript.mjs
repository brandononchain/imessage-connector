#!/usr/bin/env node
// Compiles the connector's AppleScript with macOS's own compiler, so a syntax error fails CI
// instead of failing silently on someone's Mac. Runs only on macOS.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCRIPT } from "../dist/send.js";

if (process.platform !== "darwin") {
  console.log("Skipping: osacompile only exists on macOS.");
  process.exit(0);
}
const dir = mkdtempSync(join(tmpdir(), "osa-"));
try {
  writeFileSync(join(dir, "send.applescript"), SCRIPT);
  execFileSync("osacompile", ["-o", join(dir, "send.scpt"), join(dir, "send.applescript")], { stdio: "inherit" });
  console.log("AppleScript compiles.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
