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
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { executeAnalyze } from '../src/cli/analyze.js';
import {
  inspectBusinessBoundaryGaps,
  refineBusinessBoundaries
} from '../src/static-analysis/refinement/refineEngine.js';

const projectTmp = await mkdtemp(path.join(os.tmpdir(), 'aafe-refine-project-'));
const externalE2eTmp = await mkdtemp(path.join(os.tmpdir(), 'aafe-refine-ext-e2e-'));

try {
  const write = async (rel, content) => {
    const abs = path.join(projectTmp, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  };

  // Build synthetic Vue 3 project fixture
  await write('package.json', JSON.stringify({
    name: 'synthetic-console',
    version: '1.0.0',
    dependencies: { vue: '^3.5.0', 'vue-router': '^4.5.0', pinia: '^2.0.0' },
    devDependencies: { vite: '^6.0.0' }
  }, null, 2));
  await write('tsconfig.json', JSON.stringify({
    compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } }
  }, null, 2));
  await write('vite.config.ts', 'export default {};\n');
  await write('index.html', '<script type="module" src="/src/main.ts"></script>\n');
  await write('src/main.ts', "import './features/orders/index.ts';\n");
  await write('src/features/orders/index.ts', `
import { useOrderStore } from './store';
export async function loadOrders(http, authorityMap) {
  const store = useOrderStore();
  const perm = authorityMap.VIEW_ORDERS;
  return http.request('orders/listOrders', { perm, store });
}
`);
  await write('src/features/orders/store.ts', `
import { defineStore } from 'pinia';
export const useOrderStore = defineStore('orders', () => ({}));
`);

  // 1. Initial analyze
  await executeAnalyze(projectTmp, ['--force', '--yes', '--quiet']);

  // 2. Inspect gaps: should report missing routes/apis/userFlows/summary before refinement
  const gapsBefore = await inspectBusinessBoundaryGaps(projectTmp, { env: {} });
  assert.equal(gapsBefore.status, 'pass');
  assert.ok(gapsBefore.modules.length >= 1);
  const orderMod = gapsBefore.modules.find((item) => item.module.includes('orders'));
  assert.ok(orderMod, `expected orders module in ${gapsBefore.modules.map((m) => m.module).join(',')}`);
  assert.ok(orderMod.gaps.includes('missing-business-summary'));
  assert.equal(gapsBefore.e2eTarget.allowed, false);
  assert.equal(gapsBefore.e2eTarget.reason, 'e2e-dir-not-configured');

  // 3. Refine with --with-e2e when NO external E2E dir is configured -> MUST refuse E2E write & prompt, zero project files written
  const blockedRes = await refineBusinessBoundaries(projectTmp, {
    module: orderMod.module,
    withE2e: true,
    env: {},
    businessDomain: '订单管理',
    summary: '订单列表查询与权限校验',
    routes: ['/orders/list'],
    invariants: ['无权限时隐藏操作列'],
    userFlows: [
      {
        id: 'orders-list-query',
        title: '订单列表查询',
        route: '/orders/list',
        steps: ['打开订单列表', '输入关键词查询'],
        assertions: ['展示匹配订单'],
        apis: ['orders/listOrders']
      }
    ]
  });
  assert.equal(blockedRes.status, 'pass');
  assert.equal(blockedRes.e2eStatus.status, 'blocked');
  assert.equal(blockedRes.e2eStatus.reason, 'e2e-dir-not-configured');
  assert.match(blockedRes.e2eStatus.prompt, /严禁将 E2E Case 或 Mock 写入产品项目仓库内/);
  assert.equal(existsSync(path.join(projectTmp, 'cases')), false);
  assert.equal(existsSync(path.join(projectTmp, 'mock')), false);

  // Verify extracted source signals + manual fields merged properly
  const refinedMod = blockedRes.refinedModules[0];
  assert.ok(refinedMod.counts.apis >= 1, 'should auto-extract http.request orders/listOrders');
  assert.ok(refinedMod.counts.states >= 1, 'should auto-extract useOrderStore');
  assert.ok(refinedMod.counts.permissions >= 1, 'should auto-extract authorityMap.VIEW_ORDERS');
  assert.equal(refinedMod.counts.routes, 1);
  assert.equal(refinedMod.counts.userFlows, 1);
  assert.equal(refinedMod.completenessScore, 100);

  // 4. Verify refinement survives `aafe analyze --force --yes` and overlays automatically into module slice
  await executeAnalyze(projectTmp, ['--force', '--yes', '--quiet']);
  const boundaryAfterForce = JSON.parse(
    await readFile(path.join(projectTmp, `.aafe/analyze/modules/${orderMod.module}/json/business-boundary.json`), 'utf8')
  );
  assert.equal(boundaryAfterForce.businessDomain, '订单管理');
  assert.ok(boundaryAfterForce.routes.some((r) => r.path === '/orders/list'));
  assert.ok(boundaryAfterForce.apis.some((a) => a.action === 'orders/listOrders'));
  assert.ok(boundaryAfterForce.invariants.includes('无权限时隐藏操作列'));

  // 5. Misconfigured `.aafe.config.json` pointing INSIDE project repo -> MUST block and never write inside project
  await write('.aafe.config.json', JSON.stringify({
    e2e: {
      localMock: {
        dataRoot: path.join(projectTmp, 'illegal-e2e-inside-repo'),
        casesRel: 'cases',
        mockRel: 'mock'
      }
    }
  }, null, 2));

  const insideRes = await refineBusinessBoundaries(projectTmp, {
    module: orderMod.module,
    withE2e: true,
    env: {}
  });
  assert.equal(insideRes.e2eStatus.status, 'blocked');
  assert.equal(insideRes.e2eStatus.reason, 'e2e-dir-inside-project');
  assert.equal(existsSync(path.join(projectTmp, 'illegal-e2e-inside-repo')), false);

  // 6. Properly configured EXTERNAL E2E directory -> writes & incrementally merges ONLY outside project repo
  await write('.aafe.config.json', JSON.stringify({
    e2e: {
      localMock: {
        dataRoot: externalE2eTmp,
        casesRel: 'cases',
        mockRel: 'mock'
      }
    }
  }, null, 2));

  const externalRes = await refineBusinessBoundaries(projectTmp, {
    module: orderMod.module,
    withE2e: true,
    env: {}
  });
  assert.equal(externalRes.e2eStatus.status, 'enriched');

  const caseFile = path.join(externalE2eTmp, 'cases', `${orderMod.module}.boundary.yaml`);
  const mockFile = path.join(externalE2eTmp, 'mock', `${orderMod.module}.boundary.mock.json`);
  assert.equal(existsSync(caseFile), true);
  assert.equal(existsSync(mockFile), true);

  const yamlText = await readFile(caseFile, 'utf8');
  assert.match(yamlText, /id: orders-list-query/);
  assert.match(yamlText, /\/orders\/list/);

  const mockJson = JSON.parse(await readFile(mockFile, 'utf8'));
  assert.equal(mockJson.syntheticOnly, true);
  assert.ok(mockJson.endpoints['ANY orders/listOrders']);

  // Incremental append preserves existing manual scenario & adds only new scenario
  await writeFile(caseFile, `${yamlText}# manual-marker\n`, 'utf8');
  await refineBusinessBoundaries(projectTmp, {
    module: orderMod.module,
    withE2e: true,
    env: {},
    userFlows: [
      {
        id: 'orders-export-csv',
        title: '订单导出',
        route: '/orders/list',
        steps: ['点击导出按钮'],
        assertions: ['触发合成下载']
      }
    ]
  });
  const mergedYaml = await readFile(caseFile, 'utf8');
  assert.match(mergedYaml, /# manual-marker/, 'existing user content must be preserved');
  assert.match(mergedYaml, /id: orders-list-query/);
  assert.match(mergedYaml, /id: orders-export-csv/);

  console.log('test-analyze-refine: ok');
} finally {
  await rm(projectTmp, { recursive: true, force: true });
  await rm(externalE2eTmp, { recursive: true, force: true });
}
