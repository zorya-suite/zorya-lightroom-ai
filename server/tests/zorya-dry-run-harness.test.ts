import { afterEach, describe, expect, it } from "@jest/globals";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseAllowedCatalogs } from "../src/catalog-guard.js";
import { createMcpServer } from "../src/create-server.js";
import type { ToolResponse } from "../src/tool-handler.js";
import {
  assertSyntheticSandboxDir,
  createSyntheticJpegBuffer,
  createSyntheticRecipe,
  runDryRunCli,
  runSyntheticDryRunHarness,
} from "../src/zorya/dry-run-harness.js";
import { runRoundtripCli } from "../src/zorya/roundtrip.js";

// PT-BR: Suíte Jest do harness sintético dry-run (Caminho A, Caminho B, portão de IA, guardas e regressões).
// EN-GB: Jest suite for the synthetic dry-run harness (Path A, Path B, AI gate, safety guards, and regressions).
// AI-CTX: Runs completely offline with code-generated temp fixtures; never touches real Lightroom catalogs or photos.
describe("Zorya Synthetic Dry-Run Harness (No Real Catalog)", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zorya-harness-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("executes all synthetic Path A, Path B, AI gate, safety, and idempotency checks cleanly", async () => {
    const report = await runSyntheticDryRunHarness();

    expect(report.ok).toBe(true);
    expect(report.mode).toBe("synthetic_dry_run_only");
    expect(report.ai_gate_default_off).toBe(true);
    expect(report.real_catalog_touched).toBe(false);
    expect(report.network_calls_attempted).toBe(0);
    expect(report.temp_workspace_cleaned).toBe(true);
    expect(report.summary.failed).toBe(0);
    expect(report.summary.passed).toBe(report.summary.total);
    expect(report.summary.total).toBeGreaterThanOrEqual(11);

    const scopes = new Set(report.checks.map((c) => c.scope));
    expect(scopes.has("safety")).toBe(true);
    expect(scopes.has("path_a")).toBe(true);
    expect(scopes.has("path_b")).toBe(true);
    expect(scopes.has("ai_gate")).toBe(true);
    expect(scopes.has("idempotency")).toBe(true);
  });

  it("is deterministic and idempotent across repeat harness runs", async () => {
    const first = await runSyntheticDryRunHarness();
    const second = await runSyntheticDryRunHarness();

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.checks).toEqual(second.checks);
    expect(first.summary).toEqual(second.summary);
  });

  it("refuses unsafe sandbox directories (real .lrcat paths, home folders, and repository paths)", () => {
    expect(() =>
      assertSyntheticSandboxDir(path.join(os.homedir(), "Pictures", "Lightroom", "Real.lrcat")),
    ).toThrow(/Refusing real or catalog-like path/i);

    expect(() =>
      assertSyntheticSandboxDir(path.join(os.homedir(), "Pictures", "Lightroom")),
    ).toThrow(/outside os\.tmpdir\(\)/i);

    expect(() =>
      assertSyntheticSandboxDir(process.cwd()),
    ).toThrow(/outside the repository/i);

    const dir = makeTempDir();
    const escapeLink = path.join(dir, "escape-to-home");
    try {
      fs.symlinkSync(os.homedir(), escapeLink, "dir");
      expect(() =>
        assertSyntheticSandboxDir(path.join(escapeLink, "missing-a", "missing-b")),
      ).toThrow(/outside os\.tmpdir\(\)/i);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES") throw err;
    }
  });

  it("supports CLI --help, --json, default Markdown output, and fails closed on unsafe --sandbox-dir", async () => {
    const helpRes = await runDryRunCli(["node", "dry-run-bin.js", "--help"]);
    expect(helpRes.ok).toBe(true);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("ZORYA_AI_ENABLED=false");

    const jsonRes = await runDryRunCli(["node", "dry-run-bin.js", "--json"]);
    expect(jsonRes.ok).toBe(true);
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { ok: boolean; real_catalog_touched: boolean };
    expect(parsed.ok).toBe(true);
    expect(parsed.real_catalog_touched).toBe(false);

    const unsafeRes = await runDryRunCli([
      "node",
      "dry-run-bin.js",
      "--sandbox-dir",
      path.join(os.homedir(), "Pictures", "Lightroom"),
    ]);
    expect(unsafeRes.ok).toBe(false);
    expect(unsafeRes.exitCode).toBe(1);
    expect(unsafeRes.stderr).toContain("outside os.tmpdir()");

    const unknownRes = await runDryRunCli(["node", "dry-run-bin.js", "--invalid-flag"]);
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.exitCode).toBe(2);
  });

  // PT-BR: Testes de regressão para os bloqueios de segurança adicionados ao Caminho A (roundtrip.ts).
  // EN-GB: Regression tests for the safety guards added to Path A (roundtrip.ts).
  // AI-CTX: Guards against trailing-slash .lrcat paths, .lrcat directories, and input recipe overwrite collisions.
  it("regression: Path A refuses trailing-slash .lrcat, catalog folders, and input-file overwrites", async () => {
    const dir = makeTempDir();
    const catalogDir = path.join(dir, "CatalogFolder");
    fs.mkdirSync(catalogDir, { recursive: true });
    const dummyCatalog = path.join(catalogDir, "Synthetic.lrcat");
    fs.writeFileSync(dummyCatalog, "SYNTHETIC_MARKER", "utf8");

    const photoPath = path.join(dir, "shot.jpg");
    const recipePath = path.join(dir, "shot.zorya-report.json");
    const recipeText = JSON.stringify(createSyntheticRecipe(), null, 2);
    fs.writeFileSync(photoPath, createSyntheticJpegBuffer());
    fs.writeFileSync(recipePath, recipeText, "utf8");

    const trailingSlashRes = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--recipe", recipePath, "--out-dir", `${dummyCatalog}${path.sep}`],
      { ZORYA_READ_ONLY: "false" },
    );
    expect(trailingSlashRes.ok).toBe(false);
    expect(trailingSlashRes.exitCode).toBe(2);
    expect(trailingSlashRes.stderr).toContain(".lrcat");

    const walRes = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--recipe", recipePath, "--out-dir", `${dummyCatalog}-wal`],
      { ZORYA_READ_ONLY: "false" },
    );
    expect(walRes.ok).toBe(false);
    expect(walRes.exitCode).toBe(2);

    const catalogDirRes = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--recipe", recipePath, "--out-dir", catalogDir],
      { ZORYA_READ_ONLY: "false" },
    );
    expect(catalogDirRes.ok).toBe(false);
    expect(catalogDirRes.exitCode).toBe(1);
    expect(catalogDirRes.stderr).toContain("containing a Lightroom catalog");
    expect(fs.readdirSync(catalogDir)).toEqual(["Synthetic.lrcat"]);

    const overwriteRes = await runRoundtripCli(
      ["node", "roundtrip-bin.js", "--photo", photoPath, "--recipe", recipePath, "--out-dir", dir],
      { ZORYA_READ_ONLY: "false" },
    );
    expect(overwriteRes.ok).toBe(false);
    expect(overwriteRes.exitCode).toBe(1);
    expect(overwriteRes.stderr).toContain("Refusing to overwrite input file");
    expect(fs.readFileSync(recipePath, "utf8")).toBe(recipeText);
  });

  // PT-BR: Exercita o servidor MCP do Caminho B ponta a ponta em memória via InMemoryTransport sem Lightroom Classic.
  // EN-GB: Exercises the Path B MCP server end-to-end in memory via InMemoryTransport without Lightroom Classic.
  // AI-CTX: Proves read-only mode and allowed-catalog guards block writes over JSON-RPC before reaching any bridge.
  it("exercises Path B MCP JSON-RPC server in memory: enforces read-only and allowed-catalog guards", async () => {
    const dir = makeTempDir();
    const syntheticCatalog = path.join(dir, "SyntheticTest.lrcat");
    const simulatedProdCatalog = path.join(os.homedir(), "Pictures", "Lightroom", "Production.lrcat");

    // 1. Default safe posture: readOnly=true, allowedCatalogs=locked
    const callsDefault: string[] = [];
    const serverDefault = createMcpServer(
      {
        callTool: async (name): Promise<ToolResponse> => {
          callsDefault.push(name);
          return { content: [{ type: "text", text: JSON.stringify({ path: syntheticCatalog }) }] };
        },
      },
      { toolsets: ["core", "develop", "masks"], readOnly: true, allowedCatalogs: parseAllowedCatalogs(undefined) },
    );
    const [clientTransport1, serverTransport1] = InMemoryTransport.createLinkedPair();
    const client1 = new Client({ name: "zorya-dry-run-client", version: "1.0.0" });
    await Promise.all([serverDefault.connect(serverTransport1), client1.connect(clientTransport1)]);

    try {
      const listed = await client1.listTools();
      const toolNames = new Set(listed.tools.map((t) => t.name));
      expect(toolNames.has("get_catalog_info")).toBe(true);
      expect(toolNames.has("set_develop_settings")).toBe(false);
      expect(toolNames.has("create_virtual_copies")).toBe(false);

      const writeAttempt = await client1.callTool({
        name: "set_develop_settings",
        arguments: { photo_id: 1, settings: { Exposure2012: 0.2 } },
      });
      expect(writeAttempt.isError).toBe(true);

      const saveToAttempt = await client1.callTool({
        name: "get_photo_preview",
        arguments: { photo_id: 1, save_to: dir },
      });
      expect(saveToAttempt.isError).toBe(true);

      const exportRenderAttempt = await client1.callTool({
        name: "get_photo_preview",
        arguments: { photo_id: 1, render: "export" },
      });
      expect(exportRenderAttempt.isError).toBe(true);
      expect(callsDefault).toEqual([]);

      const readAttempt = await client1.callTool({ name: "get_catalog_info", arguments: {} });
      expect(readAttempt.isError).toBeFalsy();
      expect(callsDefault).toEqual(["get_catalog_info"]);
    } finally {
      await client1.close();
      await serverDefault.close();
    }

    // 2. readOnly=false, allowlist pinned strictly to synthetic temp catalog -> refuses simulated production catalog
    const callsScoped: string[] = [];
    const serverScoped = createMcpServer(
      {
        callTool: async (name): Promise<ToolResponse> => {
          callsScoped.push(name);
          if (name === "get_catalog_info") {
            return { content: [{ type: "text", text: JSON.stringify({ path: simulatedProdCatalog }) }] };
          }
          return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
        },
      },
      {
        toolsets: ["core", "develop"],
        readOnly: false,
        allowedCatalogs: parseAllowedCatalogs(syntheticCatalog),
      },
    );
    const [clientTransport2, serverTransport2] = InMemoryTransport.createLinkedPair();
    const client2 = new Client({ name: "zorya-dry-run-client-2", version: "1.0.0" });
    await Promise.all([serverScoped.connect(serverTransport2), client2.connect(clientTransport2)]);

    try {
      const blockedWrite = await client2.callTool({
        name: "set_develop_settings",
        arguments: { photo_id: 1, settings: { Exposure2012: 0.2 } },
      });
      expect(blockedWrite.isError).toBe(true);
      // Only get_catalog_info was queried to verify the guard; set_develop_settings never reached the bridge
      expect(callsScoped).toEqual(["get_catalog_info"]);
    } finally {
      await client2.close();
      await serverScoped.close();
    }
  });
});
