#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);

if (argv[0] === "--version") {
  process.stdout.write("1.6.5\n");
  process.exit(0);
}
if (argv[0] === "login" && argv[1] === "--status") {
  if (process.env.FAKE_AGY_LOGGED_OUT === "1") {
    process.stderr.write("Not signed in.\n");
    process.exit(1);
  }
  process.stdout.write("Signed in as alice@example.com (Google OAuth).\n");
  process.exit(0);
}
if (argv[0] === "models") {
  process.stdout.write("gemini-4-neon-high            Gemini Neon (High)\ngemini-helium-high            Gemini Helium (High)\n");
  process.exit(0);
}

const fixture = process.env.FAKE_AGY_FIXTURE ?? join(here, "stream.jsonl");
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (stdin += chunk));
process.stdin.on("end", () => {
  let mcpConfig = null;
  try {
    mcpConfig = readFileSync(join(process.cwd(), ".agents", "mcp_config.json"), "utf8");
  } catch {
    mcpConfig = null;
  }
  const recordPath = process.env.FAKE_AGY_RECORD ?? process.env.FAKE_CLAUDE_RECORD;
  if (recordPath) {
    writeFileSync(
      recordPath,
      JSON.stringify({
        argv,
        cwd: process.cwd(),
        stdin,
        mcpConfig,
        env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("FLYWHEEL_") || k === "GEMINI_API_KEY")),
      }),
    );
  }
  if (process.env.FAKE_AGY_STALE_RESUME === "1" && argv.includes("--conversation")) {
    process.stderr.write(`Conversation not found: ${argv[argv.indexOf("--conversation") + 1]}\n`);
    process.exit(1);
  }
  for (const line of readFileSync(fixture, "utf8").split("\n")) {
    if (!line) continue;
    process.stdout.write(`${line}\n`);
  }
  process.exit(Number(process.env.FAKE_AGY_EXIT ?? "0"));
});
