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

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Reserved local-only scratch dir (gitignored; never committed to GitHub). */
export const LOCAL_E2E_MOCK_DIR = '.aafe/e2e/mock';

function expandHome(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function readJson(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function deepMerge(base, overlay) {
  if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) return overlay ?? base;
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [key, value] of Object.entries(overlay)) {
    out[key] = value && typeof value === 'object' && !Array.isArray(value)
      ? deepMerge(out[key], value)
      : value;
  }
  return out;
}

function readE2eMockScript(root) {
  const pkgPath = path.join(path.resolve(root), 'package.json');
  if (!existsSync(pkgPath)) return '';
  try {
    return JSON.parse(readFileSync(pkgPath, 'utf8'))?.scripts?.['e2e:mock'] ?? '';
  } catch {
    return '';
  }
}

/**
 * Load external standalone E2E repo & dataRoot mapping from `.aafe.config.json`.
 * All E2E runtime, Mock logic, Mock business data, and Test Cases live in the external
 * standalone E2E repository (e.g. bklog-e2e), NEVER inside GitHub product repositories.
 */
function loadLocalMockSettings(root) {
  const base = path.resolve(String(root || ''));
  const project = readJson(path.join(base, '.aafe', 'config.json')) || {};
  const local = readJson(path.join(base, '.aafe.config.json')) || {};
  const merged = deepMerge(project, local);
  const e2e = merged?.e2e || {};
  const localMock = e2e.localMock || {};
  const repoRootRaw = expandHome(e2e.repoRoot || '');
  const repoRoot = repoRootRaw ? path.resolve(repoRootRaw) : null;
  const configuredRunner = String(e2e.runnerCommand || '').trim();
  const repoCliRunner =
    !configuredRunner && repoRoot && existsSync(path.join(repoRoot, 'bin', 'cli.mjs'))
      ? `node ${path.join(repoRoot, 'bin', 'cli.mjs')} mock`
      : '';
  return {
    repoRoot,
    externalRunner: configuredRunner || repoCliRunner || null,
    dataRoot:
      localMock.dataRoot ||
      (repoRoot && existsSync(path.join(repoRoot, 'data')) ? path.join(repoRoot, 'data') : null),
    casesRel: localMock.casesRel || 'cases',
    mockRel: localMock.mockRel || 'mock',
    globalSmoke: localMock.globalSmoke || null,
    fromLocalFile: Boolean(local?.e2e?.localMock?.dataRoot || local?.e2e?.repoRoot || local?.e2e?.runnerCommand)
  };
}

export function resolveLocalE2eDocsRoot(root, env = process.env) {
  const base = path.resolve(String(root || ''));
  const raw = expandHome(env.BKLOG_E2E_DOCS_ROOT || env.AAFE_E2E_DOCS_ROOT);
  if (raw) return path.resolve(raw);
  const settings = loadLocalMockSettings(base);
  if (settings.dataRoot) {
    const configured = expandHome(settings.dataRoot);
    return path.isAbsolute(configured) ? path.resolve(configured) : path.resolve(base, configured);
  }
  return null;
}

export function localMockDocsStatus(root, env = process.env) {
  const base = path.resolve(String(root || ''));
  const settings = loadLocalMockSettings(base);
  const docsRoot = resolveLocalE2eDocsRoot(root, env);
  const casesDir = docsRoot ? path.join(docsRoot, settings.casesRel) : null;
  const mockDir = docsRoot ? path.join(docsRoot, settings.mockRel) : null;
  const globalSmokeDir =
    docsRoot && settings.globalSmoke?.localRel ? path.join(docsRoot, settings.globalSmoke.localRel) : null;
  let caseCount = 0;
  if (casesDir && existsSync(casesDir)) {
    try {
      caseCount = readdirSync(casesDir).filter((name) => name.endsWith('.yaml') || name.endsWith('.yml')).length;
    } catch {
      caseCount = 0;
    }
  }
  const envConfigured = Boolean(expandHome(env.BKLOG_E2E_DOCS_ROOT || env.AAFE_E2E_DOCS_ROOT || ''));
  const configured = Boolean(settings.dataRoot) || envConfigured;
  const outsideProject = docsRoot
    ? !(docsRoot === base || `${docsRoot}${path.sep}`.startsWith(`${base}${path.sep}`))
    : false;
  return {
    docsRoot,
    archRoot: casesDir ? path.dirname(casesDir) : null,
    casesDir,
    mockDir,
    globalSmokeDir,
    caseCount,
    configured,
    outsideProject,
    settings,
    ready: Boolean(docsRoot) && caseCount > 0 && outsideProject
  };
}

function runnerNeedsExternalDocs(script, externalRunner) {
  if (externalRunner) return true;
  const normalized = String(script || '').replaceAll('\\', '/');
  return /e2e-skills|bklog-e2e|\.aafe\/\.docs|architecture-chema|\.docs\//.test(normalized);
}

