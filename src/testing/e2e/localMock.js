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
import path from 'node:path';

/** Reserved directory for local mock payloads. Update scene files here. */
export const LOCAL_E2E_MOCK_DIR = '.aafe/e2e/mock';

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
  let runner = null;
  const pkgPath = path.join(base, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (typeof pkg?.scripts?.['e2e:mock'] === 'string' && pkg.scripts['e2e:mock'].trim()) {
        runner = 'npm run e2e:mock';
      }
    } catch {
      runner = null;
    }
  }
  return {
    available: reserved || Boolean(runner),
    mockDir: LOCAL_E2E_MOCK_DIR,
    scenes,
    runner
  };
}

/**
 * Directory the `e2e:mock` script lives in. When that tree keeps a `mock`
 * sibling (the bklog layout), copy the parent so both the runner and its
 * payloads reach a task worktree.
 */
export function localMockAssetPaths(root) {
  const base = path.resolve(String(root || ''));
  const pkgPath = path.join(base, 'package.json');
  if (!existsSync(pkgPath)) return [];
  let script = '';
  try {
    script = JSON.parse(readFileSync(pkgPath, 'utf8'))?.scripts?.['e2e:mock'] ?? '';
  } catch {
    return [];
  }
  const token = String(script).split(/\s+/).find((part) => part.includes('/') && !part.startsWith('-'));
  if (!token) return [];
  const abs = path.resolve(base, token);
  const relative = path.relative(base, abs);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return [];
  const parent = path.dirname(path.dirname(abs));
  const copyAbs = existsSync(path.join(parent, 'mock')) || existsSync(path.join(parent, 'scenes'))
    ? parent
    : path.dirname(abs);
  const copyRel = path.relative(base, copyAbs);
  if (!copyRel || copyRel.startsWith('..') || path.isAbsolute(copyRel)) return [];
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
 * A missing runner is not a pass. A non-zero runner is a failure.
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
  const result = spawnSync('npm', ['run', 'e2e:mock'], {
    cwd: path.resolve(root),
    env: {
      ...process.env,
      AAFE_E2E_MOCK_DIR: path.join(path.resolve(root), LOCAL_E2E_MOCK_DIR)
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
