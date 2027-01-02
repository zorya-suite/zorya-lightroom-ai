export * from "./privacy.js";
export * from "./preset-library.js";
export * from "./style-profile.js";
export * from "./validator.js";
export * from "./model-router.js";
export * from "./recipe-engine.js";
export * from "./safe-apply.js";
export * from "./batch-report.js";
// PT-BR: Exporta o avaliador local foto a foto do Caminho A (Lightroom desktop, sem plugin).
// EN-GB: Exports the Path A photo-by-photo local round-trip evaluator (Lightroom desktop, no plugin).
// AI-CTX: Keeps Path A CLI logic reusable and testable via the shared zorya barrel.
export * from "./roundtrip.js";
// PT-BR: Exporta o harness sintético dry-run (sem Lightroom Classic e sem catálogo real).
// EN-GB: Exports the synthetic dry-run harness (no Lightroom Classic and no real catalog).
// AI-CTX: Exposes runSyntheticDryRunHarness and runDryRunCli for tests and CLI usage.
export * from "./dry-run-harness.js";
// PT-BR: Exporta os guardas de E/S, symlink, traversal, limites de tamanho e XMP/XXE.
// EN-GB: Exports I/O, symlink, traversal, size-cap, and XMP/XXE security guards.
// AI-CTX: Exposes io-guard constants and SecurityGuardError for tests and downstream callers.
export * from "./io-guard.js";
// PT-BR: Exporta o contrato opcional e isolado de Colab para denoise pesado (opt-in desligado por padrão).
// EN-GB: Exports the isolated optional Colab heavy-denoise contract (opt-in disabled by default).
// AI-CTX: File-based handoff only; zero secrets, no auto-upload, no catalog writes.
export * from "./colab-denoise.js";
// PT-BR: Exporta guardas isolados do Caminho B (plugin Lua e MCP) verificáveis sem Lightroom Classic.
// EN-GB: Exports isolated Path B (Lua plugin and MCP) guards verifiable without Lightroom Classic.
// AI-CTX: All opt-in gates default to false/locked; includes static Lua invariant verifier.
export * from "./path-b-guards.js";
