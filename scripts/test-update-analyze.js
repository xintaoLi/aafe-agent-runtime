/*
 * Tencent is pleased to support the open source community by making
 * 蓝鲸智云PaaS平台 (BlueKing PaaS) available.
 * Copyright (C) 2021 THL A29 Limited, a Tencent company.  All rights reserved.
 * 蓝鲸智云PaaS平台 (BlueKing PaaS) is licensed under the MIT License.
 * License for 蓝鲸智云PaaS平台 (BlueKing PaaS):
 * ---------------------------------------------------
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
 * documentation files (the "Software"), to deal in the Software without restriction, including without limitation
 * the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
 * to permit persons to whom the Software is furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all copies or substantial portions of
 * the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
 * THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
 * CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
 * IN THE SOFTWARE.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  AGENTS_UPDATE_MAX_AGE_DAYS,
  checkAgentsUpdateStatus,
  isAgentsUpdateDue,
  parseUpdateAiOptions,
  parseUpdateOptions,
  readConfigLastUpdateTime,
  resolveAgentsModuleLabel,
  updateConfigLastUpdateTime
} from '../src/cli/update.js';
import { resolveForceAnalyzeDecision } from '../src/cli/prompts.js';
import { runMigrations } from '../src/cli/migrate.js';
import { buildModuleBundles } from '../src/static-analysis/modules/buildBundles.js';
import { AnalysisStorage, PRESERVED_ANALYZE_OUTPUT_DIRS } from '../src/static-analysis/storage/persist.js';
import { UPDATE_CHECK_SCRIPT_REL, writeUpdateCheckScript } from '../src/cli/updateCheckScript.js';
import { MemoryStore } from '../src/memory/MemoryStore.js';
import { taskCompletionHookScript } from '../src/cli/hookScripts.js';

const execFileAsync = promisify(execFile);

assert.deepEqual(PRESERVED_ANALYZE_OUTPUT_DIRS, ['tasks', 'refinements']);

const parsedDefault = parseUpdateOptions([]);
assert.equal(parsedDefault.analyze, undefined);
assert.equal(parsedDefault.yes, false);
assert.equal(parseUpdateOptions(['--auto-update']).autoUpdate, true);
assert.equal(parseUpdateOptions(['--no-auto-update']).autoUpdate, false);

const parsedForce = parseUpdateOptions(['--analyze']);
assert.equal(parsedForce.analyze, true);

const parsedAlias = parseUpdateOptions(['--force-analyze']);
assert.equal(parsedAlias.analyze, true);

const parsedSkip = parseUpdateOptions(['--no-analyze']);
assert.equal(parsedSkip.analyze, false);

const parsedYes = parseUpdateOptions(['--yes']);
assert.equal(parsedYes.yes, true);

const parsedManager = parseUpdateOptions([
  '--agent-manager',
  '--max-concurrent-tasks=8',
  '--task-output=.agent-state',
  '--no-agent-readiness-check',
  '--no-agent-recovery',
  '--sdd',
  '--sdd-root=specifications',
  '--sdd-schema=spec-driven',
  '--no-sdd-approval'
]);
assert.equal(parsedManager.agentManager, true);
assert.equal(parsedManager.maxConcurrentTasks, 8);
assert.equal(parsedManager.taskOutput, '.agent-state');
assert.equal(parsedManager.validateProjectRuntime, false);
assert.equal(parsedManager.recoverOnStart, false);
assert.equal(parsedManager.sddEnabled, true);
assert.equal(parsedManager.sddRoot, 'specifications');
assert.equal(parsedManager.sddSchema, 'spec-driven');
assert.equal(parsedManager.sddApprovalRequired, false);

assert.deepEqual(resolveForceAnalyzeDecision({}, { isTTY: false }), { forceAnalyze: true, shouldPrompt: false });
assert.deepEqual(resolveForceAnalyzeDecision({}, { isTTY: true }), { forceAnalyze: true, shouldPrompt: true });
assert.deepEqual(resolveForceAnalyzeDecision({ yes: true }, { isTTY: true }), { forceAnalyze: true, shouldPrompt: false });
assert.deepEqual(resolveForceAnalyzeDecision({ dryRun: true }, { isTTY: true }), { forceAnalyze: true, shouldPrompt: false });
assert.deepEqual(resolveForceAnalyzeDecision({ analyze: true }, { isTTY: true }), { forceAnalyze: true, shouldPrompt: false });
assert.deepEqual(resolveForceAnalyzeDecision({ analyze: false }, { isTTY: true }), { forceAnalyze: false, shouldPrompt: false });
assert.deepEqual(resolveForceAnalyzeDecision({ analyze: false, yes: true }, { isTTY: false }), { forceAnalyze: false, shouldPrompt: false });

const tmp = await mkdtemp(path.join(os.tmpdir(), 'aafe-update-analyze-'));
const output = '.aafe';
const outAbs = path.join(tmp, output);

await mkdir(path.join(outAbs, 'architecture'), { recursive: true });
await mkdir(path.join(outAbs, 'modules', 'legacy-mod'), { recursive: true });
await mkdir(path.join(outAbs, 'e2e', 'reports', 'run-1'), { recursive: true });
await mkdir(path.join(outAbs, 'runs', 'abc'), { recursive: true });
await mkdir(path.join(outAbs, 'tasks', 'task-1'), { recursive: true });
await writeFile(path.join(outAbs, 'stale.json'), '{"legacy":true}\n');
await writeFile(path.join(outAbs, 'architecture', 'index.md'), '# leftover\n');
await writeFile(path.join(outAbs, 'modules', 'legacy-mod', 'routes.json'), '[]\n');
await writeFile(path.join(outAbs, 'e2e', 'reports', 'run-1', 'report.json'), '{"ok":true}\n');
await writeFile(path.join(outAbs, 'runs', 'abc', 'run.json'), '{"id":"abc"}\n');
await writeFile(path.join(outAbs, 'tasks', 'task-1', 'task.json'), '{"id":"task-1"}\n');

const storage = new AnalysisStorage();
const result = await storage.persist(makeContext(tmp, { force: true, formats: ['json'] }));

assert.equal(result.mode, 'force');
assert.ok(result.forceMigration.removed.includes('stale.json'));
assert.ok(result.forceMigration.removed.includes('architecture'));
assert.ok(result.forceMigration.removed.includes('modules'));
assert.ok(result.forceMigration.removed.includes('e2e'));
assert.ok(result.forceMigration.removed.includes('runs'));
assert.equal(result.forceMigration.removed.includes('tasks'), false);

await assert.rejects(() => access(path.join(outAbs, 'stale.json')));
await assert.rejects(() => access(path.join(outAbs, 'architecture', 'index.md')));
await assert.rejects(() => access(path.join(outAbs, 'modules', 'legacy-mod', 'routes.json')));
await assert.rejects(() => access(path.join(outAbs, 'e2e')));
await assert.rejects(() => access(path.join(outAbs, 'runs')));

const taskRecord = await readFile(path.join(outAbs, 'tasks', 'task-1', 'task.json'), 'utf8');
assert.equal(JSON.parse(taskRecord).id, 'task-1');
assert.ok((await readFile(path.join(outAbs, 'manifest.json'), 'utf8')).includes('"version"'));

const migrateRoot = await mkdtemp(path.join(os.tmpdir(), 'aafe-migrate-runs-'));
await mkdir(path.join(migrateRoot, '.aafe', 'analyze', 'runs', 'run-old'), { recursive: true });
await mkdir(path.join(migrateRoot, '.aafe', 'runs', 'run-legacy'), { recursive: true });
await writeFile(path.join(migrateRoot, '.aafe', 'config.json'), JSON.stringify({ analyze: { output: '.aafe/analyze' } }, null, 2));
await writeFile(path.join(migrateRoot, '.aafe', 'analyze', 'runs', 'run-old', 'run.json'), '{"id":"run-old"}\n');
const migrationReport = await runMigrations(migrateRoot);
assert.ok(migrationReport.migrations.some((item) => item.id === 'cleanup-obsolete-analyze-runs'));
await assert.rejects(() => access(path.join(migrateRoot, '.aafe', 'analyze', 'runs')));
await assert.rejects(() => access(path.join(migrateRoot, '.aafe', 'runs')));
await rm(migrateRoot, { recursive: true, force: true });

const mergeRoot = await mkdtemp(path.join(os.tmpdir(), 'aafe-update-analyze-merge-'));
const mergeOut = path.join(mergeRoot, output);
await mkdir(mergeOut, { recursive: true });
await writeFile(path.join(mergeOut, 'stale.json'), '{"legacy":true}\n');

const mergeResult = await storage.persist(makeContext(mergeRoot, { force: false, formats: ['json'] }));
assert.equal(mergeResult.mode, 'merge');
assert.equal(mergeResult.forceMigration, null);
await access(path.join(mergeOut, 'stale.json'));
assert.equal(JSON.parse(await readFile(path.join(mergeOut, 'stale.json'), 'utf8')).legacy, true);

// A second non-forced scan must replace a populated index, using the same
// module bundles for the empty-scan guard and for the files it writes.
const scan = makeContext(mergeRoot, { force: false, formats: ['json'] });
scan.config.quiet = true;
const indexPath = path.join(mergeOut, 'modules', 'index.json');
const moduleIds = async () => JSON.parse(await readFile(indexPath, 'utf8')).modules.map(item => item.id);
scan.architecture.modules = [{ id: 'module:first', name: 'first', filePaths: [] }];
await storage.persist(scan);
assert.deepEqual(await moduleIds(), ['first']);
scan.architecture.modules.push({ id: 'module:second', name: 'second', filePaths: [] });
await storage.persist(scan);
assert.deepEqual(await moduleIds(), ['first', 'second']);

const prepared = buildModuleBundles(scan);
scan.architecture.modules = [];
const empty = buildModuleBundles(scan);
await storage.persist({ ...scan, moduleAnalysis: prepared });
assert.deepEqual(await moduleIds(), ['first', 'second']);
const previousIndex = await readFile(indexPath, 'utf8');
await assert.rejects(storage.persist(scan), { code: 'AAFE_ANALYZE_EMPTY_GUARD' });
scan.architecture.modules = [{ id: 'module:unused', name: 'unused', filePaths: [] }];
await assert.rejects(storage.persist({ ...scan, moduleAnalysis: empty }), { code: 'AAFE_ANALYZE_EMPTY_GUARD' });
assert.equal(await readFile(indexPath, 'utf8'), previousIndex);
const forced = { ...scan, config: { ...scan.config, force: true } };
await assert.rejects(storage.persist({ ...forced, moduleAnalysis: { bundles: {} } }), TypeError);
assert.equal(await readFile(indexPath, 'utf8'), previousIndex);
await storage.persist({ ...forced, moduleAnalysis: empty });
assert.deepEqual(await moduleIds(), []);

await rm(tmp, { recursive: true, force: true });
await rm(mergeRoot, { recursive: true, force: true });

// --- update-ai non-interactive defaults & AGENTS.md last-update-time -------
assert.equal(AGENTS_UPDATE_MAX_AGE_DAYS, 7);
const parsedAi = parseUpdateAiOptions(['--interactive']);
assert.equal(parsedAi.yes, true);
assert.equal(parsedAi.nonInteractive, true);
assert.equal(parsedAi.interactive, false);
assert.equal(parsedAi.maxAgeDays, 7);

assert.deepEqual(isAgentsUpdateDue(null, { now: '2026-12-07T00:00:00Z' }), { due: true, reason: 'missing', ageDays: null });
assert.deepEqual(isAgentsUpdateDue('2026-12-04', { now: '2026-12-07T00:00:00Z' }), { due: false, reason: 'fresh', ageDays: 3 });
assert.deepEqual(isAgentsUpdateDue('2026-11-30', { now: '2026-12-07T00:00:00Z' }), { due: true, reason: 'expired', ageDays: 7 });

const agentsTmp = await mkdtemp(path.join(os.tmpdir(), 'aafe-update-ai-'));
await mkdir(path.join(agentsTmp, '.aafe'), { recursive: true });
await writeFile(
  path.join(agentsTmp, '.aafe', 'config.json'),
  `${JSON.stringify({ runtime: '.aafe/runtime', 'last-update-time': '2026-11-01' }, null, 2)}\n`,
  'utf8'
);
assert.deepEqual(await readConfigLastUpdateTime(agentsTmp), {
  file: '.aafe/config.json',
  lastUpdateTime: '2026-11-01'
});

const checkBefore = await checkAgentsUpdateStatus(agentsTmp, {
  packageName: '@bkagents/agent-runtime',
  currentVersion: '0.2.34',
  latestVersion: '0.2.35',
  now: '2026-12-07T00:00:00Z'
});
assert.equal(checkBefore.initialized, false);
assert.equal(checkBefore.checkDue, true);
assert.equal(checkBefore.packageOutdated, true);
assert.equal(checkBefore.shouldRunUpdateAi, true);
assert.equal(checkBefore.recommendedAction, 'run-update-ai');

await mkdir(path.join(agentsTmp, '.aafe', 'runtime'), { recursive: true });
const checkOutdated = await checkAgentsUpdateStatus(agentsTmp, {
  packageName: '@bkagents/agent-runtime',
  currentVersion: '0.2.34',
  latestVersion: '0.2.35',
  now: '2026-12-07T00:00:00Z'
});
assert.equal(checkOutdated.initialized, true);
assert.equal(checkOutdated.recommendedAction, 'upgrade-package-and-run-update-ai');

const updatedConfig = await updateConfigLastUpdateTime(agentsTmp, { timestamp: '2026-12-07' });
assert.equal(updatedConfig.updated, true);
assert.equal(updatedConfig.file, '.aafe/config.json');
assert.equal(updatedConfig.lastUpdateTime, '2026-12-07');
const parsedConfig = JSON.parse(await readFile(path.join(agentsTmp, '.aafe', 'config.json'), 'utf8'));
assert.equal(parsedConfig['last-update-time'], '2026-12-07');
assert.equal(parsedConfig.runtime, '.aafe/runtime');

const checkFresh = await checkAgentsUpdateStatus(agentsTmp, {
  packageName: '@bkagents/agent-runtime',
  currentVersion: '0.2.35',
  latestVersion: '0.2.35',
  now: '2026-12-07T00:00:00Z'
});
assert.equal(checkFresh.checkDue, false);
assert.equal(checkFresh.shouldRunUpdateAi, false);
assert.equal(checkFresh.recommendedAction, 'none');

assert.equal(resolveAgentsModuleLabel('/repo/bklog/web', { moduleRelativePath: 'bklog/web' }), 'bklog/web');

// --- generated pre-task check script (.aafe/scripts/check-aafe-update.mjs) ---
const scriptResult = await writeUpdateCheckScript(agentsTmp);
assert.equal(scriptResult.written, true);
const scriptAbs = path.join(agentsTmp, UPDATE_CHECK_SCRIPT_REL);
await access(scriptAbs);
await writeFile(
  path.join(agentsTmp, 'package.json'),
  `${JSON.stringify({ name: 'fixture', devDependencies: { '@bkagents/agent-runtime': '^0.2.34' } }, null, 2)}\n`,
  'utf8'
);

const { stdout: missingVersion } = await execFileAsync(process.execPath, [scriptAbs, '--latest=0.2.34', '--dry-run']);
assert.equal(JSON.parse(missingVersion).action, 'would-update', 'declared ranges are not applied versions');
await updateConfigLastUpdateTime(agentsTmp, { currentVersion: '0.2.34' });
const { stdout: skipOut } = await execFileAsync(process.execPath, [scriptAbs, '--latest=0.2.34']);
const skipJson = JSON.parse(skipOut);
assert.equal(skipJson.action, 'skip');
assert.equal(skipJson.reason, 'up-to-date');

const { stdout: outdatedOut } = await execFileAsync(process.execPath, [scriptAbs, '--latest=0.2.35', '--dry-run']);
const outdatedJson = JSON.parse(outdatedOut);
assert.equal(outdatedJson.action, 'would-update');
assert.equal(outdatedJson.reason, 'outdated-package');
assert.ok(outdatedJson.command.includes('@bkagents/agent-runtime@0.2.35 update --yes'));
const { stdout: disabled } = await execFileAsync(process.execPath, [scriptAbs, '--session', '--latest=0.2.35', '--dry-run']);
assert.equal(disabled, '');
const modules = path.join(agentsTmp, 'node_modules');
await mkdir(path.join(modules, '@bkagents/agent-runtime'), { recursive: true });
await mkdir(path.join(modules, '.bin'), { recursive: true });
await writeFile(path.join(modules, '@bkagents/agent-runtime/package.json'), JSON.stringify({ name: '@bkagents/agent-runtime', version: '0.2.36' }));
await writeFile(path.join(modules, '.bin', process.platform === 'win32' ? 'aafe.cmd' : 'aafe'), '');
const { stdout: localOut } = await execFileAsync(process.execPath, [scriptAbs, '--offline', '--dry-run']);
assert.match(JSON.parse(localOut).command, /--no-install aafe update --yes/);
await updateConfigLastUpdateTime(agentsTmp, { currentVersion: '0.2.37' });
const { stdout: newerOut } = await execFileAsync(process.execPath, [scriptAbs, '--latest=0.2.35', '--dry-run']);
assert.equal(JSON.parse(newerOut).reason, 'newer-runtime');
await updateConfigLastUpdateTime(agentsTmp, { currentVersion: '0.2.36' });

await rm(path.join(agentsTmp, '.aafe', 'runtime'), { recursive: true, force: true });
const { stdout: uninitOut } = await execFileAsync(process.execPath, [scriptAbs, '--offline', '--dry-run']);
const uninitJson = JSON.parse(uninitOut);
assert.equal(uninitJson.action, 'would-update');
assert.equal(uninitJson.reason, 'uninitialized');

await rm(agentsTmp, { recursive: true, force: true });

// Exercise the real package CLI in an isolated project. Updating must refresh
// shared knowledge without rewriting or exporting project-owned records.
const sandbox = await mkdtemp(path.join(os.tmpdir(), 'aafe-update-memory-'));
try {
  await writeFile(path.join(sandbox, 'package.json'), '{"name":"example","private":true}');
  const cli = fileURLToPath(new URL('../bin/aafe.js', import.meta.url));
  const update = (...args) => execFileAsync(process.execPath, [
    cli, 'update', '--yes', '--no-analyze', '--no-global-guide', '--no-knowledge', '--editors=cursor', ...args
  ], { cwd: sandbox });
  await update('--help');
  await assert.rejects(access(path.join(sandbox, '.aafe')));
  await update('--auto-update');
  const store = new MemoryStore(sandbox);
  const config = async () => JSON.parse(await readFile(path.join(sandbox, '.aafe/config.json'), 'utf8'));
  assert.equal((await config()).upgrade.autoUpdate, true);
  assert.ok((await config())['last-runtime-version']);
  assert.equal((await store.search('滚动')).length, 3);
  assert.equal((await store.readRecords()).length, 0);
  const hook = path.join(sandbox, '.cursor/hooks/aafe-task-completion');
  assert.match(await readFile(hook, 'utf8'), /check-aafe-update\.mjs.*--session/);
  assert.match(taskCompletionHookScript({ moduleRelativePath: 'nested/app', autoUpdate: true }), /nested\/app\/\.aafe\/scripts/);
  const memory = path.join(sandbox, '.aafe/memory');
  const template = await readFile(path.join(memory, 'decisions.md'), 'utf8');
  await store.add({ type: 'decision', content: 'local decision', tags: ['example'] });
  const decision = await readFile(path.join(memory, 'decisions.md'), 'utf8');
  const backup = path.join(sandbox, '.aafe/migrations/generated-conflicts/.aafe/memory');
  await mkdir(backup, { recursive: true });
  const digest = createHash('sha256').update(decision).digest('hex').slice(0, 12);
  await writeFile(path.join(backup, `decisions.md.${digest}.legacy`), decision);
  await writeFile(path.join(memory, 'decisions.md'), template);
  await update('--restore-memory');
  assert.equal(await readFile(path.join(memory, 'decisions.md'), 'utf8'), decision);
  assert.equal((await config()).upgrade.autoUpdate, true);
  if (process.platform !== 'win32') {
    // Simulate installing a newer CLI while the registry is unavailable.
    const sandboxModules = path.join(sandbox, 'node_modules');
    await mkdir(path.join(sandboxModules, '.bin'), { recursive: true });
    await mkdir(path.join(sandboxModules, '@bkagents'), { recursive: true });
    await symlink(path.dirname(path.dirname(cli)), path.join(sandboxModules, '@bkagents/agent-runtime'));
    await symlink(cli, path.join(sandboxModules, '.bin/aafe'));
    const version = (await config())['last-runtime-version'];
    await updateConfigLastUpdateTime(sandbox, { currentVersion: '0.0.0' });
    const session = () => execFileAsync('bash', [hook], {
      cwd: sandbox, env: { ...process.env, npm_config_offline: 'true' }
    });
    const last = await session();
    assert.deepEqual(JSON.parse(last.stdout), {});
    assert.equal((await config())['last-runtime-version'], version, last.stderr);
    const { stdout } = await execFileAsync(process.execPath, [path.join(sandbox, UPDATE_CHECK_SCRIPT_REL), '--offline', '--dry-run']);
    assert.equal(JSON.parse(stdout).action, 'skip');
  }
  await update('--no-auto-update');
  assert.equal((await config()).upgrade.autoUpdate, false);
  assert.doesNotMatch(await readFile(hook, 'utf8'), /--session/);
  assert.equal(await readFile(path.join(memory, 'decisions.md'), 'utf8'), decision);
  assert.equal((await store.search('local decision')).length, 1);
  assert.equal((await store.search('滚动')).length, 3);
} finally {
  await rm(sandbox, { recursive: true, force: true });
}

console.log('update-analyze tests passed');

function makeContext(root, { force, formats }) {
  return {
    config: {
      root,
      output,
      force,
      formats,
      llm: {}
    },
    project: { name: 'fixture', root, version: '0.0.0' },
    runtime: { commit: null, stats: { files: 0, modules: 0, symbols: 0, dependencies: 0, flows: 0, features: 0, businessCandidates: 0 } },
    repository: { files: [], packages: [], entrypoints: [] },
    graph: { nodes: [], edges: [], symbols: [] },
    architecture: { modules: [], dependencies: [], risks: [] },
    dataflow: { flows: [], levels: {} },
    features: { candidates: [] },
    business: { candidates: [] },
    results: {}
  };
}
