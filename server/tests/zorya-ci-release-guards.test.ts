import { describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// PT-BR: Testes sintéticos garantindo que workflows, auto-merge, Renovate e manutenção de versão permaneçam travados.
// EN-GB: Synthetic tests ensuring workflows, auto-merge, Renovate, and version maintenance stay locked down.
// AI-CTX: Jest runs with cwd = server/; reads repository files locally with zero network or catalog access.
const repoRoot = path.resolve(process.cwd(), '..');
const workflowsDir = path.join(repoRoot, '.github', 'workflows');

function readRepoFile(...rel: string[]): string {
  return fs.readFileSync(path.join(repoRoot, ...rel), 'utf8').replaceAll('\r\n', '\n');
}

describe('CI, auto-merge, release, and version maintenance guards (issue #16)', () => {
  it('disables Renovate auto-merge and platform auto-merge', () => {
    const renovate = JSON.parse(readRepoFile('renovate.json')) as {
      automerge?: boolean;
      platformAutomerge?: boolean;
    };
    expect(renovate.automerge).toBe(false);
    expect(renovate.platformAutomerge).toBe(false);
  });

  it('locks auto-merge.yml to manual dispatch, read-only permissions, and fail-closed gate', () => {
    const workflow = readRepoFile('.github', 'workflows', 'auto-merge.yml');
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).not.toMatch(/^\s*pull_request:/m);
    expect(workflow).not.toContain('contents: write');
    expect(workflow).not.toContain('pull-requests: write');
    expect(workflow).not.toContain('gh pr merge');
    expect(workflow).toContain("ZORYA_AI_ENABLED: 'false'");
    expect(workflow).toContain("ZORYA_AUTO_MERGE_ENABLED: 'false'");
  });

  it('locks release.yml with read-only default permissions and fail-closed release/publish gates', () => {
    const workflow = readRepoFile('.github', 'workflows', 'release.yml');
    expect(workflow).toMatch(/^permissions:\n\s+contents:\s+read/m);
    expect(workflow).toContain("ZORYA_AI_ENABLED: 'false'");
    expect(workflow).toContain("ZORYA_ALLOW_PAID_AI: 'false'");
    expect(workflow).toContain("ZORYA_RELEASE_ENABLED: 'false'");
    expect(workflow).toContain("ZORYA_PUBLISH_ENABLED: 'false'");
    expect(workflow).toContain('Enforce release gate (fail-closed)');
    expect(workflow.match(/Enforce publish gate \(fail-closed\)/g)?.length).toBe(2);
  });

  it('keeps all fail-closed Zorya runtime gates and packaging checks active in ci.yml', () => {
    const workflow = readRepoFile('.github', 'workflows', 'ci.yml');
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).toMatch(/^permissions:\n\s+contents:\s+read/m);
    expect(workflow).toContain("ZORYA_AI_ENABLED: 'false'");
    expect(workflow).toContain("ZORYA_ALLOW_PAID_AI: 'false'");
    expect(workflow).toContain("ZORYA_COLAB_DENOISE_ENABLED: 'false'");
    expect(workflow).toContain("ZORYA_PATH_B_ENABLED: 'false'");
    expect(workflow).toContain("ZORYA_ALLOW_REAL_PHOTOS: 'false'");
    expect(workflow).toContain("ZORYA_ALLOW_REAL_CATALOG: 'false'");
    expect(workflow).toContain("LIGHTROOM_MCP_READ_ONLY: 'true'");
    expect(workflow).toContain('node scripts/bump-version.mjs --check');
    expect(workflow).toContain('node scripts/package-release.mjs --check');
  });

  it('requires SHA-pinned actions, workflow_dispatch, read-only top-level permissions, and AI gate OFF in every workflow', () => {
    const files = fs
      .readdirSync(workflowsDir)
      .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
      .sort();
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = readRepoFile('.github', 'workflows', file);
      expect(content).toContain('workflow_dispatch:');
      expect(content).toMatch(/^permissions:\n\s+contents:\s+read/m);
      expect(content).toContain("ZORYA_AI_ENABLED: 'false'");

      for (const match of content.matchAll(/uses:\s*([^\s#]+)/g)) {
        const ref = match[1];
        expect(`${file}: ${ref}`).toMatch(/^[^@]+@[0-9a-f]{40}$/);
      }
    }
  });

  it('verifies bump-version.mjs --check agrees and --dry-run does not mutate version files', () => {
    const script = path.join(repoRoot, 'scripts', 'bump-version.mjs');
    const checkOut = execFileSync(process.execPath, [script, '--check'], { encoding: 'utf8' });
    expect(checkOut).toContain('all sources agree');

    const pkgPath = path.join(repoRoot, 'server', 'package.json');
    const before = fs.readFileSync(pkgPath, 'utf8');
    const dryRunOut = execFileSync(process.execPath, [script, '--bump=patch', '--dry-run'], {
      encoding: 'utf8',
    });
    const after = fs.readFileSync(pkgPath, 'utf8');

    expect(dryRunOut).toContain('version=');
    expect(after).toBe(before);
  });
});
