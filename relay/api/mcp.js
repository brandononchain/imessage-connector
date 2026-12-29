import { readFileSync } from "node:fs";
import { createRelay, readConfig } from "../lib/relay.js";

const macTools = JSON.parse(readFileSync(new URL("../tools.json", import.meta.url), "utf8"));

let relay;
function handle(req) {
  try {
    relay ??= createRelay({ config: readConfig(process.env), macTools });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
  return relay(req);
}

export { handle as DELETE, handle as GET, handle as POST };
