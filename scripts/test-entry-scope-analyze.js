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
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  discoverProjectTargets,
  extractScriptTargetDirs,
  resolveEntryScopeDecision
} from '../src/static-analysis/entryScope.js';
import { executeAnalyze } from '../src/cli/analyze.js';

// 1. Script target extraction
assert.deepEqual(
  extractScriptTargetDirs('pnpm --dir packages/web-v3 --ignore-workspace dev'),
  ['packages/web-v3']
);
assert.deepEqual(
  extractScriptTargetDirs('npm --prefix packages/web-v2 run dev'),
  ['packages/web-v2']
);
assert.deepEqual(
  extractScriptTargetDirs('cd apps/console && yarn dev'),
  ['apps/console']
);

const tmp = await mkdtemp(path.join(os.tmpdir(), 'aafe-entry-scope-'));
try {
  const write = async (rel, content) => {
    const abs = path.join(tmp, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  };

  // Multi-directory repo mimicking root wrapper + web-v3 (primary) + web-v2 (legacy)
  await write('package.json', JSON.stringify({
    name: 'demo-web-monorepo',
    version: '1.0.0',
    scripts: {
      dev: 'pnpm --dir packages/web-v3 --ignore-workspace dev',
      build: 'node scripts/build-all.mjs',
      'dev:v2': 'npm --prefix packages/web-v2 run dev'
    }
  }, null, 2));
  await write('scripts/build-all.mjs', 'console.log("build");\n');

  // Primary entry: packages/web-v3 (Vue 3 + Vite + src/app/router)
  await write('packages/web-v3/package.json', JSON.stringify({
    name: '@demo/web-v3',
    dependencies: { vue: '^3.5.0', 'vue-router': '^4.5.0' },
    devDependencies: { vite: '^6.0.0' }
  }, null, 2));
  await write('packages/web-v3/tsconfig.json', JSON.stringify({
    compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } }
  }, null, 2));
  await write('packages/web-v3/vite.config.ts', 'export default { root: "src" };\n');
  await write('packages/web-v3/src/index.html', '<script type="module" src="/main.ts"></script>\n');
  await write('packages/web-v3/src/main.ts', "import router from '@/app/router';\nconsole.log(router);\n");
  await write('packages/web-v3/src/app/router/index.js', `
import retrieveRoutes from './retrieve';
export default [
  { path: '/retrieve', name: 'retrieve', component: () => import('@/features/retrieval/index.vue'), children: retrieveRoutes }
];
`);
  await write('packages/web-v3/src/app/router/retrieve.ts', `
export default [
  { path: 'detail', name: 'retrieve-detail', component: () => import('@/features/retrieval/detail.vue') }
];
`);
  await write('packages/web-v3/src/features/retrieval/index.vue', '<template><div/></template><script>export default { name: "RetrieveHome" };</script>\n');
  await write('packages/web-v3/src/features/retrieval/detail.vue', '<template><div/></template><script>export default { name: "RetrieveDetail" };</script>\n');

  // Secondary legacy entry: packages/web-v2 (Vue 2 + Webpack)
  await write('packages/web-v2/package.json', JSON.stringify({
    name: '@demo/web-v2',
    dependencies: { vue: '^2.7.0' },
    devDependencies: { webpack: '^5.0.0' }
  }, null, 2));
  await write('packages/web-v2/tsconfig.json', JSON.stringify({
    compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } }
  }, null, 2));
  await write('packages/web-v2/webpack.config.js', 'module.exports = { entry: "./src/main.js" };\n');
  await write('packages/web-v2/src/main.js', "import legacyView from '@/views/legacy.vue';\nconsole.log(legacyView);\n");
  await write('packages/web-v2/src/views/legacy.vue', '<template><div/></template><script>export default { name: "LegacyView" };</script>\n');

  // 2. Discover targets & primary startup entry
  const discovery = await discoverProjectTargets(tmp);
  assert.equal(discovery.isMultiEntry, true);
  assert.equal(discovery.primaryEntry, 'packages/web-v3');
  assert.equal(discovery.primaryReason, 'root-dev-script');
  assert.deepEqual(
    discovery.candidates.map((item) => item.dir),
    ['packages/web-v3', 'packages/web-v2']
  );

  // 3. Decision table: TTY prompts, non-TTY / --yes defaults to primary, --all-entries selects all
  const ttyDecision = resolveEntryScopeDecision(discovery, {}, {}, { isTTY: true });
  assert.equal(ttyDecision.shouldPrompt, true);
  assert.equal(ttyDecision.scope, 'primary');
  assert.deepEqual(ttyDecision.selectedEntries, ['packages/web-v3']);

  const nonTtyDecision = resolveEntryScopeDecision(discovery, {}, {}, { isTTY: false });
  assert.equal(nonTtyDecision.shouldPrompt, false);
  assert.equal(nonTtyDecision.scope, 'primary');
  assert.deepEqual(nonTtyDecision.selectedEntries, ['packages/web-v3']);

  const yesDecision = resolveEntryScopeDecision(discovery, {}, { yes: true }, { isTTY: true });
  assert.equal(yesDecision.shouldPrompt, false);
  assert.deepEqual(yesDecision.selectedEntries, ['packages/web-v3']);

  const allDecision = resolveEntryScopeDecision(discovery, {}, { allEntries: true }, { isTTY: true });
  assert.equal(allDecision.shouldPrompt, false);
  assert.equal(allDecision.scope, 'all');
  assert.deepEqual(allDecision.selectedEntries, ['packages/web-v3', 'packages/web-v2']);

  const customDecision = resolveEntryScopeDecision(discovery, {}, { entries: ['packages/web-v2'] }, { isTTY: true });
  assert.equal(customDecision.shouldPrompt, false);
  assert.equal(customDecision.scope, 'custom');
  assert.deepEqual(customDecision.selectedEntries, ['packages/web-v2']);

  // 4. Default analyze run (non-interactive -> primary entry only: packages/web-v3)
  const primaryReport = await executeAnalyze(tmp, ['--force', '--yes', '--quiet']);
  assert.equal(primaryReport.entryScope, 'primary');
  assert.equal(primaryReport.primaryEntry, 'packages/web-v3');
  assert.deepEqual(primaryReport.selectedEntries, ['packages/web-v3']);
  assert.deepEqual(primaryReport.discoveredEntries, ['packages/web-v3', 'packages/web-v2']);

  const indexJson = JSON.parse(await readFile(path.join(tmp, '.aafe/analyze/index.json'), 'utf8'));
  assert.equal(indexJson.entryScope, 'primary');
  assert.equal(indexJson.primaryEntry, 'packages/web-v3');
  assert.equal(indexJson.frameworkHint, 'vue3');
  assert.equal(indexJson.buildTool, 'vite');
  assert.ok(indexJson.entrypoints.some((item) => item === 'packages/web-v3/src/main.ts'));
  assert.ok(!indexJson.entrypoints.some((item) => item.startsWith('scripts/')));

  const filesJson = JSON.parse(await readFile(path.join(tmp, '.aafe/analyze/knowledge/repository/json/files.json'), 'utf8'));
  assert.ok(filesJson.files.every((file) => file.path.startsWith('packages/web-v3/')));
  assert.ok(primaryReport.counts.routes >= 1, `expected routes in primary web-v3, got ${primaryReport.counts.routes}`);

  // Module ids should be meaningful (`features-retrieval`, `app-router`, `route-retrieve`), not `packages-web-v3-src`
  const moduleIds = indexJson.modules.map((item) => item.id);
  assert.ok(!moduleIds.includes('packages-web-v3-src'), `unexpected coarse module id: ${moduleIds.join(',')}`);
  assert.ok(moduleIds.some((id) => id.includes('retrieve')), `expected retrieve module, got ${moduleIds.join(',')}`);

  // 5. All-entries mode analyzes both packages/web-v3 and packages/web-v2 with isolated scoped `@/` aliases
  const allReport = await executeAnalyze(tmp, ['--force', '--all-entries', '--quiet']);
  assert.equal(allReport.entryScope, 'all');
  assert.deepEqual(allReport.selectedEntries, ['packages/web-v3', 'packages/web-v2']);
  const allFilesJson = JSON.parse(await readFile(path.join(tmp, '.aafe/analyze/knowledge/repository/json/files.json'), 'utf8'));
  assert.ok(allFilesJson.files.some((file) => file.path.startsWith('packages/web-v3/')));
  assert.ok(allFilesJson.files.some((file) => file.path.startsWith('packages/web-v2/')));

  console.log('test-entry-scope-analyze: ok');
} finally {
  await rm(tmp, { recursive: true, force: true });
}