/**
 * Discover external standalone E2E runner bound via `.aafe.config.json` (e.g. bklog-e2e).
 * Product repositories (especially GitHub repos) must not contain E2E runners, mock payloads, or cases.
 */
export function discoverLocalMockE2e(root) {
  const base = path.resolve(String(root || ''));
  const scenesDir = path.join(base, LOCAL_E2E_MOCK_DIR, 'scenes');
  const reserved = existsSync(path.join(base, LOCAL_E2E_MOCK_DIR, 'scene.json')) || existsSync(scenesDir);
  const scenes = existsSync(scenesDir)
    ? readdirSync(scenesDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
    : [];
  const script = readE2eMockScript(base);
  const docs = localMockDocsStatus(base);
  const externalRunner = docs.settings?.externalRunner || null;
  const runner = externalRunner || (script.trim() ? 'npm run e2e:mock' : null);
  const needsDocs = runnerNeedsExternalDocs(script, externalRunner);
  return {
    available: reserved || Boolean(runner),
    mockDir: LOCAL_E2E_MOCK_DIR,
    repoRoot: docs.settings?.repoRoot || null,
    externalRunner,
    docsRoot: docs.docsRoot,
    docsReady: docs.ready,
    docsCaseCount: docs.caseCount,
    docsOutsideProject: docs.outsideProject,
    globalSmokeDir: docs.globalSmokeDir,
    needsDocs,
    scenes,
    runner
  };
}

/**
 * Never copy E2E packages, mock payloads, or test cases into product worktrees.
 * All E2E runtime and data live outside the product repo and are bound via `.aafe.config.json`.
 */
export function localMockAssetPaths(_root) {
  return [];
}

export function ensureLocalMockLayout(root) {
  const dir = path.join(path.resolve(root), LOCAL_E2E_MOCK_DIR);
  mkdirSync(path.join(dir, 'scenes'), { recursive: true });
  const indexPath = path.join(dir, 'scene.json');
  if (!existsSync(indexPath)) {
    writeFileSync(indexPath, `${JSON.stringify({ scenes: [] }, null, 2)}\n`);
  }
  return dir;
}

/**
 * Inspect or delegate local mock UI test execution to the external standalone E2E runner.
 * Missing external dataRoot or in-repo dataRoot → not-run.
 */
export function runLocalMockCommand(root, { run = false, write = false } = {}) {
  if (write) ensureLocalMockLayout(root);
  const found = discoverLocalMockE2e(root);
  if (!found.available) {
    return { status: 'skipped', reason: 'local-mock-not-configured', verdict: 'not-run', ...found };
  }
  if (!run) {
    return { status: 'ready', reason: null, verdict: 'not-run', ...found };
  }
  if (!found.runner) {
    return { status: 'skipped', reason: 'local-mock-runner-missing', verdict: 'not-run', ...found };
  }
  if (found.needsDocs && !found.docsReady) {
    const inRepoConfigured = found.docsRoot && found.docsOutsideProject === false && found.docsCaseCount > 0;
    return {
      status: 'skipped',
      reason: inRepoConfigured ? 'local-mock-docs-in-repo' : 'local-mock-docs-missing',
      verdict: 'not-run',
      hint: inRepoConfigured
        ? 'E2E dataRoot must be outside the product repository. Run standalone `bklog-e2e init` to bind external dataRoot in .aafe.config.json.'
        : 'Install standalone bklog-e2e skills and run `bklog-e2e init` in the target project to bind e2e.repoRoot and external dataRoot in .aafe.config.json.',
      ...found
    };
  }
  const docsAbs = resolveLocalE2eDocsRoot(root);
  const projectAbs = path.resolve(root);
  const sharedEnv = {
    ...process.env,
    BKLOG_E2E_PROJECT_ROOT: projectAbs,
    AAFE_PROJECT_ROOT: projectAbs,
    AAFE_E2E_MOCK_DIR: path.join(projectAbs, LOCAL_E2E_MOCK_DIR),
    ...(docsAbs ? { AAFE_E2E_DOCS_ROOT: docsAbs, BKLOG_E2E_DOCS_ROOT: docsAbs } : {})
  };
  const result = found.externalRunner
    ? spawnSync(found.externalRunner, {
        cwd: projectAbs,
        shell: true,
        env: sharedEnv,
        encoding: 'utf8',
        stdio: 'inherit'
      })
    : spawnSync('npm', ['run', 'e2e:mock'], {
        cwd: projectAbs,
        env: sharedEnv,
        encoding: 'utf8',
        stdio: 'inherit'
      });
  const ok = result.status === 0;
  return {
    status: ok ? 'passed' : 'failed',
    reason: ok ? null : 'local-mock-runner-failed',
    verdict: ok ? 'passed' : 'failed',
    exitCode: result.status,
    ...found
  };
}
