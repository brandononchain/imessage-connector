#!/usr/bin/env node
import { writeFileSync } from "node:fs";

const [command, ...args] = process.argv.slice(2);
const reply = (value) => process.stdout.write(JSON.stringify(value) + "\n");

if (command === "status") reply({ width: 1280, height: 800, origin: "top-left" });
else if (command === "screenshot") {
  writeFileSync(args[0], Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8P/AAEQgAEA/wD/2Q==", "base64"));
  reply({ path: args[0], width: 1280, height: 800, mime_type: "image/jpeg" });
} else if (command === "move" || command === "click" || command === "scroll" || command === "type" || command === "key") {
  reply({ ok: true, command, args });
} else {
  process.stderr.write(`unknown command ${command}\n`);
  process.exit(1);
}
