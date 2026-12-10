import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('../scripts/security-check.mjs', import.meta.url));
const environment = {
  PATH: process.env.PATH ?? '',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_COUNT: '0',
};
const validPackage = {
  packageManager: 'pnpm@11.19.0',
  engines: { node: '24.x' },
  dependencies: { example: '1.2.3' },
  scripts: Object.fromEntries(['lint', 'typecheck', 'test', 'build', 'security:check', 'security:history', 'verify'].map(name => [name, 'fixture'])),
};
const validDeployment = { git: { deploymentEnabled: false } };

function git(repo: string, ...args: string[]) {
  return execFileSync('git', args, { cwd: repo, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
}

function writeConfig(repo: string, name: string, value: unknown) {
  writeFileSync(join(repo, name), JSON.stringify(value));
}

function withRepository(run: (repo: string) => void) {
  const repo = mkdtempSync(join(tmpdir(), 'gain-security-check-'));
  try {
    git(repo, 'init', '--quiet');
    writeConfig(repo, 'package.json', validPackage);
    writeConfig(repo, 'vercel.json', validDeployment);
    git(repo, 'add', '--', 'package.json', 'vercel.json');
    run(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function checkStaged(repo: string) {
  const result = spawnSync(process.execPath, [checker, '--staged'], { cwd: repo, env: environment, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

test('staged checks accept valid index settings despite invalid working files', () => {
  withRepository(repo => {
    writeFileSync(join(repo, 'package.json'), '{');
    writeFileSync(join(repo, 'vercel.json'), '{');
    const result = checkStaged(repo);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, 'passed');
  });
});

test('staged checks reject unsafe package settings hidden by safe working files', () => {
  withRepository(repo => {
    const scripts = { ...validPackage.scripts };
    delete scripts.lint;
    writeConfig(repo, 'package.json', { ...validPackage, engines: { node: '22.x' }, dependencies: { example: '^1.2.3' }, scripts });
    git(repo, 'add', '--', 'package.json');
    writeConfig(repo, 'package.json', validPackage);
    const result = checkStaged(repo);
    assert.equal(result.status, 1);
    const findings = JSON.parse(result.stderr).findings;
    for (const rule of ['runtime-standard', 'unpinned-dependency:example', 'missing-script:lint']) {
      assert.ok(findings.some((finding: { file: string; rule: string }) => finding.file === 'package.json' && finding.rule === rule));
    }
  });
});

test('staged checks reject automatic deployment hidden by safe working files', () => {
  withRepository(repo => {
    writeConfig(repo, 'vercel.json', { git: { deploymentEnabled: true } });
    git(repo, 'add', '--', 'vercel.json');
    writeConfig(repo, 'vercel.json', validDeployment);
    const result = checkStaged(repo);
    assert.equal(result.status, 1);
    assert.ok(JSON.parse(result.stderr).findings.some((finding: { file: string; rule: string }) => finding.file === 'vercel.json' && finding.rule === 'automatic-deployment-enabled'));
  });
});

for (const name of ['package.json', 'vercel.json']) {
  test(`staged checks reject invalid JSON in ${name} without exposing its content`, () => {
    withRepository(repo => {
      const marker = 'private-invalid-json-marker';
      writeFileSync(join(repo, name), `{"value":"${marker}`);
      git(repo, 'add', '--', name);
      writeConfig(repo, name, name === 'package.json' ? validPackage : validDeployment);
      const result = checkStaged(repo);
      assert.equal(result.status, 1);
      const report = JSON.parse(result.stderr);
      assert.equal(report.status, 'failed');
      assert.ok(report.findings.some((finding: { file: string }) => finding.file === name));
      assert.doesNotMatch(result.stdout + result.stderr, new RegExp(marker));
    });
  });

  test(`staged checks reject missing index ${name} despite a valid working file`, () => {
    withRepository(repo => {
      git(repo, 'rm', '--cached', '--force', '--', name);
      const result = checkStaged(repo);
      assert.equal(result.status, 1);
      const report = JSON.parse(result.stderr);
      assert.equal(report.status, 'failed');
      assert.ok(report.findings.some((finding: { file: string }) => finding.file === name));
    });
  });

  test(`staged checks reject a non-object ${name} without crashing`, () => {
    withRepository(repo => {
      writeConfig(repo, name, null);
      git(repo, 'add', '--', name);
      writeConfig(repo, name, name === 'package.json' ? validPackage : validDeployment);
      const result = checkStaged(repo);
      assert.equal(result.status, 1);
      const report = JSON.parse(result.stderr);
      assert.equal(report.status, 'failed');
      assert.ok(report.findings.some((finding: { file: string }) => finding.file === name));
    });
  });
}
