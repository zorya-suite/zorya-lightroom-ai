#!/usr/bin/env node

import { runRoundtripCli } from "./zorya/roundtrip.js";

// PT-BR: Binário CLI local do Caminho A (Lightroom desktop, sem plugin Lua).
// EN-GB: Local Path A CLI binary entrypoint (Lightroom desktop, no Lua plugin).
// AI-CTX: Delegates to runRoundtripCli with process.argv and process.env, preserving safe defaults.
async function main(): Promise<void> {
  const result = await runRoundtripCli(process.argv, process.env);
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
}

void main();
