#!/usr/bin/env node

import { runDryRunCli } from "./zorya/dry-run-harness.js";

// PT-BR: Binário CLI do harness sintético dry-run (zero catálogo real, zero rede, zero Lightroom Classic).
// EN-GB: Synthetic dry-run harness CLI entrypoint (zero real catalog, zero network, zero Lightroom Classic).
// AI-CTX: Delegates to runDryRunCli with process.argv and sets process.exitCode deterministically.
async function main(): Promise<void> {
  const result = await runDryRunCli(process.argv);
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
}

void main();
