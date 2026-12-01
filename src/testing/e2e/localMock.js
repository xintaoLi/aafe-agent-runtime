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

/** Reserved directory for generic local mock payloads. Update scene files here. */
export const LOCAL_E2E_MOCK_DIR = '.aafe/e2e/mock';

/** Legacy in-repo private docs path (deprecated; prefer e2e.localMock.dataRoot outside the repo). */
export const LOCAL_E2E_DOCS_ROOT = path.join('.aafe', '.docs');
export const LOCAL_E2E_ARCH_REL = path.join(LOCAL_E2E_DOCS_ROOT, 'architecture-chema');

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

function loadLocalMockSettings(root) {
  const base = path.resolve(String(root || ''));
  const project = readJson(path.join(base, '.aafe', 'config.json')) || {};
  const local = readJson(path.join(base, '.aafe.config.json')) || {};
  const merged = deepMerge(project, local);
  const localMock = merged?.e2e?.localMock || {};
  return {
    dataRoot: localMock.dataRoot || null,
    casesRel: localMock.casesRel || path.join('architecture-chema', 'cases'),
    mockRel: localMock.mockRel || path.join('architecture-chema', 'mock'),
    globalSmoke: localMock.globalSmoke || {
      projectId: 'bk_log_web',
      remoteDirectory: 'bk_log_web/GLOBAL_SMOKE',
      localRel: 'GLOBAL_SMOKE'
    },
    fromLocalFile: Boolean(local?.e2e?.localMock?.dataRoot)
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
  return path.join(base, LOCAL_E2E_DOCS_ROOT);
}

export function localMockDocsStatus(root, env = process.env) {
  const base = path.resolve(String(root || ''));
  const settings = loadLocalMockSettings(base);
  const docsRoot = resolveLocalE2eDocsRoot(root, env);
  const casesDir = path.join(docsRoot, settings.casesRel);
  const mockDir = path.join(docsRoot, settings.mockRel);
  const globalSmokeDir = path.join(docsRoot, settings.globalSmoke?.localRel || 'GLOBAL_SMOKE');
  let caseCount = 0;
  if (existsSync(casesDir)) {
    try {
      caseCount = readdirSync(casesDir).filter((name) => name.endsWith('.yaml') || name.endsWith('.yml')).length;
    } catch {
      caseCount = 0;
    }
  }
  const envConfigured = Boolean(expandHome(process.env.BKLOG_E2E_DOCS_ROOT || process.env.AAFE_E2E_DOCS_ROOT || ''));
  const configured = Boolean(settings.dataRoot) || envConfigured;
  const outsideProject = !(
    docsRoot === base || `${docsRoot}${path.sep}`.startsWith(`${base}${path.sep}`)
  );
  return {
    docsRoot,
    archRoot: path.dirname(casesDir),
    casesDir,
    mockDir,
    globalSmokeDir,
    caseCount,
    configured,
    outsideProject,
    settings,
    // Ready only when cases exist under an outside-repo dataRoot (or legacy empty until configured).
    ready: caseCount > 0 && (!configured || outsideProject)
  };
}

function runnerNeedsPrivateDocs(script) {
  const normalized = String(script || '').replaceAll('\\', '/');
  return /e2e-skills|\.aafe\/\.docs|architecture-chema|\.docs\//.test(normalized);
}

/**
 * A project verifies UI locally when it has mock scenes, or an `e2e:mock`
 * script that starts the app and intercepts APIs. Neither path needs analyze
 * output or a logged-in session.
 */
export function discoverLocalMockE2e(root) {
  const base = path.resolve(String(root || ''));
  const scenesDir = path.join(base, LOCAL_E2E_MOCK_DIR, 'scenes');
  const reserved = existsSync(path.join(base, LOCAL_E2E_MOCK_DIR, 'scene.json')) || existsSync(scenesDir);
  const scenes = existsSync(scenesDir)
    ? readdirSync(scenesDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
    : [];
  const script = readE2eMockScript(base);
  const runner = script.trim() ? 'npm run e2e:mock' : null;
  const docs = localMockDocsStatus(base);
  const needsDocs = runnerNeedsPrivateDocs(script);
  return {
    available: reserved || Boolean(runner),
    mockDir: LOCAL_E2E_MOCK_DIR,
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
 * Paths to copy into a task worktree for local mock.
 * Never copies private cases/mock/GLOBAL_SMOKE (configured outside the repo).
 * Copies packages/e2e-skills when the runner points there.
 */
export function localMockAssetPaths(root) {
  const base = path.resolve(String(root || ''));
  const script = readE2eMockScript(base);
  const token = String(script).split(/\s+/).find((part) => part.includes('/') && !part.startsWith('-'));
  if (!token) return [];
  const normalized = token.replaceAll('\\', '/');

  if (normalized.includes('packages/e2e-skills/') || normalized.includes('packages/e2e-skills')) {
    const pkgRel = 'packages/e2e-skills';
    if (!existsSync(path.join(base, pkgRel))) return [];
    return [pkgRel];
  }

  if (
    normalized.includes('.aafe/.docs/')
    || normalized.includes('.aafe/docs/architecture-chema/')
    || normalized.includes('.docs/architecture-chema/')
  ) {
    return [];
  }

  const abs = path.resolve(base, token);
  const relative = path.relative(base, abs);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return [];
  const parent = path.dirname(path.dirname(abs));
  const copyAbs = existsSync(path.join(parent, 'mock')) || existsSync(path.join(parent, 'scenes'))
    ? parent
    : path.dirname(abs);
  const copyRel = path.relative(base, copyAbs);
  if (!copyRel || copyRel.startsWith('..') || path.isAbsolute(copyRel)) return [];
  const copyNorm = copyRel.replaceAll('\\', '/');
  if (
    copyNorm === '.aafe/.docs'
    || copyNorm.startsWith('.aafe/.docs/')
    || copyNorm === '.docs'
    || copyNorm.startsWith('.docs/')
    || copyNorm.includes('architecture-chema')
  ) {
    return [];
  }
  return [copyRel];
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
 * Inspect or run the project's local mock UI tests.
 * Missing private docs / in-repo dataRoot → not-run.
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
    const inRepoConfigured = found.docsOutsideProject === false && found.docsCaseCount > 0;
    return {
      status: 'skipped',
      reason: inRepoConfigured ? 'local-mock-docs-in-repo' : 'local-mock-docs-missing',
      verdict: 'not-run',
      hint: inRepoConfigured
        ? 'Move e2e.localMock.dataRoot outside the project via .aafe.config.json; sync GLOBAL_SMOKE with get_repository_directory + npm run e2e:sync-smoke.'
        : `Configure .aafe.config.json → e2e.localMock.dataRoot, sync GLOBAL_SMOKE, and ensure cases/mock exist under ${found.docsRoot}.`,
      ...found
    };
  }
  const docsAbs = resolveLocalE2eDocsRoot(root);
  const result = spawnSync('npm', ['run', 'e2e:mock'], {
    cwd: path.resolve(root),
    env: {
      ...process.env,
      AAFE_E2E_MOCK_DIR: path.join(path.resolve(root), LOCAL_E2E_MOCK_DIR),
      AAFE_E2E_DOCS_ROOT: docsAbs,
      BKLOG_E2E_DOCS_ROOT: docsAbs
    },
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
